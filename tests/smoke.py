#!/usr/bin/env python3
"""End-to-end smoke for the ACP/streaming workstream.

Starts ./graviton-blood on port 3461 with tests/mock-agy.sh and a password,
then exercises both client contracts:
  * kept frontend: /api/auth/login cookie, /ws ServerEvents,
    /api/sessions/{id}/prompt|cancel|permissions|elicitations
  * invented slice: /api/chat, /api/chat/stream (SSE), /api/events,
    /api/permissions/decide, /api/elicitations/decide, /api/chat/cancel
Run after `blood build -o ./graviton-blood`.
"""
import base64
import json
import os
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = "http://127.0.0.1:3461"
PASSWORD = "smoke-secret"
FAILURES = []


def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + (f" {extra}" if extra and not cond else ""))
    if not cond:
        FAILURES.append(name)


def req(method, path, body=None, headers=None, timeout=20):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        r.add_header(k, v)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, resp.headers, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode()


PW = {"x-graviton-password": PASSWORD}


def jreq(method, path, body=None, headers=None, timeout=20):
    status, _, text = req(method, path, body, headers, timeout)
    try:
        return status, json.loads(text)
    except Exception:
        return status, {"_raw": text}


class Ws:
    def __init__(self, cookie):
        self.sock = socket.create_connection(("127.0.0.1", 3461), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((
            "GET /ws HTTP/1.1\r\nHost: 127.0.0.1:3461\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\nCookie: {cookie}\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("ws handshake closed")
            buf += chunk
        head, self.buf = buf.split(b"\r\n\r\n", 1)
        self.status = int(head.split(b" ")[1])
        self.events = []

    def send(self, obj):
        payload = json.dumps(obj).encode()
        mask = os.urandom(4)
        header = bytes([0x81, 0x80 | len(payload)]) if len(payload) < 126 else \
            bytes([0x81, 0x80 | 126]) + struct.pack(">H", len(payload))
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(header + mask + masked)

    def pump(self, seconds):
        self.sock.settimeout(0.2)
        end = time.time() + seconds
        while time.time() < end:
            try:
                chunk = self.sock.recv(65536)
                if not chunk:
                    break
                self.buf += chunk
            except socket.timeout:
                pass
            while len(self.buf) >= 2:
                length = self.buf[1] & 0x7F
                offset = 2
                if length == 126:
                    if len(self.buf) < 4:
                        break
                    length = struct.unpack(">H", self.buf[2:4])[0]
                    offset = 4
                elif length == 127:
                    if len(self.buf) < 10:
                        break
                    length = struct.unpack(">Q", self.buf[2:10])[0]
                    offset = 10
                if len(self.buf) < offset + length:
                    break
                payload = self.buf[offset:offset + length]
                self.buf = self.buf[offset + length:]
                try:
                    self.events.append(json.loads(payload))
                except Exception:
                    pass
        return self.events

    def types(self):
        return [e.get("type") for e in self.events]


def stream_events(body, headers, on_permission=None, on_elicitation=None, timeout=20):
    """POST /api/chat/stream, parse SSE; callbacks may decide mid-stream."""
    r = urllib.request.Request(BASE + "/api/chat/stream",
                                 data=json.dumps(body).encode(), method="POST")
    r.add_header("Content-Type", "application/json")
    for k, v in headers.items():
        r.add_header(k, v)
    events = []
    with urllib.request.urlopen(r, timeout=timeout) as resp:
        ctype = resp.headers.get("Content-Type", "")
        for raw in resp:
            line = raw.decode().strip()
            if not line.startswith("data:"):
                continue
            event = json.loads(line[5:])
            events.append(event)
            if event.get("type") == "permission" and on_permission:
                on_permission(event)
            if event.get("type") == "elicitation" and on_elicitation:
                on_elicitation(event)
    return ctype, events


def main():
    tmp = tempfile.mkdtemp(prefix="graviton-acp-smoke-")
    env = dict(os.environ, MOCK_AGY_LOG=os.path.join(tmp, "mock.log"))
    server = subprocess.Popen(
        [os.path.join(ROOT, "graviton-blood"), "--port", "3461",
         "--dir", tmp, "--data-dir", os.path.join(tmp, "data"),
         "--agy-bin", os.path.join(ROOT, "tests/mock-agy.sh"),
         "--ui-password", PASSWORD],
        cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        for _ in range(50):
            try:
                status, _ = jreq("GET", "/api/health", timeout=2)
                if status == 200:
                    break
            except Exception:
                time.sleep(0.2)

        status, body = jreq("GET", "/api/health")
        check("health public", status == 200 and body.get("ok") is True)
        status, _ = jreq("GET", "/api/sessions")
        check("password gate sessions", status == 401)
        status, _ = jreq("POST", "/api/chat/stream", {"message": "hi"})
        check("password gate stream", status == 401)
        status, _ = jreq("POST", "/api/permissions/decide", {"id": "x", "decision": "reject"})
        check("password gate decide", status == 401)
        status, _ = jreq("GET", "/api/events?session_id=1&since=0", timeout=5)
        check("password gate events", status == 401)

        status, headers, _ = req("POST", "/api/auth/login", {"password": PASSWORD})
        cookie = (headers.get("Set-Cookie") or "").split(";")[0]
        check("auth login cookie", status == 200 and cookie.startswith("graviton_auth="))
        status, body = jreq("GET", "/api/auth/status", headers={"Cookie": cookie})
        check("auth status", body == {"required": True, "authenticated": True}, str(body))

        ws = Ws(cookie)
        check("ws upgrade 101", ws.status == 101, str(ws.status))
        ws.pump(1.0)
        check("ws connected runtime", "connected" in ws.types()
              and isinstance(ws.events[0].get("runtime"), dict), str(ws.events[:1]))
        ws.send({"type": "ping", "ts": 4242})
        ws.pump(1.0)
        check("ws pong", any(e.get("type") == "pong" and e.get("ts") == 4242 for e in ws.events))

        status, session = jreq("POST", "/api/sessions", {"title": "Smoke"}, PW)
        sid = session.get("id")
        check("create session frontend shape", status == 201 and isinstance(sid, str)
              and session.get("status") == "idle" and session.get("turns") == [], str(session))

        status, prompted = jreq("POST", f"/api/sessions/{sid}/prompt",
                                {"prompt": "hello frontend"}, PW)
        check("prompt returns session", status == 200 and prompted.get("id") == sid
              and len(prompted.get("turns", [])) == 2, str(prompted)[:200])
        ws.pump(3.0)
        types = ws.types()
        for want in ["turn:added", "turn:delta", "tool:update", "turn:plan", "turn:finished"]:
            check(f"ws event {want}", want in types, str(types))
        tool_events = [e for e in ws.events if e.get("type") == "tool:update"]
        check("tool diff streamed", any("hello mock" in (e["toolCall"].get("diff") or "")
                                        for e in tool_events), str(tool_events)[:300])
        status, fetched = jreq("GET", f"/api/sessions/{sid}?compact=1", headers=PW)
        assistant = [t for t in fetched.get("turns", []) if t["role"] == "assistant"]
        check("session turn done with toolCalls", assistant and assistant[0]["status"] == "done"
              and "from mock" in assistant[0]["content"]
              and len(assistant[0]["toolCalls"]) == 1, str(fetched)[:300])
        check("cliConversationId mapped", fetched.get("cliConversationId", "").startswith("mock-sess-"))

        status, acp = jreq("GET", "/api/acp/status", headers=PW)
        check("acp status ready", acp.get("available") is True and acp.get("spawn_count") == 1
              and acp.get("session_count") == 1, str(acp))
        pid1 = acp.get("pid")

        # Invented chat: persistence across two messages on one child/session.
        status, chat1 = jreq("POST", "/api/chat",
                             {"session_id": int(sid), "message": "again one"}, PW)
        status, chat2 = jreq("POST", "/api/chat",
                             {"session_id": int(sid), "message": "again two"}, PW)
        check("chat tool_calls", len(chat1.get("tool_calls", [])) == 1
              and chat1.get("provider") == "agy-acp", str(chat1)[:300])
        check("chat same mock pid+session",
              f"pid={pid1}" in chat1.get("reply", "") and f"pid={pid1}" in chat2.get("reply", "")
              and "session=mock-sess-1" in chat2.get("reply", ""),
              f"{chat1.get('reply')} / {chat2.get('reply')} pid={pid1}")
        status, acp = jreq("GET", "/api/acp/status", headers=PW)
        check("still one spawn", acp.get("spawn_count") == 1 and acp.get("pid") == pid1, str(acp))

        # SSE stream.
        ctype, events = stream_events({"session_id": int(sid), "message": "stream please"}, PW)
        kinds = [e["type"] for e in events]
        check("sse content type", "text/event-stream" in ctype, ctype)
        check("sse event kinds", kinds == ["thought", "plan", "tool", "tool", "delta", "delta", "done"],
              str(kinds))

        # Permission approve via invented decide (decision mapping).
        def approve(event):
            s, b = jreq("POST", "/api/permissions/decide",
                        {"id": event["id"], "decision": "allow_once"}, PW)
            check("decide approve ok", s == 200 and b.get("ok") is True, str(b))
        _, events = stream_events({"session_id": int(sid), "message": "permission please"},
                                  PW, on_permission=approve)
        perm = [e for e in events if e["type"] == "permission"]
        check("permission event shape", perm and perm[0]["options"][0] ==
              {"id": "allow_once", "name": "Allow once", "kind": "allow_once"}, str(perm)[:300])
        check("permission approved echoed",
              any("decision:selected:allow_once" in (e.get("text") or "") for e in events),
              str(events)[:400])

        # Permission reject via frontend route.
        def reject(event):
            s, b = jreq("POST", f"/api/sessions/{sid}/permissions/{event['id']}",
                        {"optionId": "reject_once"}, PW)
            check("frontend permission reject ok", s == 200 and b.get("ok") is True, str(b))
        _, events = stream_events({"session_id": int(sid), "message": "permission again"},
                                  PW, on_permission=reject)
        check("permission rejected echoed",
              any("decision:selected:reject_once" in (e.get("text") or "") for e in events),
              str(events)[:400])
        ws.pump(1.0)
        check("ws permission events", "permission:requested" in ws.types()
              and "permission:resolved" in ws.types(), str(ws.types()))

        # Elicitation accept via invented decide.
        def answer(event):
            s, b = jreq("POST", "/api/elicitations/decide",
                        {"id": event["id"], "action": "accept",
                         "content": {"name": "Master", "count": 3}}, PW)
            check("elicitation decide ok", s == 200 and b.get("ok") is True, str(b))
        _, events = stream_events({"session_id": int(sid), "message": "elicit please"},
                                  PW, on_elicitation=answer)
        check("elicitation echoed", any("elicited:" in (e.get("text") or "")
                                        and "Master" in (e.get("text") or "") for e in events),
              str(events)[:400])

        # Cancel a slow turn via frontend route; stream observes done/cancelled.
        result = {}
        def slow_stream():
            result["events"] = stream_events(
                {"session_id": int(sid), "message": "slow please"}, PW, timeout=25)[1]
        thread = threading.Thread(target=slow_stream, daemon=True)
        thread.start()
        time.sleep(1.5)
        status, body = jreq("POST", f"/api/sessions/{sid}/cancel", {}, PW)
        check("frontend cancel ok", status == 200 and body.get("ok") is True, str(body))
        thread.join(timeout=10)
        events = result.get("events", [])
        check("cancelled stream done", any(e["type"] == "done"
                                           and e.get("stop_reason") == "cancelled" for e in events),
              str(events)[:300])

        # Events long-poll replays queued events.
        status, body = jreq("GET", f"/api/events?session_id={sid}&since=0", headers=PW)
        check("events replay", status == 200 and len(body.get("events", [])) > 0
              and body.get("next", 0) > 0, str(body)[:200])

        # Crash mid-prompt -> error, next prompt restarts the child.
        status, crashed = jreq("POST", "/api/chat",
                               {"session_id": int(sid), "message": "crash now"}, PW, timeout=25)
        check("crash turn error reply", "No agent provider" in crashed.get("reply", ""),
              str(crashed)[:300])
        status, chat3 = jreq("POST", "/api/chat",
                             {"session_id": int(sid), "message": "recovery please"}, PW, timeout=25)
        check("restart after crash", "from mock" in chat3.get("reply", ""), str(chat3)[:300])
        status, acp = jreq("GET", "/api/acp/status", headers=PW)
        check("spawn_count 2 after crash", acp.get("spawn_count") == 2
              and acp.get("pid") not in (0, pid1), str(acp))

        with open(os.path.join(tmp, "mock.log")) as f:
            spawns = [json.loads(line) for line in f if '"spawn"' in line]
        check("mock spawn log = 2", len(spawns) == 2, str(spawns))

        server.send_signal(signal.SIGTERM)
        try:
            code = server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            code = None
        check("clean SIGTERM shutdown", code == 0, f"exit={code}")
    finally:
        if server.poll() is None:
            server.kill()
    print("FAILURES:", FAILURES if FAILURES else "none")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())

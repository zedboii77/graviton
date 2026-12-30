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
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import MOCK_AGY, MOCK_CLAUDE, SERVER, WINDOWS, private_file, tmp_base  # noqa: E402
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


def same_agent(first, second, pid):
    """Both replies name one agent process and one conversation."""
    import re
    a = re.search(r"pid=(\d+) session=(\S+):", first)
    b = re.search(r"pid=(\d+) session=(\S+):", second)
    # On Windows `pid` is the .cmd wrapper's.
    return bool(a and b) and a.groups() == b.groups() and (WINDOWS or a[1] == str(pid))


def wait_session(sid, predicate, timeout=15):
    deadline = time.time() + timeout
    last = {}
    while time.time() < deadline:
        _, last = jreq("GET", f"/api/sessions/{sid}?compact=1", headers=PW)
        if predicate(last):
            return last
        time.sleep(0.25)
    return last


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
        [SERVER, "--port", "3461",
         "--dir", tmp, "--data-dir", os.path.join(tmp, "data"),
         "--agy-bin", MOCK_AGY,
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
        check("tool update compact projection", any(
            e["toolCall"].get("hasDiff") is True and "diff" not in e["toolCall"]
            and e["toolCall"].get("diffStats", {}).get("add", 0) >= 1
            for e in tool_events), str(tool_events)[:300])
        check("ws session usage event", "session:usage" in types, str(types))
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
              same_agent(chat1.get("reply", ""), chat2.get("reply", ""), pid1),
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

        # --- Wave-2 ACP depth: discovery, compact, images, queue/steer,
        # compaction, usage ---
        status, runtime = jreq("GET", "/api/runtime", headers=PW)
        models = runtime.get("availableModels", [])
        check("runtime models discovered", status == 200
              and [m["id"] for m in models] == ["mock-model", "mock-model-fast"]
              and runtime.get("defaultModelId") == "mock-model"
              and runtime.get("modelsSource") == "account"
              and "plan" in runtime.get("availableModes", []), str(runtime)[:400])
        check("model descriptor shape", models and models[0]["label"] == "Mock Model"
              and models[0]["contextWindow"] == 100000
              and "high" in models[0]["efforts"], str(models)[:300])
        _, fetched = jreq("GET", f"/api/sessions/{sid}?compact=1", headers=PW)
        check("available commands captured", any(
            c["command"] == "mock-cmd" for c in fetched.get("availableCommands", [])),
            str(fetched.get("availableCommands")))
        check("context usage persisted", fetched.get("contextUsage", {}).get("used") == 1234
              and fetched["contextUsage"]["size"] == 100000, str(fetched.get("contextUsage")))
        check("cumulative usage thinking/cache", fetched["cumulativeUsage"]["thinkingTokens"] > 0
              and fetched["cumulativeUsage"]["cacheReadTokens"] > 0
              and fetched["cumulativeUsage"]["totalTokens"] > 0, str(fetched["cumulativeUsage"]))
        compact_tools = [t for turn in fetched["turns"] for t in turn["toolCalls"]]
        check("compact strips tool payloads", compact_tools and all(
            "output" not in t and "diff" not in t and "parameters" not in t
            for t in compact_tools)
            and any(t.get("hasDiff") and t.get("diffStats") for t in compact_tools),
            str(compact_tools)[:300])
        _, full = jreq("GET", f"/api/sessions/{sid}", headers=PW)
        full_tools = [t for turn in full["turns"] for t in turn["toolCalls"]]
        check("full session keeps tool payloads", any(
            "hello mock" in (t.get("diff") or "") and t.get("output")
            and t.get("parameters") for t in full_tools), str(full_tools)[:300])
        tool_turn = next(turn for turn in full["turns"] if turn["toolCalls"])
        status, detail = jreq(
            "GET", f"/api/sessions/{sid}/turns/{tool_turn['id']}/tools/{tool_turn['toolCalls'][0]['id']}",
            headers=PW)
        check("lazy tool detail", status == 200 and "hello mock" in detail.get("diff", "")
              and detail.get("output") and detail.get("parameters"), str(detail)[:300])

        status, patched = jreq("PATCH", f"/api/sessions/{sid}?compact=1",
                               {"model": "mock-model-fast", "effort": "high", "mode": "plan"}, PW)
        check("patch model/effort/mode", status == 200 and patched["model"] == "mock-model-fast"
              and patched["effort"] == "high" and patched["mode"] == "plan", str(patched)[:300])
        time.sleep(0.5)
        with open(os.path.join(tmp, "mock.log")) as f:
            rpc_methods = [json.loads(line).get("method") for line in f if '"rpc"' in line]
        check("patch pushed to ACP", "session/set_mode" in rpc_methods
              and rpc_methods.count("session/set_config_option") >= 2, str(rpc_methods))
        status, body = jreq("PATCH", f"/api/sessions/{sid}", {"model": "no-such-model"}, PW)
        check("patch unknown model rejected", status == 400, str(body))
        status, body = jreq("PATCH", f"/api/sessions/{sid}", {"effort": "xhigh"}, PW)
        check("patch unadvertised effort rejected", status == 400, str(body))
        status, body = jreq("PATCH", f"/api/sessions/{sid}", {"mode": "yolo"}, PW)
        check("patch invalid mode rejected", status == 400, str(body))
        jreq("PATCH", f"/api/sessions/{sid}", {"model": "mock-model", "effort": "medium", "mode": "default"}, PW)
        time.sleep(0.3)

        png_b64 = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1s"
                   "AAAAASUVORK5CYII=")
        status, body = jreq("POST", f"/api/sessions/{sid}/prompt",
                            {"prompt": "bad image", "images": [
                                {"id": "bad-1", "name": "x.svg", "mimeType": "image/svg+xml",
                                 "dataBase64": png_b64}]}, PW)
        check("image mime allowlist", status == 400, str(body))
        status, body = jreq("POST", f"/api/sessions/{sid}/prompt",
                            {"prompt": "bad b64", "images": [
                                {"id": "bad-2", "name": "x.png", "mimeType": "image/png",
                                 "dataBase64": "not!base64"}]}, PW)
        check("image base64 validated", status == 400, str(body))
        status, prompted = jreq("POST", f"/api/sessions/{sid}/prompt?compact=1", {
            "prompt": "look at this",
            "attachments": ["notes.md"],
            "images": [{"id": "img-smoke-1", "name": "dot.png", "mimeType": "image/png",
                        "dataBase64": png_b64}],
            "quotes": [
                {"id": "q1", "source": "src", "filePath": "src/main.ts", "lineRange": "3-5",
                 "text": "quoted code", "kind": "file"},
                {"id": "q2", "source": "note", "text": "remember this", "kind": "note"},
            ]}, PW)
        user_turn = [t for t in prompted.get("turns", []) if t["role"] == "user"][-1]
        check("compact image strips base64", status == 200
              and user_turn["images"][0]["dataBase64"] == ""
              and user_turn["images"][0]["url"] == f"/api/sessions/{sid}/images/img-smoke-1"
              and user_turn["attachments"] == ["notes.md"]
              and len(user_turn["quotes"]) == 2, str(user_turn)[:400])
        fetched = wait_session(sid, lambda s_: s_["status"] == "idle" and any(
            "blocks:images=image/png:" in t["content"] and "links=notes.md" in t["content"]
            and "resources=file://" in t["content"] for t in s_["turns"]))
        check("image/attachment/quote blocks reached ACP", any(
            "blocks:images=image/png:" in t["content"] for t in fetched["turns"]),
            str([t["content"][-120:] for t in fetched["turns"]])[:400])
        img_req = urllib.request.Request(BASE + f"/api/sessions/{sid}/images/img-smoke-1")
        img_req.add_header("x-graviton-password", PASSWORD)
        with urllib.request.urlopen(img_req, timeout=10) as resp:
            img_bytes = resp.read()
            img_headers = resp.headers
        check("image bytes served", img_headers.get("Content-Type") == "image/png"
              and img_headers.get("ETag") == f'"img-{sid}-img-smoke-1"'
              and "immutable" in img_headers.get("Cache-Control", ""), str(img_headers))
        check("image bytes exact", img_bytes == base64.b64decode(png_b64), str(img_bytes[:20]))
        status, _, _ = req("GET", f"/api/sessions/{sid}/images/img-smoke-1",
                           headers={**PW, "If-None-Match": f'"img-{sid}-img-smoke-1"'})
        check("image etag 304", status == 304, str(status))
        status, _ = jreq("GET", f"/api/sessions/{sid}/images/nope", headers=PW)
        check("image 404", status == 404)

        # True queue + steer against a slow turn.
        jreq("POST", f"/api/sessions/{sid}/prompt", {"prompt": "slow please"}, PW)
        time.sleep(0.7)
        status, queued = jreq("POST", f"/api/sessions/{sid}/queue?compact=1",
                              {"prompt": "queued hello"}, PW)
        check("queue while running", status == 200 and len(queued.get("queuedPrompts", [])) == 1
              and queued["queuedPrompts"][0]["prompt"] == "queued hello", str(queued)[:300])
        _, queued = jreq("POST", f"/api/sessions/{sid}/queue", {"prompt": "queued delete me"}, PW)
        delete_id = queued["queuedPrompts"][-1]["id"]
        status, queued = jreq("DELETE", f"/api/sessions/{sid}/queue/{delete_id}?compact=1", headers=PW)
        check("queue delete", status == 200 and len(queued.get("queuedPrompts", [])) == 1,
              str(queued.get("queuedPrompts")))
        status, steered = jreq("POST", f"/api/sessions/{sid}/steer?compact=1",
                               {"prompt": "steer direction"}, PW)
        check("steer recorded on running turn", status == 200 and any(
            sm["content"] == "steer direction"
            for t in steered["turns"] for sm in t.get("steeredMessages", [])), str(steered)[:300])
        fetched = wait_session(sid, lambda s_: any(
            sm["status"] == "delivered"
            for t in s_["turns"] for sm in t.get("steeredMessages", [])), timeout=10)
        check("steer delivered via concurrent prompt", any(
            sm["status"] == "delivered" and sm.get("deliveredAt")
            for t in fetched["turns"] for sm in t.get("steeredMessages", [])), str(fetched)[:300])
        ws.pump(1.0)
        check("ws turn:steered event", "turn:steered" in ws.types(), str(ws.types()))
        jreq("POST", f"/api/sessions/{sid}/cancel", {}, PW)
        fetched = wait_session(sid, lambda s_: s_["status"] == "idle"
                               and not s_.get("queuedPrompts")
                               and any(t["role"] == "user" and t["content"] == "queued hello"
                                       for t in s_["turns"])
                               and any(t["role"] == "assistant" and "from mock" in t["content"]
                                       and t["status"] == "done" for t in s_["turns"][-2:]),
                               timeout=15)
        check("queued prompt auto-ran after cancel", fetched["status"] == "idle"
              and not fetched.get("queuedPrompts")
              and any(t["content"] == "queued hello" for t in fetched["turns"]),
              str(fetched)[:300])

        # Manual compaction + reset.
        status, compacting = jreq("POST", f"/api/sessions/{sid}/compact?compact=1",
                                  {"instructions": "keep the plan"}, PW)
        check("manual compact accepted", status == 200
              and compacting["status"] in ("compacting", "idle"), str(compacting)[:200])
        fetched = wait_session(sid, lambda s_: s_["status"] == "idle" and any(
            t["role"] == "system" and t.get("compaction", {}).get("trigger") == "manual"
            and t["status"] == "done" for t in s_["turns"]), timeout=15)
        compaction_turn = [t for t in fetched["turns"] if t.get("compaction")][-1]
        check("compaction turn marker", "compact-summary" in compaction_turn["content"]
              and compaction_turn["compaction"]["strategy"] == "native_acp"
              and compaction_turn["compaction"]["afterTokens"] == 500,
              str(compaction_turn)[:400])
        check("context shrank after compact", fetched["contextUsage"]["used"] == 500,
              str(fetched.get("contextUsage")))
        ws.pump(1.0)
        check("ws compaction notice", "compaction:notice" in ws.types(), str(ws.types()))
        status, reset = jreq("POST", f"/api/sessions/{sid}/compaction/reset?compact=1", {}, PW)
        check("compaction reset", status == 200 and not reset.get("compactionPausedReason"),
              str(reset)[:200])

        # Auto-compaction after a turn crosses the threshold (90% > 80%).
        jreq("POST", f"/api/sessions/{sid}/prompt", {"prompt": "bigcontext please"}, PW)
        fetched = wait_session(sid, lambda s_: s_["status"] == "idle" and any(
            t.get("compaction", {}).get("trigger") == "auto_post_turn"
            and t["status"] == "done" for t in s_["turns"]), timeout=20)
        check("auto-compaction after threshold turn", any(
            t.get("compaction", {}).get("trigger") == "auto_post_turn" for t in fetched["turns"])
            and fetched["contextUsage"]["used"] == 500, str(fetched.get("contextUsage")))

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
        check("clean SIGTERM shutdown", WINDOWS or code == 0, f"exit={code}")
    finally:
        if server.poll() is None:
            server.kill()
    print("FAILURES:", FAILURES if FAILURES else "none")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Claude chats end to end against tests/mock-claude.js: approvals,
questions, plan review, steering, stopping, background turns, subagents,
compaction, forks, quota, and the CLI installer against a local server."""
import hashlib
import http.server
import json
import os
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from platform_paths import CLAUDE_CONFIG, MOCK_AGY, MOCK_CLAUDE, ROOT, SERVER, WINDOWS, tmp_base  # noqa: E402

PORT = 3473
TMP = tmp_base("claude")
LOG = os.path.join(TMP, "claude.log")
passed = failed = 0


def check(name, ok, detail=""):
    global passed, failed
    if ok:
        passed += 1
    else:
        failed += 1
        print(f"FAIL {name}: {detail}")


def req(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=30) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")
    except (urllib.error.URLError, ConnectionError):
        return 0, {}


def wait_for(fn, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        got = fn()
        if got:
            return got
        time.sleep(0.05)
    return None


def log():
    return [json.loads(x) for x in open(LOG, encoding="utf8")] if os.path.exists(LOG) else []


def session(sid):
    return req("GET", f"/api/sessions/{sid}")[1]


def new_chat(**more):
    return req("POST", "/api/sessions", {"title": "t", "model": "claude:sonnet", **more})[1]["id"]


def send(sid, text, how="prompt"):
    return req("POST", f"/api/sessions/{sid}/{how}", {"prompt": text})


def idle(sid):
    return wait_for(lambda: (lambda s: s if s.get("status") in ("idle", "error") else None)(session(sid))) or session(sid)


def ask(sid, text):
    send(sid, text)
    return idle(sid)["turns"][-1]


def card(sid, kind="pendingPermissions"):
    got = wait_for(lambda: session(sid).get(kind))
    return got[0] if got else {}


def start(args, env):
    proc = subprocess.Popen([SERVER, "--port", str(PORT), "--dir", TMP + "/ws", "--data-dir", TMP + "/data", "--agy-bin", MOCK_AGY, *args],
                            cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    check("server up", wait_for(lambda: req("GET", "/api/health")[0] == 200))
    return proc


def stop(proc):
    proc.terminate()
    try:
        proc.wait(10)
    except subprocess.TimeoutExpired:
        proc.kill()


def chats():
    st = req("POST", "/api/claude", {"enabled": True, "customModels": ["my-model"]})[1]
    check("ready", st["ready"] and st["authLabel"] == "Claude Team" and st["email"] == "mock@example.com", st)
    models = {m["id"]: m for m in req("GET", "/api/runtime")[1]["availableModels"] if m.get("provider") == "claude"}
    check("models from the CLI", list(models) == ["claude:sonnet", "claude:haiku", "claude:my-model"], list(models))
    check("efforts", models["claude:sonnet"]["efforts"] == ["low", "medium", "high"] and models["claude:haiku"]["efforts"] == [], models)
    quota = req("GET", "/api/runtime/quota")[1]
    group = next((g for g in quota["groups"] if g["name"] == "Claude account"), {"buckets": []})
    check("plan limits", quota["available"] and [b["remainingFraction"] for b in group["buckets"]] == [0.75, 0.5], quota)

    sid = new_chat()
    turn = ask(sid, "hello")
    check("text and tool", turn["content"] == "Hello \n\nfrom mock claude" and turn["toolCalls"][0]["status"] == "done", turn)
    check("thinking", turn.get("thinking") == "Thinking. ")
    check("usage", (lambda u: (u["inputTokens"], u["outputTokens"], u["totalTokens"]) == (6, 3, 15))(turn["usage"]), turn["usage"])
    check("window learned", session(sid)["contextUsage"]["size"] == 300000)
    ask(sid, "hello again")
    runs = [x for x in log() if x.get("args") and "--input-format" in x["args"] and "--no-session-persistence" not in x["args"]]
    check("one process for two turns", len(runs) == 1, len(runs))
    check("effort and thinking passed", "--effort=medium" in runs[0]["args"] and "--thinking=adaptive" in runs[0]["args"], runs[0])

    # approvals
    send(sid, "[perm]")
    p = card(sid)
    check("card", p.get("command") == "echo hi" and [o["optionId"] for o in p["options"]] == ["allow_once", "allow_session", "reject_once"], p)
    check("tool waits", session(sid)["turns"][-1]["toolCalls"][-1]["status"] == "waiting_permission")
    req("POST", f"/api/sessions/{sid}/permissions/{p['id']}", {"optionId": "reject_once"})
    turn = idle(sid)["turns"][-1]
    check("denied", turn["content"] == "was denied" and turn["toolCalls"][-1]["status"] == "denied", turn)
    send(sid, "[perm]")
    req("POST", f"/api/sessions/{sid}/permissions/{card(sid)['id']}", {"optionId": "allow_session"})
    check("allowed", idle(sid)["turns"][-1]["content"] == "ran it")
    rule = [x for x in log() if x.get("answer")][-1]["answer"]["updatedPermissions"][0]
    check("rule stays in the session", rule["destination"] == "session", rule)
    check("not asked again", ask(sid, "[perm]")["content"] == "ran by rule")

    # question and plan
    send(sid, "[ask]")
    e = card(sid, "pendingElicitations")
    check("question", [f["name"] for f in e.get("fields", [])] == ["q0", "q0_other"] and e["fields"][0]["options"][0]["label"] == "Red: warm", e)
    req("POST", f"/api/sessions/{sid}/elicitations/{e['id']}", {"action": "accept", "content": {"q0": "Blue"}})
    check("answered", idle(sid)["turns"][-1]["content"] == 'answer: {"Which color?":"Blue"}', session(sid)["turns"][-1])
    req("PATCH", f"/api/sessions/{sid}", {"mode": "plan"})
    send(sid, "[plan]")
    p = card(sid)
    check("plan card", p.get("toolName") == "Plan" and p.get("isUserInput") and len(p["options"]) == 3, p)
    req("POST", f"/api/sessions/{sid}/permissions/{p['id']}", {"optionId": "plan_accept_edits"})
    s = idle(sid)
    check("plan accepted", s["mode"] == "accept-edits" and "# The plan" in s["turns"][-1]["content"] and "plan allow acceptEdits" in s["turns"][-1]["content"], s["turns"][-1])

    # diff, tasks, subagent
    turn = ask(sid, "[edit]")
    check("diff", "@@ -7,1 +7,1 @@\n-x\n+y" in turn["toolCalls"][0].get("diff", "") and turn["toolCalls"][0]["title"] == "Edit a.txt", turn["toolCalls"])
    check("tasks", turn.get("plan") == [{"id": "1", "title": "First step", "status": "in_progress"}] and len(turn["toolCalls"]) == 1, turn.get("plan"))
    turn = ask(sid, "[sub]")
    sub = (turn["subagents"] or [{}])[0]
    check("subagent", sub.get("role") == "Look around" and sub["status"] == "done" and sub["summary"] == "found it" and sub["toolCallCount"] == 1, sub)
    check("subagent text stays out", "HIDDEN" not in turn["content"] and not turn["toolCalls"], turn)

    # steering and stopping
    send(sid, "slow")
    wait_for(lambda: session(sid)["turns"][-1]["content"])
    send(sid, "faster please", "steer")
    turn = idle(sid)["turns"][-1]
    check("steered", "steered: " in turn["content"] and "faster please" in turn["content"] and turn["steeredMessages"][0]["status"] == "delivered", turn)
    send(sid, "slow")
    wait_for(lambda: session(sid)["turns"][-1]["content"])
    req("POST", f"/api/sessions/{sid}/cancel", {})
    s = idle(sid)
    check("stopped", s["status"] == "idle" and s["turns"][-1]["status"] == "canceled", s["turns"][-1])
    send(sid, "[perm] x")
    ask(sid, "hello")
    runs = [x for x in log() if x.get("args") and "--input-format" in x["args"] and "--no-session-persistence" not in x["args"]]
    check("still the same process", len(runs) == 1, len(runs))

    # model change reaches the running process; a crash is reported and
    # the next turn resumes the conversation
    req("PATCH", f"/api/sessions/{sid}", {"model": "claude:haiku"})
    ask(sid, "hello")
    check("model change", [x for x in log() if x.get("prompt")][-1]["model"] == "haiku")
    turn = ask(sid, "[crash]")
    check("crash told", turn["status"] == "error" and "mock crashed on purpose" in turn["error"], turn)
    check("goes on", ask(sid, "hello")["status"] == "done")
    runs = [x for x in log() if x.get("args") and "--input-format" in x["args"] and "--no-session-persistence" not in x["args"]]
    check("resumed", any(a.startswith("--resume=mock-") for a in runs[-1]["args"]), runs[-1])
    turn = ask(sid, "[auth]")
    check("bad key", turn["status"] == "error" and "did not accept" in turn["error"], turn)

    # background work speaks up later
    late = new_chat()
    ask(late, "[later]")
    got = wait_for(lambda: (lambda t: t if t[-1]["content"] == "background finished" and t[-1]["status"] == "done" else None)(session(late)["turns"]))
    check("background turn", got and len(got) == 3, session(late)["turns"][-1])

    # compaction, fork, rewind
    req("POST", f"/api/sessions/{sid}/compact", {})
    s = idle(sid)
    check("compacted natively", s["turns"][-1]["compaction"]["strategy"] == "native_acp" and s["contextUsage"]["used"] == 1234, s["turns"][-1])
    conversation = s["cliConversationId"]
    folder = os.path.join(CLAUDE_CONFIG, "projects", "x")
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, conversation + ".jsonl"), "w") as f:
        f.write(json.dumps({"sessionId": conversation, "type": "user"}, separators=(",", ":")) + "\n")
    fork = req("POST", f"/api/sessions/{sid}/fork", {})[1]
    ask(fork["id"], "hello")
    runs = [x for x in log() if x.get("args") and "--input-format" in x["args"]]
    copy = next(a[9:] for a in runs[-1]["args"] if a.startswith("--resume="))
    check("fork has its own copy", copy != conversation and copy in open(os.path.join(folder, copy + ".jsonl")).read())
    first = session(sid)["turns"][1]["id"]
    part = req("POST", f"/api/sessions/{sid}/fork", {"upToTurnId": first})[1]
    check("partial fork", len(part["turns"]) == 2)
    check("partial fork recap", ask(part["id"], "hello")["content"].startswith("handoff-seen"))
    req("POST", f"/api/sessions/{sid}/rewind", {"upToTurnId": first})
    check("rewound", len(session(sid)["turns"]) == 2 and ask(sid, "hello")["content"].startswith("handoff-seen"), session(sid)["turns"][-1])

    # images reach Claude as images
    req("POST", f"/api/sessions/{sid}/prompt", {"prompt": "hello", "images": [{"name": "a.png", "mimeType": "image/png", "dataBase64": "iVBORw0KGgo="}]})
    idle(sid)
    check("image block", [x for x in log() if x.get("prompt")][-1]["blocks"] == 2, [x for x in log() if x.get("prompt")][-1])
    off = req("POST", "/api/claude", {"enabled": False})[1]
    check("off", not off["ready"] and not [m for m in req("GET", "/api/runtime")[1]["availableModels"] if m.get("provider") == "claude"])
    check("off is told", "turned off" in ask(sid, "hello").get("error", ""))


# --- installer ---

class Releases(http.server.BaseHTTPRequestHandler):
    body = b""
    checksum = ""
    cut = True
    ranges = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        cls = type(self)
        name = self.path.rsplit("/", 1)[-1]
        if name == "latest":
            data = b"9.9.9\n"
        elif name == "manifest.json":
            entry = {"checksum": cls.checksum, "size": len(cls.body)}
            data = json.dumps({"platforms": {p: entry for p in ("win32-x64", "win32-arm64", "linux-x64", "linux-arm64", "linux-x64-musl", "darwin-arm64", "darwin-x64")}}).encode()
        else:
            at = 0
            if self.headers.get("Range"):
                cls.ranges.append(self.headers["Range"])
                at = int(self.headers["Range"][6:].split("-")[0])
            self.send_response(206 if at else 200)
            if at:
                self.send_header("Content-Range", f"bytes {at}-{len(cls.body) - 1}/{len(cls.body)}")
            self.send_header("Content-Length", str(len(cls.body) - at))
            self.end_headers()
            rest = cls.body[at:]
            if cls.cut:
                # A connection that breaks halfway.
                cls.cut = False
                self.wfile.write(rest[:len(rest) // 2])
                self.wfile.flush()
                self.connection.close()
                return
            self.wfile.write(rest)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def installer(env):
    # Any small real program will do for the download. Run with "install"
    # it installs nothing, so the CLI is still missing afterwards.
    program = os.path.join(os.environ.get("SystemRoot", "C:/Windows"), "System32", "where.exe") if WINDOWS else shutil.which("true")
    Releases.body = open(program, "rb").read()
    Releases.checksum = hashlib.sha256(Releases.body).hexdigest()
    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Releases)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    home = os.path.join(TMP, "home")
    os.makedirs(home, exist_ok=True)
    env = dict(env, GRAVITON_CLAUDE_RELEASES_URL=f"http://127.0.0.1:{server.server_address[1]}", HOME=home, USERPROFILE=home,
               LOCALAPPDATA=home + "/l", APPDATA=home + "/r",
               PATH=os.pathsep.join(d for d in os.environ["PATH"].split(os.pathsep) if not any(os.path.exists(os.path.join(d, n)) for n in ("claude", "claude.exe", "claude.cmd"))))
    env.pop("PNPM_HOME", None)
    shutil.rmtree(TMP + "/data", ignore_errors=True)
    proc = start([], env)
    ended = lambda: (lambda i: i if i["phase"] in ("success", "error", "canceled") else None)(req("GET", "/api/claude")[1]["install"])
    try:
        found = req("GET", "/api/claude")[1]
        if found["installed"]:
            print("note: a system-wide Claude CLI is installed, installer checks skipped")
            return
        # Turning Claude on installs it.
        st = req("POST", "/api/claude", {"enabled": True})[1]
        check("starts by itself", st["install"]["phase"] == "downloading" or ended(), st["install"])
        got = wait_for(ended, 30) or {}
        check("resumed the download", len(Releases.ranges) == 1, Releases.ranges)
        check("ran the program", got.get("phase") == "error" and any(x in got.get("error", "") for x in ("not found afterwards", "installer failed")), got)
        check("download removed", not os.path.exists(TMP + "/data/claude-download"))
        Releases.checksum = "0" * 64
        req("POST", "/api/claude/install", {})
        got = wait_for(ended, 30) or {}
        check("checksum", "checksum" in got.get("error", ""), got)
        Releases.checksum = "none"
        req("POST", "/api/claude/install", {})
        got = wait_for(ended, 30) or {}
        check("no build for it", "offers no Claude 9.9.9" in got.get("error", ""), got)
        req("POST", "/api/claude/install", {})
        got = req("POST", "/api/claude/install/cancel", {})[1]["install"]
        check("canceled", got["phase"] in ("canceled", "error"), got)
    finally:
        stop(proc)
        server.shutdown()


def main():
    shutil.rmtree(TMP, ignore_errors=True)
    os.makedirs(TMP + "/ws")
    env = dict(os.environ, MOCK_CLAUDE_LOG=LOG)
    env.pop("GRAVITON_PASSWORD", None)
    proc = start(["--claude-bin", MOCK_CLAUDE], env)
    try:
        chats()
    finally:
        stop(proc)
    installer(env)
    shutil.rmtree(TMP, ignore_errors=True)
    print(f"\n{passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

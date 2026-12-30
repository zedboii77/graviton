#!/usr/bin/env python3
"""Custom provider against the REAL agy and a scripted OpenAI-style server.

Needs `agy` 1.5.16+ on PATH, no account and no network. Ports 3472 (ours)
and an ephemeral one for the fake provider.
"""
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import SERVER, tmp_base  # noqa: E402

PORT = 3472
KEY = "sk-test-0123456789"
FAILURES = []
SEEN = []      # chat requests: (headers, body)
REJECT = set()  # optional parameters the fake server refuses


def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + (f" {extra}" if extra and not cond else ""), flush=True)
    if not cond:
        FAILURES.append(name)


class Fake(http.server.BaseHTTPRequestHandler):
    """Answers by what the last user message asks for."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def answer(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.headers.get("Authorization") != f"Bearer {KEY}":
            return self.answer(401, {"error": {"message": "bad key"}})
        self.answer(200, {"data": [{"id": "small", "context_length": 32000}, {"id": "big", "context_length": 500000}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        SEEN.append((dict(self.headers), body))
        for name in REJECT:
            if name in body:
                return self.answer(400, {"error": {"message": f"Unsupported parameter: {name}"}})
        text = json.dumps(body["messages"])
        last = body["messages"][-1]
        asked = last["content"] if isinstance(last["content"], str) else json.dumps(last["content"])
        # Only the newest request: a stopped one stays in the same message.
        asked = asked.rsplit("USER_REQUEST>", 2)[-2] if last["role"] == "user" and "USER_REQUEST>" in asked else asked
        if not body.get("tools"):
            return self.stream([{"content": "A title"}])
        if last["role"] == "tool":
            return self.stream([{"content": "TOOL SAYS " + asked[-60:]}])
        if "toobig" in asked and "Treat it as your compacted context" not in text:
            return self.answer(400, {"error": {"message": "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens."}})
        if "usetool" in asked:
            path = os.path.join(self.server.ws, "hello.txt")
            # A null for an argument left out, as many models send.
            args = json.dumps({"Path": path, "StartLine": None})
            return self.stream([{"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "read_file", "arguments": args[:9]}}]},
                                {"tool_calls": [{"index": 0, "function": {"arguments": args[9:]}}]}], "tool_calls")
        if "writeit" in asked or "refuseit" in asked:
            # Files in the workspace need no approval; commands do.
            args = {"CommandLine": f"echo written > {'yes' if 'writeit' in asked else 'no'}.txt", "WaitMsBeforeAsync": 8000, "toolSummary": "Write"}
            return self.stream([{"tool_calls": [{"index": 0, "id": "w1", "function": {"name": "run_command", "arguments": json.dumps(args)}}]}], "tool_calls")
        if "askme" in asked:
            args = {"questions": [{"question": "Tea or coffee?", "options": ["Coffee", "Tea"], "is_multi_select": False}]}
            return self.stream([{"tool_calls": [{"index": 0, "id": "q1", "function": {"name": "ask_question", "arguments": json.dumps(args)}}]}], "tool_calls")
        if "forever" in asked:
            return self.stream([{"content": "tick "}] * 400, delay=0.05)
        self.stream([{"content": "<think>pon"}, {"content": "der</think>"}, {"content": f"model={body['model']} héé"}])

    def stream(self, deltas, finish="stop", delay=0):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            for delta in deltas:
                self.wfile.write(b"data: " + json.dumps({"choices": [{"index": 0, "delta": delta}]}, ensure_ascii=False).encode() + b"\n\n")
                self.wfile.flush()
                time.sleep(delay)
            self.wfile.write(b"data: " + json.dumps({"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]}).encode() + b"\n\n")
            self.wfile.write(b'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":50,"total_tokens":1050}}\n\ndata: [DONE]\n\n')
        except OSError:
            self.server.gone += 1


def req(method, path, body=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=data, method=method, headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r, timeout=40) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def start(tmp):
    log = open(os.path.join(tmp, "server.log"), "ab")
    proc = subprocess.Popen([SERVER, "--port", str(PORT), "--dir", os.path.join(tmp, "ws"), "--data-dir", os.path.join(tmp, "data")],
                            stdout=log, stderr=log, cwd=ROOT)
    for _ in range(80):
        try:
            req("GET", "/api/health")
            return proc
        except OSError:
            time.sleep(0.1)
    raise SystemExit("server did not start")


def new_chat(tmp, model):
    return req("POST", "/api/sessions", {"cwd": os.path.join(tmp, "ws"), "model": model})[1]["id"]


def wait_idle(sid, seconds=30):
    end = time.time() + seconds
    while True:
        time.sleep(0.2)
        chat = req("GET", f"/api/sessions/{sid}")[1]
        for perm in chat.get("pendingPermissions") or []:
            req("POST", f"/api/sessions/{sid}/permissions/{perm['id']}", {"decision": "allow_once"})
        if chat["status"] in ("idle", "error") or time.time() > end:
            return chat


def waiting(sid, what, seconds=15):
    """The first open permission or question of a chat."""
    end = time.time() + seconds
    while time.time() < end:
        time.sleep(0.2)
        found = req("GET", f"/api/sessions/{sid}")[1].get(what)
        if found:
            return found[0]
    return None


def ask(sid, text, seconds=30):
    status, _ = req("POST", f"/api/sessions/{sid}/prompt", {"prompt": text})
    assert status == 200, status
    return wait_idle(sid, seconds)


def main():
    if not shutil.which("agy"):
        print("SKIP agy is not installed")
        return 0
    fake = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
    fake.gone = 0
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{fake.server_port}/v1"
    tmp = tempfile.mkdtemp(dir=tmp_base("provider"))
    os.makedirs(os.path.join(tmp, "ws"))
    fake.ws = os.path.join(tmp, "ws").replace("\\", "/")
    with open(os.path.join(tmp, "ws", "hello.txt"), "w") as f:
        f.write("MANGO\n")
    proc = start(tmp)
    try:
        # --- settings ---
        check("wrong key is reported", req("POST", "/api/runtime/openai/models", {"baseUrl": base, "apiKey": "x"}) == (400, {"error": f"Provider returned HTTP 401 from {base}/models: " + '{"error": {"message": "bad key"}}'}))
        status, got = req("POST", "/api/runtime/openai/models", {"baseUrl": base + "/", "apiKey": KEY, "detailed": True})
        check("models are listed with their windows", status == 200 and got["models"] == ["big", "small"] and got["catalog"][1]["contextWindow"] == 32000, str(got))
        status, got = req("POST", "/api/runtime/openai", {"baseUrl": base, "apiKey": KEY, "name": "Fake", "modelCatalog": got["catalog"] and [dict(m, visible=True) for m in got["catalog"]],
                                                        "model": "small", "maxTokens": 777, "sendReasoningEffort": True, "extraHeaders": {"X-Org": "o1", "Authorization": "no"},
                                                        "systemPrompt": {"mode": "append", "text": "SUFFIX-1", "replacements": [{"find": "Antigravity", "replace": "Fakey"}]}})
        check("settings are saved without echoing the key", status == 200 and got["openaiProvider"]["hasApiKey"] and KEY not in json.dumps(got))
        ids = [m["id"] for m in got["runtime"]["availableModels"]]
        check("models join the account's own", "openai:small" in ids and any(not i.startswith("openai:") for i in ids), str(ids))
        check("bad settings change nothing", req("POST", "/api/runtime/openai", {"name": "New", "baseUrl": "ftp://x"})[0] == 400 and req("GET", "/api/runtime/openai")[1]["name"] == "Fake")

        # --- chatting ---
        REJECT.update({"stream_options", "reasoning_effort"})
        a = new_chat(tmp, "openai:small")
        chat = ask(a, "hello")
        turn = chat["turns"][-1]
        check("answer streams into the chat", turn["content"].strip() == "model=small héé" and turn["status"] == "done", str(turn)[:600])
        check("reasoning is kept apart", (turn.get("thinking") or "").strip() == "ponder", str(turn.get("thinking")))
        check("context use has the model's window", chat["contextUsage"]["size"] == 32000 and chat["contextUsage"]["used"] == 1050, str(chat.get("contextUsage")))
        main_calls = [(h, b) for h, b in SEEN if b.get("tools")]
        headers, body = main_calls[-1]
        check("refused options are dropped and remembered", len(main_calls) == 3 and "stream_options" not in body and "reasoning_effort" not in body, str(len(main_calls)))
        check("headers and limit are sent", headers.get("X-Org") == "o1" and headers.get("Authorization") == f"Bearer {KEY}" and body["max_tokens"] == 777)
        system = body["messages"][0]["content"]
        check("system prompt rules apply", system.endswith("SUFFIX-1") and "Antigravity" not in system)
        check("agy's model notice names the real model", "to small via Fake" in json.dumps(body["messages"]), json.dumps(body["messages"][1:])[:600])
        count = len(SEEN)
        chat = ask(a, "usetool")
        turn = chat["turns"][-1]
        check("tool calls round-trip", "MANGO" in turn["content"] and [t["status"] for t in turn["toolCalls"]] == ["done"], str(turn)[:900])
        check("no more refused requests", not any("stream_options" in b for _, b in SEEN[count:]))
        roles = [m["role"] for m in SEEN[-1][1]["messages"]]
        check("history is well formed", roles[0] == "system" and roles[-2:] == ["assistant", "tool"] and not any(x == y == "user" for x, y in zip(roles, roles[1:])), str(roles))

        # --- agy waits for us (its request ids are text, not numbers) ---
        c = new_chat(tmp, "openai:small")
        for text, decision, name in (("writeit", "allow_once", "yes.txt"), ("refuseit", "reject", "no.txt")):
            req("POST", f"/api/sessions/{c}/prompt", {"prompt": text})
            perm = waiting(c, "pendingPermissions")
            if perm:
                pick = next(o for o in perm["options"] if o["kind"].startswith("allow" if decision == "allow_once" else "reject"))
                req("POST", f"/api/sessions/{c}/permissions/{perm['id']}", {"optionId": pick["optionId"]})
            chat = wait_idle(c, 15)
            made = os.path.exists(os.path.join(tmp, "ws", name))
            check(f"permission: {decision}", bool(perm) and chat["status"] == "idle" and made == (decision == "allow_once"), f"{perm} {chat['status']} {made} {chat['turns'][-1]['content'][:200]}")
        req("POST", f"/api/sessions/{c}/prompt", {"prompt": "askme"})
        card = waiting(c, "pendingElicitations")
        options = card["fields"][0].get("options") if card else None
        check("a question arrives with its choices", options == [{"value": "1", "label": "Coffee"}, {"value": "2", "label": "Tea"}], str(card))
        if card:
            req("POST", f"/api/sessions/{c}/elicitations/{card['id']}", {"action": "accept", "content": {"q1": "2"}})
        chat = wait_idle(c, 15)
        check("the answer reaches the agent", chat["status"] == "idle" and "Tea" in chat["turns"][-1]["content"], chat["turns"][-1]["content"][:300])

        req("PATCH", f"/api/sessions/{a}", {"model": "openai:big"})
        chat = ask(a, "again")
        check("model switch keeps the conversation", "model=big" in chat["turns"][-1]["content"] and "usetool" in json.dumps(SEEN[-1][1]["messages"]) and chat["contextUsage"]["size"] == 500000, chat["turns"][-1]["content"])

        # --- two at once, one stopped ---
        b = new_chat(tmp, "openai:small")
        req("POST", f"/api/sessions/{b}/prompt", {"prompt": "forever"})
        end = time.time() + 15
        while time.time() < end and "tick" not in req("GET", f"/api/sessions/{b}")[1]["turns"][-1]["content"]:
            time.sleep(0.2)
        chat = ask(a, "meanwhile")
        check("chats run side by side", "model=big" in chat["turns"][-1]["content"] and req("GET", f"/api/sessions/{b}")[1]["status"] == "running")
        req("POST", f"/api/sessions/{b}/cancel", {})
        chat = wait_idle(b, 10)
        end = time.time() + 5
        while time.time() < end and not fake.gone:
            time.sleep(0.1)
        check("stopping a chat stops the provider", chat["turns"][-1]["status"] == "canceled" and fake.gone == 1, f"{chat['turns'][-1]['status']} {fake.gone}")

        # --- the bridge is closed to others ---
        url = f"/bridge/s/{a}/v1beta/models/x:generateContent"
        check("bridge needs its token", req("POST", url, {})[0] == 401 and req("POST", url, {}, {"x-goog-api-key": KEY})[0] == 401)

        # --- overflow ---
        chat = ask(a, "toobig", 45)
        done = [t["compaction"].get("strategy") for t in chat["turns"] if t.get("compaction")]
        turn = next(t for t in reversed(chat["turns"]) if t["role"] == "assistant")
        check("too long a chat is compacted and the prompt retried", done == ["bridge_trimmed_compact"] and turn["status"] == "done" and "model=big" in turn["content"] and "executor error" not in turn["content"],
              str([(t["role"], t["status"], t["content"][:80], t.get("error")) for t in chat["turns"][-4:]]) + str(done))

        # --- restart ---
        proc.kill()
        proc.wait()
        time.sleep(0.5)
        proc = start(tmp)
        saved = req("GET", "/api/runtime/openai")[1]
        check("settings survive a restart", saved["hasApiKey"] and saved["maxTokens"] == 777 and saved["extraHeaders"] == {"X-Org": "o1"} and saved["systemPrompt"]["text"] == "SUFFIX-1", str(saved)[:400])
        chat = ask(b, "hello")
        check("conversation resumes after a restart", "model=small" in chat["turns"][-1]["content"] and "forever" in json.dumps(SEEN[-1][1]["messages"]), chat["turns"][-1]["content"])
        with open(os.path.join(tmp, "data", "openai-provider.json"), encoding="utf8") as f:
            check("the key is only in the credentials file", KEY not in f.read())
        check("no request files are left behind", os.listdir(os.path.join(tmp, "data", "web-tmp")) == [])

        # --- the only provider ---
        status, got = req("POST", "/api/runtime/openai", {"activate": True})
        ids = [m["id"] for m in got["runtime"]["availableModels"] if m.get("provider") != "claude"]
        check("without an account only its models remain", got["runtime"]["authMethod"] == "openai-compatible" and ids == ["big", "small"] and not got["runtime"].get("authConfigIssue"), str(ids))
        chat = ask(new_chat(tmp, "small"), "hello")
        check("chats work without an account", "model=small" in chat["turns"][-1]["content"], str(chat["turns"][-1])[:300])
        status, got = req("POST", "/api/runtime/openai", {"baseUrl": "http://localhost.invalid:1/v1"})
        check("another server does not get the key", not got["openaiProvider"]["hasApiKey"] and not got["openaiProvider"].get("extraHeaders"))
    finally:
        proc.kill()
        proc.wait()
        fake.shutdown()
        time.sleep(0.5)
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{len(FAILURES)} failure(s)")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Builtin-MCP smoke: ACP session/new mcpServers + HTTP MCP tools.

Starts ./graviton-blood on port 3468 with mock agy (advertises
mcpCapabilities.http) + mock claude and a password, in a temp
workspace. Verifies the mcpServers specs handed to agy, bearer auth,
initialize/tools/list, rg_search/rg_files, ssh list/test/exec errors,
blocking secret run/request cards answered via the WebUI API,
subagent spawn/wait/inspect/board/message/kill, the worker recursion
guard, Claude tools, and gzip static serving.
Run after `blood build -o ./graviton-blood`.
"""
import gzip
import json
import os
import sys
import shutil
import stat
import subprocess
import threading
import time
import urllib.request
import urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import MOCK_AGY, MOCK_CLAUDE, SERVER, WINDOWS, private_file, tmp_base, agent_ready  # noqa: E402
TMP = tmp_base("integration2-mcp-smoke")
PORT = 3468
BASE = f"http://127.0.0.1:{PORT}"
PW = "smoke-password"
TOKEN = "mcp-SMOKESECRET-4242"

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS {name}")
    else:
        failed += 1
        print(f"FAIL {name} {extra}")


def raw(method, path, body=None, headers=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    if data:
        r.add_header("Content-Type", "application/json")
    for key, value in (headers or {}).items():
        r.add_header(key, value)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, resp.headers, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()


def req(method, path, body=None, auth=True):
    headers = {"x-graviton-password": PW} if auth else {}
    code, _, data = raw(method, path, body, headers)
    try:
        return code, json.loads(data) if data else {}
    except Exception:
        return code, {}


def wait_for(fn, timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(0.25)
    return None


def main():
    shutil.rmtree(TMP, ignore_errors=True)
    ws = os.path.join(TMP, "ws")
    os.makedirs(ws + "/sub")
    with open(ws + "/hello.txt", "w") as f:
        f.write("alpha line\nneedle-mcp-123 here\nomega\n")
    with open(ws + "/sub/other.md", "w") as f:
        f.write("nothing to see\n")
    agy_log = os.path.join(TMP, "agy.log")
    claude_log = os.path.join(TMP, "claude.log")
    env = dict(os.environ)
    env.update({
        "HOME": TMP + "/home",
        "GRAVITON_PASSWORD": PW,
        "MOCK_AGY_LOG": agy_log,
        "MOCK_CLAUDE_LOG": claude_log,
        "TMPDIR": tmp_base("integration2"),
    })
    os.makedirs(TMP + "/home", exist_ok=True)
    proc = subprocess.Popen(
        [SERVER, "--port", str(PORT),
         "--dir", ws, "--data-dir", TMP + "/data",
         "--claude-bin", MOCK_CLAUDE,
         "--agy-bin", MOCK_AGY],
        cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        check("server up", bool(wait_for(lambda: req("GET", "/api/health", auth=False)[0] == 200)))
        code, _, body = raw("GET", "/", headers={"Accept-Encoding": "gzip"})
        check("index gzip", code == 200 and gzip.decompress(body).find(b"<") >= 0)
        agent_ready(lambda path: req("GET", path)[1])
        req("PUT", "/api/runtime/subagents", {"enabled": True, "defaultModel": "mock-model", "defaultWorkspace": "inherit"})
        code, sess = req("POST", "/api/sessions", {"title": "mcp parent"})
        sid = sess["id"]
        req("POST", f"/api/sessions/{sid}/prompt", {"prompt": "hello mcp"})
        done = wait_for(lambda: (lambda s: s if s.get("status") in ("idle", "error") else None)(
            req("GET", f"/api/sessions/{sid}")[1]))
        check("parent turn done", bool(done) and done["status"] == "idle", str(done)[:300])

        # --- specs handed to agy ---
        specs = []
        for line in open(agy_log):
            entry = json.loads(line)
            if entry.get("method") == "session/new":
                specs = entry["params"].get("mcpServers", [])
                if specs:  # the first one is the empty discovery probe
                    break
        names = [s["name"] for s in specs]
        check("session/new mcpServers 4 builtin", names == [
            "graviton-search", "graviton-ssh", "graviton-secrets", "graviton-subagents"], str(specs)[:400])
        check("specs http + loopback + scope", all(
            s["type"] == "http" and s["url"].startswith(f"http://127.0.0.1:{PORT}/mcp/")
            and s["url"].endswith(f"/s-{sid}") for s in specs), str(specs)[:300])
        bearer = specs[0]["headers"][0]["value"] if specs else ""
        check("spec bearer token", bearer.startswith("Bearer ") and len(bearer) > 40)
        token = bearer[7:]
        urls = {s["name"]: s["url"][len(BASE):] for s in specs}

        def mcp(server, method, params=None, rpc_id=1, auth_token=token, timeout=30):
            headers = {}
            if auth_token is not None:
                headers["Authorization"] = f"Bearer {auth_token}"
            code, _, data = raw("POST", urls[server],
                                {"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params or {}},
                                headers, timeout=timeout)
            try:
                return code, json.loads(data) if data else {}
            except Exception:
                return code, {}

        def tool(server, name, args=None, timeout=30):
            code, doc = mcp(server, "tools/call", {"name": name, "arguments": args or {}}, timeout=timeout)
            result = doc.get("result", {})
            text = ""
            if result.get("content"):
                text = result["content"][0].get("text", "")
            return code, text, result.get("isError", False)

        # --- auth + protocol ---
        check("mcp no token 401", mcp("graviton-search", "ping", auth_token=None)[0] == 401)
        check("mcp wrong token 401", mcp("graviton-search", "ping", auth_token="wrong")[0] == 401)
        code, doc = mcp("graviton-search", "initialize", {"protocolVersion": "2025-06-18"})
        check("mcp initialize", code == 200 and doc["result"]["protocolVersion"] == "2025-06-18"
              and doc["result"]["serverInfo"]["name"] == "graviton-search", str(doc)[:200])
        code, _, _ = raw("POST", urls["graviton-search"],
                         {"jsonrpc": "2.0", "method": "notifications/initialized"},
                         {"Authorization": f"Bearer {token}"})
        check("mcp notification 202", code == 202)
        expected = {"graviton-search": 2, "graviton-ssh": 5,
                    "graviton-secrets": 3, "graviton-subagents": 6}
        for server, count in expected.items():
            code, doc = mcp(server, "tools/list")
            tools = doc.get("result", {}).get("tools", [])
            check(f"tools/list {server}", code == 200 and len(tools) == count
                  and all(t.get("inputSchema") for t in tools), str(tools)[:200])
        code, doc = mcp("graviton-search", "bogus/method")
        check("mcp unknown method -32601", doc.get("error", {}).get("code") == -32601)

        # --- search tools ---
        code, text, err = tool("graviton-search", "rg_search", {"pattern": "needle-mcp-123"})
        check("rg_search hit", not err and "hello.txt:2:" in text and "needle-mcp-123" in text, text[:200])
        code, text, err = tool("graviton-search", "rg_search", {"pattern": "absent-xyz-999"})
        check("rg_search no matches", not err and "no matches" in text, text[:200])
        code, text, err = tool("graviton-search", "rg_files", {"query": "hello"})
        check("rg_files hit", not err and "hello.txt" in text, text[:200])
        code, text, err = tool("graviton-search", "rg_search",
                               {"pattern": "x", "path": "../.."})
        check("rg_search escape rejected", err, text[:200])

        # --- ssh tools ---
        code, text, err = tool("graviton-ssh", "ssh_list_hosts")
        check("ssh_list_hosts empty", not err and json.loads(text) == [], text[:200])
        code, host = req("POST", "/api/ssh-hosts",
                         {"name": "box", "host": "127.0.0.1", "port": 9,
                          "username": "deploy", "authType": "agent"})
        check("ssh host created", code == 200, str(host)[:200])
        code, text, err = tool("graviton-ssh", "ssh_list_hosts")
        check("ssh_list_hosts lists box", not err and "box" in text and "password" not in text.lower().replace("haspassword", ""), text[:300])
        code, text, err = tool("graviton-ssh", "ssh_test", {"host": "box"})
        check("ssh_test honest failure", not err and json.loads(text)["ok"] is False, text[:300])
        code, text, err = tool("graviton-ssh", "ssh_exec", {"host": "ghost", "command": "id"})
        check("ssh_exec unknown host error", err and "not found" in text, text[:200])
        code, text, err = tool("graviton-ssh", "ssh_upload",
                               {"host": "box", "localPath": "../escape.txt", "remotePath": "/tmp/x"})
        check("ssh_upload escape rejected", err, text[:200])

        # --- secret tools (blocking card, answered via API) ---
        def answer_pending(value_payload, session_filter=None):
            def find():
                code, pending = req("GET", "/api/secrets/pending")
                return pending[0] if pending else None
            card = wait_for(find)
            if not card:
                return None
            return req("POST", f"/api/secrets/{card['id']}/answer", value_payload)

        outcome = {}

        def secret_run():
            outcome["run"] = tool("graviton-secrets", "graviton_secret_run", {
                "program": "sh", "args": ["-c", "echo token is $MY_TOKEN"],
                "reason": "mcp smoke", "inputs": [{"env": "MY_TOKEN", "label": "Token"}]},
                timeout=60)

        thread = threading.Thread(target=secret_run)
        thread.start()
        ans = answer_pending({"values": {"MY_TOKEN": TOKEN}})
        check("secret run card answered", bool(ans) and ans[0] == 200, str(ans))
        thread.join(60)
        code, text, err = outcome.get("run", (0, "", True))
        check("secret run result redacted", not err and "[secret:MY_TOKEN]" in text
              and TOKEN not in text, text[:300])

        outcome2 = {}

        def secret_request():
            outcome2["req"] = tool("graviton-secrets", "graviton_secret_request", {
                "label": "API key", "reason": "mcp smoke"}, timeout=60)

        thread = threading.Thread(target=secret_request)
        thread.start()
        ans = answer_pending({"value": TOKEN})
        check("secret request card answered", bool(ans) and ans[0] == 200, str(ans))
        thread.join(60)
        code, text, err = outcome2.get("req", (0, "", True))
        doc = json.loads(text) if text.startswith("{") else {}
        sfile = doc.get("file", "")
        check("secret request file only", not err and sfile and TOKEN not in text, text[:300])
        check("secret file 0600", bool(sfile)
              and private_file(sfile)
              and open(sfile).read() == TOKEN)
        code, text, err = tool("graviton-secrets", "graviton_secret_forget", {})
        check("secret forget", not err and "forgotten" in text, text[:200])

        # --- subagent tools ---
        code, text, err = tool("graviton-subagents", "subagent_spawn", {
            "workers": [{"name": "alpha", "brief": "say hello from alpha"},
                        {"name": "beta", "brief": "say hello from beta"}]})
        check("subagent_spawn", not err and "alpha" in text and "beta" in text, text[:300])
        code, text, err = tool("graviton-subagents", "subagent_wait",
                               {"names": ["alpha", "beta"], "timeoutMs": 60000}, timeout=90)
        doc = json.loads(text) if text.startswith("{") else {}
        check("subagent_wait done", not err and doc.get("stillRunning") == []
              and len(doc.get("results", [])) == 2 and all(r["status"] == "waiting" and r["response"] for r in doc["results"]), text[:400])
        code, text, err = tool("graviton-subagents", "subagent_inspect", {"name": "alpha"})
        check("subagent_inspect", not err and "alpha" in text and "responseTail" in text, text[:300])
        code, text, err = tool("graviton-subagents", "subagent_board",
                               {"action": "post", "message": "decision: ship it"})
        check("subagent_board post", not err and "ship it" in text, text[:300])
        code, text, err = tool("graviton-subagents", "subagent_message",
                               {"name": "alpha", "message": "follow up please", "timeoutMs": 60000},
                               timeout=90)
        doc = json.loads(text) if text.startswith("{") else {}
        check("subagent_message waits", not err and doc.get("name") == "alpha" and doc.get("turnCount") == 2 and doc.get("timedOut") is False, text[:300])

        # Worker recursion guard: worker session scope gets no secrets.
        code, snap = req("GET", f"/api/sessions/{sid}/swarm")
        workers = snap.get("workers", [])
        # Worker chats are hidden; they come right after their parent.
        listed = [x["id"] for x in req("GET", "/api/sessions")[1]]
        child = str(int(max(listed, key=int)) + 1)
        check("worker chats are not listed", len(workers) == 2 and child not in listed, str(listed))
        check("swarm snapshot child", bool(child), str(snap)[:300])
        code, _, data = raw("POST", f"/mcp/graviton-secrets/s-{child}",
                            {"jsonrpc": "2.0", "id": 9, "method": "tools/call",
                             "params": {"name": "graviton_secret_forget", "arguments": {}}},
                            {"Authorization": f"Bearer {token}"})
        doc = json.loads(data) if data else {}
        text = doc.get("result", {}).get("content", [{}])[0].get("text", "")
        check("worker secrets guard", doc.get("result", {}).get("isError") is True
              and "not available" in text, text[:200])
        # Worker session/new specs: search+ssh only.
        worker_specs = []
        for line in open(agy_log):
            entry = json.loads(line)
            if entry.get("method") == "session/new":
                worker_specs = entry["params"].get("mcpServers", [])
        # last session/new may be a worker or follow-up; collect all counts
        counts = []
        for line in open(agy_log):
            entry = json.loads(line)
            if entry.get("method") == "session/new":
                counts.append(len(entry["params"].get("mcpServers", [])))
        check("worker specs 2, parent specs 4", 2 in counts and 4 in counts, str(counts))

        code, text, err = tool("graviton-subagents", "subagent_kill", {"name": "all"})
        check("subagent_kill all", not err and "killed" in text, text[:200])

        # --- Claude gets the tools, over stdin ---
        req("POST", "/api/claude", {"enabled": True})
        code, sess = req("POST", "/api/sessions",
                         {"title": "claude mcp", "model": "claude:sonnet", "provider": "claude"})
        csid = sess["id"]
        req("POST", f"/api/sessions/{csid}/prompt", {"prompt": "say hello"})
        done = wait_for(lambda: (lambda s: s if s.get("status") in ("idle", "error") else None)(
            req("GET", f"/api/sessions/{csid}")[1]))
        check("claude turn done", bool(done) and done["status"] == "idle", str(done)[:300])
        clog = open(claude_log).read() if os.path.exists(claude_log) else ""
        check("claude gets the servers", '"graviton-ssh":{"type":"http"' in clog and "Bearer" in clog, clog[:300])
        check("no token on a command line", all("Bearer" not in l for l in clog.splitlines() if l.startswith('{"args"')))
    finally:
        proc.terminate()
        try:
            out, _ = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, _ = proc.communicate()
        log = out.decode(errors="replace")
        check("no secret/token in server log", TOKEN not in log)
        check("clean shutdown", WINDOWS or proc.returncode in (0, -15), str(proc.returncode))
    print(f"\n{passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())

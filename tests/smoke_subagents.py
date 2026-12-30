#!/usr/bin/env python3
"""Swarm workers (/cswarm), agy's own /swarm and worktrees, against the mock agent."""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from platform_paths import MOCK_AGY, ROOT, SERVER, WINDOWS, tmp_base  # noqa: E402

PORT = 3474
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
TMP = tmp_base("subagents")
passed = failed = 0


def check(name, ok, detail=""):
    global passed, failed
    if ok:
        passed += 1
    else:
        failed += 1
        print(f"FAIL {name}: {str(detail)[:700]}")


def req(method, path, body=None, headers=None):
    data = None if body is None else json.dumps(body).encode()
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", data=data, method=method, headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r, timeout=30) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")
    except (urllib.error.URLError, ConnectionError):
        return 0, {}


def wait_for(fn, timeout=12):
    end = time.time() + timeout
    while time.time() < end:
        got = fn()
        if got:
            return got
        time.sleep(0.05)
    return None


def git(*args):
    return subprocess.run(["git", "-C", TMP + "/ws", *args], capture_output=True, text=True).stdout.strip()


def swarm(sid):
    return req("GET", f"/api/sessions/{sid}/swarm")[1]


def worker(sid, name, status=None):
    def look():
        found = [w for w in swarm(sid)["workers"] if w["name"] == name]
        return found[-1] if found and status in (None, found[-1]["status"]) else None
    return wait_for(look) or {}


def spawn(sid, name, brief, **more):
    return req("POST", f"/api/sessions/{sid}/swarm/workers", {"name": name, "brief": brief, **more})


def act(sid, name, what, **more):
    wid = worker(sid, name)["id"]
    return req("POST", f"/api/sessions/{sid}/swarm/workers/{wid}/{what}", more)


def workers(sid):
    check("models found", wait_for(lambda: req("GET", "/api/runtime")[1].get("modelsSource") == "account"))
    code, made = spawn(sid, "a", "hi")
    check("off by default", code == 400 and "disabled" in made["error"], made)
    code, st = req("PUT", "/api/runtime/subagents", {"enabled": True, "maxConcurrent": 3, "presets": [
        {"id": "coder", "label": "Coder", "model": "mock-model", "effort": "high", "systemPrompt": "Be brief."}]})
    check("default model picked", code == 200 and st["config"]["defaultModel"] and st["googleReady"], st)
    code, bad = req("PUT", "/api/runtime/subagents", {"enabled": True, "defaultModel": "nope"})
    check("unknown model refused", code == 400 and "'nope'" in bad["error"], bad)
    req("PUT", "/api/runtime/subagents", {"enabled": True, "defaultModel": "mock-model", "maxConcurrent": 3, "presets": [
        {"id": "coder", "label": "Coder", "model": "mock-model", "effort": "high", "systemPrompt": "Be brief."}]})
    check("bad name", spawn(sid, "Bad Name", "x")[0] == 400)
    check("bad preset", "Valid presets: coder" in spawn(sid, "a", "x", preset="zz")[1]["error"])

    code, made = spawn(sid, "alpha", "hello there", preset="coder")
    w = made.get("worker", {})
    check("spawned", code == 201 and w["source"] == "cswarm" and w["effort"] == "high" and w["presetId"] == "coder" and w["hasWorktree"], made)
    w = worker(sid, "alpha", "waiting")
    check("settled", w.get("summary") and w["canMessage"] and not w["canRespawn"] and w["usage"]["totalTokens"] > 0, w)
    link = os.path.join(w["worktreePath"], "node_modules", "dep.txt")
    check("packages linked", os.path.exists(link))
    with open(os.path.join(w["worktreePath"], "hello.txt"), "a") as f:
        f.write("more\n")
    git("-C", w["worktreePath"], "commit", "-qam", "work")
    detail = req("GET", f"/api/sessions/{sid}/swarm/workers/{w['id']}")[1]
    check("committed work is in the diff", detail["gitSummary"]["changedFiles"] == ["hello.txt"] and "+more" in detail["gitSummary"]["diff"], detail["gitSummary"])
    check("transcript", detail["turns"][0]["prompt"] == "hello there" and detail["turns"][0]["status"] == "done", detail["turns"])
    check("name taken", spawn(sid, "alpha", "x")[0] == 409)
    code, r = act(sid, "alpha", "message", message="again")
    check("follow-up", code == 200 and r["mode"] == "direct" and wait_for(lambda: worker(sid, "alpha", "waiting").get("turnCount") == 2), r)
    act(sid, "alpha", "kill", removeWorktree=True, deleteBranch=True)
    w2 = worker(sid, "alpha")
    check("killed", w2["status"] == "killed" and w2["canRespawn"] and not os.path.exists(w["worktreePath"]) and not git("branch", "--list", w["worktreeBranch"]), w2)
    check("the real packages stay", os.path.exists(TMP + "/ws/node_modules/dep.txt"))
    code, r = act(sid, "alpha", "respawn", workspace="inherit")
    check("respawned", code == 200 and r["worker"]["status"] == "running" and r["worker"]["presetId"] == "coder" and not r["worker"]["hasWorktree"], r)

    # approvals show up in the parent chat
    spawn(sid, "perm", "permission please", workspace="inherit")
    p = (wait_for(lambda: req("GET", f"/api/sessions/{sid}")[1]["pendingPermissions"]) or [{}])[0]
    check("approval in the parent", p.get("title", "").startswith("[perm · mock-model]") and p["sessionId"] == sid, p)
    check("worker waits for it", worker(sid, "perm", "waiting").get("currentStep") == "Waiting for permission approval…", worker(sid, "perm"))
    req("POST", f"/api/sessions/{sid}/permissions/{p['id']}", {"optionId": p["options"][0]["optionId"]})
    w = wait_for(lambda: (lambda x: x if x.get("status") == "waiting" and not x.get("currentStep") else None)(worker(sid, "perm")))
    check("goes on", bool(w), worker(sid, "perm"))
    check("parent is idle again", req("GET", f"/api/sessions/{sid}")[1]["status"] == "idle")

    # turbo approves by itself, for workers too, and what already waits
    spawn(sid, "perm2", "permission please", workspace="inherit")
    wait_for(lambda: [p for p in req("GET", f"/api/sessions/{sid}")[1]["pendingPermissions"] if not p.get("resolved")])
    req("PATCH", f"/api/sessions/{sid}", {"mode": "turbo"})
    settled = lambda name: wait_for(lambda: (lambda x: x if x.get("status") == "waiting" and not x.get("currentStep") else None)(worker(sid, name)))
    check("turbo answers what waits", settled("perm2"), worker(sid, "perm2"))
    spawn(sid, "perm3", "permission please", workspace="inherit")
    check("turbo never asks", settled("perm3") and not req("GET", f"/api/sessions/{sid}")[1]["pendingPermissions"])
    req("PATCH", f"/api/sessions/{sid}", {"mode": "default"})

    # steering, limits
    spawn(sid, "s1", "slow one", workspace="inherit")
    spawn(sid, "s2", "slow two", workspace="inherit")
    spawn(sid, "s3", "slow three", workspace="inherit")
    code, r = spawn(sid, "s4", "slow four", workspace="inherit")
    check("limit", code == 429 and "maxConcurrent (3)" in r["error"], r)
    check("busy worker", act(sid, "s1", "message", message="x")[0] == 409)
    code, r = act(sid, "s1", "message", message="new idea", steer=True)
    check("steered", code == 200 and r["mode"] == "steered", r)
    code, r = req("POST", f"/api/sessions/{sid}/swarm/kill-all", {})
    check("kill all", all(w["status"] == "killed" for w in r["snapshot"]["workers"]), [w["status"] for w in r["snapshot"]["workers"]])

    code, r = req("POST", f"/api/sessions/{sid}/swarm/board", {"title": "Launch", "message": "ship it", "targetWorker": "@s1"})
    check("board", r["snapshot"]["titles"] == {"cswarm": "Launch"} and r["snapshot"]["messages"][-1]["text"] == "@s1 ship it", r["snapshot"]["messages"][-1])


def tools(sid):
    log = [json.loads(x) for x in open(TMP + "/agy.log", encoding="utf8")]
    server = next(s for e in log if e.get("method") == "session/new" for s in e["params"].get("mcpServers", []) if s["name"] == "graviton-subagents")
    head = {h["name"]: h["value"] for h in server["headers"]}
    url = f"/mcp/graviton-subagents/s-{sid}"

    def call(tool, **args):
        r = req("POST", url, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}}, head)[1]["result"]
        text = r["content"][0]["text"]
        return r["isError"], json.loads(text) if text.startswith("{") else text

    bad, r = call("subagent_spawn", workers=[{"name": "x", "brief": "b", "model": "m"}])
    check("model choice refused", bad and "Presets + Default only" in r, r)
    bad, r = call("subagent_spawn", workers=[{"name": "shard", "brief": "do", "tasks": ["one", "two"], "workspace": "inherit"}], wait=True)
    check("shards", not bad and [x["name"] for x in r["results"]] == ["shard-1", "shard-2"] and not r["stillRunning"] and len(r["workers"]) == 2, r)
    call("subagent_spawn", workers=[{"name": "long", "brief": "slow", "workspace": "inherit"}])
    bad, r = call("subagent_wait", names=["long"], timeoutMs=5000)
    check("timeout tells progress", r["timedOut"] and r["stillRunning"] == ["long"] and r["runningDetails"][0]["currentStep"], r)
    bad, r = call("subagent_message", name="long", message="say hello", steer=True, interrupt=True)
    check("redirected", not bad and r["status"] == "waiting" and r["turnCount"] == 2 and r["steered"], r)
    call("subagent_message", name="long", message="slow again", wait=False)
    req("POST", f"/api/sessions/{sid}/cancel", {})
    w = worker(sid, "long", "canceled")
    check("stops with its parent", w.get("summary") == "Canceled with parent turn", w)
    bad, r = call("subagent_board", action="status")
    check("status", r["maxConcurrent"] == 3 and r["presets"][0]["usesDefaultWorkspace"] and any(w["name"] == "long" for w in r["workers"]), r)
    bad, r = call("subagent_kill", name="long")
    check("kill result", r["killed"][0]["status"] in ("done", "canceled"), r)


def native(sid):
    req("POST", f"/api/sessions/{sid}/prompt", {"prompt": "[subagent]"})
    s = wait_for(lambda: (lambda x: x if x["status"] == "idle" and x["turns"][-1]["content"] == "subagent done" else None)(req("GET", f"/api/sessions/{sid}")[1])) or {"turns": [{"subagents": []}]}
    subs = [x for x in s["turns"][-1]["subagents"]]
    check("agy's own subagent", subs and subs[0]["role"] == "Look around" and subs[0]["status"] == "done" and subs[0]["summary"] == "Found it", subs)
    check("listed as one", any(w["name"] == "Look around" and w["source"] == "swarm" for w in swarm(sid)["workers"]))

    base = os.path.join(req("GET", "/api/runtime")[1]["profilePath"], "brain")
    if not os.path.abspath(base).startswith(os.path.abspath(TMP)):
        check("profile is a test profile", False, base)
        return
    conv = s["cliConversationId"]
    d = os.path.join(base, conv, ".system_generated", "swarm")
    os.makedirs(d)
    put = lambda path, text: open(path, "w", encoding="utf8").write(text)
    put(d + "/swarm.json", json.dumps({"title": "Native"}))
    put(d + "/plan.json", json.dumps({"goal": {"title": "Goal"}, "tasks": {"coder-1": "Write"}}))
    put(d + "/members.json", json.dumps({"members": {"coder-1": {"conversation_id": "member-1", "applied_model": "m1", "wake_mode": "mentions", "channels": ["main"]}, "coordinator": {}}}))
    put(d + "/board.jsonl", json.dumps({"seq": 1, "agent": "coordinator", "text": "@coder go", "time": "2026-01-02 03:04:05", "kind": "brief"}) + "\n{broken\n")
    logs = os.path.join(base, "member-1", ".system_generated", "logs")
    os.makedirs(logs)
    put(logs + "/transcript.jsonl", "".join(json.dumps(x) + "\n" for x in [
        {"step_index": 0, "type": "USER_INPUT", "content": "<USER_REQUEST>do it</USER_REQUEST>", "created_at": "2026-01-02T03:04:05Z"},
        {"step_index": 1, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "All good", "input_tokens": 10, "output_tokens": 5, "tool_calls": [{"name": "read_file", "args": {"Path": "\"/a/b.ts\""}}]}]))
    snap = swarm(sid)
    mine = {w["name"]: w for w in snap["workers"] if w["source"] == "swarm"}
    w = mine.get("coder-1", {})
    check("native member", w.get("status") == "waiting" and w["currentStep"] == "Read b.ts" and w["task"] == "Write" and w["usage"]["totalTokens"] == 15 and w["model"] == "m1", w)
    check("native board", snap["titles"].get("swarm") == "Native" and snap["plan"]["goal"]["title"] == "Goal" and any(m["source"] == "swarm" and m["mentions"] == ["coder-1"] for m in snap["messages"]), snap["messages"])
    detail = req("GET", f"/api/sessions/{sid}/swarm/workers/coder-1?source=swarm")[1]
    check("native transcript", detail["turns"][0]["prompt"] == "do it" and detail["turns"][0]["response"] == "All good" and len(detail["recentSteps"]) == 2, detail)
    code, r = req("POST", f"/api/sessions/{sid}/swarm/workers/coder-1/message", {"source": "swarm", "message": "hurry"})
    wait_for(lambda: req("GET", f"/api/sessions/{sid}")[1]["status"] == "idle")
    asked = [t["content"] for t in req("GET", f"/api/sessions/{sid}")[1]["turns"] if t["role"] == "user"][-1]
    check("goes through the coordinator", r["routedVia"] == "coordinator" and asked == "[Swarm Board] On the swarm board, message @coder-1: hurry", asked)


def main():
    shutil.rmtree(TMP, ignore_errors=True)
    os.makedirs(TMP + "/ws/node_modules")
    os.makedirs(TMP + "/home")
    open(TMP + "/ws/node_modules/dep.txt", "w").close()
    open(TMP + "/ws/.gitignore", "w").write("node_modules/\n")
    open(TMP + "/ws/hello.txt", "w").write("hello\n")
    subprocess.run(["git", "init", "-q", TMP + "/ws"], check=True)
    git("config", "user.email", "t@example.com")
    git("config", "user.name", "t")
    git("add", "-A")
    git("commit", "-qm", "one")
    env = dict(os.environ, MOCK_AGY_LOG=TMP + "/agy.log", MOCK_AGY_APPEND="1", HOME=TMP + "/home", USERPROFILE=TMP + "/home", GEMINI_HOME=TMP + "/home/.gemini")
    env.pop("GRAVITON_PASSWORD", None)
    proc = subprocess.Popen([SERVER, "--port", str(PORT), "--dir", TMP + "/ws", "--data-dir", TMP + "/data", "--agy-bin", MOCK_AGY],
                            cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        check("server up", wait_for(lambda: req("GET", "/api/health")[0] == 200))
        sid = req("POST", "/api/sessions", {"title": "lead"})[1]["id"]
        workers(sid)
        req("POST", f"/api/sessions/{sid}/prompt", {"prompt": "hello"})
        wait_for(lambda: req("GET", f"/api/sessions/{sid}")[1]["status"] == "idle")
        guide = open(TMP + "/agy.log", encoding="utf8").read()
        check("coordinator is told", "graviton_custom_swarm" in guide and 'You are custom subagent worker \\"alpha\\"' in guide)
        tools(sid)
        native(sid)
        conv = req("GET", f"/api/sessions/{sid}")[1]["cliConversationId"]
        fork = req("POST", f"/api/sessions/{sid}/fork", {})[1]["id"]
        wait_for(lambda: conv + '-copy"' in open(TMP + "/agy.log", encoding="utf8").read())
        r = req("POST", f"/api/sessions/{fork}/prompt", {"prompt": "hello fork"})
        check("fork takes a message", r[0] == 200 and r[1]["turns"][-2]["content"] == "hello fork", r)
        s = wait_for(lambda: (lambda x: x if x["status"] == "idle" and x["turns"][-1]["content"] else None)(req("GET", f"/api/sessions/{fork}")[1])) or {}
        check("fork keeps the conversation", s.get("cliConversationId") == conv + "-copy" and "handoff-seen" not in s["turns"][-1]["content"], s.get("turns", [0])[-1])
        req("DELETE", f"/api/sessions/{fork}")
        tree = spawn(sid, "last", "hi")[1]["worker"]["worktreePath"]
        worker(sid, "last", "waiting")
        req("DELETE", f"/api/sessions/{sid}")
        check("gone with its chat", not os.path.exists(tree) and req("GET", "/api/sessions")[1] == [], req("GET", "/api/sessions")[1])
        check("packages still there", os.path.exists(TMP + "/ws/node_modules/dep.txt"))
    finally:
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
    if not failed:
        shutil.rmtree(TMP, ignore_errors=True)
    print(f"\n{passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

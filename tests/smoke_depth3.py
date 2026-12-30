#!/usr/bin/env python3
"""Wave-3 depth smoke: worktree isolation, board.jsonl ingestion,
compaction tiers (bridge/handoff), overflow recovery + retry, pre-turn
guard, provider-switch handoff, extensions install/toggle, cli-tools,
stdio MCP shim (direct + session/new specs for pre-1.6 agy).

Main instance port 3469; second instance (compact-fail + stdio-only
MCP) port 3470. Mock agents only.
"""
import json
import http.client
import os
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import MOCK_AGY, MOCK_CLAUDE, SERVER, WINDOWS, private_file, tmp_base  # noqa: E402
fails = []


def check(name, cond, extra=""):
    print(("ok  " if cond else "FAIL"), name, extra if not cond else "")
    if not cond:
        fails.append(name)


def req(port, method, path, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    payload = json.dumps(body) if body is not None else None
    conn.request(method, path, payload, {"Content-Type": "application/json"})
    resp = conn.getresponse()
    data = resp.read()
    conn.close()
    try:
        return resp.status, json.loads(data or b"null")
    except Exception:
        return resp.status, data


def wait_session(port, sid, pred, timeout=20):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        _, last = req(port, "GET", f"/api/sessions/{sid}")
        if isinstance(last, dict) and pred(last):
            return last
        time.sleep(0.2)
    return last


def assistant_text(session):
    return "\n".join(t.get("content", "") for t in session.get("turns", [])
                     if t.get("role") == "assistant")


def done_with(text):
    return lambda s: s.get("status") in ("idle", "error") and text in assistant_text(s)


def start(port, ws, data, extra_env=None, claude=False):
    env = dict(os.environ)
    env["TMPDIR"] = tmp_base("depth3")
    env.update(extra_env or {})
    args = [SERVER, "--port", str(port),
            "--dir", ws, "--data-dir", data,
            "--agy-bin", MOCK_AGY,
            "--web-dir", os.path.join(ROOT, "web-dist")]
    if claude:
        args += ["--claude-bin", MOCK_CLAUDE]
    proc = subprocess.Popen(args, cwd=ROOT, env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(100):
        try:
            s, _ = req(port, "GET", "/api/health")
            if s == 200:
                return proc
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(f"server on {port} did not start")


def git(ws, *args):
    return subprocess.run(["git", "-C", ws, "-c", "user.email=t@t", "-c",
                           "user.name=t", *args], capture_output=True, text=True)


def main():
    tmp = tempfile.mkdtemp(prefix="gb-depth3-",
                           dir=tmp_base("depth3"))
    ws = os.path.join(tmp, "ws")
    data = os.path.join(tmp, "data")
    os.makedirs(ws)
    with open(os.path.join(ws, "hello.txt"), "w") as f:
        f.write("hello\n")
    git(ws, "init", "-q")
    git(ws, "add", ".")
    git(ws, "commit", "-qm", "init")
    log = os.path.join(tmp, "agy.log")
    proc = start(3469, ws, data, {"MOCK_AGY_LOG": log}, claude=True)
    proc2 = None
    try:
        # --- worktree isolation ---
        s, parent = req(3469, "POST", "/api/sessions", {"title": "coord", "cwd": ws})
        pid = parent["id"]
        s, spawned = req(3469, "POST", f"/api/sessions/{pid}/swarm/workers",
                         {"name": "alpha", "brief": "inspect hello",
                          "workspace": "worktree"})
        worker = spawned.get("worker", {})
        check("worktree spawn", s == 200 and worker.get("hasWorktree") is True,
              str(spawned)[:300])
        wt = worker.get("worktreePath", "")
        check("worktree under data-dir", os.path.realpath(wt).startswith(os.path.realpath(os.path.join(data, "worktrees"))),
              wt)
        check("worktree branch naming",
              worker.get("branch", "").startswith("graviton/swarm/"), str(worker))
        check("worktree dir exists", os.path.isdir(wt) and
              os.path.exists(os.path.join(wt, "hello.txt")))
        wid = worker["id"]
        # simulate worker edit, then diff summary
        with open(os.path.join(wt, "hello.txt"), "a") as f:
            f.write("worker change\n")
        with open(os.path.join(wt, "new.txt"), "w") as f:
            f.write("new\n")
        s, detail = req(3469, "GET", f"/api/sessions/{pid}/swarm/workers/{wid}")
        diff = detail.get("diff", {})
        check("worker diff summary",
              "hello.txt" in diff.get("changedFiles", []) and
              "new.txt" in diff.get("changedFiles", []) and
              "hello.txt" in diff.get("diffStat", ""), str(diff)[:300])
        check("parent workspace untouched",
              open(os.path.join(ws, "hello.txt")).read() == "hello\n")
        # board.jsonl ingestion
        board_dir = os.path.join(data, "swarm-board", str(pid))
        os.makedirs(board_dir)
        with open(os.path.join(board_dir, "board.jsonl"), "w") as f:
            f.write(json.dumps({"author": "native-alpha",
                                "message": "board hello one", "kind": "post"}) + "\n")
            f.write("not json\n")
        snap = None
        for _ in range(50):
            _, snap = req(3469, "GET", f"/api/sessions/{pid}/swarm")
            if any("board hello one" in m.get("text", "")
                   for m in snap.get("messages", [])):
                break
            time.sleep(0.2)
        check("board.jsonl ingested",
              any(m.get("author") == "native-alpha" for m in snap["messages"]),
              str(snap.get("messages"))[:300])
        with open(os.path.join(board_dir, "board.jsonl"), "a") as f:
            f.write(json.dumps({"from": "native-beta", "text": "board two"}) + "\n")
        for _ in range(50):
            _, snap = req(3469, "GET", f"/api/sessions/{pid}/swarm")
            if any("board two" in m.get("text", "") for m in snap.get("messages", [])):
                break
            time.sleep(0.2)
        check("board.jsonl append ingested",
              any("board two" in m.get("text", "") for m in snap["messages"]))
        # kill with cleanup
        branch = worker["branch"]
        s, killed = req(3469, "POST", f"/api/sessions/{pid}/swarm/workers/{wid}/kill",
                        {"removeWorktree": True, "deleteBranch": True})
        check("kill removes worktree", s == 200 and not os.path.exists(wt),
              str(killed)[:300])
        check("kill deletes branch",
              git(ws, "branch", "--list", branch).stdout.strip() == "")

        # --- extensions + cli-tools ---
        s, inst = req(3469, "POST", "/api/extensions/skills/install",
                      {"name": "depth3-skill", "description": "wave3"})
        check("skill install", s == 201 and inst.get("enabled") is True, str(inst))
        s, skills = req(3469, "GET", "/api/extensions/skills")
        mine = [x for x in skills if x["name"] == "depth3-skill"]
        check("skill listed enabled", mine and mine[0]["enabled"] is True, str(skills)[:200])
        s, _ = req(3469, "PUT", "/api/extensions/skills/depth3-skill", {"enabled": False})
        _, skills = req(3469, "GET", "/api/extensions/skills")
        mine = [x for x in skills if x["name"] == "depth3-skill"]
        check("skill disable persisted in list", mine and mine[0]["enabled"] is False)
        s, inst = req(3469, "POST", "/api/extensions/mcp/install",
                      {"name": "depth3-mcp", "command": "echo",
                       "args": ["hi"], "env": {"SECRET_X": "shh-value"}})
        check("mcp install no env echo", s == 201 and "shh-value" not in json.dumps(inst),
              str(inst))
        _, mcps = req(3469, "GET", "/api/extensions/mcp")
        mine = [x for x in mcps if x["name"] == "depth3-mcp"]
        check("mcp listed enabled", mine and mine[0]["enabled"] is True and
              "shh-value" not in json.dumps(mcps), str(mcps)[:300])
        req(3469, "PUT", "/api/extensions/mcp/depth3-mcp", {"enabled": False})
        _, mcps = req(3469, "GET", "/api/extensions/mcp")
        mine = [x for x in mcps if x["name"] == "depth3-mcp"]
        check("mcp disable in list", mine and mine[0]["enabled"] is False)
        s, _ = req(3469, "DELETE", "/api/extensions/mcp/depth3-mcp")
        _, mcps = req(3469, "GET", "/api/extensions/mcp")
        check("mcp delete", s == 200 and
              not [x for x in mcps if x["name"] == "depth3-mcp"])
        s, tools = req(3469, "GET", "/api/extensions/cli-tools")
        git_tool = [t for t in tools.get("tools", []) if t["name"] == "git"]
        check("cli-tools probe", s == 200 and git_tool and git_tool[0]["installed"],
              str(tools)[:200])

        # --- compaction tiers + handoff seed ---
        s, sess = req(3469, "POST", "/api/sessions", {"title": "tiers", "cwd": ws})
        sid = sess["id"]
        req(3469, "POST", f"/api/sessions/{sid}/prompt", {"prompt": "remember the parser goal"})
        sess = wait_session(3469, sid, done_with("Hello"))
        check("tier session turn", "Hello" in assistant_text(sess))
        s, sess = req(3469, "POST", f"/api/sessions/{sid}/compact",
                      {"strategy": "bridge_trimmed_compact"})
        sess = wait_session(3469, sid, lambda x: x.get("status") == "idle" and
                            any(t.get("compaction", {}).get("strategy") ==
                                "bridge_trimmed_compact" for t in x["turns"]))
        check("bridge-trimmed compaction",
              any("bridge-summary" in t.get("content", "") for t in sess["turns"]),
              str(sess.get("turns"))[-400:])
        s, sess = req(3469, "POST", f"/api/sessions/{sid}/compact",
                      {"strategy": "session_handoff"})
        check("session-handoff compaction", s == 200 and
              any(t.get("compaction", {}).get("strategy") == "session_handoff"
                  for t in sess["turns"]), str(sess)[:300])
        req(3469, "POST", f"/api/sessions/{sid}/prompt", {"prompt": "continue please"})
        sess = wait_session(3469, sid, done_with("handoff-seen"))
        check("handoff seed reaches next prompt", "handoff-seen" in assistant_text(sess),
              assistant_text(sess)[-300:])

        # --- provider switch agy -> claude -> agy ---
        req(3469, "POST", "/api/claude", {"enabled": True})
        s, _ = req(3469, "PATCH", f"/api/sessions/{sid}",
                   {"provider": "claude", "model": "claude:sonnet"})
        req(3469, "POST", f"/api/sessions/{sid}/prompt", {"prompt": "claude turn"})
        sess = wait_session(3469, sid, done_with("from mock claude"))
        check("claude turn after switch", "from mock claude" in assistant_text(sess),
              assistant_text(sess)[-300:])
        check("recap carried to claude", assistant_text(sess).count("handoff-seen") >= 2,
              assistant_text(sess)[-400:])
        req(3469, "PATCH", f"/api/sessions/{sid}",
            {"provider": "agy", "model": "mock-model"})
        before = assistant_text(sess).count("handoff-seen")
        req(3469, "POST", f"/api/sessions/{sid}/prompt", {"prompt": "back to agy"})
        sess = wait_session(3469, sid,
                            lambda x: assistant_text(x).count("handoff-seen") > before)
        check("recap carried back to agy",
              assistant_text(sess).count("handoff-seen") > before)

        # --- pre-turn guard ---
        req(3469, "PUT", "/api/settings/compaction", {"timing": "pre_turn"})
        s, sess2 = req(3469, "POST", "/api/sessions", {"title": "guard", "cwd": ws})
        gid = sess2["id"]
        req(3469, "POST", f"/api/sessions/{gid}/prompt", {"prompt": "bigcontext please"})
        sess2 = wait_session(3469, gid, done_with("Hello"))
        req(3469, "POST", f"/api/sessions/{gid}/prompt", {"prompt": "after guard"})
        sess2 = wait_session(3469, gid, lambda x: x.get("status") == "idle" and
                             any(t.get("compaction", {}).get("trigger") ==
                                 "auto_pre_turn" for t in x["turns"]) and
                             assistant_text(x).count("Hello") >= 2)
        check("pre-turn guard compacts then runs prompt",
              any(t.get("compaction", {}).get("trigger") == "auto_pre_turn"
                  for t in sess2["turns"]) and assistant_text(sess2).count("Hello") >= 2,
              str(sess2.get("turns"))[-400:])
        req(3469, "PUT", "/api/settings/compaction", {"timing": "both"})

        # --- stdio shim direct (token from session/new spec in mock log) ---
        token = ""
        for line in open(log):
            entry = json.loads(line)
            if entry.get("method") == "session/new":
                for spec in entry["params"].get("mcpServers", []):
                    for h in spec.get("headers", []):
                        if h["name"] == "Authorization":
                            token = h["value"].removeprefix("Bearer ")
        check("mcp token captured from spec", len(token) >= 32)
        env = dict(os.environ)
        env.update({"GRAVITON_MCP_URL": f"http://127.0.0.1:3469/mcp/graviton-search/s-{sid}",
                    "GRAVITON_MCP_TOKEN": token})
        shim = subprocess.Popen([SERVER,
                                 "mcp-shim", "graviton-search"],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                text=True, env=env, cwd=ROOT)
        shim.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                     "params": {"protocolVersion": "2025-11-25"}}) + "\n")
        shim.stdin.write(json.dumps({"jsonrpc": "2.0",
                                     "method": "notifications/initialized"}) + "\n")
        shim.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 2,
                                     "method": "tools/list"}) + "\n")
        shim.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                                     "params": {"name": "rg_search",
                                                "arguments": {"pattern": "hello"}}}) + "\n")
        shim.stdin.close()
        out = [json.loads(x) for x in shim.stdout.read().strip().splitlines() if x.strip()]
        shim.wait(timeout=10)
        by_id = {x.get("id"): x for x in out}
        check("shim initialize", by_id.get(1, {}).get("result", {})
              .get("serverInfo", {}).get("name") == "graviton-search", str(out)[:300])
        check("shim tools/list", any(t["name"] == "rg_search" for t in
              by_id.get(2, {}).get("result", {}).get("tools", [])))
        check("shim tools/call", "hello" in json.dumps(by_id.get(3, {})),
              str(by_id.get(3))[:300])

        # --- second instance: compact fails + stdio-only MCP ---
        ws2 = os.path.join(tmp, "ws2")
        os.makedirs(ws2)
        with open(os.path.join(ws2, "a.txt"), "w") as f:
            f.write("a\n")
        log2 = os.path.join(tmp, "agy2.log")
        proc2 = start(3470, ws2, os.path.join(tmp, "data2"),
                      {"MOCK_AGY_LOG": log2, "MOCK_AGY_COMPACT_FAIL": "1",
                       "MOCK_AGY_MCP_HTTP": "0"})
        s, sess3 = req(3470, "POST", "/api/sessions", {"title": "overflow", "cwd": ws2})
        oid = sess3["id"]
        req(3470, "POST", f"/api/sessions/{oid}/prompt",
            {"prompt": "overflow-once do the thing"})
        sess3 = wait_session(3470, oid, done_with("Hello"), timeout=30)
        check("overflow recovery retries once and succeeds",
              "Hello" in assistant_text(sess3), str(sess3.get("turns"))[-500:])
        check("overflow fell back to bridge tier",
              any(t.get("compaction", {}).get("strategy") == "bridge_trimmed_compact"
                  for t in sess3["turns"]), str(sess3.get("turns"))[-500:])
        user_turns = [t for t in sess3["turns"] if t["role"] == "user"]
        check("retry reuses user turn", len(user_turns) == 1, str(user_turns))
        specs = []
        for line in open(log2):
            entry = json.loads(line)
            if entry.get("method") == "session/new":
                specs = entry["params"].get("mcpServers", [])
                if specs:  # the first one is the empty discovery probe
                    break
        check("stdio shim specs for pre-1.6 agy",
              len(specs) == 4 and all(
                  sp.get("args", [None])[0] == "mcp-shim" and
                  os.path.basename(sp.get("command", "")) == os.path.basename(SERVER) and
                  any(e["name"] == "GRAVITON_MCP_TOKEN" for e in sp.get("env", []))
                  for sp in specs), str(specs)[:400])
    finally:
        for p in (proc, proc2):
            if p:
                p.terminate()
                try:
                    p.wait(timeout=5)
                except Exception:
                    p.kill()
    print(f"\n{len(fails)} failure(s)" if fails else "\nall depth3 checks passed")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())

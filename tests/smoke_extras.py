#!/usr/bin/env python3
"""Smaller areas: model families, context sizes, extra folders, usage
statistics, long secret and ssh commands, folder downloads, large files,
compressed JSON and updates (agy's and Graviton's own, in a throwaway
checkout with a stand-in compiler).
"""
import gzip
import hashlib
import http.client
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
from urllib.parse import quote
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import MOCK_AGY, MOCK_CLAUDE, SERVER, WINDOWS, tmp_base  # noqa: E402

TMP = tempfile.mkdtemp(prefix="extras-", dir=tmp_base("extras"))
NODE = shutil.which("node")
passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    passed, failed = (passed + 1, failed) if cond else (passed, failed + 1)
    print(f"{'PASS' if cond else 'FAIL'} {name}" + ("" if cond else f" {str(extra)[:400]}"), flush=True)


def wait_for(fn, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        value = fn()
        if value:
            return value
        time.sleep(0.1)
    return None


class Server:
    def __init__(self, port, ws, data, env, program=SERVER, agy=("--agy-bin", MOCK_AGY), web=os.path.join(ROOT, "web-dist")):
        self.port, self.data = port, data
        full = dict(os.environ)
        full.update(env)
        self.proc = subprocess.Popen(
            [program, "--port", str(port), "--dir", ws, "--data-dir", data, *agy,
             "--claude-bin", MOCK_CLAUDE, "--web-dir", web],
            cwd=ROOT, env=full, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def raw(self, method, path, body=None, headers=None, timeout=40):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        data = body if isinstance(body, bytes) or body is None else json.dumps(body).encode()
        head = {"Content-Type": "application/json"} if data is not None and not isinstance(body, bytes) else {}
        head.update(headers or {})
        conn.request(method, path, data, head)
        resp = conn.getresponse()
        out = resp.read()
        conn.close()
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, out

    def req(self, method, path, body=None):
        code, _, data = self.raw(method, path, body)
        try:
            return code, json.loads(data or b"null")
        except ValueError:
            return code, data

    def up(self):
        def ok():
            try:
                return self.req("GET", "/api/health")[0] == 200
            except OSError:
                return False
        return wait_for(ok)

    def idle(self, sid):
        return wait_for(lambda: (lambda s: s if s["status"] == "idle" and s["turns"] else None)(self.req("GET", f"/api/sessions/{sid}")[1]))

    def ask(self, sid, text):
        self.req("POST", f"/api/sessions/{sid}/prompt", {"prompt": text})
        return self.idle(sid)

    def stop(self):
        self.proc.terminate()
        self.proc.wait(10)


def rpcs(log, method):
    with open(log) as f:
        rows = [json.loads(line) for line in f if line.strip()]
    return [r["params"] for r in rows if r.get("method") == method]


def main_server():
    ws = os.path.join(TMP, "ws")
    os.makedirs(ws + "/docs/inner/empty")
    text = "hello folder\n" * 500
    with open(ws + "/docs/a.txt", "w", newline="") as f:
        f.write(text)
    with open(ws + "/docs/inner/é.bin", "wb") as f:
        f.write(os.urandom(5_000))
    big = os.urandom(1 << 20) * 70 + b"end"
    with open(ws + "/big.bin", "wb") as f:
        f.write(big)
    log = TMP + "/agy.log"
    s = Server(3475, ws, TMP + "/data", {"MOCK_AGY_LOG": log, "MOCK_AGY_MODELS": "variants", "MOCK_AGY_APPEND": "1", "GRAVITON_MAX_ZIP_BYTES": "30000000"})
    try:
        check("server up", s.up())

        # --- model families ---
        def models():
            rt = s.req("GET", "/api/runtime")[1]
            return rt if any(m["id"] == "fam-1" for m in rt["availableModels"]) else None
        rt = wait_for(models)
        fam = next((m for m in (rt or {}).get("availableModels", []) if m["id"] == "fam-1"), {})
        check("one row per family with its efforts", fam.get("efforts") == ["low", "high"] and fam["defaultEffort"] == "high", fam)
        check("default model and effort", rt and rt["defaultModelId"] == "mock-model" and rt["defaultEffort"] == "medium", rt and rt.get("defaultModelId"))
        code, sess = s.req("POST", "/api/sessions", {"additionalDirectories": [TMP + "/one", " "]})
        sid = sess["id"]
        check("new chat starts with the default model", sess["model"] == "mock-model" and sess["additionalDirectories"] == [TMP + "/one"], sess)
        code, _ = s.req("PATCH", f"/api/sessions/{sid}", {"model": "fam-1", "effort": "medium"})
        check("effort the family lacks refused", code == 400, code)
        code, got = s.req("PATCH", f"/api/sessions/{sid}", {"model": "fam-1", "effort": "low"})
        check("family and effort chosen", code == 200 and got["model"] == "fam-1" and got["effort"] == "low", got)
        done = s.ask(sid, "hello")
        sent = [(p["configId"], p["value"]) for p in rpcs(log, "session/set_config_option")]
        check("agy told the family and the effort", ("model", "fam-1") in sent and ("thought_level", "low") in sent, sent)
        check("chat keeps its family", done and done["model"] == "fam-1", done and done["model"])
        check("extra folder reaches agy", any(p.get("additionalDirectories") == [TMP + "/one"] for p in rpcs(log, "session/new")))

        # --- order and times inside an answer ---
        turn = s.ask(sid, "[two thoughts]")["turns"][-1]
        blocks = turn.get("thinkingBlocks", [])
        check("thoughts kept apart", [b["content"] for b in blocks] == ["first plan", "second"] and blocks[0]["finishedAt"] <= blocks[1]["startedAt"], blocks)
        check("how long things took", turn["durationSeconds"] >= 0.1 and turn["toolCalls"][0]["durationSeconds"] >= 0.1 and "durationSeconds" not in s.req("GET", f"/api/sessions/{sid}")[1]["turns"][-2], turn)

        # --- a full context after an edit: nothing is done twice ---
        other = s.req("POST", "/api/sessions", {})[1]["id"]
        s.req("POST", f"/api/sessions/{other}/prompt", {"prompt": "[edit then overflow]"})
        def compacted():
            got = s.req("GET", f"/api/sessions/{other}")[1]
            return got if got["status"] == "idle" and got["turns"][-1].get("compaction") and got["turns"][-1]["status"] == "done" else None
        got = wait_for(compacted) or {"turns": [{}]}
        info = got["turns"][-1].get("compaction", {})
        check("user decides how to go on", info.get("needsManualContinue") and info["failedPrompt"] == "[edit then overflow]" and info["summaryTokens"] > 0 and "retriedPrompt" not in info, info)
        check("prompt sent once", sum("[edit then overflow]" in json.dumps(p["prompt"]) and "/compact" not in json.dumps(p["prompt"]) for p in rpcs(log, "session/prompt")) == 1)
        s.req("DELETE", f"/api/sessions/{other}")

        # --- context sizes agy reported stay with the model ---
        s.ask(sid, "/compact")
        seen = wait_for(lambda: next((m for m in s.req("GET", "/api/runtime")[1]["availableModels"] if m["contextWindowSource"] == "observed"), None), 5)
        check("reported context size kept", seen and seen["id"] == "fam-1" and seen["contextWindow"] == 100000, seen)
        size = s.req("GET", f"/api/sessions/{sid}")[1]["contextUsage"]["size"]
        got = s.req("PATCH", f"/api/sessions/{sid}", {"model": "mock-model", "effort": "medium"})[1]
        check("new model, new context size", got["contextUsage"]["size"] != 0 and size == 100000, got["contextUsage"])

        # --- settings agy itself reads ---
        servers = {"files": {"command": "x"}}
        code, got = s.req("PUT", "/api/cli-settings", {"toolPermission": "request-review", "auth": {"type": "evil"}, "mcpServers": servers})
        check("settings saved", code == 200 and got == {"toolPermission": "request-review", "mcpServers": servers}, got)
        rt = s.req("GET", "/api/runtime")[1]
        with open(rt["settingsPath"]) as f:
            on_disk = json.load(f)
        with open(rt["mcpConfigPath"]) as f:
            check("in agy's own files", on_disk == {"toolPermission": "request-review", "auth": {"type": "oauth-personal"}} and json.load(f) == {"mcpServers": servers}, on_disk)
        check("what agy can do is listed", rt["acpCapabilities"]["resume"] and rt["acpCapabilities"]["additionalDirectories"] and rt["acpCapabilities"]["list"] is False, rt["acpCapabilities"])
        check("too old agy is pointed out", not rt["agyVersionCompatible"] and "agy update" in rt["agyVersionWarning"], rt.get("agyVersionWarning"))

        # --- skills and servers of plugins, manifests and version folders ---
        def put(path, text):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as f:
                f.write(text)
        put(ws + "/.agents/plugins/kit/plugin.json", '{"name": "Kit"}')
        put(ws + "/.agents/plugins/kit/skills/from-kit/SKILL.md", "---\nname: from-kit\ndescription: >\n  Two\n  lines\ndisable-slash-command: true\n---\n")
        put(ws + "/.agents/plugins/kit/mcp.json", '{"kit-tool": {"command": "kit", "args": ["--serve"], "env": {"KEY": "hide-me"}}}')
        put(ws + "/.agents/plugins/off/plugin.json", '{"disabled": true}')
        put(ws + "/.agents/plugins/off/skills/never/SKILL.md", "never")
        put(ws + "/shared/tool/1.9.0/SKILL.md", "Old one")
        put(ws + "/shared/tool/1.10.0/SKILL.md", "New one")
        put(ws + "/shared/other/SKILL.md", "Filtered")
        put(ws + "/.agents/skills.json", '{"entries": [{"path": "shared", "include_only": ["to.*"]}]}')
        skills = {k["name"]: k for k in s.req("GET", "/api/extensions/skills")[1]}
        kit = skills.get("from-kit", {})
        check("plugin skill", kit.get("pluginName") == "Kit" and kit["description"] == "Two lines" and kit["disableSlashCommand"] and "never" not in skills, kit)
        check("newest version of a listed skill", skills.get("tool", {}).get("description") == "New one" and "other" not in skills and skills["plan"]["source"] == "builtin", skills.get("tool"))
        code, _, raw = s.raw("GET", "/api/extensions/mcp")
        found = {m["name"]: m for m in json.loads(raw)}
        check("plugin and profile servers", found.get("kit-tool", {}).get("commandOrUrl") == "kit --serve" and found["kit-tool"]["pluginName"] == "Kit" and found["files"]["source"] == "profile" and b"hide-me" not in raw, found)

        # --- changed folders reopen the conversation ---
        time.sleep(0.2)  # agy restarts for the new servers once it is quiet
        s.req("PATCH", f"/api/sessions/{sid}", {"additionalDirectories": [TMP + "/two"]})
        s.ask(sid, "again")
        check("changed folders reach the same conversation", [p.get("additionalDirectories") for p in rpcs(log, "session/resume")][-1:] == [[TMP + "/two"]], rpcs(log, "session/resume"))

        with open(log) as f:
            spawns = [json.loads(line) for line in f if '"spawn"' in line]
        check("agy restarted for the new servers", len(spawns) == 2, len(spawns))

        # --- steering: agy ends the first request early and answers under the next ---
        def chat(prompt):
            ident = s.req("POST", "/api/sessions", {})[1]["id"]
            s.req("POST", f"/api/sessions/{ident}/prompt", {"prompt": prompt})
            return ident

        def look(ident):
            return s.req("GET", f"/api/sessions/{ident}")[1]

        def steer(ident, text):
            return s.req("POST", f"/api/sessions/{ident}/steer", {"prompt": text})[1]
        one = chat("[long work]")
        wait_for(lambda: "working" in look(one)["turns"][-1]["content"])
        steer(one, "go left")
        time.sleep(0.35)
        mid = look(one)
        check("still answering after a steer", mid["status"] == "running" and mid["turns"][-1]["steeredMessages"][0]["status"] == "delivered", mid["turns"][-1])
        steer(one, "go right")
        end = s.idle(one)
        last = end["turns"][-1]
        check("steered answer kept in the same turn", len(end["turns"]) == 2 and last["status"] == "done" and last["content"] == "working answer to: go right" and [m["status"] for m in last["steeredMessages"]] == ["delivered"] * 2, last)
        check("usage of all requests", last["usage"]["totalTokens"] == 33 and end["cumulativeUsage"]["totalTokens"] == 33, last["usage"])

        two = chat("[long work] ask")
        ask = wait_for(lambda: look(two)["pendingPermissions"])
        held = steer(two, "after the question")
        time.sleep(0.4)
        held = look(two)
        check("steer waits for the answer", held["status"] == "waiting_permission" and held["turns"][-1]["steeredMessages"][0]["status"] == "pending_permission" and not held["queuedPrompts"], held["turns"][-1])
        s.req("POST", f"/api/sessions/{two}/permissions/{ask[0]['id']}", {"optionId": "allow_once"})
        last = s.idle(two)["turns"][-1]
        check("then goes into the same turn", last["content"] == "working allowed answer to: after the question" and last["steeredMessages"][0]["status"] == "delivered", last)

        three = chat("permission please")
        ask = wait_for(lambda: look(three)["pendingPermissions"])
        steer(three, "too late")
        s.req("POST", f"/api/sessions/{three}/permissions/{ask[0]['id']}", {"optionId": "allow_once"})
        end = wait_for(lambda: (lambda x: x if x["status"] == "idle" and "Hello from mock" in x["turns"][-1]["content"] else None)(look(three)), 8)
        texts = [t["content"] for t in (end or look(three))["turns"] if t["role"] == "user"]
        kept = [m["content"] for t in look(three)["turns"] for m in t.get("steeredMessages", [])]
        check("a steer is answered once even when the turn ends first", end and texts + kept == ["permission please", "too late"], (texts, kept))
        for ident in (one, two, three):
            s.req("DELETE", f"/api/sessions/{ident}")

        # --- statistics ---
        st = s.req("GET", "/api/stats")[1]
        today = time.strftime("%Y-%m-%d", time.gmtime())
        check("14 days, today last", len(st["byDay"]) == 14 and st["byDay"][-1]["date"] == today and st["byDay"][-1]["turns"] >= 2, st["byDay"][-2:])
        check("by model and project", {m["model"] for m in st["byModel"]} >= {"fam-1", "mock-model"} and st["byWorkspace"][0]["sessions"] == 5, st)
        s.req("DELETE", f"/api/sessions/{sid}")
        after = s.req("GET", "/api/stats")[1]
        check("deleted chat still counted", after["deletedSessions"] == st["deletedSessions"] + 1 and after["activeSessions"] == st["activeSessions"] - 1 and after["totalTokens"] == st["totalTokens"] and after["totalTurns"] == st["totalTurns"], after)

        # --- a long secret command holds up nobody ---
        body = {"kind": "run", "sessionId": "x", "program": NODE, "args": ["-e", "setTimeout(()=>{console.log('got '+process.env.TOK);process.exit(3)},2500)"], "reason": "test", "inputs": [{"env": "TOK", "label": "Token"}], "timeoutMs": 60000}
        code, card = secret_card(s, body)
        check("secret card", code == 201 and card["status"] == "pending", card)
        s.req("POST", f"/api/secrets/{card['id']}/answer", {"values": {"TOK": "hunter-22"}, "rememberSession": ["TOK"]})
        slowest, answer, end = 0, None, time.time() + 20
        while time.time() < end and not answer:
            t0 = time.time()
            s.req("GET", "/api/health")
            slowest = max(slowest, time.time() - t0)
            got = secret_result(s, card["id"])
            answer = got if got.get("result") else None
            time.sleep(0.05)
        res = (answer or {}).get("result", {})
        check("command output without the secret", res.get("outcome") == "exited" and res["exitCode"] == 3 and res["stdout"].strip() == "got [secret:TOK]" and res["remembered"] == ["TOK"], res)
        check("server answered meanwhile", slowest < 1.0, f"{slowest:.2f}s")
        body.update(args=["-e", "setTimeout(()=>{},60000)"], timeoutMs=700)
        code, card = secret_card(s, body)
        check("remembered secret needs no card", code == 201 and card["status"] == "running", card)
        got = wait_for(lambda: (lambda r: r if r.get("result") else None)(secret_result(s, card["id"])), 10) or {}
        check("time limit", got.get("result", {}).get("outcome") == "timeout" and got["result"]["exitCode"] is None, got)

        # --- file lists: folders first, names as people sort them ---
        for name in ("Zoo", "apps", ".cfg"):
            os.makedirs(f"{ws}/order/{name}")
        for name in ("b10.txt", "B2.txt", "a.txt", "_x"):
            put(f"{ws}/order/{name}", "x")
        want = [".cfg", "apps", "Zoo", "_x", "a.txt", "B2.txt", "b10.txt"]
        if not WINDOWS:
            os.symlink(f"{ws}/docs", f"{ws}/order/link")
            os.symlink(TMP, f"{ws}/order/outside")
            want.insert(2, "link")
        rows = s.req("GET", "/api/files/list?path=order")[1]["entries"]
        check("folders first, then by name", [e["name"] for e in rows] == want and all(e["type"] == ("directory" if i < len(want) - 4 else "file") for i, e in enumerate(rows)) and all(e["symlink"] == (e["name"] == "link") for e in rows), rows)
        tree = next(n for n in s.req("GET", "/api/files/tree")[1] if n["name"] == "order")
        check("same in the tree", [n["name"] for n in tree["children"] if n["name"] not in ("link", "outside")] == [n for n in want if n != "link"], tree)
        picks = s.req("GET", f"/api/workspaces/browse?showHidden=1&path={quote(ws)}/order")[1]["entries"]
        check("folder picker by name, hidden last", [e["name"] for e in picks if e["name"] not in ("link", "outside")] == ["apps", "Zoo", ".cfg"], picks)

        # --- downloads ---
        code, head, data = s.raw("GET", "/api/files/download?path=docs")
        z = zipfile.ZipFile(io.BytesIO(data))
        check("folder as zip", code == 200 and head["content-type"] == "application/zip" and "docs.zip" in head["content-disposition"] and z.testzip() is None, head)
        check("zip content", z.read("docs/a.txt").decode() == text and len(z.read("docs/inner/é.bin")) == 5000 and "docs/inner/empty/" in z.namelist(), z.namelist())
        check("text compressed", z.getinfo("docs/a.txt").compress_size < 500, z.getinfo("docs/a.txt"))
        code, _, data = s.raw("GET", "/api/files/download?path=")
        check("folder over the limit refused", code == 413 and b"too large" in data, data[:200])
        code, head, data = s.raw("GET", "/api/files/download?path=big.bin")
        check("file over 64 MB", code == 200 and data == big, (code, len(data)))
        code, head, data = s.raw("HEAD", "/api/files/download?path=big.bin")
        check("size without the file", code == 200 and head.get("content-length") == str(len(big)), head)
        code, head, data = s.raw("GET", "/api/files/download?path=big.bin", headers={"Range": f"bytes={len(big) - 3}-"})
        check("last bytes", code == 206 and data == b"end", (code, data[:20]))

        # --- uploads in pieces ---
        blob = os.urandom(3 << 20)
        code, up = s.req("POST", "/api/files/upload/init", {"dir": "docs", "name": "up.bin", "size": len(blob)})
        check("2 GB allowed", code == 201 and up["maxBytes"] == 2147483648, up)
        for at in range(0, len(blob), up["chunkSize"]):
            s.raw("PUT", f"/api/files/upload/chunk?uploadId={up['uploadId']}&offset={at}", blob[at:at + up["chunkSize"]], {"Content-Type": "application/octet-stream"})
        code, _ = s.req("POST", "/api/files/upload/finish", {"uploadId": up["uploadId"]})
        with open(ws + "/docs/up.bin", "rb") as f:
            check("uploaded file intact", code == 200 and f.read() == blob, code)

        # --- compressed JSON ---
        code, head, data = s.raw("GET", "/api/runtime", headers={"Accept-Encoding": "gzip"})
        plain = s.raw("GET", "/api/runtime")[2]
        check("large JSON compressed", head.get("content-encoding") == "gzip" and json.loads(gzip.decompress(data)).keys() == json.loads(plain).keys() and len(data) < len(plain) / 2, head)

        # --- the startup folder's project can be removed ---
        first = s.req("GET", "/api/workspaces")[1]
        code, other = s.req("POST", "/api/workspaces", {"path": ws + "/docs"})
        check("second project", [w["id"] for w in first] == ["default"] and code == 201 and other["id"] != "default", (first, other))
        code, _ = s.req("DELETE", "/api/workspaces/default")
        check("default project removed", code == 200 and [w["id"] for w in s.req("GET", "/api/workspaces")[1]] == [other["id"]], code)
        check("removing it twice is not found", s.req("DELETE", "/api/workspaces/default")[0] == 404)
        check("its folder stays", os.path.isfile(ws + "/docs/a.txt"))
    finally:
        s.stop()
    s = Server(3475, ws, TMP + "/data", {"MOCK_AGY_MODELS": "variants"})
    try:
        s.up()
        seen = wait_for(lambda: next((m for m in s.req("GET", "/api/runtime")[1]["availableModels"] if m["id"] == "fam-1" and m["contextWindowSource"] == "observed"), None))
        check("context size survives a restart", seen and seen["contextWindow"] == 100000, seen)
        check("deleted chat's numbers survive a restart", s.req("GET", "/api/stats")[1]["deletedSessions"] == 5)
        left = s.req("GET", "/api/workspaces")[1]
        check("removed project stays removed after a restart", [w["path"] for w in left] == [other["path"]], left)
        code, back = s.req("POST", "/api/workspaces", {"path": ws})
        check("added again it keeps its id", code == 201 and back["id"] == "default", back)
        for w in (back, other):
            s.req("DELETE", f"/api/workspaces/{w['id']}")
        check("the last project can go too", s.req("GET", "/api/workspaces")[1] == [] and s.req("GET", "/api/files/list?path=docs")[0] == 200)
    finally:
        s.stop()


def secret_card(s, body):
    return s.req("POST", "/api/secrets/request", body)


def secret_result(s, ident):
    return s.req("GET", f"/api/secrets/requests/{ident}")[1] or {}


def git(cwd, *args):
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class Manifest(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'{"version":"2.0.0"}'
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def update_server():
    """A checkout one release behind its remote, with a `blood` that copies."""
    stub = HTTPServer(("127.0.0.1", 0), Manifest)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    up, work, tools, home = (os.path.join(TMP, n) for n in ("upstream", "checkout", "tools", "agyhome"))
    for path in (up, tools, home):
        os.makedirs(path)
    package = 'Package {\n    name: "graviton_blood"\n    version: "%s"\n}\n'
    with open(up + "/package.blood", "w") as f:
        f.write(package % "0.1.0")
    with open(up + "/.gitignore", "w") as f:
        f.write("graviton-blood*\n")
    git(up, "init", "-q", "-b", "main")
    git(up, "add", ".")
    git(up, "commit", "-qm", "first")
    git(TMP, "clone", "-q", up, work)
    exe = os.path.join(work, os.path.basename(SERVER))
    shutil.copy2(SERVER, exe)
    with open(up + "/package.blood", "w") as f:
        f.write(package % "0.9.0")
    git(up, "commit", "-qam", "Release 0.9.0")
    # The stand-in compiler: `blood build -o OUT` copies the program there.
    with open(tools + "/blood.js", "w") as f:
        f.write("const fs=require('fs');const a=process.argv;fs.copyFileSync(%s,a[a.indexOf('-o')+1]);" % json.dumps(SERVER))
    if WINDOWS:
        with open(tools + "/blood.cmd", "w") as f:
            f.write('@node "%~dp0blood.js" %*\n')
    else:
        with open(tools + "/blood", "w") as f:
            f.write('#!/bin/sh\nexec node "$(dirname "$0")/blood.js" "$@"\n')
        os.chmod(tools + "/blood", 0o755)
    with open(home + "/version", "w") as f:
        f.write("1.0.0")
    # First on PATH, whatever the variable is called here.
    key = next(k for k in os.environ if k.upper() == "PATH")
    s = Server(3476, up, TMP + "/data2", {key: tools + os.pathsep + os.environ[key], "MOCK_AGY_HOME": home, "MOCK_AGY_MODELS": "none", "GRAVITON_AGY_MANIFEST_URL": f"http://127.0.0.1:{stub.server_address[1]}"}, exe)
    try:
        check("second server up", s.up())
        rt = wait_for(lambda: (lambda r: r if any(m["id"] == "cli-1" for m in r["availableModels"]) else None)(s.req("GET", "/api/runtime")[1]))
        row = next((m for m in (rt or {}).get("availableModels", []) if m["id"] == "cli-1"), {})
        check("models from `agy models`", row.get("efforts") == ["low", "high"] and row["label"] == "Cli One", row)

        # --- the Google plan, asked in the background ---
        answer = {}
        job = threading.Thread(target=lambda: answer.update(s.req("GET", "/api/runtime/quota")[1]))
        job.start()
        slowest = 0
        while job.is_alive():
            t0 = time.time()
            s.req("GET", "/api/health")
            slowest = max(slowest, time.time() - t0)
        buckets = answer["groups"][0]["buckets"] if answer.get("groups") else []
        check("plan limits", answer.get("available") and [(b["window"], b["remainingFraction"]) for b in buckets] == [("5h", 0.75), ("weekly", 0.4)] and buckets[0]["resetTime"].startswith("2030"), answer)
        check("server answered while agy was asked", slowest < 1.0, f"{slowest:.2f}s")
        t0 = time.time()
        s.req("GET", "/api/runtime/quota")
        with open(home + "/asked") as f:
            asked = f.read().split("\n")
        check("fresh answer kept, in a home of its own", time.time() - t0 < 1 and len(asked) == 2 and ".quota-home" in asked[0], asked)

        # Windows learns the program's own path a moment after the start.
        st = wait_for(lambda: (lambda r: r if r["graviton"]["source"] == "git" else None)(s.req("POST", "/api/runtime/updates/check", {})[1])) or s.req("GET", "/api/runtime/updates")[1]
        g, a = st["graviton"], st["agy"]
        check("agy update found", a["currentVersion"] == "1.0.0" and a["latestVersion"] == "2.0.0" and a["updateAvailable"], a)
        check("Graviton update found", g.get("latestVersion") == "0.9.0" and g["updateAvailable"] and g["canUpdate"] and g["behindCount"] == 1 and g["latestSummary"] == "Release 0.9.0", g)
        st = s.req("POST", "/api/runtime/updates/apply", {"target": "agy"})[1]
        check("agy updated", st["agy"]["currentVersion"] == "2.0.0" and not st["agy"]["updateAvailable"] and st["agy"].get("lastUpdatedAt"), st["agy"])

        with open(work + "/package.blood", "a") as f:
            f.write("// mine\n")
        st = s.req("POST", "/api/runtime/updates/apply", {"target": "graviton"})[1]
        check("own edits are never overwritten", "uncommitted" in st["graviton"].get("error", "") and git(work, "rev-parse", "HEAD") != git(up, "rev-parse", "HEAD"), st["graviton"])
        git(work, "checkout", "-q", "package.blood")
        before = os.stat(exe).st_mtime_ns, os.stat(exe).st_ino
        st = s.req("POST", "/api/runtime/updates/apply", {"target": "graviton"})[1]
        g = st["graviton"]
        check("Graviton updated", g.get("lastUpdatedAt") and not g.get("error") and not g["updateAvailable"] and git(work, "rev-parse", "HEAD") == git(up, "rev-parse", "HEAD"), g)
        check("program swapped, old one kept aside", os.path.exists(exe + ".old") and (os.stat(exe).st_mtime_ns, os.stat(exe).st_ino) != before)
        check("still serving", s.req("GET", "/api/health")[0] == 200)
    finally:
        s.stop()
        stub.shutdown()


def install_server():
    """A new machine without agy, and a stand-in for Google's installer."""
    if WINDOWS:
        return
    home, tools = TMP + "/newhome", TMP + "/newtools"
    os.makedirs(home)
    os.makedirs(tools)
    # Only these programs, so an agy of this machine is not found.
    for name in ("bash", "sh", "env", "node", "curl", "cp", "mkdir", "chmod", "uname", "cat"):
        if shutil.which(name):
            os.symlink(shutil.which(name), f"{tools}/{name}")
    script = {"text": "echo no room >&2; exit 1\n", "asked": 0}

    class Installer(Manifest):
        def do_GET(self):
            script["asked"] += 1
            body = script["text"].encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    stub = HTTPServer(("127.0.0.1", 0), Installer)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    env = {"PATH": tools, "HOME": home, "GRAVITON_AGY_INSTALL_URL": f"http://127.0.0.1:{stub.server_address[1]}/install.sh"}

    def runtime(want):
        return wait_for(lambda: (lambda r: r if want(r) else None)(s.req("GET", "/api/runtime")[1])) or s.req("GET", "/api/runtime")[1]

    s = Server(3477, home, TMP + "/data3", {**env, "GRAVITON_AGY_INSTALL": "0"}, agy=())
    try:
        s.up()
        time.sleep(1)
        check("agy install can be switched off", script["asked"] == 0 and not s.req("GET", "/api/runtime")[1]["agyInstalled"], script)
    finally:
        s.stop()
    s = Server(3477, home, TMP + "/data3", {**env, "GRAVITON_AGY_INSTALL": "1"}, agy=())
    try:
        s.up()
        rt = runtime(lambda r: "no room" in r.get("authHint", ""))
        check("failed agy install is explained", "no room" in rt.get("authHint", "") and not rt["agyInstalled"], rt.get("authHint"))
        script["text"] = f'sleep 1\nmkdir -p "$HOME/.local/bin" && cp "{MOCK_AGY}" "$HOME/.local/bin/agy" && chmod +x "$HOME/.local/bin/agy"\n'
        rt = s.req("POST", "/api/runtime/refresh", {})[1]
        check("looking again tries again", "Installing" in rt.get("authHint", ""), rt.get("authHint"))
        rt = runtime(lambda r: any(m["id"] == "mock-model" for m in r["availableModels"]))
        check("agy installed and started", rt["agyInstalled"] and rt["agyPath"] == home + "/.local/bin/agy" and any(m["id"] == "mock-model" for m in rt["availableModels"]), rt)
    finally:
        s.stop()
    asked = script["asked"]
    s = Server(3477, home, TMP + "/data3", {**env, "GRAVITON_AGY_INSTALL": "1"}, agy=())
    try:
        s.up()
        rt = runtime(lambda r: r["agyInstalled"])
        check("found next time though not on PATH", rt["agyPath"] == home + "/.local/bin/agy" and script["asked"] == asked, rt["agyPath"])
    finally:
        s.stop()
        stub.shutdown()


def release_server():
    """A downloaded Graviton, outside any checkout, and its releases."""
    feed = {"tags": ["v9.9.9", "blood-v0.9.0", "blood-v0.10.0", "blood-v1.0.0-rc1"], "files": {}}

    class Feed(Manifest):
        def do_GET(self):
            if self.path.endswith(".atom"):
                links = "".join(f'<entry><link href="https://github.com/x/y/releases/tag/{t}"/></entry>' for t in feed["tags"])
                body = f'<?xml version="1.0"?><feed>{links}</feed>'.encode()
            else:
                body = feed["files"].get(self.path)
            self.send_response(404 if body is None else 200)
            self.send_header("Content-Length", str(len(body or b"")))
            self.end_headers()
            self.wfile.write(body or b"")

    stub = HTTPServer(("127.0.0.1", 0), Feed)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    here = os.path.realpath(TMP) + "/download"
    os.makedirs(here + "/web-dist")
    name = os.path.basename(SERVER)
    exe = os.path.join(here, name)
    shutil.copy2(SERVER, exe)
    for path, text in (("web-dist/index.html", "old page"), ("bgrep" + name[len("graviton-blood"):], "old search")):
        with open(f"{here}/{path}", "w") as f:
            f.write(text)
    env = {"GRAVITON_UPDATE_URL": f"http://127.0.0.1:{stub.server_address[1]}/releases.atom"}
    s = Server(3478, here, TMP + "/data4", env, exe)

    def ask(what, body):
        return s.req("POST", f"/api/runtime/updates/{what}", body)[1]["graviton"]

    def read(path):
        with open(f"{here}/{path}") as f:
            return f.read()

    def release(says="0.10.0", wrong_sum=False):
        """A release whose program is a script that only knows its version."""
        top, out = "graviton-blood-0.10.0-linux-x86_64", io.BytesIO()
        with tarfile.open(fileobj=out, mode="w:gz") as tar:
            for path, text in (("graviton-blood", f"#!/bin/sh\necho graviton-blood {says}\n"), ("bgrep", "new search"), ("web-dist/index.html", "new page")):
                info = tarfile.TarInfo(f"{top}/{path}")
                info.size, info.mode = len(text), 0o755
                tar.addfile(info, io.BytesIO(text.encode()))
        digest = "0" * 64 if wrong_sum else hashlib.sha256(out.getvalue()).hexdigest()
        base = "/releases/download/blood-v0.10.0/"
        feed["files"] = {base + top + ".tar.gz": out.getvalue(), base + "SHA256SUMS.txt": f"{digest}  {top}.tar.gz\n".encode()}

    try:
        s.up()
        g = ask("check", {})
        check("files kept apart are not replaced", g.get("latestVersion") == "0.10.0" and g["updateAvailable"] and not g["canUpdate"] and "Download" in g.get("cannotUpdateReason", ""), g)
        check("and applying says why", "web-dist" in s.req("POST", "/api/runtime/updates/apply", {"target": "graviton"})[1].get("error", ""))
        s.stop()
        s = Server(3478, here, TMP + "/data4", env, exe, web=here + "/web-dist")
        s.up()
        # Windows learns the program's own path a moment after the start.
        g = wait_for(lambda: (lambda r: r if r["canUpdate"] else None)(ask("check", {}))) or ask("check", {})
        check("newer release detected", g["source"] == "package" and g.get("latestVersion") == "0.10.0" and g["updateAvailable"] and g["canUpdate"] and "cannotUpdateReason" not in g, g)
        feed["tags"] = ["blood-v0.0.1"]
        g = ask("check", {})
        check("older release is no update", not g["updateAvailable"] and "cannotUpdateReason" not in g and not g.get("error"), g)
        feed["tags"] = ["v9.9.9"]
        g = ask("check", {})
        check("the original's releases do not count", not g["updateAvailable"] and "names no version" in g.get("error", ""), g)
        feed["tags"] = ["blood-v0.10.0"]
        if WINDOWS:
            return

        def untouched():
            with open(exe, "rb") as a, open(SERVER, "rb") as b:
                same = a.read() == b.read()
            return same and read("bgrep") == "old search" and read("web-dist/index.html") == "old page" and not os.path.exists(here + "/.update-new")

        want = {"target": "graviton"}
        g = ask("apply", want)
        check("missing download is reported", "could not be downloaded" in g.get("error", "") and untouched(), g)
        release(wrong_sum=True)
        g = ask("apply", want)
        check("wrong checksum is refused", "checksum" in g.get("error", "") and untouched(), g)
        release(says="0.3.0")
        g = ask("apply", want)
        check("wrong version is refused", "is not version" in g.get("error", "") and untouched(), g)

        release()
        sid = s.req("POST", "/api/sessions", {})[1]["id"]
        s.req("POST", f"/api/sessions/{sid}/prompt", {"prompt": "slow please"})
        check("chat is running", wait_for(lambda: s.req("GET", f"/api/sessions/{sid}")[1]["status"] == "running"))
        answer = {}
        job = threading.Thread(target=lambda: answer.update(ask("apply", want)))
        job.start()
        time.sleep(3)
        g = s.req("GET", "/api/runtime/updates")[1]["graviton"]
        check("a running chat is waited for", g["updating"] and job.is_alive() and read("web-dist/index.html") == "old page", g)
        s.req("POST", f"/api/sessions/{sid}/cancel", {})
        job.join(30)
        check("release installed", answer.get("lastUpdatedAt") and not answer.get("error") and not answer["updateAvailable"] and not answer["restarting"], answer)
        out = subprocess.run([exe, "--version"], capture_output=True, text=True).stdout
        check("program, search and page swapped", "0.10.0" in out and read("bgrep") == "new search" and read("web-dist/index.html") == "new page", out)
        check("old files kept aside, download removed", read(".update-old/web-dist/index.html") == "old page" and os.path.exists(here + "/.update-old/graviton-blood") and not os.path.exists(here + "/.update-new"), os.listdir(here))
        check("still serving after the swap", s.req("GET", "/api/health")[0] == 200)
    finally:
        s.stop()
        stub.shutdown()


def main():
    jobs = [threading.Thread(target=fn) for fn in (guard(main_server), guard(update_server), guard(install_server), guard(release_server))]
    for job in jobs:
        job.start()
    for job in jobs:
        job.join()
    shutil.rmtree(TMP, ignore_errors=True)
    print(f"\n{passed} passed, {failed} failed")
    return 1 if failed else 0


def guard(fn):
    def run():
        try:
            fn()
        except Exception as err:  # noqa: BLE001
            import traceback
            traceback.print_exc()
            check(f"{fn.__name__} finished", False, repr(err))
    return run


if __name__ == "__main__":
    sys.exit(main())

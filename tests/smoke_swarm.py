#!/usr/bin/env python3
"""Wave-2 smoke: swarm/subagents, updates, telemetry, resources, gzip.

Starts ./graviton-blood on port 3467 with tests/mock-agy.sh, no password,
trust-proxy on (per-IP buckets + Secure cookie), update URL pointing at a
local stub, telemetry endpoint at a local stub (opt-in only).
"""
import gzip
import http.client
import json
import os
import shutil
import socket
import subprocess
import sys
import urllib.parse
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import MOCK_AGY, MOCK_CLAUDE, SERVER, WINDOWS, private_file, tmp_base  # noqa: E402
BASE = ("127.0.0.1", 3467)
fails = []
telemetry_hits = []


def check(name, cond, extra=""):
    print(("ok  " if cond else "FAIL"), name, extra if not cond else "")
    if not cond:
        fails.append(name)


class Stub(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"tag_name": "v9.9.9"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        telemetry_hits.append(json.loads(self.rfile.read(n) or b"{}"))
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *a):
        pass


def req(method, path, body=None, headers=None):
    conn = http.client.HTTPConnection(*BASE, timeout=20)
    payload = json.dumps(body) if body is not None else None
    hdrs = {"Content-Type": "application/json"}
    hdrs.update(headers or {})
    conn.request(method, path, payload, hdrs)
    resp = conn.getresponse()
    data = resp.read()
    conn.close()
    try:
        parsed = json.loads(data or b"null")
    except Exception:
        parsed = data
    return resp.status, parsed, dict(resp.getheaders()), data


def wait_worker(parent, wid, want, timeout=15):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        _, snap, _, _ = req("GET", f"/api/sessions/{parent}/swarm")
        for w in snap.get("workers", []):
            if w["id"] == wid:
                last = w
                if w["status"] == want:
                    return w
        time.sleep(0.2)
    return last


def main():
    stub = HTTPServer(("127.0.0.1", 0), Stub)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    stub_url = f"http://127.0.0.1:{stub.server_address[1]}"
    tmp = tempfile.mkdtemp(prefix="gb-swarm-", dir=tmp_base("swarm"))
    ws = os.path.join(tmp, "ws")
    os.makedirs(ws)
    with open(os.path.join(ws, "hello.txt"), "w") as f:
        f.write("hello\n")
    env = dict(os.environ)
    env.update({
        "GRAVITON_TRUST_PROXY": "1",
        "GRAVITON_UPDATE_URL": stub_url + "/releases/latest",
        "GRAVITON_TELEMETRY_URL": stub_url + "/v1/ping",
        "TMPDIR": tmp_base("swarm"),
    })
    proc = subprocess.Popen(
        [SERVER, "--port", "3467",
         "--dir", ws, "--data-dir", os.path.join(tmp, "data"),
         "--agy-bin", MOCK_AGY,
         "--web-dir", os.path.join(ROOT, "web-dist")],
        cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                s, b, _, _ = req("GET", "/api/health")
                if s == 200:
                    break
            except OSError:
                time.sleep(0.1)
        # parent session
        s, parent, _, _ = req("POST", "/api/sessions", {"title": "coordinator"})
        pid = parent["id"]
        check("parent session", s == 201 and pid, str(parent)[:200])

        # subagent settings PUT persisted shape
        s, cfg, _, _ = req("PUT", "/api/runtime/subagents",
                           {"enabled": True, "defaultModel": "mock-model",
                            "maxConcurrent": 8, "defaultWorkspace": "inherit", "presets": [
                                {"id": "coder", "label": "Coder", "model": "mock-model"}]})
        bad = req("PUT", "/api/runtime/subagents", {"enabled": True, "defaultModel": "mock-model", "maxConcurrent": 99})
        check("subagents PUT refuses bad limits", bad[0] == 400 and "between 1 and 8" in bad[1]["error"], str(bad[1]))
        check("subagents PUT+runtime", s == 200 and cfg["config"]["enabled"] is True
              and cfg["config"]["maxConcurrent"] == 8 and "runtime" in cfg, str(cfg)[:300])
        s, cfg, _, _ = req("GET", "/api/runtime/subagents")
        check("subagents GET persisted", cfg["config"]["defaultModel"] == "mock-model")

        # spawn two workers (multi-session ACP on one mock child)
        s, r1, _, _ = req("POST", f"/api/sessions/{pid}/swarm/workers",
                          {"source": "cswarm", "name": "coder-1", "brief": "do the thing",
                           "preset": "coder", "role": "coder"})
        w1 = (r1.get("worker") or {}).get("id")
        check("spawn worker1", s == 201 and r1.get("ok") and w1, str(r1)[:300])
        s, r2, _, _ = req("POST", f"/api/sessions/{pid}/swarm/workers",
                          {"source": "cswarm", "name": "long-1", "brief": "slow please"})
        w2 = (r2.get("worker") or {}).get("id")
        check("spawn worker2", s == 201 and w2 and w2 != w1, str(r2)[:300])

        done = wait_worker(pid, w1, "waiting")
        check("worker1 done w/ summary", done and "from mock" in (done.get("summary") or ""),
              str(done)[:300])
        s, snap, _, _ = req("GET", f"/api/sessions/{pid}/swarm")
        check("snapshot shape", snap["totalWorkers"] == 2 and snap["sources"] == ["cswarm"]
              and snap["cswarmAvailable"] is True and len(snap["messages"]) >= 2
              and snap["totalTokens"] > 0, str(snap)[:300])
        s, subs, _, _ = req("GET", f"/api/sessions/{pid}/subagents")
        check("subagents list", len(subs["workers"]) == 2 and len(subs["entries"]) >= 2,
              str(subs)[:300])
        s, detail, _, _ = req("GET", f"/api/sessions/{pid}/swarm/workers/{w1}")
        check("worker detail turns", detail["worker"]["id"] == w1
              and detail["turns"] and "from mock" in detail["turns"][0]["response"],
              str(detail)[:300])
        s, detail, _, _ = req("GET", f"/api/sessions/{pid}/subagents/{w1}")
        check("subagent detail", detail["worker"]["workerName"] == "coder-1")

        # board post + message worker (new turn)
        s, r, _, _ = req("POST", f"/api/sessions/{pid}/swarm/board",
                         {"source": "cswarm", "message": "status?", "targetWorker": w1})
        check("board post", s == 200 and r["ok"], str(r)[:200])
        check("board post addressed", r["snapshot"]["messages"][-1]["text"] == f"@{w1} status?" and w1 in r["snapshot"]["messages"][-1]["mentions"], str(r["snapshot"]["messages"][-1]))
        s, r, _, _ = req("POST", f"/api/sessions/{pid}/swarm/workers/{w1}/message",
                         {"source": "cswarm", "message": "again"})
        check("worker message", s == 200 and r["ok"])
        wait_worker(pid, w1, "waiting")

        # kill slow worker, respawn it, kill-all
        s, r, _, _ = req("POST", f"/api/sessions/{pid}/swarm/workers/{w2}/kill",
                         {"source": "cswarm"})
        check("kill slow worker", s == 200 and r["worker"]["status"] == "killed", str(r)[:300])
        s, r, _, _ = req("POST", f"/api/sessions/{pid}/swarm/workers/{w2}/respawn",
                         {"brief": "quick now"})
        check("respawn worker", s == 200 and r["worker"]["status"] == "running", str(r)[:300])
        w2 = r["worker"]["id"]
        done = wait_worker(pid, w2, "waiting")
        check("respawned done", done is not None and done["status"] == "waiting", str(done))
        s, r, _, _ = req("POST", f"/api/sessions/{pid}/subagents/{w1}/kill", {})
        check("subagent kill", s == 200 and r["worker"]["status"] == "done", str(r)[:200])
        s, r, _, _ = req("POST", f"/api/sessions/{pid}/swarm/kill-all", {})
        check("kill-all", s == 200 and r["ok"])
        s, r, _, _ = req("GET", f"/api/sessions/{pid}/swarm/workers/nope")
        check("unknown worker 404", s == 404)

        # persisted swarm state file
        swarm_file = os.path.join(tmp, "data", "swarm.json")
        check("swarm.json persisted", os.path.exists(swarm_file)
              and len(json.load(open(swarm_file))["workers"]) == 3)

        # updates: check against stub, settings persisted, apply 501
        s, upd, _, _ = req("POST", "/api/runtime/updates/check", {})
        check("updates check latest", upd["graviton"]["latestVersion"] == "v9.9.9"
              and upd["graviton"]["updateAvailable"] is True
              and upd["graviton"]["canUpdate"] is False, str(upd)[:300])
        s, upd, _, _ = req("PUT", "/api/runtime/updates/settings",
                           {"autoUpdateGraviton": True})
        check("updates settings", upd["settings"]["autoUpdateGraviton"] is True)
        s, r, _, _ = req("POST", "/api/runtime/updates/apply", {"target": "graviton"})
        check("updates apply 501 honest", s == 501 and "never replaces itself" in r["error"],
              str(r))

        # telemetry: default off, opt-in active, payload shape, no early send
        s, tel, _, _ = req("GET", "/api/runtime/telemetry")
        check("telemetry default off", tel["enabled"] is False and tel["active"] is False
              and tel["endpointConfigured"] is True
              and set(tel["previewPayload"]) == {"installId", "version", "os", "arch", "node"},
              str(tel))
        s, tel, _, _ = req("PUT", "/api/runtime/telemetry", {"enabled": True})
        check("telemetry opt-in active", tel["enabled"] is True and tel["active"] is True)
        check("telemetry not sent immediately", len(telemetry_hits) == 0)
        s, tel, _, _ = req("PUT", "/api/runtime/telemetry", {"enabled": False})
        check("telemetry opt-out", tel["active"] is False)

        # resources complete shape
        # Windows samples in the background; the first answer may be empty.
        for _attempt in range(40):
            s, res, _, _ = req("GET", "/api/runtime/resources")
            if res["memory"]["totalBytes"] > 0:
                break
            time.sleep(0.25)
        check("resources shape", res["cpu"]["cores"] >= 1 and (WINDOWS or "loadAvg1m" in res["cpu"])
              and res["memory"]["totalBytes"] > 0 and res["sampledAt"] > 0
              and res.get("storage", {}).get("totalBytes", 0) > 0, str(res)[:300])

        # files/search (rg-backed) still string[]
        s, found, _, _ = req("GET", f"/api/files/search?cwd={urllib.parse.quote(ws)}&q=hello")
        check("files/search", s == 200 and "hello.txt" in found, str(found))

        # gzip static: real DEFLATE round-trip via python gzip (wave-3)
        assets = os.path.join(ROOT, "web-dist", "assets")
        js = sorted(f for f in os.listdir(assets) if f.endswith(".js"))[-1]
        s, _, hdrs, raw = req("GET", f"/assets/{js}",
                              headers={"Accept-Encoding": "gzip"})
        check("gzip content-encoding", hdrs.get("content-encoding") == "gzip"
              and hdrs.get("vary") == "Accept-Encoding", str(hdrs))
        plain = gzip.decompress(raw)
        on_disk = open(os.path.join(assets, js), "rb").read()
        check("gzip round-trip python", plain == on_disk,
              f"{len(plain)} vs {len(on_disk)}")
        gz_len = len(raw)
        s, _, hdrs, raw = req("HEAD", f"/assets/{js}",
                              headers={"Accept-Encoding": "gzip"})
        check("HEAD gzip content-length", int(hdrs.get("Content-Length", 0)) == gz_len < len(on_disk)
              and len(raw) == 0, str(hdrs))
        s, _, hdrs, raw = req("GET", f"/assets/{js}")
        check("identity without accept", "content-encoding" not in hdrs and raw == on_disk)

        # WS: system:resources + swarm:updated arrive
        sock = socket.create_connection(BASE, timeout=10)
        sock.sendall((f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:3467\r\n"
                      "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
                      "Sec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        sock.settimeout(8)
        try:
            while b"system:resources" not in buf:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
        except socket.timeout:
            pass
        check("ws system:resources", b"system:resources" in buf)
        req("POST", f"/api/sessions/{pid}/swarm/board",
            {"source": "cswarm", "message": "ping board"})
        buf = b""
        try:
            while b"swarm:updated" not in buf or b"subagent:board" not in buf:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
        except socket.timeout:
            pass
        check("ws swarm:updated+board", b"swarm:updated" in buf and b"subagent:board" in buf)
        sock.close()
    finally:
        proc.terminate()
        try:
            code = proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            code = proc.wait()
        check("clean shutdown", WINDOWS or code == 0, f"exit={code}")
        stub.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{'ALL OK' if not fails else 'FAILURES: ' + ', '.join(fails)}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Hardening: real gzip ratio, persisted auth sessions +
lockout across restart, body limits / 413 shape / 415, security
headers, Secure cookie via trust-proxy, perf sanity (100 sessions /
1000 messages seeded, static + sessions-list timings).

Starts ./graviton-blood on port 3479 with a UI password, trust-proxy
on, and a seeded data dir. Prints BENCH lines for PORTING.md.
"""
import gzip
import http.client
import json
import os
import shutil
import stat
import subprocess
import sys
import urllib.parse
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import MOCK_AGY, MOCK_CLAUDE, SERVER, WINDOWS, private_file, tmp_base  # noqa: E402
BASE = ("127.0.0.1", 3479)
PASSWORD = "hardening-smoke-password"
fails = []


def check(name, cond, extra=""):
    print(("ok  " if cond else "FAIL"), name, extra if not cond else "")
    if not cond:
        fails.append(name)


def req(method, path, body=None, headers=None, raw=None):
    conn = http.client.HTTPConnection(*BASE, timeout=30)
    payload = raw if raw is not None else (json.dumps(body) if body is not None else None)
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
    return resp.status, parsed, {k.lower(): v for k, v in resp.getheaders()}, data


def start(data_dir, ws_dir, home=None):
    env = dict(os.environ)
    if home:
        env["HOME"] = env["USERPROFILE"] = home
        env.pop("GRAVITON_DATA_DIR", None)
    env["GRAVITON_TRUST_PROXY"] = "1"
    env["TMPDIR"] = tmp_base("hard")
    proc = subprocess.Popen(
        [SERVER, "--port", "3479",
         "--dir", ws_dir, *(["--data-dir", data_dir] if data_dir else []),
         "--web-dir", os.path.join(ROOT, "web-dist"),
         "--agy-bin", MOCK_AGY,
         "--ui-password", PASSWORD],
        cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(100):
        try:
            status, _, _, _ = req("GET", "/api/auth/status")
            if status == 200:
                return proc
        except Exception:
            pass
        time.sleep(0.2)
    proc.kill()
    raise RuntimeError("server did not start")


def stop(proc):
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except Exception:
        proc.kill()


def login(ip, password=PASSWORD, proto=None):
    hdrs = {"X-Forwarded-For": ip}
    if proto:
        hdrs["X-Forwarded-Proto"] = proto
    return req("POST", "/api/auth/login", {"password": password}, hdrs)


def cookie_of(headers):
    raw = headers.get("set-cookie", "")
    return raw.split(";")[0] if raw else ""


def median_ms(fn, n=20):
    times = []
    for _ in range(n):
        t0 = time.perf_counter()
        fn()
        times.append((time.perf_counter() - t0) * 1000)
    times.sort()
    return times[len(times) // 2]


def main():
    tmp = tempfile.mkdtemp(prefix="gb-hard-", dir=tmp_base("hard"))
    data_dir = os.path.join(tmp, "data")
    ws_dir = os.path.join(tmp, "ws")
    os.makedirs(data_dir)
    os.makedirs(ws_dir)
    with open(os.path.join(ws_dir, "hello.txt"), "w") as f:
        f.write("hello hardening\n")

    # Seed 100 sessions x 10 turns (1000 messages) for perf sanity.
    sessions = []
    for sid in range(1, 101):
        turns = [{
            "id": f"turn-{sid}-{t}", "role": "assistant",
            "content": ("benchmark message body " * 20) + str(t),
            "status": "done", "created_at": 1700000000000,
        } for t in range(10)]
        sessions.append({
            "id": sid, "title": f"bench session {sid}", "turns": turns,
            "status": "idle", "model": "mock", "effort": "medium",
            "mode": "default", "cwd": ws_dir, "workspace_id": "default",
            "num_turns": 10, "total_tokens": 1000,
            "created_at": 1700000000000, "updated_at": 1700000000000,
        })
    with open(os.path.join(data_dir, "sessions.json"), "w") as f:
        json.dump(sessions, f)

    proc = start(data_dir, ws_dir)
    try:
        # --- security headers everywhere ---
        for path in ["/", "/api/auth/status", "/api/nope"]:
            _, _, hdrs, _ = req("GET", path)
            check(f"headers {path}",
                  hdrs.get("x-content-type-options") == "nosniff"
                  and hdrs.get("x-frame-options") == "DENY"
                  and "frame-ancestors 'none'" in hdrs.get("content-security-policy", "")
                  and hdrs.get("referrer-policy") == "no-referrer",
                  str(hdrs))

        # --- real gzip on the largest JS asset ---
        assets = os.path.join(ROOT, "web-dist", "assets")
        js = max((os.path.join(assets, n) for n in os.listdir(assets) if n.endswith(".js")),
                 key=os.path.getsize)
        name = os.path.basename(js)
        plain = open(js, "rb").read()
        status, _, hdrs, data = req("GET", f"/assets/{name}", headers={"Accept-Encoding": "gzip"})
        ratio = len(data) / len(plain)
        print(f"BENCH gzip {name} plain={len(plain)} gz={len(data)} ratio={ratio:.3f}")
        check("gzip content-encoding", status == 200 and hdrs.get("content-encoding") == "gzip")
        check("gzip round-trip vs python", gzip.decompress(data) == plain)
        check("gzip ratio < 40%", ratio < 0.40, f"ratio={ratio:.3f}")
        _, _, hdrs2, data2 = req("GET", f"/assets/{name}", headers={"Accept-Encoding": "gzip"})
        check("gzip cached identical", data2 == data)
        _, _, hdrs3, data3 = req("GET", f"/assets/{name}")
        check("identity without accept-encoding",
              "content-encoding" not in hdrs3 and data3 == plain)
        _, _, hdrs4, data4 = req("HEAD", f"/assets/{name}", headers={"Accept-Encoding": "gzip"})
        check("HEAD gzip content-length",
              hdrs4.get("content-length") == str(len(data)) and data4 == b"",
              str(hdrs4.get("content-length")))

        # --- body limits / 413 shape / 415 ---
        big_login = json.dumps({"password": "x" * 5000})
        status, body, _, _ = req("POST", "/api/auth/login", raw=big_login,
                                 headers={"X-Forwarded-For": "10.0.0.1"})
        check("login 4KiB cap 413", status == 413 and body == {"error": "Request body too large"},
              f"{status} {body}")
        status, body, _, _ = req("POST", "/api/sessions", raw='{"title":"' + "x" * (11 * 1024 * 1024) + '"}',
                                 headers={"Authorization": f"Bearer {PASSWORD}"})
        check("json 10MiB cap 413", status == 413
              and isinstance(body, dict) and body.get("error", "").startswith("Request body too large (max 10 MB)"),
              f"{status} {body}")
        status, body, _, _ = req("POST", "/api/ssh-hosts", raw='{"name":"' + "x" * 300000 + '"}',
                                 headers={"Authorization": f"Bearer {PASSWORD}"})
        check("ssh-host 256KiB cap 413", status == 413, f"{status} {body}")
        status, body, _, _ = req("POST", "/api/sessions", raw="title=x",
                                 headers={"Authorization": f"Bearer {PASSWORD}",
                                          "Content-Type": "text/plain"})
        check("415 wrong content-type", status == 415
              and body == {"error": "Content-Type must be application/json"}, f"{status} {body}")
        # Prompt route allows >10MiB (25MiB cap): 11MiB prompt to a
        # missing session must not 413 (404 from handler instead).
        status, body, _, _ = req("POST", "/api/sessions/99999/prompt",
                                 raw='{"prompt":"' + "x" * (11 * 1024 * 1024) + '"}',
                                 headers={"Authorization": f"Bearer {PASSWORD}"})
        check("prompt 25MiB cap not 413 at 11MiB", status != 413, f"{status}")

        # --- auth: login, Secure cookie, persistence file ---
        status, _, hdrs, _ = login("10.0.0.2", proto="https")
        cookie = cookie_of(hdrs)
        check("login ok + Secure via trust-proxy",
              status == 200 and cookie.startswith("graviton_auth=")
              and "; Secure" in hdrs.get("set-cookie", "")
              and "HttpOnly" in hdrs.get("set-cookie", "")
              and "SameSite=Strict" in hdrs.get("set-cookie", ""), str(hdrs.get("set-cookie")))
        token = cookie.split("=", 1)[1]
        check("token is 64 hex (urandom)", len(token) == 64)
        _, _, hdrs, _ = login("10.0.0.3", proto="http, https")
        check("no Secure when first proto hop http",
              "; Secure" not in hdrs.get("set-cookie", ""), str(hdrs.get("set-cookie")))
        auth_file = os.path.join(data_dir, "auth-sessions.json")
        check("auth file exists", os.path.exists(auth_file))
        if os.path.exists(auth_file):
            mode = stat.S_IMODE(os.stat(auth_file).st_mode)
            text = open(auth_file).read()
            check("auth file 0600", WINDOWS or mode == 0o600, oct(mode))
            check("auth file holds hash not token", token not in text and '"hash"' in text)
        _, body, _, _ = req("GET", "/api/auth/status", headers={"Cookie": cookie})
        check("status authenticated", body.get("authenticated") is True, str(body))

        # Download CSP sandbox must not be weakened by baseline headers.
        status, _, hdrs, data = req(
            "GET", f"/api/files/download?cwd={urllib.parse.quote(ws_dir)}&path=hello.txt",
            headers={"Cookie": cookie})
        check("download CSP sandbox preserved",
              status == 200 and "sandbox" in hdrs.get("content-security-policy", ""),
              f"{status} {hdrs.get('content-security-policy')}")

        # --- perf sanity ---
        auth = {"Authorization": f"Bearer {PASSWORD}"}
        status, body, _, _ = req("GET", "/api/sessions", headers=auth)
        check("100 seeded sessions listed", status == 200 and len(body) == 100,
              f"{status} {len(body) if isinstance(body, list) else body}")
        list_ms = median_ms(lambda: req("GET", "/api/sessions", headers=auth))
        static_ms = median_ms(lambda: req("GET", f"/assets/{name}",
                                          headers={"Accept-Encoding": "gzip"}))
        one_ms = median_ms(lambda: req("GET", "/api/sessions/50?compact=1", headers=auth))
        print(f"BENCH sessions-list-100 median={list_ms:.1f}ms static-gzip-cached median={static_ms:.1f}ms session-compact median={one_ms:.1f}ms")
        check("sessions list median < 500ms", list_ms < 500, f"{list_ms:.1f}ms")
        check("static gzip median < 200ms", static_ms < 200, f"{static_ms:.1f}ms")

        # --- lockout (persisted-ish) ---
        for _ in range(5):
            login("9.9.9.9", password="wrong")
        status, body, hdrs, _ = login("9.9.9.9", password="wrong")
        check("lockout 429 + Retry-After", status == 429 and "retry-after" in hdrs,
              f"{status} {hdrs}")
    finally:
        stop(proc)

    # --- restart: session + lockout survive ---
    proc = start(data_dir, ws_dir)
    try:
        _, body, _, _ = req("GET", "/api/auth/status", headers={"Cookie": cookie})
        check("auth session survives restart", body.get("authenticated") is True, str(body))
        status, _, hdrs, _ = login("9.9.9.9", password="wrong")
        check("lockout survives restart", status == 429, f"{status}")
        status, _, _, _ = login("10.0.0.9")
        check("other IP not locked out", status == 200, f"{status}")
        # Logout revokes, and revocation persists.
        status, _, _, _ = req("POST", "/api/auth/logout", {}, {"Cookie": cookie})
        check("logout ok", status == 200)
        _, body, _, _ = req("GET", "/api/auth/status", headers={"Cookie": cookie})
        check("revoked after logout", body.get("authenticated") is False, str(body))
    finally:
        stop(proc)

    proc = start(data_dir, ws_dir)
    try:
        _, body, _, _ = req("GET", "/api/auth/status", headers={"Cookie": cookie})
        check("revocation survives restart", body.get("authenticated") is False, str(body))
    finally:
        stop(proc)

    # --- no --data-dir: everything goes to the home folder ---
    home = os.path.join(tmp, "home")
    home_ws = os.path.join(tmp, "home-ws")
    os.makedirs(home)
    os.makedirs(home_ws)
    bearer = {"Authorization": f"Bearer {PASSWORD}"}
    in_root = os.path.exists(os.path.join(ROOT, ".graviton-blood"))
    try:
        proc = start(None, home_ws, home)
        try:
            status, made, _, _ = req("POST", "/api/sessions", {"title": "kept at home"}, bearer)
            check("chat made without --data-dir", status in (200, 201), str(made))
            time.sleep(1)
        finally:
            stop(proc)
        check("chats are in the home folder",
              os.path.isfile(os.path.join(home, ".graviton-blood", "sessions.json")))
        proc = start(None, home_ws, home)
        try:
            _, listed, _, _ = req("GET", "/api/sessions", headers=bearer)
            check("chat survives a restart without --data-dir",
                  any(x["title"] == "kept at home" for x in listed), str(listed))
        finally:
            stop(proc)
        check("nothing written in the project", os.listdir(home_ws) == [], str(os.listdir(home_ws)))
        check("nothing written where the server started",
              os.path.exists(os.path.join(ROOT, ".graviton-blood")) == in_root)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print("FAILURES:", fails if fails else "none")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())

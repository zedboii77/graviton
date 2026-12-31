#!/usr/bin/env python3
"""Sign-in methods, profiles and logout against the REAL agy (port 3471).

Needs `agy` 1.5.16+ on PATH, no account and no network: a dummy Gemini key
is enough for agy to open a conversation and list its models.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import SERVER, tmp_base  # noqa: E402

BASE = "http://127.0.0.1:3471"
FAILURES = []


def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + (f" {extra}" if extra and not cond else ""), flush=True)
    if not cond:
        FAILURES.append(name)


def req(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=40) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def user_skills():
    """Names in the user's global skill folders, which profiles link to."""
    return [sorted(os.listdir(p)) if os.path.isdir(p) else None for p in
            (os.path.expanduser("~/.gemini/config/skills"), os.path.expanduser("~/.gemini/antigravity-cli/skills"))]


def runtime_until(pred, seconds=20):
    end = time.time() + seconds
    while True:
        rt = req("GET", "/api/runtime")[1]
        if pred(rt) or time.time() > end:
            return rt
        time.sleep(0.3)


def settings(rt):
    with open(rt["settingsPath"], encoding="utf8") as f:
        return json.load(f)


def wait_port_free():
    """A killed server's listening socket can outlive it by some milliseconds."""
    for _ in range(100):
        with socket.socket() as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", 3471))
                return
            except OSError:
                time.sleep(0.05)
    raise SystemExit("port 3471 stayed in use")


def start(tmp):
    log = open(os.path.join(tmp, "server.log"), "ab")
    proc = subprocess.Popen([SERVER, "--port", "3471", "--dir", os.path.join(tmp, "ws"), "--data-dir", os.path.join(tmp, "data")],
                            stdout=log, stderr=log, cwd=ROOT)
    for _ in range(80):
        try:
            req("GET", "/api/health")
            return proc
        except OSError:
            time.sleep(0.1)
    raise SystemExit("server did not start")


def main():
    if not shutil.which("agy"):
        print("SKIP agy is not installed")
        return 0
    tmp = tempfile.mkdtemp(prefix="auth-", dir=tmp_base("auth"))
    os.makedirs(os.path.join(tmp, "ws"))
    skills_before = user_skills()
    proc = start(tmp)
    try:
        rt = runtime_until(lambda r: r["authRequired"])
        check("signed out is reported", rt["authRequired"] and "Sign in" in rt.get("authHint", ""), str(rt)[:300])
        check("fallback models offered", rt["modelsSource"] == "fallback" and len(rt["availableModels"]) > 3)

        s, env = req("POST", "/api/runtime/env", {"authMethod": "gemini-api-key"})
        check("key method without key says so", s == 200 and "API key" in env["runtime"].get("authConfigIssue", ""), str(env)[:200])
        s, env = req("POST", "/api/runtime/env", {"geminiApiKey": "dummy-key-123"})
        check("key accepted, never echoed", s == 200 and env["hasGeminiApiKey"] and "dummy-key" not in json.dumps(env))
        rt = runtime_until(lambda r: r["modelsSource"] == "account")
        check("agy started with the API key", rt["modelsSource"] == "account" and not rt["authRequired"], str(rt)[:300])
        check("settings.json names the method", settings(rt)["auth"]["type"] == "gemini-api-key")
        on_disk = "".join(open(os.path.join(d, f), encoding="utf8", errors="replace").read()
                          for d, _, fs in os.walk(os.path.join(tmp, "data")) if "antigravity" not in d for f in fs)
        check("key is not on disk", "dummy-key-123" not in on_disk)

        s, out = req("POST", "/api/runtime/env", {"authMethod": "nope"})
        check("unknown method refused", s == 400)
        s, out = req("POST", "/api/runtime/env", {"gcpProject": "bad project"})
        check("bad project refused", s == 400)

        first = rt["profilePath"]
        s, made = req("POST", "/api/agy/profiles", {"name": "Work", "activate": True})
        check("profile created and active", s == 201 and made["profile"]["active"], str(made)[:200])
        rt = runtime_until(lambda r: r["modelsSource"] == "account")
        check("agent moved to the new profile", rt["profilePath"] != first and rt["modelsSource"] == "account"
              and any(n not in ("settings.json", "skills") for n in os.listdir(os.path.dirname(rt["settingsPath"]))),
              str(os.listdir(os.path.dirname(rt["settingsPath"]))))
        check("duplicate name refused", req("POST", "/api/agy/profiles", {"name": "work"})[0] == 409)
        pid = made["profile"]["id"]
        s, out = req("POST", f"/api/agy/profiles/{pid}/logout", {})
        check("native logout", s == 200 and out.get("ok") is True, str(out)[:300])
        s, out = req("POST", "/api/agy/profiles/default/activate", {})
        check("switch back", s == 200 and out["activeProfileId"] == "default")
        s, out = req("DELETE", f"/api/agy/profiles/{pid}")
        check("profile deleted with its folder", s == 200 and not os.path.exists(made["profile"]["profilePath"]), str(out)[:200])
        check("the user's own skills survive", user_skills() == skills_before, str(user_skills()))

        s, _ = req("POST", "/api/runtime/env", {"authMethod": "agent-platform", "gcpProject": "my-proj", "gcpLocation": "global"})
        rt = runtime_until(lambda r: os.path.exists(r["settingsPath"]) and settings(r).get("gcp"), 10)
        check("project and location reach agy", settings(rt).get("gcp") == {"project": "my-proj", "location": "global"}
              and settings(rt)["auth"]["type"] == "agent-platform", str(settings(rt)))
        proc.kill()
        proc.wait()
        wait_port_free()
        proc = start(tmp)
        rt = req("GET", "/api/runtime")[1]
        check("method survives a restart", rt["authMethod"] == "agent-platform" and rt["gcpProject"] == "my-proj")
    finally:
        proc.kill()
        proc.wait()
        time.sleep(0.5)
        shutil.rmtree(tmp, ignore_errors=True)
    print("FAILURES:", FAILURES or "none")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())

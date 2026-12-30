#!/usr/bin/env python3
"""Wave-2 B smoke: Claude accounts/sign-in/chat, SSH hosts, secrets.

Starts ./graviton-blood on port 3466 with tests/mock-claude.js as the
Claude CLI, a password, and a temp data dir under ~/workspace/.tmp-css.
Asserts shapes, persistence file modes (0600), and that secret values
never appear in any response. Prints PASS/FAIL per check.
"""
import json
import os
import stat
import subprocess
import sys
import time
import urllib.request
import urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tests"))
from platform_paths import CLAUDE_SIGNED_IN, MOCK_AGY, MOCK_CLAUDE, SERVER, WINDOWS, private_file, tmp_base  # noqa: E402
TMP = tmp_base("css-smoke")
PORT = 3466
BASE = f"http://127.0.0.1:{PORT}"
PW = "smoke-password"
SECRET = "sk-ant-SMOKESECRET-12345"
SSH_PW = "ssh-SMOKESECRET-6789"
TOKEN = "ghp_SMOKESECRET_abcdef"

passed = failed = 0
bodies = []


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS {name}")
    else:
        failed += 1
        print(f"FAIL {name} {extra}")


def req(method, path, body=None, auth=True):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    if data:
        r.add_header("Content-Type", "application/json")
    if auth:
        r.add_header("x-graviton-password", PW)
    try:
        with urllib.request.urlopen(r, timeout=20) as resp:
            text = resp.read().decode()
            bodies.append(text)
            return resp.status, json.loads(text) if text else {}
    except urllib.error.HTTPError as e:
        text = e.read().decode()
        bodies.append(text)
        try:
            return e.code, json.loads(text)
        except Exception:
            return e.code, {"raw": text}
    except urllib.error.URLError:
        return 0, {}


def wait_for(fn, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(0.25)
    return None


def main():
    subprocess.run(["rm", "-rf", TMP], check=False)
    os.makedirs(TMP + "/data", exist_ok=True)
    os.makedirs(TMP + "/home/.ssh", exist_ok=True)
    with open(TMP + "/home/.ssh/config", "w") as f:
        f.write("Host prod\n  HostName 10.0.0.5\n  User deploy\n  Port 2222\n"
                "  IdentityFile ~/.ssh/prod_key\nHost *.wild\n  User nobody\n")
    os.remove(CLAUDE_SIGNED_IN)
    env = dict(os.environ)
    env.update({
        "HOME": TMP + "/home",
        "GRAVITON_PASSWORD": PW,
        "GRAVITON_SSH_CONFIG": TMP + "/home/.ssh/config",
        "TMPDIR": tmp_base("css"),
    })
    proc = subprocess.Popen(
        [SERVER, "--port", str(PORT),
         "--dir", ROOT, "--data-dir", TMP + "/data",
         "--claude-bin", MOCK_CLAUDE,
         "--agy-bin", MOCK_AGY],
        cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        ok = wait_for(lambda: req("GET", "/api/health", auth=False)[0] == 200, 20)
        check("server up", bool(ok))
        check("unauthorized gated", req("GET", "/api/claude", auth=False)[0] == 401)

        # --- Claude status/accounts/env ---
        code, st = req("GET", "/api/claude")
        check("claude off starts nothing", code == 200 and st["installed"] and "version" not in st and not st["ready"], str(st)[:300])
        code, st = req("POST", "/api/claude", {"enabled": True})
        check("claude status installed", code == 200 and st["installed"] and st["version"] == "2.1.327" and st["versionOk"], str(st)[:300])
        check("claude status not signed in", st["signedIn"] is False and st["ready"] is False)
        check("claude default account", st["accounts"][0]["id"] == "default" and st["activeAccountId"] == "default")
        code, made = req("POST", "/api/claude/accounts", {"name": "Work"})
        acct = made.get("account", {})
        check("account create", code == 201 and acct.get("id", "").startswith("acct-") and "claude-accounts" in acct.get("configDir", ""), str(made)[:300])
        aid = acct["id"]
        check("account duplicate 409", req("POST", "/api/claude/accounts", {"name": "work"})[0] == 409)
        code, st = req("POST", f"/api/claude/accounts/{aid}/env", {"name": "ANTHROPIC_API_KEY", "value": SECRET})
        names = [a["envNames"] for a in st["accounts"] if a["id"] == aid][0]
        check("env set names only", code == 200 and names == ["ANTHROPIC_API_KEY"])
        check("env reserved rejected", req("POST", f"/api/claude/accounts/{aid}/env", {"name": "CLAUDE_CONFIG_DIR", "value": "/x"})[0] == 400)
        req("POST", "/api/claude", {"enabled": True})
        code, st = req("POST", f"/api/claude/accounts/{aid}/activate", {})
        check("activate + api-key signedIn", code == 200 and st["activeAccountId"] == aid and st["signedIn"] is True and st["ready"] is True, str(st)[:300])
        code, st = req("PATCH", f"/api/claude/accounts/{aid}", {"name": "Work 2"})
        check("rename", code == 200 and any(a["name"] == "Work 2" for a in st["accounts"]))
        check("install refused for a given CLI", req("POST", "/api/claude/install", {})[0] == 409)
        check("install cancel", req("POST", "/api/claude/install/cancel", {})[0] == 200)

        # --- Claude sign-in (default account) ---
        req("POST", "/api/claude/accounts/default/activate", {})
        code, si = req("POST", "/api/claude/signin/start", {"accountId": "default", "method": "claudeai"})
        check("signin awaiting-code + url", code == 200 and si.get("phase") == "awaiting-code" and "claude.ai" in si.get("authorizationUrl", ""), str(si))
        check("signin bad method", req("POST", "/api/claude/signin/start", {"method": "nope"})[0] in (400, 409))
        code, si = req("POST", "/api/claude/signin/submit", {"code": "mock-code-123"})
        check("signin submit verifying", code == 200 and si.get("phase") == "verifying", str(si))
        si = wait_for(lambda: (lambda s: s if s.get("phase") in ("success", "error") else None)(req("GET", "/api/claude/signin/status")[1]))
        check("signin success", bool(si) and si["phase"] == "success", str(si))
        st = wait_for(lambda: (lambda s: s if s["ready"] else None)(req("GET", "/api/claude")[1])) or {"signedIn": False}
        check("signed in after login", st["signedIn"] is True and st.get("email") == "mock@example.com", str(st)[:300])
        code, st = req("POST", "/api/claude/accounts/default/signout", {})
        check("signout", code == 200 and st["signedIn"] is False, str(st)[:200])
        open(CLAUDE_SIGNED_IN, "w").close()
        code, st = req("POST", "/api/claude/refresh", {})
        check("refresh sees a terminal sign-in", code == 200 and st["ready"] and st["modelCount"] == 3, str(st)[:300])

        # --- Claude chat turn ---
        code, st = req("POST", "/api/claude", {"enabled": True})
        check("claude enabled on request", code == 200 and st["enabled"] is True, str(st)[:200])
        code, sess = req("POST", "/api/sessions", {"title": "claude chat", "model": "claude:sonnet", "provider": "claude"})
        sid = sess["id"]
        code, sess = req("POST", f"/api/sessions/{sid}/prompt", {"prompt": "say hello"})
        check("prompt accepted running", code == 200 and sess["status"] == "running", str(sess)[:200])
        done = wait_for(lambda: (lambda s: s if s.get("status") in ("idle", "error") else None)(req("GET", f"/api/sessions/{sid}")[1]), 20)
        turns = done["turns"] if done else []
        assistant = [t for t in turns if t["role"] == "assistant"]
        check("claude turn done", bool(done) and done["status"] == "idle" and assistant and assistant[0]["status"] == "done", str(done)[:400])
        check("claude turn text streamed", bool(assistant) and assistant[0]["content"] == "Hello \n\nfrom mock claude", str(assistant)[:300])
        check("claude tool mapped", bool(assistant) and assistant[0]["toolCalls"] and assistant[0]["toolCalls"][0]["name"] == "Read" and assistant[0]["toolCalls"][0]["status"] == "done")
        check("claude usage", bool(assistant) and assistant[0].get("usage", {}).get("totalTokens") == 15, str(assistant)[:300])

        # --- SSH hosts ---
        code, host = req("POST", "/api/ssh-hosts", {"name": "prod", "host": "127.0.0.1", "port": 9,
                                                    "username": "deploy", "authType": "password", "password": SSH_PW})
        check("ssh create", code == 200 and host.get("hasPassword") is True and "password" not in host, str(host)[:300])
        hid = host["id"]
        check("ssh duplicate 409", req("POST", "/api/ssh-hosts", {"name": "PROD", "host": "x.example", "username": "u", "authType": "agent"})[0] == 409)
        check("ssh injection rejected", req("POST", "/api/ssh-hosts", {"name": "evil", "host": "-oProxyCommand=id", "username": "u", "authType": "agent"})[0] == 400)
        check("ssh bad port rejected", req("POST", "/api/ssh-hosts", {"name": "evil2", "host": "x.example", "port": 70000, "username": "u", "authType": "agent"})[0] == 400)
        code, hosts = req("GET", "/api/ssh-hosts")
        check("ssh list", code == 200 and len(hosts) == 1)
        code, cand = req("GET", "/api/ssh-hosts/discover-config")
        check("ssh discover", code == 200 and len(cand) == 1 and cand[0]["name"] == "prod" and cand[0]["alreadyExists"] is True and cand[0]["port"] == 2222, str(cand))
        code, host = req("PUT", f"/api/ssh-hosts/{hid}", {"name": "prod", "host": "127.0.0.1", "port": 9,
                                                          "username": "deploy", "authType": "password", "notes": "test box"})
        check("ssh update keeps password", code == 200 and host["hasPassword"] is True and host.get("notes") == "test box")
        code, result = req("POST", f"/api/ssh-hosts/{hid}/test", {})
        check("ssh test honest failure", code == 200 and result["ok"] is False and result["host"]["lastTestOk"] is False and "error" in result, str(result)[:300])
        code, _ = req("DELETE", f"/api/ssh-hosts/{hid}")
        check("ssh delete", code == 200 and req("GET", "/api/ssh-hosts")[1] == [])

        # --- Secrets: request card ---
        code, made = req("POST", "/api/secrets/request", {"kind": "request", "sessionId": "s1",
                                                          "label": "GitHub token", "reason": "push"})
        rid = made.get("id", "")
        check("secret request created", code == 201 and rid.startswith("sec-"), str(made)[:200])
        code, pending = req("GET", "/api/secrets/pending?sessionId=s1")
        check("secret pending listed", code == 200 and len(pending) == 1 and pending[0]["title"] == "GitHub token")
        code, ans = req("POST", f"/api/secrets/{rid}/answer", {"value": TOKEN})
        check("secret answer saved", code == 200 and ans["status"] == "saved")
        code, result = req("GET", f"/api/secrets/requests/{rid}")
        sfile = result.get("result", {}).get("file", "")
        check("secret result file only", code == 200 and result["status"] == "saved" and sfile and TOKEN not in json.dumps(result), str(result)[:200])
        check("secret file 0600 + content", bool(sfile) and private_file(sfile)
              and open(sfile).read() == TOKEN)
        check("secret result one-shot", req("GET", f"/api/secrets/requests/{rid}")[0] == 404)

        # --- Secrets: run card with save + redaction ---
        code, made = req("POST", "/api/secrets/bridge/run",
                         {"sessionId": "s1", "program": "sh", "args": ["-c", "echo token is $MY_TOKEN"],
                          "reason": "demo", "inputs": [{"env": "MY_TOKEN", "label": "Token"}]})
        rid = made.get("id", "")
        check("secret run pending", code == 201 and made["request"]["missingEnvs"] == ["MY_TOKEN"], str(made)[:300])
        code, ans = req("POST", f"/api/secrets/{rid}/answer",
                        {"values": {"MY_TOKEN": TOKEN}, "saveGlobally": ["MY_TOKEN"], "remember": ["MY_TOKEN"]})
        check("secret run submitted", code == 200 and ans["status"] == "submitted")
        result = wait_for(lambda: (lambda r: r if r.get("status") == "ran" else None)(req("GET", f"/api/secrets/requests/{rid}")[1]))
        out = result["result"]["stdout"] if result else ""
        check("secret run executed + redacted", bool(result) and "[secret:MY_TOKEN]" in out and TOKEN not in out, str(result)[:300])

        # --- Secrets: saved reuse + forget-saved on card ---
        code, made = req("POST", "/api/secrets/request",
                         {"kind": "run", "sessionId": "s2", "program": "true", "args": [],
                          "reason": "again", "inputs": [{"env": "MY_TOKEN", "label": "Token"}]})
        rid = made.get("id", "")
        check("saved secret offered", code == 201 and made["request"]["savedEnvs"] == ["MY_TOKEN"]
              and made["request"]["savedGlobalEnvs"] == ["MY_TOKEN"], str(made)[:300])
        check("unconfirmed saved 409", req("POST", f"/api/secrets/{rid}/answer", {"values": {}})[0] == 409)
        code, card = req("POST", f"/api/secrets/{rid}/forget-saved", {"env": "MY_TOKEN"})
        check("forget-saved moves to missing", code == 200 and card["missingEnvs"] == ["MY_TOKEN"] and card["savedEnvs"] == [], str(card)[:300])
        code, ans = req("POST", f"/api/secrets/{rid}/answer", {"declined": True})
        check("decline", code == 200 and ans["status"] == "declined")
        result = req("GET", f"/api/secrets/requests/{rid}")[1]
        check("declined result", result["status"] == "declined")

        # --- persistence modes + non-leak ---
        for name in ["provider-credentials.json"]:
            path = os.path.join(TMP, "data", name)
            check(f"{name} 0600", os.path.exists(path) and private_file(path))
        joined = "\n".join(bodies)
        check("no secret in any response", SECRET not in joined and SSH_PW not in joined and TOKEN not in joined)
        check("account env unset", req("POST", f"/api/claude/accounts/{aid}/env", {"name": "ANTHROPIC_API_KEY", "value": None})[0] == 200)
        code, st = req("DELETE", f"/api/claude/accounts/{aid}")
        check("account delete", code == 200 and all(a["id"] != aid for a in st["accounts"]))
        check("default delete rejected", req("DELETE", "/api/claude/accounts/default")[0] == 400)
        check("claude.json persisted", os.path.exists(os.path.join(TMP, "data", "claude.json")))
        check("ssh-hosts.json persisted", os.path.exists(os.path.join(TMP, "data", "ssh-hosts.json")))
    finally:
        proc.terminate()
        try:
            out, _ = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, _ = proc.communicate()
        log = out.decode(errors="replace")
        check("no secret in server log", SECRET not in log and SSH_PW not in log and TOKEN not in log)
    # A given CLI that is not there: nothing is installed in its place.
    proc2 = subprocess.Popen(
        [SERVER, "--port", str(PORT),
         "--dir", ROOT, "--data-dir", TMP + "/data",
         "--claude-bin", "/nonexistent/claude",
         "--agy-bin", MOCK_AGY],
        cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        wait_for(lambda: req("GET", "/api/health", auth=False)[0] == 200, 20)
        code, body = req("POST", "/api/claude/install", {})
        check("install missing given CLI", code == 409 and "/nonexistent/claude" in body.get("error", ""), str(body)[:200])
        code, body = req("POST", "/api/claude/signin/start", {"accountId": "default", "method": "claudeai"})
        check("signin missing 502", code == 502 and body.get("phase") == "error", str(body)[:200])
        code, st = req("GET", "/api/claude")
        check("restart persistence + not installed", code == 200 and st["installed"] is False and len(st["accounts"]) == 1)
    finally:
        proc2.terminate()
        try:
            proc2.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            proc2.kill(); proc2.communicate()
    print(f"\n{passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

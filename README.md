# Graviton (Blood)

A rewrite of [Graviton](https://github.com/zedboii77/graviton) — the WebUI
for Google Antigravity CLI (`agy`) over the Agent Client Protocol (ACP) —
in the [Blood](https://github.com/anomalyco/blood) programming language.

**Keep the UI, rewrite the backend.** The original React frontend is kept
as-is (source in [`web/`](web/), built in [`web-dist/`](web-dist/)) and
served by the Blood server, which implements everything it expects.
[PORTING.md](PORTING.md) lists the few
deliberate differences and what has and has not been checked.
Made for Windows and Linux; macOS is untested.

> Blood is early pre-alpha (pinned here to **0.0.28**) with no backward
> compatibility before 1.0, and its crypto/TLS are unaudited. Treat this
> as an experimental port, not a production replacement — yet.

## Download

Ready builds for 64-bit Linux and Windows are on the
[releases page](https://github.com/zedboii77/graviton/releases) (the ones
named `blood-v…`). Unpack one and start it from its folder:

```sh
./graviton-blood --dir /path/to/your/project
# open http://127.0.0.1:3456
```

The Linux build runs on any distribution. The Windows build needs the
[Visual C++ runtime](https://aka.ms/vs/17/release/vc_redist.x64.exe), which
most PCs have.

On its first start Graviton installs `agy` when the server has none, with
Google's own installer (Linux needs `bash`, and `curl` or `wget`). It goes into
`~/.local/bin` (`%LOCALAPPDATA%\agy\bin` on Windows) and works right away;
new shells find it on PATH too. Then sign in under Settings → Account. To
install nothing, set `GRAVITON_AGY_INSTALL=0` or name your own with `--agy-bin`.

A downloaded Graviton looks for a newer release a minute after it starts and
every 6 hours, and says so under Settings → System and updates. **Update** there
downloads it, checks its SHA-256 checksum, waits until no chat is running and
swaps the program, `bgrep` and `web-dist`; the old ones stay in `.update-old`.
A systemd service then restarts by itself (as another user than root it needs
passwordless `sudo`); otherwise start Graviton again. The same page can switch on
automatic updates. Graviton must be allowed to write to its own folder.

## Build it yourself

Install Blood 0.0.28 first. Linux needs Clang 16 or newer:

```sh
curl -fsSL https://blood-lang.org/install.sh | sh
export PATH="$HOME/.blood/bin:$PATH"
```

Windows needs the Visual Studio C++ Build Tools and Blood's
[Windows installer](https://github.com/anomalyco/blood/blob/HEAD/docs/windows-bootstrap.md).
Run the commands below in Git Bash and write `graviton-blood.exe` for
`graviton-blood`.

```sh
git clone -b feat/blood-rewrite https://github.com/zedboii77/graviton.git graviton-blood
cd graviton-blood
blood build -o ./graviton-blood
scripts/build-search.sh              # optional: bundled code search (else `rg`)
./graviton-blood --port 3456 --dir /path/to/your/project
# open http://127.0.0.1:3456
```

Or run without building a binary first:

```sh
blood run -- --port 3456 --dir /path/to/your/project
```

It works with `agy`, with the Claude CLI (it can install it), or with any
OpenAI-compatible provider through `agy`. Files, terminal and notes need
none of them.

Tests: the unit tests, then the end-to-end suites, which use scripted
agents and need Python 3, Node and a built server:

```sh
blood test
for t in tests/smoke*.py; do python3 $t || break; done
```

Rebuild the UI after changing `web/` (needs Node; the first run installs
its packages):

```sh
scripts/build-web.sh
```

If `web-dist/` is missing, the server falls back to a minimal embedded
page (`ui.blood`) so the API stays reachable.

## CLI

| Flag | Env | Default |
| --- | --- | --- |
| `--port <number>` | `GRAVITON_PORT` | `3456` |
| `--host <address>` | `GRAVITON_HOST` | `127.0.0.1` |
| `--dir <path>` | `GRAVITON_CWD` | `.` |
| `--data-dir <path>` | `GRAVITON_DATA_DIR` | `~/.graviton-blood` |
| `--web-dir <path>` | `GRAVITON_WEB_DIR` | `./web-dist` |
| `--agy-bin <path>` | `GRAVITON_AGY_BIN` | `agy` |
| `--claude-bin <path>` | `GRAVITON_CLAUDE_BIN` | `claude` |
| `--ui-password <secret>` | `GRAVITON_PASSWORD` | _(none)_ |
| `--ui-password-file <path>` | `GRAVITON_PASSWORD_FILE` | _(none)_ |
| | `GRAVITON_MAX_UPLOAD_BYTES`, `GRAVITON_MAX_ZIP_BYTES` | 2 GB |
| | `GRAVITON_AGY_INSTALL` | `1`; `0` never installs a missing `agy` |
| | `GRAVITON_RG_BIN` | bundled `bgrep`, else `rg` |
| | `GRAVITON_UPDATE_URL` | this repository's releases; `off` never looks (downloads only) |
| | `GRAVITON_TELEMETRY_URL` | _(none; telemetry is off)_ |

Chats, settings, sign-ins, keys and saved secrets are kept in the data
folder: `.graviton-blood` in your home folder (`%USERPROFILE%` on Windows)
unless `--data-dir` names another. Give each server its own folder when you
run more than one at a time. If you point it inside a project, never commit
that folder.

Coming from the original Graviton? Stop it, then copy its chats, projects,
settings and sign-ins with
`python3 scripts/import-original.py --dir /path/to/your/project`.

Binding a non-loopback host without a password is refused. The WebUI
logs in with a cookie session (`POST /api/auth/login`); API clients may
instead send `x-graviton-password: <secret>` or
`Authorization: Bearer <secret>`. The Gemini API key is kept in memory
only. Other provider keys, SSH logins and saved secrets are stored
unencrypted in the data folder, readable only by you (on Windows by whoever
may open that folder); none is ever sent back to the browser. Auth sessions
persist across restarts (only token hashes, in a 0600
`auth-sessions.json`; 7 d absolute / 24 h idle expiry), as do per-IP
login lockouts.

## TLS / reverse proxy

Blood's TLS is unaudited pre-alpha; do not expose this server's plain
HTTP directly. Terminate TLS at a reverse proxy (Caddy, nginx, …) on
the same host and proxy to loopback, e.g. Caddy:

```
graviton.example.com {
    reverse_proxy 127.0.0.1:3456
}
```

Run the server with `GRAVITON_TRUST_PROXY=1` so per-IP login lockout
uses the first `X-Forwarded-For` hop and the auth cookie gets
`Secure` when the first `X-Forwarded-Proto` hop is `https` (or force
it with `GRAVITON_COOKIE_SECURE=1`). Only enable trust-proxy when the
proxy is the sole ingress and overwrites those headers — otherwise
clients can spoof them. WebSocket upgrades (`/ws`) must be proxied
too (Caddy and nginx `proxy_http_version 1.1` + Upgrade headers do
this). Keep `--host 127.0.0.1` (default) so only the proxy can reach
the backend.

## Code

[PORTING.md](PORTING.md#how-it-works) explains how the server works and
what each file is for.

## License

MIT — see [LICENSE](LICENSE). The frontend in `web/` and `web-dist/` is
the original Graviton's (also MIT).

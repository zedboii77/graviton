# Graviton (Blood)

A rewrite of [Graviton](https://github.com/zedboii77/graviton) — the WebUI
for Google Antigravity CLI (`agy`) over the Agent Client Protocol (ACP) —
in the [Blood](https://github.com/anomalyco/blood) programming language.

**Keep the UI, rewrite the backend.** The original React frontend is kept
as-is (source in [`web/`](web/), built in [`web-dist/`](web-dist/)) and
served by the Blood server, which implements everything it expects
([CONTRACT.md](CONTRACT.md)). [PORTING.md](PORTING.md) lists the few
deliberate differences and what has and has not been checked.
Made for Windows and Linux; macOS is untested.

> Blood is early pre-alpha (pinned here to **0.0.28**) with no backward
> compatibility before 1.0, and its crypto/TLS are unaudited. Treat this
> as an experimental port, not a production replacement — yet.

## Quick start

```sh
# Install Blood (https://blood-lang.org)
curl -fsSL https://blood-lang.org/install.sh | sh
export PATH="$HOME/.blood/bin:$PATH"

blood check                # typecheck
blood test                 # unit tests
blood build -o ./graviton-blood      # graviton-blood.exe on Windows
scripts/build-search.sh              # optional: bundled code search (else `rg`)
./graviton-blood --port 3456 --dir /path/to/your/project --data-dir ./data
# open http://127.0.0.1:3456
```

Or run without building a binary first:

```sh
blood run -- --port 3456 --dir /path/to/your/project --data-dir ./data
```

It works with `agy`, with the Claude CLI (it can install it), or with any
OpenAI-compatible provider through `agy`. Files, terminal and notes need
none of them.

The end-to-end suites use scripted agents and need Python and Node:

```sh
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
| `--data-dir <path>` | `GRAVITON_DATA_DIR` | _(in-memory only)_ |
| `--web-dir <path>` | `GRAVITON_WEB_DIR` | `./web-dist` |
| `--agy-bin <path>` | `GRAVITON_AGY_BIN` | `agy` |
| `--claude-bin <path>` | `GRAVITON_CLAUDE_BIN` | `claude` |
| `--ui-password <secret>` | `GRAVITON_PASSWORD` | _(none)_ |
| `--ui-password-file <path>` | `GRAVITON_PASSWORD_FILE` | _(none)_ |
| | `GRAVITON_MAX_UPLOAD_BYTES`, `GRAVITON_MAX_ZIP_BYTES` | 2 GB |
| | `GRAVITON_RG_BIN` | bundled `bgrep`, else `rg` |
| | `GRAVITON_UPDATE_URL` | _(none; for installs without git)_ |
| | `GRAVITON_TELEMETRY_URL` | _(none; telemetry is off)_ |

Binding a non-loopback host without a password is refused. The WebUI
logs in with a cookie session (`POST /api/auth/login`); API clients may
instead send `x-graviton-password: <secret>` or
`Authorization: Bearer <secret>`. The Gemini API key is kept in memory
only; other provider keys, SSH and saved secrets are files only you can
read in the data folder, and none is ever sent back. Auth sessions persist across
restarts when `--data-dir` is set (only token hashes, in a 0600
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

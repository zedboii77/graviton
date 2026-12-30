# Graviton (Blood)

A rewrite of [Graviton](https://github.com/zedboii77/graviton) — the WebUI
for Google Antigravity CLI (`agy`) over the Agent Client Protocol (ACP) —
in the [Blood](https://github.com/anomalyco/blood) programming language.

**Keep the UI, rewrite the backend.** The original React/Vite frontend is
kept as-is: its built dist is vendored in [`web-dist/`](web-dist/)
(30 files, 1.4 MB; see `web-dist/ATTRIBUTION.md`) and served by the Blood
server, which implements the frontend's REST + WebSocket contract
([CONTRACT.md](CONTRACT.md)). This is a **separate repository** from the
original TypeScript Graviton; the original is untouched. See
[PORTING.md](PORTING.md) for coverage (117/119 contract routes implemented;
the only stubs are claude install + self-update apply, both honest 501s), gaps, and the roadmap.

> Blood is early pre-alpha (pinned here to **0.0.28**) with no backward
> compatibility before 1.0, and its crypto/TLS are unaudited. Treat this
> as an experimental port, not a production replacement — yet.

## Quick start

```sh
# Install Blood (https://blood-lang.org)
curl -fsSL https://blood-lang.org/install.sh | sh
export PATH="$HOME/.blood/bin:$PATH"

blood check && blood lint  # typecheck + lint
blood test                 # 47 unit tests
python3 tests/smoke.py     # + smoke-css/swarm/mcp/depth3/hard (280 checks)
blood build -o ./graviton-blood
./graviton-blood --port 3456 --dir /path/to/your/project --data-dir ./data
# open http://127.0.0.1:3456  (serves ./web-dist, the kept original UI)
```

Or run without building a binary first:

```sh
blood run -- --port 3456 --dir /path/to/your/project --data-dir ./data
```

Even without `agy` installed, the WebUI, file explorer/editor, notes,
sessions, and terminal run normally; agent chat lights up when
`agy acp` is available (one persistent child, ACP session per Graviton
session, streaming over `/ws`).

Rebuild the vendored frontend from the read-only original checkout
(stages a copy; never modifies the original):

```sh
scripts/build-web.sh ~/workspace/graviton ~/workspace/.tmp-ui-build ./web-dist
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
| `--terminal-pty` | `GRAVITON_TERMINAL_PTY` | off (needs pty FFI grant, see PORTING.md) |

Binding a non-loopback host without a password is refused. The WebUI
logs in with a cookie session (`POST /api/auth/login`); API clients may
instead send `x-graviton-password: <secret>` or
`Authorization: Bearer <secret>`. Provider API keys are kept in memory
only — never persisted or echoed. Auth sessions persist across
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

## API

The kept frontend's contract is implemented per [CONTRACT.md](CONTRACT.md):
auth, runtime/boot, workspaces, sessions + prompt/queue/steer/cancel/permissions/
elicitations with `/ws` streaming events, file manager (both
generations, chunked uploads, Range downloads), per-workspace notes,
stats, skills/MCP, Google profiles/sign-in, Claude status,
OpenAI-compatible provider, quota, model/mode discovery, compact
projection, image attachments, compaction, Claude
accounts/sign-in/chat, SSH hosts, secrets cards, subagents/swarm,
updates check + opt-in telemetry. Agent tooling: builtin MCP servers
(search/SSH/secrets/subagents) are handed to `agy` via ACP
`mcpServers` when it advertises HTTP MCP support, and to Claude via
`--mcp-config`. Only claude install (large download) and self-update
apply return `501 {error}` — see the coverage table in PORTING.md.

First-slice aliases also remain: `GET /api/health`, `GET /api/config`,
`POST /api/chat`, `POST /api/chat/stream` (SSE), `GET /api/events`,
`GET /api/acp/status`, brief file/session/provider shapes, HTTP
terminal routes, `GET /api/git/{status,diff}`.

## Layout

- `main.blood` — entry point, config wiring, signal-aware serving
- `config.blood` — CLI/env parsing (pure, tested)
- `util.blood` — path safety, query parsing, ACP framing, static helpers (tested)
- `server.blood` — HTTP/WS app layer, state, auth, persistent ACP client
- `workspace_depth.blood` — session persistence, file manager, git,
  terminal shells, providers/profiles/sign-in, quota, skills/MCP
- `integration.blood` — static/PWA serving, boot routes, workspaces,
  notes, settings, stats, WS terminal binding
- `acp_depth.blood` — model/mode discovery, compact projection,
  image/attachment prompt blocks, queue/steer, compaction
- `css.blood` — Claude accounts/sign-in/chat, SSH hosts, secrets
- `swarm.blood` — subagents/swarm, updates, telemetry, resources
- `mcp.blood` — builtin MCP HTTP endpoint + ACP/Claude wiring
- `hardening.blood` — real gzip + cache, persisted auth sessions/lockout,
  body limits, security headers, seeded fuzz/property tests
- `depth3.blood` — swarm worktree isolation, board.jsonl, compaction
  tiers/overflow/pre-turn guard, extensions, stdio MCP shim, provider
  handoff
- `ui.blood` — embedded fallback page (only when `web-dist/` is absent)
- `web-dist/` — vendored original frontend build (MIT, see ATTRIBUTION.md)
- `scripts/build-web.sh` — reproducible frontend build from the original
- `tests/` — mock agy/Claude + smokes (280 checks): `smoke.py` (76),
  `smoke-css.py` (58), `smoke_swarm.py` (36), `smoke_mcp.py` (44),
  `smoke_depth3.py` (35), `smoke_hard.py` (31)
- `package.blood` / `package.lock` — Blood manifest, pinned toolchain 0.0.28

## Known deliberate gaps / decisions

- **PTY terminal — decision needed:** `--terminal-pty` is parsed but
  inert. Real PTY needs the Blood `pty` package, tagged `[ffi]`;
  enabling it requires an explicit `allow_ffi: true` grant in
  `package.blood` (Master's approval). Until then the terminal uses
  FIFO shells (no TTY/job control/ANSI addressing) and the flag warns
  at startup.
- **Deliberate 501s:** `POST /api/claude/install` (no ~330 MB download)
  and `POST /api/runtime/updates/apply` (self-update stays manual).
  Everything else in the contract (117/119 routes) is implemented.
- Real `agy`/Claude verification is still pending a live CLI
  environment; development verification uses the mock agents in
  `tests/`.

## License

MIT — see [LICENSE](LICENSE). The vendored frontend in `web-dist/` is
built from the original Graviton (also MIT).

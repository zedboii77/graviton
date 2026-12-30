# Porting Graviton to Blood

Status as of the integration merge (2026-12-31): the three workstreams —
frontend contract/build (`feat/ui-depth`), workspace depth
(`feat/workspace-depth`), persistent ACP/streaming (`feat/acp-stream`) —
are merged on `main`. Master's direction: **keep the original React UI,
rewrite only the backend in Blood.** The built frontend is vendored in
`web-dist/` and served by the Blood server; `CONTRACT.md` is the
authoritative inventory of what that UI expects. This document is the
honest coverage ledger: what works, what is stubbed, and what remains.

## Ground rules

- **Separate repository.** The Blood version lives in its own repo
  (`graviton-blood`), with its own history. The original TypeScript
  Graviton is read-only reference and is never modified by this port.
- **No remote yet.** No GitHub remote has been created and nothing has
  been pushed; that waits for a repo name and explicit approval.
- **Pinned toolchain.** Blood **0.0.28** (`toolchain: "0.0.28"` in
  `package.blood`). Blood is early pre-alpha, releases near-daily, and
  breaks APIs; upgrades go through `blood rewrite --to X.Y.Z` deliberately.
- **Verified, not claimed.** A feature counts as ported only after it
  compiles (`blood check`), passes tests (`blood test`), and — for server
  behavior — answers a real HTTP request in a smoke test. Real `agy` is
  not installed in this environment, so ACP behavior is verified against
  `tests/mock-agy.sh` only; there is no headless browser here, so the
  kept UI is verified by HTTP/WS evidence, not a rendered page.

## The original

Graviton v0.11.0: TypeScript monorepo (`packages/shared`,
`packages/server`, `packages/web`), ~116,500 lines across 180 source
files. A cloud-first WebUI for Google Antigravity CLI (`agy`) speaking
ACP v1 JSON-RPC to an unmodified `agy acp` subprocess, plus a Claude
provider via the Claude CLI, multi-provider sign-in (Google account
profiles, Gemini Enterprise/API key, Vertex AI, OpenAI-compatible
endpoints), sessions with streaming/tool diffs/permission approvals,
docked file tree + editor, multi-shell terminal, notes, quota monitor,
8 themes, mobile/PWA layout, command palette, visual reports
(`openui-lang`), skills/MCP inspector, SSH/secrets/swarm tools.

## Mapping to Blood

| Original | Blood |
| --- | --- |
| Node HTTP + WebSocket server | `http` package (HTTP/1.1+2, routing, SSE, WebSockets), Exchange + Ticker reactor |
| React + Vite WebUI | **Kept as-is**, built by `scripts/build-web.sh`, vendored in `web-dist/` (30 files, 1.4 MB), served at `/`; embedded `ui.blood` page is only a fallback when the dist is missing |
| ACP JSON-RPC over stdio | `std.sys.spawn_io` full-duplex child + hand-rolled NDJSON framing (`util.blood`); `jsonrpc` package available |
| JSON | `std.json` (`@derive(std.Json)`, `Value` DOM) |
| Filesystem / file API | `std.sys.Fs` + symlink-resolving path checks |
| Terminal (PTY) | persistent FIFO shells (no PTY yet; `pty` package needs FFI approval) |
| SQLite / persistence | JSON files under `--data-dir`; `sql`/`bsqlite` later |
| CLI parsing | hand-rolled pure parser mirroring Graviton flags (`config.blood`) |
| Tests (vitest) | inline Blood `test` blocks + `tests/smoke.py` end-to-end |

Layout: `server.blood` (HTTP app, ACP client, WS, auth),
`workspace_depth.blood` (session persistence, file manager, git,
terminal shells, providers/profiles/sign-in, quota, skills/MCP),
`css.blood` (Claude accounts/sign-in/chat, SSH hosts, secrets),
`integration.blood` (static serving, boot routes, workspaces, notes,
settings, stats, WS terminal binding), `config.blood`, `util.blood`,
`ui.blood` (fallback page), `main.blood`.

## Contract coverage (CONTRACT.md, ~119 route bindings + `/ws`)

| Area | Implemented | Shape/empty stub | 501/404 stub |
| --- | ---: | ---: | ---: |
| Auth (status/login/logout, cookie) | 3 | 0 | 0 |
| Boot/runtime/settings (6.1) | 12 | 5 (updates GET/check/settings, telemetry GET/PUT) | 1 (updates/apply) |
| Workspaces (6.2) | 5 | 0 | 0 |
| Sessions & chat (6.3) | 16 | 1 (compaction/reset returns session) | 2 (compact, images) |
| Files (6.4, both generations) | 19 | 0 | 0 |
| Notes/stats/extensions (6.5) | 5 | 0 | 0 |
| Providers/profiles/sign-in (6.6) | 27 | 0 | 1 (claude install: honest 501, no ~330 MB download) |
| Advanced (6.7) | 9 | 2 (subagents status/list, swarm snapshot) | 11 (swarm/subagent actions) |
| **Total** | **96** | **8** | **15** |

Plus: static/PWA serving, `/ws` (connected, subscribe, ping/pong,
turn:added/delta/plan/finished, tool:update, session:patch/updated/
deleted, permission/elicitation requested/resolved, terminal
output/exit), and the first-slice alias contract (`/api/chat`,
`/api/chat/stream` SSE, `/api/events`, decide routes, `/api/health`,
`/api/config`, brief file/session/provider shapes).

Stubbed routes return honest `{error}` bodies (501) or well-formed
empty shapes where the UI tolerates them (boot/panels degrade, the app
still boots and chats). The full stub list: `POST
/api/runtime/updates/apply`; `POST /api/claude/install` (501: the
original downloads a ~330 MB CLI binary; this port does not download
large binaries — install on the server and refresh);
`POST /api/sessions/:id/compact`, `GET /api/sessions/:id/images/:imageId`;
`PUT /api/runtime/subagents`,
`GET|POST /api/sessions/:id/subagents/:workerId[/kill]`;
swarm worker detail + `board|workers|message|kill|respawn|kill-all`.

## Working now (verified)

- **Kept UI serving**: `web-dist/` vendored (built from original
  Graviton v0.11.0 `packages/web` + `@graviton/shared` by
  `scripts/build-web.sh`; see `web-dist/ATTRIBUTION.md`), served at `/`
  via `--web-dir` / `GRAVITON_WEB_DIR` (default `./web-dist` relative to
  cwd). SPA fallback for extensionless paths, 404 (no-store) for
  missing asset-like/hidden paths, traversal rejected
  (resolve-then-prefix), hashed `/assets/*` immutable, `index.html`
  no-store, other files `no-cache` + weak ETag `W/"<size-hex>-<mtime-hex>"`
  with `If-None-Match` → 304, MIME types for html/js/css/json/
  webmanifest/svg/png/ico/woff2, HEAD supported (note: the http layer
  reports `Content-Length: 0` on HEAD). Missing dist → embedded
  `ui.blood` fallback page. **No gzip**: Blood 0.0.28 std has a gzip
  decoder but no encoder, so assets are served identity-encoded
  (~307 kB gzipped JS becomes ~1.27 MB raw on first load).
- **Auth**: cookie session (`graviton_auth` opaque token, HttpOnly,
  SameSite=Strict, Max-Age 7 d; status/login/logout per contract,
  `401 {"error":"Invalid UI password"}`, 5-failure 15 s lockout with
  `429` + `Retry-After`), plus `x-graviton-password` / Bearer password
  for programmatic use — accepted on every route including workspace
  routes. Static files public; `/api/*` + `/ws` gated. Logout closes
  WebSockets and invalidates the cookie. Mutating `/api/*` requests
  pass a same-origin check (Origin/Referer host == Host) → 403.
  Unknown `/api/*` → `404 {error:"Unknown API route: …"}`; `OPTIONS`
  → bare 204.
- **Boot routes**: `GET /api/runtime` (real RuntimeStatus shape:
  agyInstalled from a PATH/existence probe — agy is never executed for
  probing — agyVersion from ACP `initialize` agentInfo once known,
  acpSupported, authRequired, profiles/active profile, openaiProvider,
  authMethod/gcp from provider config, min/recommended versions,
  platform; `availableModels: []` honest until ACP model discovery),
  `POST /api/runtime/refresh`, `POST /api/runtime/agy` (+`driver`
  alias), `GET|POST /api/runtime/env` (POST also returns runtime),
  `GET /api/runtime/quota` (real, below), `GET /api/runtime/resources`
  (real /proc memory + load-average CPU proxy), `GET|PUT
  /api/cli-settings` (persisted), `GET|PUT /api/settings/compaction`
  (persisted, merged), `GET /api/secrets/pending` (`[]`),
  `GET /api/stats` (aggregated from sessions; byDay empty),
  `GET|POST|DELETE /api/workspaces`, `GET /api/workspaces/browse`,
  `POST /api/workspaces/mkdir` (persisted to
  `<data-dir>/workspaces.json`; default workspace = `--dir`). File
  routes honor `cwd=` naming any registered workspace.
- **Persistent ACP client**: one `agy acp` child multiplexes every
  session (ACP `session/new` per Graviton session, exposed as
  `cliConversationId`); isolated profile, managed settings, scrubbed
  env, `initialize` → `authenticate`, sign-in line detection,
  crash/EOF restart, cancel with 5 s grace, permission/elicitation
  blocking with 120 s timeouts. One active prompt per session, others
  queue; sessions run concurrently on the one child.
- **Sessions/chat**: persisted to `<data-dir>/sessions.json` (atomic),
  loaded on first use, saved on create/patch/delete/fork/turn
  start/finish; running statuses reset on restart; auto-title from the
  first prompt. Frontend routes: list (summary, workspace filter),
  create (workspaceId → cwd), get/patch/delete (+ WS
  `session:patch`/`session:deleted`), prompt/queue/steer (queue/steer
  alias prompt: turn materializes and queues behind a running turn;
  no true mid-turn steering), cancel, permissions, elicitations,
  fork (copies turns), rewind (truncates turns), search, export,
  lazy tool details. `?compact=1` accepted; full session returned
  (tool output/diff inline). Prompt attachments/images/quotes accepted
  and ignored. Brief aliases kept (`/api/session?id=`, rename/delete/
  fork POSTs, markdown export).
- **File manager**: `list/tree/read/open/save/create/rename/delete/
  download/search` + `preview`, `preview/raw`, `stat`, chunked
  `upload/{init,chunk,status,finish}` + raw upload + `mkdir`.
  Containment-checked (symlink escapes rejected); preview routes take
  absolute paths (authenticated, like the original). Download supports
  `Range` → 206/416 and HEAD route; directory→zip not ported (400).
  Caps: save 8 MiB, raw upload 32 MiB, chunked/download 64 MiB.
- **Notes**: per-workspace contract shape `GET /api/notes?workspaceId=`
  / `PUT /api/notes` with `baseUpdatedAt` conflict → 409, persisted to
  `<data-dir>/workspace-notes.json`; legacy list/create notes kept.
- **Terminal**: WS `terminal:exec|kill` bound to persistent FIFO shells
  (one per terminalId, cwd/env state persists across execs, exit codes
  via marker line, output streamed from the shell log on the reactor
  tick to the owning socket; kill tears the shell down). HTTP terminal
  routes (session/input/output/close) and one-shot `POST /api/terminal`
  kept. No PTY (FFI approval), so no TTY/job control/ANSI addressing;
  stderr merges into stdout on the WS path.
- **Git** (no original HTTP routes): status/diff via subprocess,
  scrubbed env, timeout, capped output.
- **Providers/profiles/sign-in**: provider list/config (non-secret
  persisted, keys memory-only, never echoed), Gemini env, OpenAI-
  compatible config + real `/models` fetch + chat forwarding via Blood
  http client (unaudited TLS), Google profiles CRUD/activate/logout
  (logout is an honest no-op shape), Google sign-in spawn + URL capture
  + code submit.
- **Claude** (`css.blood`): full `ClaudeProviderStatus` (version probe
  vs min 2.1.327, `auth status --json` for the active account, API-key
  env detection; model discovery via the Agent SDK not ported —
  `modelCount` is the custom-model count, runtime lists custom models +
  `claude:sonnet|opus|haiku` CLI aliases when enabled). Accounts CRUD/
  activate/rename/signout/env with isolated `CLAUDE_CONFIG_DIR` under
  `<data-dir>/claude-accounts/acct-<8hex>` (0700), registry persisted in
  `claude.json`, env values only in `provider-credentials.json` (0600,
  chmod via argv spawn — Blood Fs has no chmod in 0.0.28; if chmod
  fails the file is removed and values stay memory-only), env *names*
  only in responses, reserved names rejected. Sign-in spawns
  `claude auth login --<method>` (FIFO stdin + log, `BROWSER=true`),
  captures only Anthropic-host URLs, submit/cancel, 45 s link + 10 min
  deadlines, success = exit + auth status; missing binary → 502.
  Install → honest 501 (no ~330 MB download); install/cancel → status.
  Chat: sessions with `provider:"claude"` or a `claude:` model spawn
  `claude -p --output-format stream-json --verbose` per turn (prompt on
  stdin via a 0600 file, never argv; `--resume` continuity;
  mode→`--permission-mode`), mapping text/thinking deltas, tool_use/
  tool_result and the final result+usage onto turn:delta/tool:update/
  turn:finished; cancel kills the process group. No interactive
  permission bridge for Claude tools.
- **SSH hosts**: CRUD + `discover-config` (read-only `~/.ssh/config`
  parse, wildcard/Match skipped, `GRAVITON_SSH_CONFIG` override) +
  `test` via argv `ssh -o BatchMode=yes -o ConnectTimeout=5
  -o StrictHostKeyChecking=<mode> [-i key] [-J jump] -p port user@host
  true` (password/passphrase via askpass env instead of BatchMode).
  Strict host/user/jump validation (no leading `-`, no shell
  metacharacters), registry in `ssh-hosts.json` (0600), private keys in
  `ssh-keys/<id>.key` (0600), public shape carries only
  hasPassword/hasPassphrase/hasPrivateKey, `ssh:hosts` WS event on
  change, last-test fields persisted, output redacted.
- **Secrets**: pending/answer/forget-saved with `secret:requested/
  updated/resolved` WS events; requester API for MCP-shim compatibility
  (`POST /api/secrets/request` or `/api/secrets/bridge/{run,request,
  forget}`, poll `GET /api/secrets/requests/:id` one-shot result) —
  the builtin-MCP HTTP endpoint/stdio shim and ACP `mcpServers` wiring
  are not ported yet. Kinds request (value → 0600 temp file, path only
  returned), run (argv spawn, secrets only in child env, output
  redacted `[secret:NAME]`, leased/saved reuse, remember 10 min /
  rememberSession / save project / saveGlobally, saved-confirmation
  409; execution on the reactor tick, timeout capped at 30 s vs the
  original 600 s), forget (leases + saved-confirmation card). Saved
  secrets in `saved-secrets.json` (0600, original global/projects
  shape); values never in pending cards, responses, or logs; cards
  expire after 10 min.
- **Quota**: `agy usage --json` with profile env, fallback
  `agy -p /usage --output-format json`, normalized
  AccountQuotaSnapshot; agy missing → `available:false` with reason.
- **Skills/MCP**: scanned/parsed read-only, capped, secrets redacted.
- **CLI/config**: Graviton flags + `GRAVITON_*` env including
  `--web-dir`, help/version, password file, non-loopback bind refusal
  without password. Unit-tested.
- **Tests**: 29 Blood unit tests (incl. ssh-config parse, host/env
  validation, redaction, secret/SSH public-shape non-leak);
  `tests/smoke.py` 42 end-to-end checks (ACP/streaming, port 3461) and
  `tests/smoke-css.py` 58 checks (Claude accounts/sign-in/chat vs
  `tests/mock-claude.sh`, SSH CRUD/discover/test, secrets
  request/run/forget, 0600 modes, secret non-leak in responses/log,
  missing-binary 501/502, restart persistence; port 3466, password)
  passing;
  integration verification on port 3464 (60 checks: static/ETag/HEAD/
  SPA/traversal, cookie auth + lockout message + cross-origin 403,
  boot routes, WS prompt events, files/notes/git/skills/profiles with
  cookie auth, persistent WS terminal incl. cwd + exit codes, logout
  invalidation, persistence files, restart persistence, fallback page).
  Workspace-depth branch additionally verified 73 curl checks pre-merge.

## Stubbed / partial (beyond the route table)

- **Models/modes discovery**: `availableModels: []`, no
  `config_option_update` handling; session model/effort/mode are stored
  and echoed but not pushed into ACP config options.
- **Compact projection** and image attachments (see above).
- **Queue/steer** semantics, **compaction** execution (settings only).
- **Subagent bridge / swarm**: shapes or 501 only. Secrets/SSH MCP
  tools (`graviton-secrets`/`graviton-ssh` over builtin-MCP) not wired
  into ACP sessions; the internal secrets requester API exists.
- **Claude** install (501, ~330 MB download), SDK model/quota
  discovery, interactive tool permissions; **self-update**; **telemetry**
  (preference stored, nothing sent, endpoint not configured).
- **Gzip** static encoding (no std encoder), HEAD `Content-Length: 0`,
  no delta throttling/coalescing, dead WS entries linger until restart,
  auth tokens in memory only (restart logs everyone out; no per-IP
  rate limiting — global failure lockout), cookie `Secure` flag not set
  (plain HTTP server; terminate TLS at a reverse proxy).

## Not ported yet (roadmap, roughly in order)

1. ACP depth: models/modes discovery + config options, subagent
   updates, compact projection, image/attachment prompts.
2. Real-`agy` verification (sign-in, quota, permissions against the
   actual CLI) once agy is available in an environment.
3. Subagent bridge + swarm; builtin-MCP wiring for secrets/SSH tools;
   Claude SDK model discovery + install (large download).
4. Compaction execution, true queue/steer, session images endpoint.
5. Interactive PTY terminal (needs FFI approval), gzip (needs std
   encoder or precompressed dist), self-update, telemetry.
6. Hardening: TLS termination guidance (Blood TLS unaudited — prefer a
   reverse proxy), per-IP auth rate limiting, persisted auth sessions,
   fuzz/property tests for framing and path safety.

## Coverage estimate

Blood backend: ~11,400 lines (`css` 3,170 + `server` 3,672 +
`workspace_depth` 2,509 + `integration` 1,053 + `util` 705 + `config`
189 + `main` 62; plus 1,000-line embedded fallback UI) against the
original's ~116,500 lines of TypeScript, of which the kept frontend is
no longer ported at all. By contract surface: 96/119 routes
implemented, 8 well-formed empty/shape stubs, 15 honest 501/404 stubs;
core boot + chat + files + terminal loop works end-to-end against the
mock agent, and Claude chat against the mock Claude CLI.

## Build / run / test

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check
blood test
blood lint
blood build -o ./graviton-blood
./graviton-blood --port 3456 --dir /path/to/project --data-dir ./data
# serves ./web-dist (vendored kept UI) at http://127.0.0.1:3456
# ACP/streaming smoke against the mock agent (port 3461):
python3 tests/smoke.py
# Claude/SSH/secrets smoke against the mock Claude CLI (port 3466):
python3 tests/smoke-css.py
# Rebuild the vendored frontend from the read-only original:
scripts/build-web.sh ~/workspace/graviton ~/workspace/.tmp-ui-build ./web-dist
```

## Streaming mechanism (why Exchange + Ticker)

The first slice used the `http` package's `App` layer, whose handler
returns one whole `http.Response`. That cannot stream, and a handler
that blocks waiting for a permission decision would block the very
request that carries the decision. The server therefore uses
`http.Exchange`:

- `POST /api/chat` and `POST /api/chat/stream` return
  `http.Outcome.Pull {head, flight}`; the reactor calls `pull` for
  each chunk. Chat waits cooperatively, then emits its JSON; stream
  emits SSE frames from the per-session event queue as ACP updates
  land. `GET /api/events` is the same Pull mechanism as a 25 s
  long-poll over that queue.
- `/ws` is an `http.Outcome.Upgrade` route; the detached fd is kept
  in state and frames are encoded/decoded with the `http` package's
  WebSocket helpers.
- Turns run asynchronously in state, never inside a request handler.
  A 25 ms `http.Ticker` (`ServeOptions {tick_ms: .Some(25)}`) pumps
  the ACP child's stdout/stderr non-blockingly, flushes/reads
  WebSocket sockets, pumps WS terminal shell logs, enforces
  permission/elicitation/cancel deadlines, and converts
  SIGINT/SIGTERM into a clean drain + child/terminal teardown.
  `PullStep.Wait` suspends a stream until a later reactor turn, which
  the tick guarantees. This keeps one cooperative thread owning the
  child and all sockets — no worker lanes, no locks held across waits.

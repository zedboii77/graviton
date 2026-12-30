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
`integration.blood` (static serving, boot routes, workspaces, notes,
settings, stats, WS terminal binding), `config.blood`, `util.blood`,
`ui.blood` (fallback page), `main.blood`.

## Contract coverage (CONTRACT.md, ~119 route bindings + `/ws`)

| Area | Implemented | Shape/empty stub | 501/404 stub |
| --- | ---: | ---: | ---: |
| Auth (status/login/logout, cookie) | 3 | 0 | 0 |
| Boot/runtime/settings (6.1) | 17 | 0 | 1 (updates/apply) |
| Workspaces (6.2) | 5 | 0 | 0 |
| Sessions & chat (6.3) | 16 | 1 (compaction/reset returns session) | 2 (compact, images) |
| Files (6.4, both generations) | 19 | 0 | 0 |
| Notes/stats/extensions (6.5) | 5 | 0 | 0 |
| Providers/profiles/sign-in (6.6) | 16 | 2 (claude signin status/cancel = idle) | 10 (claude install/accounts/sign-in) |
| Advanced (6.7) | 13 (subagents status/PUT/list/detail/kill, swarm snapshot/detail/board/spawn/message/kill/respawn/kill-all) | 3 (secrets/pending `[]`, ssh list/discover `[]`) | 6 (secrets answer/forget, ssh writes/test) |
| **Total** | **94** | **6** | **19** |

Plus: static/PWA serving, `/ws` (connected, subscribe, ping/pong,
turn:added/delta/plan/finished, tool:update, session:patch/updated/
deleted, permission/elicitation requested/resolved, terminal
output/exit, subagent:update/board, swarm:updated, updates:status,
system:resources), and the first-slice alias contract (`/api/chat`,
`/api/chat/stream` SSE, `/api/events`, decide routes, `/api/health`,
`/api/config`, brief file/session/provider shapes).

Stubbed routes return honest `{error}` bodies (501) or well-formed
empty shapes where the UI tolerates them. Remaining stubs: `POST
/api/runtime/updates/apply` (501 by design — the Blood binary never
self-replaces); claude install/accounts/sign-in; `POST
/api/sessions/:id/compact`, session images; secrets answer/forget;
ssh-host writes/test.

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
  webmanifest/svg/png/ico/woff2, HEAD supported with correct
  `Content-Length` (full body handed to the http layer, which strips
  it for HEAD). Missing dist -> embedded `ui.blood` fallback page.
  **Gzip**: text assets >1 KiB served `Content-Encoding: gzip` +
  `Vary: Accept-Encoding` when accepted, via a hand-rolled
  stored-DEFLATE-block encoder (`util.blood`; unit-tested CRC/structure
  + python `gzip.decompress` and `curl --compressed` round-trips).
  Stored blocks are valid gzip but do not compress; bandwidth win
  awaits a real encoder or precompressed `.gz` siblings.
- **Auth**: cookie session (`graviton_auth` opaque token, HttpOnly,
  SameSite=Strict, Max-Age 7 d; status/login/logout per contract,
  `401 {"error":"Invalid UI password"}`, per-IP 5-failure lockout (15 s, doubling, 15 min cap,
  `429` + `Retry-After`; bucket = first `X-Forwarded-For` hop under
  `GRAVITON_TRUST_PROXY=1`, else one global bucket since Blood 0.0.28
  `http.Request` exposes no peer address), `Secure` cookie under
  trusted-proxy `X-Forwarded-Proto: https`), plus `x-graviton-password` / Bearer password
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
  (real /proc: memory, CPU% from `/proc/stat` tick deltas, cores,
  loadAvg1m, storage via `df -kP`; throttled 5 s `system:resources`
  WS events while a client is attached), `GET|PUT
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
  + code submit. Claude: binary detection + status shape,
  enabled/customModels stored; install/accounts/sign-in stubbed.
- **Quota**: `agy usage --json` with profile env, fallback
  `agy -p /usage --output-format json`, normalized
  AccountQuotaSnapshot; agy missing → `available:false` with reason.
- **Skills/MCP**: scanned/parsed read-only, capped, secrets redacted.
- **CLI/config**: Graviton flags + `GRAVITON_*` env including
  `--web-dir`, help/version, password file, non-loopback bind refusal
  without password. Unit-tested.
- **Subagents/swarm** (`swarm.blood`): a worker is a real Graviton
  session multiplexed on the persistent ACP child (own ACP session):
  spawn/message (queued steer while running)/kill (ACP cancel)/
  respawn/kill-all, board posts (+ target-worker delivery), detail/
  transcript, `subagent:update|board` + `swarm:updated` WS events;
  persisted to `<data-dir>/swarm.json` (running restores as `stopped`).
  `GET|PUT /api/runtime/subagents` persisted, maxConcurrent clamped
  1-8 and enforced, presets/defaultModel honored. No MCP coordinator
  shim, no native board.jsonl ingestion, no worktree isolation
  (non-inherit modes run in parent cwd; action note says so).
- **Updates**: settings persisted; check fetches `GRAVITON_UPDATE_URL`
  (GitHub-releases-style `{tag_name}` or `{version}` JSON), unset =
  explicit no-remote state (Blood repo has no remote); apply = 501 by
  design (never self-replace); `updates:status` WS event.
- **Telemetry**: settings + install id persisted; **default off**
  (original defaults on). Heartbeat from reactor tick (30 s after
  opt-in, then daily) only when opted in AND `GRAVITON_TELEMETRY_URL`
  set; `DO_NOT_TRACK`/`GRAVITON_TELEMETRY=0`/`CI` win
  (`disabledByEnv`). Payload exactly `{installId,version,os,arch,node}`
  (node `""`, arch `"unknown"`) — never workspace/user data.
- **File search**: `GET /api/files/search` ripgrep-backed
  (`rg --files`) when rg present, Blood walk fallback. Web search /
  text grep have no contract HTTP route (builtin-MCP internals), so
  none invented.
- **Tests**: 27 Blood unit tests; `tests/smoke_swarm.py` (port 3467,
  ~40 checks) passing; `tests/smoke.py` 42 end-to-end checks
  (ACP/streaming, port 3461) passing unmodified after the merge;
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
- **Secrets / SSH**: shapes or 501 only (other workstream).
- **Claude** install/accounts/sign-in; **self-update apply** (501 by
  design); swarm worktree isolation + MCP coordinator tools; gzip
  compression ratio (stored blocks only).
- No delta throttling/coalescing, dead WS entries linger until restart,
  auth tokens in memory only (restart logs everyone out).

## Not ported yet (roadmap, roughly in order)

1. ACP depth: models/modes discovery + config options, subagent
   updates, compact projection, image/attachment prompts.
2. Real-`agy` verification (sign-in, quota, permissions against the
   actual CLI) once agy is available in an environment.
3. Claude install/accounts/sign-in; secrets tool; SSH hosts; swarm
   worktree isolation + MCP coordinator shim.
4. Compaction execution, true queue/steer, session images endpoint.
5. Interactive PTY terminal (needs FFI approval), real gzip encoder
   or precompressed dist, self-update apply (deliberately manual).
6. Hardening: TLS guidance (prefer reverse proxy), peer-IP exposure
   from http layer, persisted auth sessions, fuzz/property tests.

## Coverage estimate

Blood backend: ~9,900 lines (`server` 3,636 + `workspace_depth` 2,560 +
`swarm` 1,322 + `integration` 999 + `util` 822 + `config` 215 +
`main` 62; plus 1,000-line embedded fallback UI) against the
original's ~116,500 lines of TypeScript, of which the kept frontend is
no longer ported at all. By contract surface: 94/119 routes
implemented, 6 well-formed empty/shape stubs, 19 honest 501/404
stubs; core boot + chat + files + terminal + swarm loop works
end-to-end against the mock agent.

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
# Swarm/updates/telemetry/gzip smoke (port 3467):
python3 tests/smoke_swarm.py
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

# Porting Graviton to Blood

Status as of final wave-3 integration (`feat/depth3` + `feat/hardening`
merged on `main`, 2026-12-31), on top of
the integration merge: the three workstreams —
frontend contract/build (`feat/ui-depth`), workspace depth
(`feat/workspace-depth`), persistent ACP/streaming (`feat/acp-stream`) —
are merged on `main`. Master's direction: **keep the original React UI,
rewrite only the backend in Blood.** The built frontend is vendored in
`web-dist/` and served by the Blood server; `CONTRACT.md` is the
authoritative inventory of what that UI expects. This document is the
honest coverage ledger: what works, what is stubbed, and what remains.

## Current status (feat/full-parity) - read this first

The coverage tables below count route handlers, not working features. An
audit against the original on 2026-12-31 found features that answered but
did nothing. Where this section and the older text disagree, this one wins.

**Fixed on this branch**

- Runs natively on Windows as well as Linux: child processes use pipes
  (`proc.blood`), not FIFOs, `setsid`, `/proc` or `/dev/urandom`.
- Gemini API key, Agent Platform and Enterprise settings reach `agy`; the
  agent runs on the active profile; logout is the native ACP `logout`.
- agy conversations are reopened after a restart; UI, notes, search and
  SSH guidance is sent; models are discovered at startup.
- The terminal matches the original (one shell per command, pipes). The
  original has no PTY either, so none is needed for parity.
- Search uses Blood's `bgrep` (`scripts/build-search.sh`), else `rg`.

- Custom (OpenAI-compatible) providers: each such chat has an `agy` of its
  own (`agent_hosts.blood`) talking to a token-checked local route that
  translates Gemini to OpenAI chat and back (`bridge.blood`). Every
  provider setting works (`provider.blood`, `textrules.blood`), and so does
  live web search (`websearch.blood`). Requests go out through the system's
  `curl` (`webcall.blood`); keys reach it on stdin, never on a command line.
- Answers to agy's permission requests and questions now arrive: agy uses
  text request ids, and the port replied with numbers. Question cards show
  their choices.
- A context overflow behind agy 1.6 starts compaction and a retry.

**Still missing**

1. Claude: interactive permission prompts and questions, model and quota
   discovery, installing the CLI.
2. Subagent guidance in the system prompt, per-file worktree diffs, the
   native `/swarm` view, and effort variants grouped per model.
3. Smaller: folder download as zip, 600 s secret commands (30 s today),
   gzip for large JSON, stats by day, self-update apply.
4. The web UI is a prebuilt bundle; its source is not in this repo yet.

**Differs from the original on purpose**

- The bridge answers 200 before the provider has, so provider errors travel
  as an error event. The real agy 1.6.5 treats both the same.
- "Fetch models" holds other web requests for up to 10 s; chats go on.
- Compaction of an overflowed custom chat sends a trimmed recap to a fresh
  conversation instead of trimming the `/compact` request.

Verified on Windows with the real agy 1.6.5: `tests/smoke_provider.py` (a
scripted provider) and a live OpenAI-compatible server. Not verified: a
signed-in Google account, a real Claude chat, a rendered browser page, the
search services that need a key, and Linux since the process layer changed.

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
`swarm.blood` (subagents/swarm, updates, telemetry, resources),
`mcp.blood` (builtin MCP HTTP endpoint + ACP/Claude wiring),
`integration.blood` (static serving, boot routes, workspaces, notes,
settings, stats, WS terminal binding), `hardening.blood` (gzip, persisted auth, body limits, security
headers, fuzz tests), `acp_depth.blood` (model/mode
    discovery, compact projection, image/attachment blocks, queue/steer,
    compaction), `depth3.blood` (worktree isolation, board.jsonl
    ingestion, compaction fallback tiers/overflow recovery/pre-turn
    guard, provider-switch handoff, extensions install/toggle,
    cli-tools probe, stdio MCP shim), `config.blood`, `util.blood`,
`ui.blood` (fallback page), `main.blood`.

## Contract coverage (CONTRACT.md, ~119 route bindings + `/ws`)

| Area | Implemented | Shape/empty stub | 501/404 stub |
| --- | ---: | ---: | ---: |
| Auth (status/login/logout, cookie) | 3 | 0 | 0 |
| Boot/runtime/settings (6.1) | 16 | 0 | 1 (updates/apply) |
| Workspaces (6.2) | 5 | 0 | 0 |
| Sessions & chat (6.3) | 20 | 0 | 0 |
| Files (6.4, both generations) | 19 | 0 | 0 |
| Notes/stats/extensions (6.5) | 5 | 0 | 0 |
| Providers/profiles/sign-in (6.6) | 27 | 0 | 1 (claude install: honest 501, no ~330 MB download) |
| Advanced (6.7) | 22 (subagents/swarm 13, secrets 3, ssh 6) | 0 | 0 |
| **Total** | **117** | **0** | **2** |

Plus: static/PWA serving, `/ws` (connected, subscribe, ping/pong,
turn:added/delta/plan/finished/steered, tool:update, session:patch/
updated/deleted/usage, permission/elicitation requested/resolved,
compaction:notice/settings, terminal output/exit, subagent:update/
board, swarm:updated, updates:status, system:resources,
secret:requested/updated/resolved, ssh:hosts), and the first-slice alias contract (`/api/chat`,
`/api/chat/stream` SSE, `/api/events`, decide routes, `/api/health`,
`/api/config`, brief file/session/provider shapes).

Stubbed routes return honest `{error}` bodies (501) or well-formed
empty shapes where the UI tolerates them. The only remaining stub
routes are `POST /api/runtime/updates/apply` (501 by design — the
Blood binary never self-replaces; update manually) and
`POST /api/claude/install` (501: the original downloads a ~330 MB
CLI binary; this port does not download large binaries — install on
the server and refresh).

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
  **Gzip** (wave-3): text assets >1 KiB served `Content-Encoding: gzip`
  + `Vary: Accept-Encoding` when accepted, via the std
  `std.compress.gzip` DEFLATE encoder at level 6 (`hardening.blood`),
  stored-block fallback only when compression would not shrink the
  body. Compressed bytes are cached in memory (keyed path+size+mtime,
  <=64 entries, source <=2 MiB) so repeat hits skip read+compress.
  Evidence (`tests/smoke_hard.py`): largest JS asset
  `index-*.js` 324,908 -> 98,033 bytes (**ratio 0.302**), python
  `gzip.decompress` round-trip exact; whole web-dist text payload
  1,277,942 -> ~353k (ratio 0.277 at python level 6).
- **Auth**: cookie session (`graviton_auth` opaque token, HttpOnly,
  SameSite=Strict, Max-Age 7 d; status/login/logout per contract,
  `401 {"error":"Invalid UI password"}`, per-IP 5-failure lockout (15 s, doubling, 15 min cap,
  `429` + `Retry-After`; bucket = first `X-Forwarded-For` hop under
  `GRAVITON_TRUST_PROXY=1`, else one global bucket since Blood 0.0.28
  `http.Request` exposes no peer address; failures decay after a
  15-min quiet window), `Secure` cookie under trusted-proxy first
  `X-Forwarded-Proto` hop `https` or `GRAVITON_COOKIE_SECURE=1`),
  plus `x-graviton-password` / Bearer password
  for programmatic use — accepted on every route including workspace
  routes. Static files public; `/api/*` + `/ws` gated. Logout closes
  WebSockets and revokes the session. **Persisted** (wave-3): tokens
  are 32 bytes from `/dev/urandom`; only their BLAKE3 hash is kept,
  in `<data-dir>/auth-sessions.json` (0600, with lockout buckets),
  7 d absolute + 24 h idle expiry, last-seen touched at most
  1/min/session. Sessions and lockouts survive restart; logout
  revocation persists (all verified in `tests/smoke_hard.py`).
  Without `--data-dir`, auth state is memory-only as before. Mutating `/api/*` requests
  pass a same-origin check (Origin/Referer host == Host) → 403.
  Unknown `/api/*` → `404 {error:"Unknown API route: …"}`; `OPTIONS`
  → bare 204.
- **Boot routes**: `GET /api/runtime` (real RuntimeStatus shape:
  agyInstalled from a PATH/existence probe — agy is never executed for
  probing — agyVersion from ACP `initialize` agentInfo once known,
  acpSupported, authRequired, profiles/active profile, openaiProvider,
  authMethod/gcp from provider config, min/recommended versions,
  platform; `availableModels`/`availableModes`/`defaultModelId`/
  `defaultEffort`/`acpCapabilities` discovered live from ACP
  `session/new` + `config_option_update`, honest empty until then;
  `autoCompaction` settings embedded),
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
  start/finish; running statuses/streaming turns reset on restart;
  auto-title from the first prompt. Frontend routes: list (summary,
  workspace filter), create (workspaceId → cwd, model/effort/mode
  preset applied on ACP `session/new`), get/patch/delete (+ WS
  `session:patch`/`session:deleted`; PATCH model/effort/mode validated
  against discovered capabilities and pushed via `session/set_mode` /
  `session/set_config_option` / `session/set_model`, ACP errors revert
  the field with a notice), prompt/queue/steer, cancel, permissions,
  elicitations, fork (copies turns), rewind (truncates turns), search,
  export, lazy tool details, session images, manual/auto compaction +
  reset. **Queue**: prompts submitted while a turn/compaction/permission
  wait is active land in persisted `queuedPrompts` (no turn materializes),
  drain FIFO on turn finish (and after restart), queue delete removes by
  id. **Steer**: mid-turn steering is a concurrent ACP `session/prompt`
  on the same session (original acp-driver semantics) recorded as a
  `steeredMessages` entry with `turn:steered` events; if the agent
  rejects it, or the session is waiting on permission/compaction, the
  message queues to run next with a notice. **Compact projection**:
  `?compact=1` (and WS turn/tool events) strip tool
  output/diff/parameters (`hasOutput`/`hasDiff`/`hasParameters` +
  `diffStats`) and image `dataBase64` (lazy `url` instead); full detail
  via `GET turns/:tid/tools/:toolid` and `GET images/:imageId` (ETag/
  immutable cache/304, CSP sandbox, safe-inline mimes only).
  **Attachments**: prompt `images[]` (png/jpeg/gif/webp allowlist, ≤8,
  ≤~8 MiB each, base64-validated) become ACP image blocks and persist
  on the user turn; `attachments[]` become `resource_link` blocks;
  `quotes[]` become embedded `resource` (file kind) or fenced-text
  blocks. **Compaction**: `POST /compact` runs a `/compact …` summary
  prompt via ACP as a system turn with a `compaction` marker
  (trigger/strategy/before/after tokens), `compaction:notice` events,
  queued prompts drain after; auto-compaction fires post-turn when
  ACP `usage_update` context crosses the settings/session threshold
  (circuit-breaker pause + `compaction/reset` clears it). **Usage**:
  `session:usage` (live + context) and `contextUsage` from ACP usage
  updates, cumulative input/output/thinking/cache tokens persisted.
  **Compaction tiers (wave-3)**: native `/compact` → bridge-trimmed
  history (fresh ACP session seeded with a bounded trimmed-history
  prompt; chosen directly when the agent's advertised commands omit
  compact, or on native failure) → deterministic session-handoff
  summary (local recap seed, ACP mapping + Claude resume dropped, seed
  prepended to the next prompt). Manual `POST /compact` accepts
  `strategy: native_acp|bridge_trimmed_compact|session_handoff`.
  **Overflow recovery**: a prompt turn failing with a context-overflow
  error (rate-limit/quota excluded) compacts through the tier chain and
  retries the original prompt exactly once on the same assistant turn
  (`recoverOnOverflow`/`autoRetryOnOverflow` settings honored).
  **Pre-turn guard**: with timing `pre_turn|both`, a prompt arriving
  while context (+ incoming estimate) is over threshold is queued,
  compaction runs first, then the prompt drains. **Provider handoff**:
  switching agy↔Claude (PATCH or model/provider change detected at turn
  start) arms a bounded recap seed for the new backend and clears the
  stale ACP mapping / Claude resume id.
  Brief aliases kept (`/api/session?id=`, rename/delete/fork POSTs,
  markdown export).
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
  forget}`, poll `GET /api/secrets/requests/:id` one-shot result);
  agent-facing access is the builtin-MCP `graviton-secrets` tools
  (below). Kinds request (value → 0600 temp file, path only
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
- **Skills/MCP**: scanned/parsed, capped, secrets redacted; wave-3
  write depth beyond the contract GETs: `POST
  /api/extensions/skills/install` (workspace `.gemini/skills/<slug>/
  SKILL.md`, slug-validated, 409 without `overwrite`), `PUT
  /api/extensions/skills/{id}` / `PUT /api/extensions/mcp/{id}`
  enable/disable overrides persisted to `<data-dir>/extensions.json`
  and reflected as `enabled` in the GET lists, `POST
  /api/extensions/mcp/install` + `DELETE /api/extensions/mcp/{id}`
  (workspace `.mcp.json`; env stored on disk, never echoed),
  cli-settings `mcpServers` surfaced in the MCP list (CliToolsTab
  backend), and `GET /api/extensions/cli-tools` (PATH-existence probe
  for agy/claude/git/rg/node; agy never executed for probing).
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
  1-8 and enforced, presets/defaultModel honored. **Worktree
  isolation (wave-3)**: `workspace:"worktree"|"branch"` creates a real
  `git worktree add -b graviton/swarm/<parent>-<worker>-<slug>` under
  `<data-dir>/worktrees/` (argv only, containment-checked, parent
  subdirectory offset preserved; non-git workspace → 409, unknown mode
  → 400); worker session cwd is the worktree, respawn reuses it,
  kill/kill-all/MCP-kill honor `removeWorktree`/`deleteBranch`
  (removal refused outside the worktree root), and detail/inspect
  carry a diff summary (`changedFiles` + `git diff --stat HEAD`,
  `hasWorktree`/`canInspectDiff`/`worktreePath`/`branch` in worker
  JSON). **board.jsonl ingestion**: the reactor tick polls
  `<data-dir>/swarm-board/<session>/board.jsonl`,
  `$GRAVITON_SWARM_BOARD_DIR/<session>/board.jsonl`, and the original
  native-swarm path `<profile>/brain/<acp-session>/.system_generated/
  swarm/board.jsonl`, ingesting only complete new lines (offset-tracked,
  deterministic-id dedupe across restarts, field aliases
  author/from/name/worker + message/text/content/body) into board
  entries with `swarm:updated`/`subagent:board` WS events.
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
  (`rg --files`) when rg present, Blood walk fallback.
- **Builtin MCP** (`mcp.blood`): Streamable HTTP endpoint
  `POST /mcp/{server}/s-{sessionId}` on the main port, per-process
  bearer token (`/dev/urandom`, handed only to the agent subprocess).
  ACP `session/new` carries `mcpServers` specs for
  `graviton-search` (rg_search/rg_files, cwd-contained),
  `graviton-ssh` (list/exec/upload/download/test, redacted),
  `graviton-secrets` (run/request/forget; blocking card waits ride
  Pull flights) and `graviton-subagents`
  (spawn+tasks/wait/inspect/message/board/kill) — HTTP specs when agy
  advertises `mcpCapabilities.http` (1.6+), stdio shim specs otherwise
  (below).
  Workers get search+ssh only (recursion guard, also enforced
  server-side). Claude turns get a 0600 `--mcp-config` with
  ssh/secrets/subagents (no search, like the original). **Stdio shims
  (wave-3)**: when agy does not advertise HTTP MCP but allows stdio
  (ACP baseline; explicit `mcpCapabilities.stdio:false` disables),
  `session/new` carries stdio specs spawning this same binary as
  `graviton-blood mcp-shim <server>` with `GRAVITON_MCP_URL` /
  `GRAVITON_MCP_TOKEN` / `GRAVITON_MCP_SESSION` env; the shim speaks
  MCP NDJSON JSON-RPC on stdio and forwards each request to the HTTP
  `/mcp` endpoint (notifications produce no stdout line, upstream
  failure → JSON-RPC error preserving id, 620 s timeout for blocking
  secret cards). Deviations:
  session-scoped URLs on the main port vs the original's separate
  loopback ephemeral listener + cwd-scoped search/ssh, search paths
  contained to session cwd, secret-run 30 s cap, wait chunked 110 s.
- **Hardening** (wave-3, `hardening.blood`): body caps enforced in
  dispatch per CONTRACT section 1 (login 4 KiB, JSON 10 MiB,
  prompt/queue/steer 25 MiB, ssh-host writes 256 KiB, raw upload
  32 MiB, upload chunk 8 MiB) with the original 413
  `{error:"Request body too large (max N MB)..."}` shape, and 415 for
  a present non-JSON `Content-Type` on mutating routes (raw upload
  exempt). The http layer's own `max_body` is raised to 32 MiB in
  `main.blood` — its default refused prompt/image bodies first with a
  plain-text 413. Baseline security headers on every response
  (Reply, Pull heads, WS upgrade): `nosniff`, `Referrer-Policy:
  no-referrer`, `X-Frame-Options: DENY`, CSP `frame-ancestors 'none'`
  (matching original `index.ts`); stricter route CSPs (download/
  preview/image sandbox) are preserved, and download gained the
  original sandbox CSP it was missing. WS frame cap aligned to the
  contract's 2 MiB. Sessions-list no longer clones every session
  (turns included) or rescans permissions per row.
  Perf sanity (`tests/smoke_hard.py`, 100 seeded sessions x 10 turns
  = 1000 messages, localhost medians of 20): sessions list **0.5 ms**,
  cached gzip static **0.3 ms**, compact session **0.2 ms**.
- **Tests**: 47 Blood unit tests (incl. ACP depth, ssh-config parse,
  host/env validation, redaction, secret/SSH public-shape non-leak,
  gzip round-trip/ratio, auth expiry/prune, body-limit table, MCP
  catalog/rpc shapes, overflow classification, handoff summary,
  board-line parse, path containment, and
  seeded fuzz/property tests for path containment, query parsing,
  ACP framing, and WS frame parsing incl. truncation/oversize;
  the WS decoder correctly rejects unmasked and non-UTF-8 text
  frames, which the fuzz test now encodes around);
  `tests/smoke.py` 76 end-to-end checks (ACP/streaming + wave-2
  depth, port 3461), `tests/smoke-css.py` 58 checks (Claude/SSH/
  secrets vs mock Claude, port 3466, password),
  `tests/smoke_swarm.py` 36 checks (swarm/updates/telemetry/gzip,
  port 3467), `tests/smoke_mcp.py` 44 checks (mcpServers specs,
  bearer auth, all four MCP servers' tools incl. blocking secret
  cards + subagent wait, worker guard, Claude --mcp-config, port
  3468), `tests/smoke_depth3.py` 35 checks (worktree
  spawn/diff/kill-cleanup, board.jsonl ingest+append, extensions
  install/toggle/delete, cli-tools, bridge+handoff tiers, provider
  switch both ways, pre-turn guard, shim initialize/tools-list/call,
  overflow→bridge→retry, stdio specs; ports 3469/3470) and
  `tests/smoke_hard.py` 31 checks (gzip ratio, headers,
  limits/413/415, auth+lockout restart persistence, perf, port 3479)
  passing — 280 smoke checks total;
  integration verification on port 3464 (60 checks: static/ETag/HEAD/
  SPA/traversal, cookie auth + lockout message + cross-origin 403,
  boot routes, WS prompt events, files/notes/git/skills/profiles with
  cookie auth, persistent WS terminal incl. cwd + exit codes, logout
  invalidation, persistence files, restart persistence, fallback page).
  Workspace-depth branch additionally verified 73 curl checks pre-merge.

## Stubbed / partial (beyond the route table)

- **Compaction depth**: tiers/overflow/pre-turn landed in wave-3;
  remaining: steer during a permission wait queues instead of flushing
  on resolve, model descriptors use family-estimated context windows
  (no observed-window learning from overflow errors, no effort-variant
  grouping), bridge-trimmed history is a bounded recap prompt rather
  than the original OpenAI-bridge message trimming.
- **Builtin-MCP / swarm**: stdio shims, worktree isolation and
  board.jsonl ingestion landed in wave-3; board polling is 500 ms
  tick-based (no fs watcher), worktree diff is stat+file list (no
  per-file patch in inspect).
- **Claude** install (501, ~330 MB download), SDK model/quota
  discovery, interactive tool permissions; **self-update apply**
  (501 by design); **telemetry** opt-in only, endpoint unconfigured
  by default.
- No delta throttling/coalescing; dead WS entries linger until
  restart. JSON responses are not gzipped (static text assets only;
  the original also gzips large JSON). Auth hash is BLAKE3, not the
  original's SHA-256 (Blood 0.0.28 std has no SHA-256); purpose —
  no live tokens at rest — is the same.

## Not ported yet (roadmap, roughly in order)

1. Real-`agy` verification (sign-in, quota, permissions, model/config
   discovery, steer, native compaction) and real-Claude verification
   once the CLIs are available in an environment.
2. **DECISION NEEDED from Master — interactive PTY terminal:** the Blood
   `pty` package is tagged `[ffi]`; enabling it requires
   `Dep { name: "pty", source: .Blood, allow_ffi: true }` in
   `package.blood` — a manifest grant beyond the Blood install
   approval, so it is **not** enabled. The `--terminal-pty` flag
   (env `GRAVITON_TERMINAL_PTY`) is parsed and warns at startup; the
   terminal stays on FIFO shells (no TTY/job control/ANSI addressing)
   until Master approves the FFI grant, at which point the dep +
   wiring land behind that flag (default off).
3. Claude install download and self-update apply — both deliberate
   honest 501s (no ~330 MB download; updates stay manual), revisit
   only if Master asks.
4. Smaller remains: observed context-window learning, effort-variant
   grouping, steer-during-permission-wait flush, fs-watcher board
   polling (500 ms tick today), per-file worktree patch in inspect,
   gzip for large JSON, delta throttling/coalescing, dead-WS reaping,
   Claude SDK model/quota discovery + interactive tool permissions.
   Headless-browser verification of the kept UI was unavailable in
   this environment; UI verified via served assets + contract smokes.

## Coverage estimate

Blood backend: 17,645 lines (`server` 4,417 + `css` 3,220 +
`workspace_depth` 2,558 + `swarm` 1,413 + `acp_depth` 1,224 +
`depth3` 1,129 + `integration` 1,058 + `util` 993 + `mcp` 813 +
`hardening` 514 + `config` 223 + `main` 83; plus 1,000-line embedded
fallback UI `ui.blood` and the vendored
`web-dist/` frontend, 30 files / 1.4 MB) against the original's
~116,500 lines of TypeScript, of which the kept frontend is no
longer ported at all. By contract surface: 117/119 routes
implemented, 0 shape stubs, 2 honest 501 stubs (updates/apply,
claude/install); core boot + chat + files + terminal + swarm + MCP
tool loop works end-to-end against the mock agent, Claude chat
against the mock Claude CLI.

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
# Swarm/updates/telemetry/gzip smoke (port 3467):
python3 tests/smoke_swarm.py
# Builtin-MCP smoke (port 3468):
python3 tests/smoke_mcp.py
# Wave-3 depth smoke (ports 3469/3470):
python3 tests/smoke_depth3.py
# Hardening smoke: gzip/auth-restart/limits/headers/perf (port 3479):
python3 tests/smoke_hard.py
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

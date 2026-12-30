# Porting Graviton to Blood

Status as of the first working slice (2026-12-30). This document is the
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
  behavior — answers a real HTTP request in a smoke test.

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
| Node HTTP + WebSocket server | `http` package (HTTP/1.1+2, routing, SSE, WebSockets) |
| React + Vite WebUI | Embedded HTML/CSS/JS served by the binary (`ui.blood`); no build step |
| ACP JSON-RPC over stdio | `std.sys.spawn_io` full-duplex child + hand-rolled NDJSON framing (`util.blood`); `jsonrpc` package available |
| JSON | `std.json` (`@derive(std.Json)`, `Value` DOM) |
| Filesystem / file API | `std.sys.Fs` + symlink-resolving path checks |
| Terminal (PTY) | one-shot shell now; `pty` package for interactive PTY later |
| SQLite / persistence | JSON files under `--data-dir` now; `sql`/`bsqlite` later |
| CLI parsing | hand-rolled pure parser mirroring Graviton flags (`config.blood`); `cli.Command` derive available |
| Tests (vitest) | inline Blood `test` blocks, `blood test` |

## Working now (verified)

- **CLI/config**: all Graviton flags + `GRAVITON_*` env, `--flag=value`,
  help/version, password file, refusal to bind non-loopback without a
  password. Unit-tested.
- **HTTP server**: `http` package App layer, signal-aware shutdown
  (SIGINT/SIGTERM drain), loopback vs any-address bind.
- **WebUI**: embedded single page — dark/light themes, file browser +
  viewer, sessions, chat, notes, password field, responsive layout.
- **File API**: list/read/write inside the workspace; `..`, absolute
  paths, and symlink escapes are rejected (resolve-then-prefix check);
  1 MiB inline-read cap.
- **Password gate**: `x-graviton-password` / Bearer, constant-time-ish
  compare; health and index stay public, API requires auth when set.
- **Notes**: create/list, persisted to `<data-dir>/notes.json`.
- **Sessions/chat**: in-memory sessions with message history; chat
  records messages and reports provider state honestly.
- **ACP client**: spawns `agy acp --gemini-dir <data-dir>/agy-profile
  --app-data-dir antigravity-acp` with the original's scrubbed
  environment (ambient Gemini/Google/GCP/password vars removed,
  `GEMINI_HOME` + file credential storage set) and managed
  `settings.json`. `GET /api/acp/status` runs `initialize` +
  `authenticate` (oauth-personal). Chat performs a full round-trip per
  message: `initialize` -> `authenticate` -> `session/new` ->
  `session/prompt`, collecting `agent_message_chunk` updates;
  `session/request_permission` is answered `cancelled` and
  `elicitation/create` cancelled until the approval UI lands; the
  plain-text sign-in line is detected. Capabilities advertised match
  the original (fs/terminal false, elicitation form). Verified end to
  end against a mock `agy` speaking NDJSON JSON-RPC (real `agy` is not
  installed in this environment).
- **Terminal**: one-shot command execution in the workspace with
  captured stdout/stderr/exit code.
- **Providers**: list + memory-only API key storage (never persisted
  or echoed), mirroring the original's credential policy.
- **Tests**: 8 unit tests (config, path safety, query decoding, secret
  compare, ACP framing) — `blood test` green, `blood lint` clean.


## Workspace-depth workstream (2026-12-31, feat/workspace-depth)

Master's direction: **keep the original React UI, rewrite the backend.**
Endpoints therefore serve the original frontend's routes/shapes
(`packages/web/src/lib/api.ts`, `files-api.ts`, shared types; see
CONTRACT.md in the UI worktree) *and* the brief's simpler contract as
aliases. All logic is in `workspace_depth.blood` (Blood reserves
`workspace.blood` for the workspace manifest, so that filename cannot be
a source file) with dispatch/state hooks in `server.blood` and HTTP-client
wiring in `main.blood` (`http.ClientFetch` + `tls.Unaudited`; `tls` is now
a direct dep, replacing the `http`→`tls` grant).

Working and smoke-verified (73 curl checks, mock agy + mock
OpenAI-compatible server, restart persistence, password 401):

- **Sessions**: persisted to `<data-dir>/sessions.json` (atomic write via
  `Fs.write_atomic`), loaded on first use, saved on every mutation
  including chat. Auto-title from the first user message (chat hook).
  Original: `GET/POST /api/sessions` (SessionSummary[] / Session with
  turns[]), `GET/PATCH/DELETE /api/sessions/:id`, `POST .../:id/fork`,
  `GET /api/sessions/search?q=` (MessageSearchHit[]), `GET .../:id/export`
  ({filename, markdown}). Brief aliases: `GET /api/session?id=`,
  `POST /api/sessions/{rename,delete,fork}`, `GET /api/sessions/export?id=`
  (markdown download). Session ids are strings in original-shape payloads
  (numericId also emitted); brief payloads keep messages[].
- **File manager**: original `list/tree/read/open/save/create/rename/
  delete/download/search` + chunked `upload/{init,chunk,status,finish}` +
  brief `mkdir`, raw `POST /api/files/upload?path=`. All containment-checked
  (resolve-then-prefix, symlink escapes rejected). `cwd` must resolve to
  the configured workspace (single-workspace server). Caps: save 8 MiB,
  raw upload 32 MiB, chunked/download 64 MiB. Delete: recursive only with
  `{recursive:true}` (brief) or `{confirm:true}` (original UI spelling).
  Not ported: `files/preview*` absolute external paths (deliberate —
  containment), download Range/zip-of-directory/HEAD semantics.
- **Git** (no original HTTP routes): `GET /api/git/status` →
  {branch, isRepo, entries:[{path,status}]}, `GET /api/git/diff?path=` →
  {path, diff}. Subprocess, scrubbed env, timeout, capped output.
- **Terminal**: `POST /api/terminal/session|input|close`,
  `GET /api/terminal/output?id=&since=` → {output, next, alive}. The
  `pty` package needs FFI approval (`allow_ffi`), so **no real PTY**:
  each session is a persistent `sh` process with FIFO stdin (held open
  read-write on fd 3) and append-log stdout/stderr; cwd/env/shell state
  persist, multiple sessions, buffer rotates at 1 MiB. No TTY/job
  control/ANSI addressing. Original UI terminal is WebSocket
  (`terminal:exec/kill` → `terminal:output/exit`) — that transport is the
  ACP/WS workstream's; these HTTP endpoints are the brief contract.
- **Providers**: `GET /api/providers` (configured flags, never keys),
  `POST /api/providers/key` (memory-only), `POST /api/providers/config`
  (non-secret config persisted to `<data-dir>/providers.json`),
  original `GET/POST /api/runtime/env` (Gemini key memory-only, Vertex
  project/location), `GET/POST /api/runtime/openai`,
  `POST /api/runtime/openai/models` (real upstream /models fetch),
  `POST /api/providers/openai/chat` (real forwarding to
  `<base_url>/chat/completions` via Blood http client, bearer key from
  memory, 2 MiB cap, 60 s timeout; ClientFetch allows http+private IPs
  for local endpoints — base_url is operator-configured, route is
  password-gated; TLS is Blood's unaudited TLS 1.3).
- **Profiles/sign-in**: `GET/POST /api/agy/profiles`,
  `PATCH/DELETE /api/agy/profiles/:id`, `POST .../:id/activate` +
  brief `GET /api/providers/profiles`, `POST .../switch`. Named profiles
  are `<data-dir>/agy-profiles/<id>`, default is `<data-dir>/agy-profile`;
  active profile persisted in `<data-dir>/active-profile.txt`, display
  names in `profile-names.json`; no token copying. Profile responses
  include `runtime:{}` placeholder (RuntimeStatus is another workstream).
  Logout → 501. Google sign-in: `POST /api/providers/google/login` +
  original `POST /api/agy/signin/{start,submit,cancel}`,
  `GET /api/agy/signin/status` — spawns `agy acp --gemini-dir <profile>
  --app-data-dir antigravity-acp --login` (scrubbed env, no DISPLAY),
  captures the accounts.google.com URL from its output, code submitted
  via FIFO stdin. Honest 502 when agy is missing.
- **Claude**: `GET /api/claude` + `GET /api/providers/claude` detect the
  binary and `--version`, full ClaudeProviderStatus shape, honest
  not-installed; `POST /api/claude` stores enabled/customModels in memory,
  `POST /api/claude/refresh` re-detects. Install/accounts/sign-in → 501
  (signin status returns idle).
- **Quota**: `GET /api/quota` + `GET /api/runtime/quota` — real:
  `agy usage --json` with profile env, fallback
  `agy -p /usage --output-format json`, normalized to
  AccountQuotaSnapshot {available, groups, fetchedAt, error?} plus brief
  {reason, windows[]}. TSV `/usage` parsing not ported; agy missing →
  available:false with reason.
- **Skills/MCP**: `GET /api/extensions/{skills,mcp}` + brief
  `/api/{skills,mcp}`. Skills scanned from `~/.gemini/config/skills`,
  `~/.gemini/antigravity-cli/skills`, `~/.agents/skills`, workspace
  `.gemini/skills` (SKILL.md frontmatter, capped 200). MCP parsed from
  profile `config/mcp_config.json`, `~/.gemini/config/mcp_config.json`,
  settings files, workspace `.mcp.json` — names/transport/command only,
  env/headers never emitted.

Auth note: all new routes sit behind the existing password gate
(`x-graviton-password`/Bearer). The original UI's cookie login
(`/api/auth/*`) is not in this workstream; until it lands the kept UI
cannot log in with a password set (no-password loopback works).

## Stubbed / partial

- **Chat streaming**: agent text is collected server-side and returned
  whole; token-by-token streaming to the browser (WS/SSE) and a
  persistent agent process across messages are not done yet.
- **Providers**: Claude install/accounts/sign-in and profile logout are 501.
- **Sessions**: rewind/queue/steer/compact not in this workstream.
- **Terminal**: persistent shells over FIFO pipes; no PTY (FFI approval), no WS transport here.

## Original scope notes (from full inventory)

The original is larger than its README headline: ~110 HTTP routes, a
WebSocket event protocol (`turn:delta`, `tool:update`,
`permission:requested`, terminal streaming, …), Claude provider,
Gemini->OpenAI bridge (~3.5k LOC), Graviton-managed subagents/swarm
(~4.3k LOC) + native swarm inspection, SSH hosts, secrets tool,
builtin MCP tools (search/ssh/secrets/subagents), auto-compaction,
self-update, telemetry, and ~18.5k LOC of server tests with a fake
agy. Tier 1 for parity: session store + ACP driver depth + Google
sign-in + chat UI depth. Tier 2: profiles, other providers, notes/
terminal/file-manager depth, fork/rewind/search, compaction, themes.
Tier 3: swarm/subagents, SSH, secrets, theme editor, self-update.

## Not ported yet (roadmap, roughly in order)

1. **Persistent ACP client**: keep `agy acp` alive across messages,
   stream `session/update` to the browser (WebSocket or SSE via
   `http`), interactive `session/request_permission` approvals,
   cancel, models/modes, tool-call/diff rendering.
2. **Provider sign-in**: Google account profiles (isolated profile
   dirs, remote login link), Gemini API key / Vertex env injection,
   OpenAI-compatible localhost bridge, Claude CLI provider.
3. **Session depth**: persistence, titles, fork/rewind, full-text
   search, Markdown export, context-window usage, queue/steer,
   image paste/drag-drop.
4. **Workspace tools**: file tree with git status, inline editor
   (save, diffs), notes per workspace, skills/MCP inspector.
5. **Terminal**: interactive PTY (`pty` package), persistent CWD,
   multiple shells, ANSI rendering.
6. **Quota & profiles**: 5h/weekly quota monitor, manual profile
   switching, AI-credits fallback toggle.
7. **Polish**: 8 themes, command palette, keyboard shortcuts,
   `openui-lang` visual reports, PWA install/offline, telemetry opt-out.
8. **Hardening**: TLS termination guidance (Blood TLS is unaudited —
   prefer a reverse proxy), rate limiting, audit of password/session
   handling, fuzz/property tests for framing and path safety.

## Coverage estimate

By lines, this slice is ~2,000 lines of Blood against ~116,500 lines of
TypeScript — under 2%. By user-visible surface it covers the shell
(server, UI, files, notes, sessions, auth, ACP handshake) but not the
agent depth that makes Graviton Graviton. The ACP client (roadmap #1)
is the critical path; everything else layers on it.

## Build / run / test

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check
blood test
blood lint
blood build -o ./graviton-blood
./graviton-blood --port 3456 --dir /path/to/project --data-dir ./data
```

# Porting Graviton to Blood

Status as of the ACP/streaming workstream (2026-12-31), on top of the first working slice (2026-12-30). This document is the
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
| React + Vite WebUI | **Kept as-is** (Master, 2026-12-31: "keep the ui only rewrite the backend"); Blood serves the built `packages/web` dist and implements its REST + `/ws` contract. The embedded `ui.blood` page is the first slice's placeholder, pending coordinator integration of static serving |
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
- **HTTP server**: `http` package **Exchange + Ticker** layer (see
  "Streaming mechanism" below), signal-aware shutdown (SIGINT/SIGTERM
  drain + ACP child teardown), loopback vs any-address bind.
- **WebUI**: embedded single page — dark/light themes, file browser +
  viewer, sessions, chat, notes, password field, responsive layout.
- **File API**: list/read/write inside the workspace; `..`, absolute
  paths, and symlink escapes are rejected (resolve-then-prefix check);
  1 MiB inline-read cap.
- **Password gate**: frontend cookie session (`graviton_auth` opaque
  token, HttpOnly, SameSite=Strict; `GET /api/auth/status`,
  `POST /api/auth/login|logout`) plus the first slice's
  `x-graviton-password` / Bearer for programmatic use; health, index
  and auth routes stay public, other API + `/ws` require auth when a
  password is set. Logout closes WebSockets.
- **Notes**: create/list, persisted to `<data-dir>/notes.json`.
- **Sessions/chat**: in-memory sessions with message history; chat
  records messages and reports provider state honestly.
- **Persistent ACP client**: one `agy acp --gemini-dir
  <data-dir>/agy-profile --app-data-dir antigravity-acp` child is kept
  alive across messages and multiplexes every Graviton session (one
  ACP `session/new` per Graviton session, mapped in state and exposed
  as `cliConversationId`). Spawn semantics are unchanged from the
  first slice: isolated profile, managed `settings.json`, scrubbed
  environment, `initialize` -> `authenticate` (oauth-personal), and
  detection of the plain-text sign-in line. On crash/EOF the session
  map is dropped, in-flight turns fail (or finish `canceled` if a
  cancel was in progress), queued turns restart the child, and the
  next prompt respawns + re-handshakes. SIGINT/SIGTERM and layer
  teardown close stdin and abort the child. One active prompt per
  Graviton session; further prompts for that session queue in order,
  other sessions run concurrently on the same child.
- **Frontend chat contract** (kept React UI; authoritative shapes from
  `packages/web/src/lib/api.ts`, `packages/shared/src/types.ts`, and
  the parallel `CONTRACT.md` inventory): `POST/GET /api/sessions`,
  `GET/PATCH/DELETE /api/sessions/{id}`,
  `POST /api/sessions/{id}/prompt|queue|steer|cancel`,
  `POST /api/sessions/{id}/permissions/{permissionId}` `{optionId}`,
  `POST /api/sessions/{id}/elicitations/{elicitationId}`
  `{action, content?}`,
  `GET /api/sessions/{id}/turns/{turnId}/tools/{toolId}`,
  `GET /api/runtime`, `GET /api/workspaces`, auth routes above, and
  `/ws` with `connected {runtime}`, client `subscribe`/`ping` ->
  `pong`, `terminal:exec|kill`, and server events `turn:added`,
  `turn:delta`, `tool:update`, `turn:plan`, `turn:finished`,
  `session:patch`, `session:deleted`, `permission:requested|resolved`,
  `elicitation:requested|resolved`, `terminal:output|exit`. Events
  broadcast to all sockets (the original ignores `subscribe` for
  routing too). ACP `session/update` kinds handled:
  `agent_message_chunk`, `agent_thought_chunk`, `tool_call`,
  `tool_call_update` (status/kind mapping, text output, unified diff
  from diff content blocks), `plan`, `usage_update`,
  `available_commands_update`, `session_info_update` (title),
  `current_mode_update`. Prompt results carry usage into
  `turn:finished`/`cumulativeUsage`; `stopReason:"cancelled"` maps to
  turn status `canceled`.
- **Permissions / elicitations / cancel**: ACP
  `session/request_permission` and `elicitation/create` block the
  agent turn (session status `waiting_permission`) until the UI (or
  the alias routes below) decides; the decision is written back as
  the JSON-RPC response (`{outcome:{outcome:"selected",optionId}}` /
  `{action, content?}`). No decision within 120 s answers
  `cancelled`/`cancel`. Cancel sends ACP `session/cancel`, resolves
  any waiting permission/elicitation as cancelled, and locally
  finishes the turn `canceled` after a 5 s grace if the agent never
  settles.
- **Invented slice aliases** (first-slice contract, kept working):
  `POST /api/chat {session_id, message}` ->
  `{reply, session_id, sessionId, turn_id, provider, tool_calls,
  toolCalls}`; `POST /api/chat/stream {session_id, message}` SSE
  `data: {type: delta|thought|tool|plan|permission|elicitation|done|error, ...}`
  with permission events `{id, session_id, title,
  options:[{id, name, kind}]}`; `GET /api/events?session_id=&since=N`
  long-poll replay of the same event queue (`{events, next,
  session_id}`); `POST /api/permissions/decide {id, option_id}` or
  `{id, decision: allow_once|allow_session|reject}`;
  `POST /api/elicitations/decide {id, action, content?}`;
  `POST /api/chat/cancel {session_id}`. `GET /api/acp/status` reports
  `{available, detail, agy_bin, stage, pid, spawn_count,
  session_count, sessions}`.
- **Terminal**: one-shot command execution in the workspace with
  captured stdout/stderr/exit code.
- **Providers**: list + memory-only API key storage (never persisted
  or echoed), mirroring the original's credential policy.
- **Tests**: 12 unit tests (config, path safety, query decoding,
  secret compare, ACP framing, chat-event encoding, permission
  decision mapping, ACP session map, ACP update mapping) plus
  `tests/mock-agy.sh` (NDJSON ACP fixture: thought, plan, tool_call
  with diff, permission/elicitation echo, slow/cancel, crash) and
  `tests/smoke.py` (43 end-to-end checks on port 3461: password gate
  on new routes, cookie auth, WS connected/pong/events, frontend
  prompt, persistence across messages on one pid/session, SSE order,
  approve + reject, elicitation, cancel, events replay, crash ->
  restart with `spawn_count` 2, clean SIGTERM). `blood check`,
  `blood test`, `blood lint`, `blood build` green. Real `agy` is not
  installed in this environment, so ACP behavior is verified against
  the mock only.

## Stubbed / partial

- **Queue/steer**: `queue` and `steer` currently alias `prompt`
  (turn materializes immediately, queues behind a running turn on the
  same session); no true mid-turn steering or queued-prompt removal.
  Prompt `attachments`/`images`/`quotes` are accepted and ignored.
- **Compact projection**: `?compact=1` is accepted but the full
  session (tool output/diff/parameters inline) is returned; the lazy
  tool-detail endpoint exists for when compaction lands.
- **Runtime/models**: `/api/runtime` is minimal (`availableModels: []`,
  versions `0.0.0`, platform hardcoded `linux`, one default workspace
  from `--dir`); no model discovery, `config_option_update`, or
  `subagent_update` handling yet. Boot-tolerated routes owned by
  parallel workstreams (`/api/cli-settings`, `/api/runtime/env`,
  `/api/secrets/pending`, file manager, static dist serving) are not
  in this branch.
- **WS terminal**: `terminal:exec` is one-shot and blocks the reactor
  while the command runs; no interactive PTY. Dead WebSocket entries
  stay in state with buffers cleared (fd closed) until restart.
  No delta throttling/coalescing.
- **Quota**: `/api/quota` returns a stub.
- **Providers**: keys are stored but no provider calls are made;
  Google/Claude sign-in flows not ported.
- **Sessions**: in-memory only; no persistence, fork/rewind, search.
- **Terminal**: one-shot only; no interactive PTY, no multi-shell.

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

1. ~~**Persistent ACP client**~~ — done in this workstream (above);
   remaining ACP depth: models/modes discovery, config options,
   subagent updates, delta throttling.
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

By lines, the Blood backend is now ~5,000 lines against ~116,500
lines of TypeScript (the kept frontend is no longer ported at all).
By user-visible surface it covers the shell plus the core chat loop
(persistent ACP, streaming, permissions, cancel, tool diffs) against
a mock agent; provider sign-in, session persistence/depth, and the
long tail of panels remain.

## Build / run / test

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check
blood test
blood lint
blood build -o ./graviton-blood
./graviton-blood --port 3456 --dir /path/to/project --data-dir ./data
# ACP/streaming smoke against the mock agent (port 3461):
python3 tests/smoke.py
```

## Streaming mechanism (why Exchange + Ticker)

The first slice used the `http` package's `App` layer, whose handler
returns one whole `http.Response`. That cannot stream, and a handler
that blocks waiting for a permission decision would block the very
request that carries the decision. This workstream therefore uses
`http.Exchange`:

- `POST /api/chat` and `POST /api/chat/stream` return
  `http.Outcome.Pull {head, flight}`; the reactor calls `pull` for
  each chunk. Chat waits cooperatively, then emits its JSON; stream
  emits SSE frames from the per-session event queue as ACP updates
  land. `GET /api/events` is the same Pull mechanism as a 25 s
  long-poll over that queue (replay/fallback; true streaming works,
  so it is not a workaround).
- `/ws` is an `http.Outcome.Upgrade` route; the detached fd is kept
  in state and frames are encoded/decoded with the `http` package's
  WebSocket helpers.
- Turns run asynchronously in state, never inside a request handler.
  A 25 ms `http.Ticker` (`ServeOptions {tick_ms: .Some(25)}`) pumps
  the ACP child's stdout/stderr non-blockingly, flushes/reads
  WebSocket sockets, enforces permission/elicitation/cancel
  deadlines, and converts SIGINT/SIGTERM into a clean drain +
  child shutdown. `PullStep.Wait` suspends a stream until a later
  reactor turn, which the tick guarantees. This keeps one
  cooperative thread owning the child and all sockets — no worker
  lanes, no locks held across waits (one trap found by smoke:
  `IoChild.read_stderr_some` blocks; the pump uses
  `read_stderr_within(..., 0)`).


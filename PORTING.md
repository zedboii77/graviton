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

## Stubbed / partial

- **Chat streaming**: agent text is collected server-side and returned
  whole; token-by-token streaming to the browser (WS/SSE) and a
  persistent agent process across messages are not done yet.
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

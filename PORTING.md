# Porting Graviton to Blood

The server of Graviton v0.11.0 (commit `ee8f69a`) rewritten in Blood. The
React UI is the original, unchanged (`web/`, built into `web-dist/`).
This file says where the two servers differ, how the port is built, and what was checked.

## Coverage

Every route of the original exists and does its work. On 2026-12-31 the
route list, the WebSocket messages and the names of all shared data fields
were compared with the original's source, and what was missing was added.

The port also runs natively on Windows, where the original relies on Unix
tools in places.

## Differs on purpose

- **Telemetry is off** until the user turns it on *and* sets
  `GRAVITON_TELEMETRY_URL`. The original sends by default.
- **Turbo mode stays with its chat.** The original also rewrites agy's
  shared settings file, which loosens every other chat on the account.
- **A missing agy is installed** at the start with Google's installer, unless
  `GRAVITON_AGY_INSTALL=0`; the original only shows the command.
- **ssh/scp tools** only copy to and from the chat's project folder.
- A model or effort the agent does not offer is refused (400) instead of
  stored.
- The built-in MCP servers share the main port, behind a random token; the
  original opens a second local port.
- The bridge to custom providers answers 200 before the provider has, so
  provider errors travel as an error event. agy 1.6.5 treats both the same.
- "Fetch models" holds other web requests for up to 10 s; chats go on.
- Compaction of an overflowed custom chat sends a trimmed recap to a fresh
  conversation instead of trimming the `/compact` request.
- Checks and updates answer 200 once done, with the problem in the `error`
  field: their answer starts before the outcome is known.
- Files over 4 MB are stored in folder zips without compression, and
  downloads over 4 MB carry no `Content-Length` (HEAD does).
- Uploads cannot be resumed after a server restart.
- Updating Graviton pulls the git checkout the program lies in and runs
  `blood build`; a download fetches the newest `blood-v*` release instead.
  Either waits up to 10 minutes for running chats. Only a systemd service is
  restarted by itself.

`--terminal-pty` is accepted but does nothing: the original has no PTY
either, and Blood's `pty` package needs an FFI grant that is not given.

## Checked

- `blood test`, and the suites in `tests/` against scripted agents.
- Live on Windows, against an endpoint that speaks both the OpenAI and the
  Anthropic API:
  - Claude Code: chats, tools, approvals, questions, plans, steering, cancel,
    resume after a restart, forks, compaction, subagents, extra folders.
  - agy 1.6.5 with a custom provider: chats, tools, turbo mode, workers in
    worktrees, reopening a conversation, extra folders, skills, usage.

Not checked: signing in to Google from the UI, the UI in
a browser, search services that need a key, installing Claude for real,
updating a real agy, and the test suites on Linux (a static build does run
there, with a real agy signed in to Google).

## How it works

One thread owns everything: HTTP, WebSockets, agents and terminals.

- `http.Exchange` with a 25 ms tick (`server.blood`). The tick reads the
  child processes and sockets without blocking and enforces time limits.
- An answer that has to wait is a `Pull` "flight": the request stays open
  and `flight_pull` finishes it on a later tick. Nothing may block in a
  request handler for longer than a quick local command.
- Child processes are `ProcSlot`s on pipes (`proc.blood`), the same on
  every system. Web requests go through the system's `curl` as such a child
  (`webcall.blood`), so TLS is the system's.
- State is JSON files in the data folder (`~/.graviton-blood` unless
  `--data-dir` says otherwise; the original uses `~/.graviton`), written
  whole and atomically.

| File | What |
| --- | --- |
| `main`, `config` | start, options |
| `server` | routes, state, sessions, agy over ACP |
| `acp_depth`, `depth3`, `activity`, `catalog` | queue, steering, compaction, worktrees, order inside an answer, models |
| `agent_auth`, `agent_hosts`, `cli_settings` | agy sign-in, accounts, processes, settings files |
| `bridge`, `provider`, `textrules`, `websearch` | custom providers behind agy |
| `claude_driver`, `claude_setup`, `css` | Claude chats, setup and accounts; SSH hosts, secrets |
| `subagents`, `swarm`, `native_swarm`, `mcp` | workers, agy's own swarm, built-in MCP servers |
| `workspace_depth`, `integration`, `downloads`, `stats`, `quota`, `extensions`, `updates` | files, terminal, projects, notes; downloads, usage, plan, skills, updates |
| `hardening`, `util`, `ui` | compression, limits, sign-in sessions; helpers; fallback page |

## Ground rules

- The original repository is read-only reference.
- Never install npm packages in `web/`: `blood build` refuses the links they
  bring. `scripts/build-web.sh` works in `web/.build` for that reason.
- `web-dist/` is generated; change `web/` and rebuild.
- The toolchain is pinned in `package.blood`; upgrade with
  `blood rewrite --to X.Y.Z`.
- A feature counts as ported when a test drives it over HTTP.

# Graviton (Blood)

A rewrite of [Graviton](https://github.com/zedboii77/graviton) — the WebUI
for Google Antigravity CLI (`agy`) over the Agent Client Protocol (ACP) —
in the [Blood](https://github.com/anomalyco/blood) programming language.

This is a **separate repository** from the original TypeScript Graviton.
The original is untouched; this project ports it feature by feature.
See [PORTING.md](PORTING.md) for coverage, gaps, and the roadmap.

> Blood is early pre-alpha (pinned here to **0.0.28**) with no backward
> compatibility before 1.0, and its crypto/TLS are unaudited. Treat this
> as an experimental port, not a production replacement — yet.

## Quick start

```sh
# Install Blood (https://blood-lang.org)
curl -fsSL https://blood-lang.org/install.sh | sh
export PATH="$HOME/.blood/bin:$PATH"

blood test                 # unit tests
blood build -o ./graviton-blood
./graviton-blood --port 3456 --dir /path/to/your/project
# open http://127.0.0.1:3456
```

Or run without building a binary first:

```sh
blood run -- --port 3456 --dir /path/to/your/project
```

Even without `agy` installed, the WebUI, file explorer/editor, notes,
sessions, and terminal run normally; agent chat lights up when
`agy acp` is available (initialize + session/new + session/prompt).

## CLI

| Flag | Env | Default |
| --- | --- | --- |
| `--port <number>` | `GRAVITON_PORT` | `3456` |
| `--host <address>` | `GRAVITON_HOST` | `127.0.0.1` |
| `--dir <path>` | `GRAVITON_CWD` | `.` |
| `--data-dir <path>` | `GRAVITON_DATA_DIR` | _(notes in memory)_ |
| `--agy-bin <path>` | `GRAVITON_AGY_BIN` | `agy` |
| `--claude-bin <path>` | `GRAVITON_CLAUDE_BIN` | `claude` |
| `--ui-password <secret>` | `GRAVITON_PASSWORD` | _(none)_ |
| `--ui-password-file <path>` | `GRAVITON_PASSWORD_FILE` | _(none)_ |

Binding a non-loopback host without a password is refused. API clients
send the password as `x-graviton-password: <secret>` or
`Authorization: Bearer <secret>`. Provider API keys posted to
`/api/providers/key` are kept in memory only — never persisted or echoed.

## API (current slice)

- `GET /` — WebUI (dark/light themes, file browser, chat, notes)
- `GET /api/health`, `GET /api/config`, `GET /manifest.webmanifest`
- `GET /api/files?path=` — list workspace directory (symlink-safe)
- `GET /api/file?path=` / `PUT /api/file` — read/write workspace file
- `GET|POST /api/notes` — notes (persisted to `<data-dir>/notes.json`)
- `GET|POST /api/sessions`, `POST /api/chat`
- `GET /api/acp/status` — spawns `agy acp`, runs ACP `initialize`
- `POST /api/terminal` — one-shot command in the workspace
- `GET /api/providers`, `POST /api/providers/key` (memory-only keys)
- Sessions depth: `GET/PATCH/DELETE /api/sessions/:id`, fork, search,
  export, persistence to `<data-dir>/sessions.json` (+ brief aliases)
- File manager: `/api/files/{list,tree,read,open,save,create,mkdir,rename,delete,download,search,upload*}`
- `GET /api/git/status`, `GET /api/git/diff?path=`
- Persistent terminal shells: `POST /api/terminal/{session,input,close}`,
  `GET /api/terminal/output` (FIFO pipes, no PTY)
- Providers/profiles/sign-in: `/api/providers/*`, `/api/agy/profiles`,
  `/api/agy/signin/*`, `/api/claude`, `/api/runtime/{env,openai,quota}`
- `GET /api/quota` (real `agy usage --json`), `/api/extensions/{skills,mcp}`

## Layout

- `main.blood` — entry point, config wiring, signal-aware serving
- `config.blood` — CLI/env parsing (pure, tested)
- `util.blood` — path safety, query parsing, ACP JSON-RPC framing (tested)
- `server.blood` — HTTP app layer, state, file API, ACP probe
- `workspace_depth.blood` — sessions/files/git/terminal/providers/quota/skills-MCP
- `ui.blood` — embedded WebUI (no external assets)
- `package.blood` / `package.lock` — Blood manifest, pinned toolchain 0.0.28

## License

MIT — see [LICENSE](LICENSE).

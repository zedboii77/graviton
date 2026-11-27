# Graviton — Antigravity WebUI

A cloud-first web UI for **Google Antigravity CLI (`agy`)**. It drives the unmodified `agy acp` over the official Agent Client Protocol, following the approach of `pingdotgg/t3code`'s Antigravity integration.

## Architecture

Graviton decouples the browser workspace from the Antigravity CLI execution engine across three TypeScript workspaces:

- `packages/shared` (`@graviton/shared`): Wire protocol types (ACP v1 JSON-RPC 2.0), domain models, 6 OpenChamber theme presets, OpenUI reporting grammar, Antigravity model catalog, and slash commands.
- `packages/server` (`@graviton/server`): HTTP + WebSocket harness server managing official Antigravity CLI subprocesses (`agy acp`) in their own profile, session persistence (`~/.graviton/`), remote Google sign-in, interactive tool permission & user-input queues, safe workspace file reading/editing, persistent-CWD ANSI multi-shell terminal, per-workspace Markdown notes, and editing of the profile's agy `settings.json`.
- `packages/web` (`@graviton/web`): React + Vanilla CSS studio interface with OpenChamber's exact shell (Sidebar, Session Tabs strip, Context Ring, docked resizable Context Panel + 44px rail, `⌘K` Command Palette with full-text message search, `?` Keyboard Shortcuts modal), 22-component `openui-lang` visual report renderer, Vitesse syntax highlighting, mid-turn Queue/Steer composer with image paste/drop & code quotes, inline file editor (`⌘S`), multi-shell ANSI terminal, Workspace Notes, Stats dashboard, Archive, and Skills/MCP explorer.

## How Graviton runs agy

Graviton starts the official `agy` binary as `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp` and talks ACP to it. It does not patch agy, read or copy its tokens, or poll it in the background.

- **Prompts are never modified.** What you type is what agy receives (attachments and images are sent as ACP content blocks). Visual reports (`openui-lang` charts and tables) are requested through agy's own system-prompt extension: when `initialize` advertises `agentCapabilities._meta.antigravity.systemPrompt.append`, the guidance is sent as `_meta.antigravity.systemPrompt.append` on `session/new` (and on resume/load). If your agy does not advertise it, visual reports are simply not requested. The per-session "Visual reports" toggle in the context panel controls it (default on), for every sign-in method.
- **Spawn arguments.** Only `acp --gemini-dir … --app-data-dir antigravity-acp` (plus `--login` for the sign-in flow). Permissions work through ACP modes and Graviton's interactive permission prompts. Use agy's native `/goal <objective>` for long-running goals.
- **Honest identity.** `clientInfo` is `{ name: "graviton", title: "Graviton", version: <server package version> }`. File and terminal client capabilities are off, so agy uses its own tools.
- **Isolated profile.** agy runs with `GEMINI_HOME` pointing at `<data dir>/agy-profile` (default `~/.graviton/agy-profile`), separate from your terminal or IDE sign-in. The profile's `antigravity-acp/settings.json` holds `auth.type` and, for Gemini Enterprise and Agent Platform, a `gcp` block with project and location. It never holds credentials. Your global skills and rules in `~/.gemini` (`config/skills`, `antigravity-cli/skills`, `AGENTS.md`, `GEMINI.md`, `config/skills.json`) are symlinked into the profile on a best-effort basis.
- **Scrubbed environment.** Ambient `GEMINI_API_KEY`, `GOOGLE_API_KEY`, Google Cloud credentials and project variables, `GEMINI_HOME`, `BROWSER` and similar are removed (case-insensitively), then only what the chosen sign-in method needs is added back: `GEMINI_API_KEY` for a Gemini API key, `GOOGLE_API_KEY` for Agent Platform with a key. Graviton also sets `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `AGY_ACP_FORCE_FILE_STORAGE=1`, `PYTHONUNBUFFERED=1` and, for a Google account, a placeholder `SSH_CONNECTION` so sign-ins are stored in the profile rather than an OS keyring. API keys live in server memory only.
- **Skills.** The Skills view lists project skills (`.gemini/skills`, `.agents/skills`, `.agent/skills`) and your global skills from `~/.gemini/config/skills` and `~/.gemini/antigravity-cli/skills`, which is what agy loads through the profile links.
- **Version gate.** agy 1.5.1 or newer is required; 1.5.12 or newer is recommended.
- **Reopening conversations.** Saved conversations are reopened with `session/resume` when agy advertises `sessionCapabilities.resume`, otherwise `session/load` when it advertises `loadSession`, otherwise a fresh `session/new`.

Whether a given usage pattern is acceptable under Google's terms for your account or plan is for you to check; Graviton just avoids altering prompts or the agy binary.

### Signing in

Open **Settings → Connection** and pick a sign-in method:

- **Google account**: choose *Sign in with Google*. Graviton runs `agy acp --login` on the server and shows you Google's link. Open it on any device (a phone works), sign in, and paste the code Google shows (or the full page address) back. Only one sign-in runs at a time and it times out after 10 minutes. If agy reports "No browser is available here", this is the fix.
  - **Fallback / secondary Google account profiles (ToS-friendly)**: you can add named fallback accounts (e.g., *Work*, *Backup*) under **Settings → Connection**. Each profile runs in its own isolated `--gemini-dir` (`~/.graviton/agy-profiles/<id>`) using the official `agy acp --login` flow—Graviton never copies tokens, rotates accounts automatically on quota errors, or polls inactive accounts in the background. Switching is always explicit (in Settings or the Sidebar Quota account switcher). For automatic overage fallback on a single personal account, enable **Use AI credits for quota overages** (`useG1Credits`) under **Settings → Agent & tools**.
- **Gemini Enterprise**: needs a GCP project and location (saved on the server, not secret). Sign in from a terminal on the server with the command shown under *Setup commands*.
- **Gemini API key**: paste a key (kept in memory only).
- **Agent Platform (Vertex AI)**: an API key, or a GCP project and location.
- **OpenAI-compatible / Custom provider**: enter any OpenAI-compatible Base URL (OpenRouter, OpenAI, DeepSeek, Ollama, LM Studio, vLLM, etc.), optional memory-only API key, and model IDs (or click *Fetch models*). Graviton runs an authenticated localhost-only Gemini↔OpenAI bridge (`127.0.0.1`, ephemeral port & per-process random token) and spawns unmodified `agy acp` with `GOOGLE_GEMINI_BASE_URL` pointing at that bridge—keeping 100% of `agy`'s native agent loop, tools, diffs, subagents, skills, MCP servers, and permissions while never writing your upstream API key to disk or exposing it to `agy`.

## Requirements

`agy` 1.5.1+ (1.5.12+ recommended). If `agy` is not installed, the UI, files, terminal and notes still work; prompts end with an error until you install it or pass `--agy-bin <path>`.

## Quick Start

```bash
# Install dependencies and build all packages
npm install
npm run build

# Run tests (ACP integration, sign-in flow, profile/env handling and HTTP API)
npm test

# Launch the production server + WebUI
node ./bin/graviton.mjs --port 3456 --dir /path/to/your/project

# Optional: protect remote access with a UI password or point at a specific agy binary
node ./bin/graviton.mjs --port 3456 --agy-bin /usr/local/bin/agy --ui-password my-secret

# Development mode (hot reload server + Vite frontend)
npm run dev
```

## Installing Antigravity CLI (`agy`)

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy --version        # verify >= 1.5.1 (1.5.12+ recommended)
# Then sign in from Settings → Connection in the web UI.
```

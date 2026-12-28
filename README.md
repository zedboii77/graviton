<div align="center">

<img src="docs/logo.svg" alt="Graviton Logo" width="84" height="84" />

# Graviton

### Antigravity WebUI

A sleek, cloud-first web interface for **Google Antigravity CLI (`agy`)**, built on the official Agent Client Protocol (ACP v1).

[![Website](https://img.shields.io/badge/Website-gravitonsite.web.id-da7c47?style=flat-square)](https://gravitonsite.web.id)
[![License: MIT](https://img.shields.io/badge/License-MIT-da7c47?style=flat-square)](./LICENSE)
![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Protocol](https://img.shields.io/badge/Protocol-ACP%20v1-5A67D8?style=flat-square)
![agy](https://img.shields.io/badge/agy-1.5.1%2B-4285F4?style=flat-square)

**[Website](https://gravitonsite.web.id)** · [Features](#features) · [Screenshots](#screenshots) · [Quick Start](#quick-start) · [Providers](#providers--sign-in) · [CLI & Configuration](#cli--configuration) · [Architecture](#architecture) · [Inspiration](#inspiration) · [License](#license)

<br />

<img src="docs/screenshots/hero-dark.png" alt="Graviton — Desktop and Mobile Antigravity WebUI" width="100%" />

</div>

---

## Overview

**Graviton** gives `agy` a fast, desktop-grade browser studio for local and remote machines—complete with a responsive mobile/PWA layout for reviewing runs and approving tool permissions on the go. It launches the **unmodified `agy acp` binary** inside an isolated profile and communicates strictly over standard JSON-RPC ACP—no binary patching, no prompt rewriting, and no credential scraping.

## Features

- **Clean Studio Workspace & Mobile PWA** — Collapsible session sidebar, multi-session tab strip, live context-window usage ring, touch-friendly mobile layout, and 8 curated themes across Dark and Light modes (Orbit, OpenChamber & Flexoki presets).
- **Rich Markdown & Clickable File Chips** — `file://` references render with file-type icons and jump directly to the referenced `#L` line in the docked Files viewer. Includes Vitesse syntax highlighting, GFM tables, task checklists, GitHub callout alerts, and one-click copy on prompts and responses.
- **Tool Activity, Diffs & Permissions** — Color-coded tool rows (*Thinking*, *Read*, *Edit*, *Bash*, *Search*, *Subagents*) with expandable unified diffs (`+add / -del`), interactive permission approval prompts on desktop and mobile, and mid-turn **Queue / Steer** with image paste & drag-and-drop.
- **Docked Workspace Tools** — Resizable right-hand drawer with a File Tree & inline editor (`⌘S`), persistent-CWD multi-shell ANSI Terminal, per-workspace Markdown Notes, Context controls, and Skills/MCP inspector.
- **Visual Reports (`openui-lang`)** — Optional 22-component interactive UI renderer for charts, KPI cards, tables, and structured reports delivered via `agy`'s native system-prompt extension.
- **Live Quota & Account Profiles** — Sidebar Quota monitor (`5h` and `Weekly` windows) with explicit manual switching between isolated Google account profiles.
- **Fast Navigation** — `⌘K` command palette with full-text message search, session forking & rewinding, Markdown export, workspace stats, and keyboard shortcuts (`?`).

---

## Screenshots

### Light Mode & Docked File Viewer
Click any file chip in chat to open the file inline and highlight the exact referenced line—paired with crisp WCAG-tuned light surfaces.

<img src="docs/screenshots/workspace-light.png" alt="Graviton Light Mode with Docked File Viewer" width="100%" />

### Tool Activity, Unified Diffs & Structured Tables
Inspect reasoning, file reads, shell commands, and syntax-highlighted unified diffs cleanly inline without cluttering the conversation.

<img src="docs/screenshots/tools-and-diffs.png" alt="Expanded Tool Calls, Diffs, and Markdown Tables" width="100%" />

### Multi-Provider Sign-In & Isolated Account Profiles
Switch between Google Account (remote browserless login), Gemini Enterprise, Gemini API Key, Vertex AI, or any OpenAI-compatible endpoint from **Settings → Account**.

<img src="docs/screenshots/settings-connection.png" alt="Settings Connection and Multi-Provider Configuration" width="100%" />

---

## Quick Start

### Prerequisites

- **Node.js 20+**
- **Google Antigravity CLI (`agy`) `1.5.1+`** (`1.5.12+` recommended)

```bash
# Install Antigravity CLI if not already installed
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy --version
```

> **Note:** Even without `agy` installed, the WebUI, file explorer, terminal, and workspace notes still run normally until you install `agy` or pass `--agy-bin <path>`.

### Install & Run

```bash
# 1. Clone and install dependencies
git clone https://github.com/zedboii77/graviton.git
cd graviton
npm install

# 2. Build all packages
npm run build

# 3. Start Graviton
node ./bin/graviton.mjs --port 3456 --dir /path/to/your/project
```

Open `http://127.0.0.1:3456` in your browser and sign in under **Settings → Account**.

### Remote Server Example

```bash
GRAVITON_PASSWORD="your-strong-password" node ./bin/graviton.mjs \
  --host 0.0.0.0 \
  --port 3456 \
  --dir /path/to/workspace
```

*(Prefer `GRAVITON_PASSWORD` or `--ui-password-file <path>` over `--ui-password` so secrets never appear in `ps` or shell history. Set `GRAVITON_TRUST_PROXY=1` when running behind a reverse proxy.)*

### Development Mode

```bash
# Hot-reloading server + Vite web frontend
npm run dev
```

---

## Providers & Sign-In

Set up Google under **Settings → Account**, Claude under **Settings → Claude**, and everything else under **Settings → Custom provider**:

| Provider | How It Connects | Credential Storage |
| --- | --- | --- |
| **Google Account** | Runs `agy acp --login` on the server and displays a sign-in link you can complete on any device (including a phone). Supports multiple named isolated profiles. | Stored by `agy` inside its isolated profile directory |
| **Gemini Enterprise** | Uses your configured GCP project & location with server-side CLI authentication. | Managed by `agy` / `gcloud` |
| **Gemini API Key** | Direct API key authentication passed only to the `agy acp` subprocess environment. | **Server memory only** (never written to disk) |
| **Agent Platform (Vertex AI)** | Authenticates via API key or GCP project + location. | **Server memory only** (API key) or GCP metadata |
| **Claude** | Runs the Claude CLI on the server (`2.1.327+`, installed for you if missing) through the Claude Agent SDK. Works with a Claude plan, Anthropic Console, SSO, an API key, Bedrock/Vertex or a gateway. Off until you turn it on. | Sign-ins are stored by the Claude CLI itself. Environment variables you add (such as an API key) go to `provider-credentials.json` (`0600`) and are never sent to the browser |
| **OpenAI-Compatible / Custom** | Works with OpenRouter, OpenAI, DeepSeek, Ollama, LM Studio, vLLM, etc. via a localhost-only (`127.0.0.1`) Gemini↔OpenAI bridge with ephemeral port & per-process token—preserving 100% of `agy`'s native tools, diffs, subagents, skills, and MCP servers. | **Server memory only** (never exposed to `agy` or written to disk) |

<details>
<summary><strong>How Graviton runs <code>agy</code> safely & cleanly</strong></summary>

- **Unmodified binary & prompts:** Graviton spawns `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp` with honest `clientInfo` (`graviton`). User prompts are never rewritten; attachments and images are sent as standard ACP content blocks, and visual reports (`openui-lang`) use `agy`'s own `_meta.antigravity.systemPrompt.append` capability when advertised.
- **Isolated profiles:** Runs with `GEMINI_HOME` pointed at `<data-dir>/agy-profile` (default `~/.graviton/agy-profile`), separate from your terminal or IDE session. Global skills and rules from `~/.gemini` (`config/skills`, `antigravity-cli/skills`, `AGENTS.md`, `GEMINI.md`) are symlinked automatically on a best-effort basis.
- **Scrubbed subprocess environment:** Ambient `GEMINI_API_KEY`, `GOOGLE_API_KEY`, GCP variables, `GEMINI_HOME`, and `BROWSER` are stripped before spawning `agy`, then only the selected provider's variables are injected.
- **Manual profile switching:** Named secondary Google profiles (`~/.graviton/agy-profiles/<id>`) never share or copy tokens, never auto-rotate on quota errors, and are never polled in the background. For automatic overage fallback on a single account, toggle **Keep going on AI credits** (`useG1Credits`) in **Settings → Permissions and tools**.

</details>

<details>
<summary><strong>How Graviton runs Claude</strong></summary>

- **Installing:** Turning Claude on looks for the CLI on `PATH` and in the usual install folders (native installer, npm, pnpm, Bun, Volta, nvm, Homebrew, WinGet and others). If there is none, Graviton downloads the official build from Anthropic (about 330 MB), checks its SHA-256 and runs its own `claude install`, just as Anthropic’s install script does. Nothing is downloaded at startup, or when you set the location yourself.
- **Your CLI, your account:** Graviton starts the unmodified `claude` CLI and never reads or stores its tokens. Signing in runs `claude auth login` on the server: you sign in on Anthropic's page and paste back the one-time code, which goes straight to the CLI.
- **Several accounts:** *This computer* is the sign-in `claude` already uses in a terminal (signing out there signs out both). Accounts you add get their own `CLAUDE_CONFIG_DIR` under `~/.graviton/claude-accounts/<id>`. Graviton never switches accounts by itself.
- **Sessions:** Streaming, diffs, approvals, questions, plan mode, subagents, steering, background commands, images, `/compact`, skills, slash commands, forks and MCP servers work as they do in Claude, next to Graviton's own SSH, secrets and swarm tools. Switching a session between Claude and another provider carries the conversation over as a recap.
- **Modes:** *Ask*, *Accept edits*, *Auto*, *Plan* and *Turbo* map to Claude's own permission modes. "Allow for this session" is never written to your settings files.
- **Trust:** Claude loads a project's own `.claude` settings, hooks and `.mcp.json`, which can run commands. Only open projects you trust.
- **Install size:** the SDK's bundled copies of the CLI (over 300 MB per platform) are replaced by an empty package through `overrides` in `package.json`.

</details>

---

## CLI & Configuration

All options can be passed via CLI flags or environment variables:

| CLI Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--port <number>` | `GRAVITON_PORT` | `3456` | HTTP & WebSocket server port |
| `--host <address>` | `GRAVITON_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for remote access) |
| `--dir <path>` | `GRAVITON_CWD` | Current working directory | Default workspace directory |
| `--data-dir <path>` | `GRAVITON_DATA_DIR` | `~/.graviton` | Sessions, notes, and isolated `agy` profiles |
| `--agy-bin <path>` | `GRAVITON_AGY_BIN` | `agy` | Path or command name of the `agy` binary |
| `--claude-bin <path>` | `GRAVITON_CLAUDE_BIN` | `claude` | Path or command name of the Claude CLI (a location set in Settings wins) |
| `--ui-password <secret>` | `GRAVITON_PASSWORD` | *(none)* | Optional password gate for remote WebUI access |
| `--ui-password-file <path>` | `GRAVITON_PASSWORD_FILE` | *(none)* | Read the WebUI password from a file instead of env/CLI |
| *(env only)* | `GRAVITON_TRUST_PROXY` | `false` | Set `1` behind a reverse proxy to trust `X-Forwarded-*` headers |
| *(env only)* | `GRAVITON_TELEMETRY` / `DO_NOT_TRACK` | enabled (`1`) | Set `GRAVITON_TELEMETRY=0` or `DO_NOT_TRACK=1` (or toggle off in **Settings → System and updates**) to disable anonymous daily version/OS heartbeats |
| *(env only)* | `GRAVITON_TELEMETRY_URL` | *(unset)* | Optional collector endpoint override (`POST /v1/ping`) |

---

## Architecture

Graviton is structured as a 3-package TypeScript monorepo:

| Workspace | Package | Responsibilities |
| --- | --- | --- |
| `packages/shared` | `@graviton/shared` | ACP v1 JSON-RPC types, domain models, 8 theme presets, `openui-lang` grammar, model catalog, and slash command metadata |
| `packages/server` | `@graviton/server` | HTTP + WebSocket harness server, `agy acp` process & profile manager, remote Google sign-in, localhost OpenAI bridge, permission queues, workspace file API, multi-shell ANSI terminal, and notes store |
| `packages/web` | `@graviton/web` | React + Vite + Vanilla CSS studio interface, Markdown & file-chip renderer, 22-component `openui-lang` visual report engine, inline code editor, terminal drawer, and command palette |

### Verification & Tests

```bash
# Typecheck all three workspaces
npm run typecheck

# Run server integration & unit tests (ACP, sign-in flow, profiles, OpenAI bridge, HTTP API)
npm test
```

---

## Inspiration

Graviton draws design and architectural inspiration from two great open-source coding-agent workspaces:

- **[OpenChamber](https://github.com/openchamber/openchamber)** — warm studio workspace aesthetics, theme palettes, and visual kit primitives.
- **[T3 Code](https://github.com/pingdotgg/t3code)** — local-first coding-agent control plane architecture and seamless desktop + mobile supervision workflows.

---

## License

Graviton is released under the [MIT License](./LICENSE).

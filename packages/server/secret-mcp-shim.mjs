#!/usr/bin/env node
/**
 * Built-in stdio MCP server shim for Graviton's private Secret Ask cards.
 * Spawned by `agy acp` via session/new `mcpServers`; forwards tool calls to
 * Graviton's localhost-only SecretMcpBridge authenticated with an ephemeral token.
 */
import readline from 'node:readline';

const BRIDGE_URL = process.env.GRAVITON_SECRET_BRIDGE_URL || '';
const BRIDGE_TOKEN = process.env.GRAVITON_SECRET_BRIDGE_TOKEN || '';
const SESSION_ID = process.env.GRAVITON_SESSION_ID || '';
const SESSION_CWD = process.env.GRAVITON_SESSION_CWD || process.cwd();

const TOOLS = [
  {
    name: 'graviton_secret_run',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Ask the user for secrets (API keys, GitHub tokens, passwords, OTPs) on a private card in the WebUI and run a command once with those secrets injected into its environment variables. ' +
      'NEVER ask the user to paste secrets into the chat transcript. ' +
      'The user approves the exact command preview and enters the secrets on a private masked card; stdout and stderr have every secret value automatically replaced with [secret:NAME]. ' +
      'Runs without a shell (for shell scripts, pass program "sh" or "bash" with args ["-c", "<script>"]). ' +
      'The user may choose to remember a field for 10 minutes or for the whole session in this chat (reused automatically without re-prompting), or save it for the project or globally (confirmed with one click on later calls).',
    inputSchema: {
      type: 'object',
      properties: {
        program: {
          type: 'string',
          description: 'Executable to run (by name on PATH or absolute path). No shell; for scripts use "bash" with args ["-c", "..."].',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command arguments without secrets.',
        },
        reason: {
          type: 'string',
          description: 'Short explanation of what the command will do with the secret(s).',
        },
        inputs: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          description: 'Secrets the command reads from its environment.',
          items: {
            type: 'object',
            properties: {
              env: {
                type: 'string',
                description: 'Environment variable name (e.g. GITHUB_TOKEN, OPENAI_API_KEY).',
              },
              label: {
                type: 'string',
                description: 'Human-readable field label shown on the private card.',
              },
              placeholder: {
                type: 'string',
                description: 'Optional format hint (e.g. ghp_..., sk-...).',
              },
            },
            required: ['env', 'label'],
            additionalProperties: false,
          },
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          maximum: 600000,
          description: 'Command timeout in milliseconds after the user submits (default 120000).',
        },
      },
      required: ['program', 'reason', 'inputs'],
      additionalProperties: false,
    },
  },
  {
    name: 'graviton_secret_request',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Ask the user for a single secret (such as a key file, kubeconfig, certificate, or token needed on disk) via a private card in the WebUI. ' +
      'The secret is written to a private 0600 file (auto-deleted after 24 hours) and only the file path is returned. ' +
      'Read it inside the command that needs it (e.g. TOKEN="$(cat <file>)"); never print, echo, log, or copy it into the project.',
    inputSchema: {
      type: 'object',
      properties: {
        label: {
          type: 'string',
          description: 'What the secret is (card title, e.g. "GitHub Personal Access Token").',
        },
        reason: {
          type: 'string',
          description: 'What you will do with the secret.',
        },
        placeholder: {
          type: 'string',
          description: 'Optional format hint (e.g. ghp_...).',
        },
      },
      required: ['label', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'graviton_secret_forget',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Forget secrets remembered for 10 minutes in this chat session. Set saved: true only when the user explicitly asks to forget saved project/global secrets too (which prompts confirmation on a private card).',
    inputSchema: {
      type: 'object',
      properties: {
        saved: {
          type: 'boolean',
          description: 'Also ask the user on a card to forget saved project/global secrets.',
        },
      },
      additionalProperties: false,
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}

async function callBridge(action, args) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) {
    return { ok: false, error: 'Graviton secret bridge is not configured for this session.' };
  }
  const res = await fetch(`${BRIDGE_URL}/mcp/secret/${action}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({
      sessionId: SESSION_ID,
      cwd: SESSION_CWD,
      input: args ?? {},
    }),
  });
  const data = await res.json().catch(() => ({ error: `Bridge HTTP ${res.status}` }));
  if (!res.ok) {
    return { ok: false, error: data.error || `Bridge HTTP ${res.status}` };
  }
  return { ok: true, data };
}

async function handleMessage(msg) {
  const { id, method, params } = msg;
  if (method === 'notifications/initialized' || id === undefined) return;

  if (method === 'server/discover') {
    send({
      id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'graviton-secrets', version: '0.1.0' },
      },
    });
    return;
  }

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'graviton-secrets', version: '0.1.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    send({ id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    send({ id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments ?? {};
    let action;
    if (toolName === 'graviton_secret_run') action = 'run';
    else if (toolName === 'graviton_secret_request') action = 'request';
    else if (toolName === 'graviton_secret_forget') action = 'forget';
    else {
      send({
        id,
        result: {
          content: [{ type: 'text', text: `Unknown tool: ${String(toolName)}` }],
          isError: true,
        },
      });
      return;
    }

    try {
      const outcome = await callBridge(action, args);
      if (!outcome.ok) {
        send({
          id,
          result: {
            content: [{ type: 'text', text: outcome.error }],
            isError: true,
          },
        });
        return;
      }
      send({
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(outcome.data, null, 2) }],
          isError: false,
        },
      });
    } catch (err) {
      send({
        id,
        result: {
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        },
      });
    }
    return;
  }

  send({
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleMessage(parsed);
});

#!/usr/bin/env node
/**
 * Built-in stdio MCP server shim for Graviton's VM SSH Credential Manager.
 * Spawned by `agy acp` via session/new `mcpServers`; forwards tool calls to
 * Graviton's localhost-only SshMcpBridge authenticated with an ephemeral token.
 */
import readline from 'node:readline';

const BRIDGE_URL = process.env.GRAVITON_SSH_BRIDGE_URL || '';
const BRIDGE_TOKEN = process.env.GRAVITON_SSH_BRIDGE_TOKEN || '';
const SESSION_ID = process.env.GRAVITON_SESSION_ID || '';
const SESSION_CWD = process.env.GRAVITON_SESSION_CWD || process.cwd();

const TOOLS = [
  {
    name: 'ssh_list_hosts',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'List all VM SSH hosts saved in Graviton (returns names, hostnames/IPs, ports, usernames, auth types, default directories, tags, notes, and last test status — never raw keys or passwords).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_exec',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Run a shell command on a saved VM SSH host by name (e.g. "prod-api" or "@vm:prod-api") using its stored credentials securely on the server. All stored secrets are automatically redacted from stdout and stderr.',
    inputSchema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Saved VM name (case-insensitive, with or without "@vm:" prefix) or host ID.',
        },
        command: {
          type: 'string',
          description: 'Shell command to execute on the remote VM.',
        },
        cwd: {
          type: 'string',
          description: 'Optional remote working directory (overrides the host default directory).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 300000,
          description: 'Command timeout in milliseconds (default 60000, max 300000).',
        },
      },
      required: ['host', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_upload',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Upload a local file or directory to a saved VM SSH host via scp using its stored credentials.',
    inputSchema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Saved VM name (with or without "@vm:" prefix) or host ID.',
        },
        localPath: {
          type: 'string',
          description: 'Local file or directory path (relative to the current workspace or absolute).',
        },
        remotePath: {
          type: 'string',
          description: 'Destination path on the remote VM.',
        },
        recursive: {
          type: 'boolean',
          description: 'Set true to upload a directory recursively.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 300000,
          description: 'Transfer timeout in milliseconds (default 60000, max 300000).',
        },
      },
      required: ['host', 'localPath', 'remotePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_download',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Download a file or directory from a saved VM SSH host to the local workspace via scp using its stored credentials.',
    inputSchema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Saved VM name (with or without "@vm:" prefix) or host ID.',
        },
        remotePath: {
          type: 'string',
          description: 'Source path on the remote VM.',
        },
        localPath: {
          type: 'string',
          description: 'Destination local path (relative to the current workspace or absolute).',
        },
        recursive: {
          type: 'boolean',
          description: 'Set true to download a directory recursively.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 300000,
          description: 'Transfer timeout in milliseconds (default 60000, max 300000).',
        },
      },
      required: ['host', 'remotePath', 'localPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssh_test',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Test SSH connectivity to a saved VM host, measure latency, and update its saved connection status.',
    inputSchema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Saved VM name (with or without "@vm:" prefix) or host ID.',
        },
      },
      required: ['host'],
      additionalProperties: false,
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}

async function callBridge(action, args) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) {
    return { ok: false, error: 'Graviton SSH bridge is not configured for this session.' };
  }
  const res = await fetch(`${BRIDGE_URL}/mcp/ssh/${action}`, {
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

  if (method === 'server/discover' || method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'graviton-ssh', version: '0.1.0' },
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
    if (toolName === 'ssh_list_hosts') action = 'list';
    else if (toolName === 'ssh_exec') action = 'exec';
    else if (toolName === 'ssh_upload') action = 'upload';
    else if (toolName === 'ssh_download') action = 'download';
    else if (toolName === 'ssh_test') action = 'test';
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

    const res = await callBridge(action, args);
    if (!res.ok) {
      send({
        id,
        result: {
          content: [{ type: 'text', text: res.error }],
          isError: true,
        },
      });
      return;
    }
    send({
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(res.data, null, 2) }],
      },
    });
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
  void handleMessage(parsed).catch((err) => {
    if (parsed && parsed.id !== undefined) {
      send({
        id: parsed.id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  });
});

#!/usr/bin/env node
/**
 * Built-in stdio MCP server shim for Graviton's Custom-Provider Subagent Bridge (/cswarm).
 * Spawned by `agy acp` via session/new `mcpServers`; forwards tool calls to
 * Graviton's localhost-only SubagentMcpBridge authenticated with an ephemeral 32-byte token.
 */
import http from 'node:http';
import readline from 'node:readline';

const BRIDGE_URL = process.env.GRAVITON_SUBAGENT_BRIDGE_URL || '';
const BRIDGE_TOKEN = process.env.GRAVITON_SUBAGENT_BRIDGE_TOKEN || '';
const SESSION_ID = process.env.GRAVITON_SESSION_ID || '';
const SESSION_CWD = process.env.GRAVITON_SESSION_CWD || process.cwd();

const TOOLS = [
  {
    name: 'subagent_spawn',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Spawn one or a parallel batch of persistent custom-provider agy subagent workers configured in Graviton Subagent Settings. ' +
      'Supports optional sharding via tasks[] under a base name (<name>-1..k). ' +
      'Model selection is strictly Presets + Default only: pass a configured preset ID or omit preset for the default model.',
    inputSchema: {
      type: 'object',
      properties: {
        workers: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                pattern: '^[a-z0-9][a-z0-9_-]{0,23}$',
                description: 'Unique lowercase worker roster name (or base name when tasks[] is provided).',
              },
              preset: {
                type: 'string',
                description: 'Configured preset ID from Subagent Settings; omit to use the default model.',
              },
              role: {
                type: 'string',
                description: "Short UI role label (e.g. 'API Refactor Coder').",
              },
              brief: {
                type: 'string',
                description: 'Complete self-contained assignment and definition of done.',
              },
              workspace: {
                type: 'string',
                enum: ['inherit', 'worktree'],
                description: 'Override preset workspace isolation (use worktree for parallel file editing).',
              },
              tasks: {
                type: 'array',
                minItems: 1,
                maxItems: 8,
                items: { type: 'string' },
                description: 'Optional per-worker slice targets to shard this entry into <name>-1..<name>-k.',
              },
            },
            required: ['name', 'brief'],
            additionalProperties: false,
          },
        },
        wait: {
          type: 'boolean',
          description:
            'If true, wait for all spawned workers to finish before returning (default false for parallel swarm workflows).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 1800000,
          description: 'Wait timeout in milliseconds when wait is true.',
        },
      },
      required: ['workers'],
      additionalProperties: false,
    },
  },
  {
    name: 'subagent_wait',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Wait until any (mode: "any") or all (mode: "all") target workers complete their active turn. ' +
      'Single calls automatically chunk at <=110s to stay safely under MCP tool-call timeouts and return runningDetails (currentStep, toolCallCount, tokens, recentTools) alongside stillRunning names.',
    inputSchema: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Worker names to wait on; omit to wait on all active workers.',
        },
        mode: {
          type: 'string',
          enum: ['all', 'any'],
          default: 'all',
          description: 'Wait for all target workers or return as soon as any finishes.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 1800000,
          description: 'Maximum milliseconds to wait before returning partial progress (capped at 110s per MCP call).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'subagent_inspect',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Peek into a running or settled worker to inspect its recent tool calls, current step, live token usage, changed files, and latest response/reasoning tail without interrupting it.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Roster name (or worker ID) of the worker to inspect.',
        },
        maxTools: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          default: 8,
          description: 'Maximum number of recent tool calls to include (default 8).',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'subagent_message',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Send a follow-up prompt to an existing waiting worker, preserving its full conversation history and worktree state. ' +
      'Set steer: true to inject guidance into a running worker without interrupting its in-flight tool calls (read at the next step); set interrupt: true with steer: true only to hard-cancel a stuck turn.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Roster name of the worker.',
        },
        message: {
          type: 'string',
          description: 'Follow-up instruction or steering guidance for the worker.',
        },
        steer: {
          type: 'boolean',
          default: false,
          description:
            'When true and the worker is currently running, deliver this message at the next step without interrupting in-flight tools (or cancel and redirect if interrupt: true).',
        },
        interrupt: {
          type: 'boolean',
          default: false,
          description:
            'Optional (only with steer: true). When true, hard-cancel the running worker turn before sending this message.',
        },
        wait: {
          type: 'boolean',
          default: true,
          description: 'If true (default), wait for the follow-up turn to finish before returning.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 1800000,
          description: 'Wait timeout in milliseconds when wait is true.',
        },
      },
      required: ['name', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'subagent_board',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Shared swarm coordination board and live roster status. ' +
      'Use "status" to inspect workers/presets, "read" to read notes, "post" to record shared decisions for subsequent workers, or "title" to name the swarm.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'read', 'post', 'title'],
        },
        title: {
          type: 'string',
          description: 'Swarm title (used when action is "title").',
        },
        message: {
          type: 'string',
          description: 'Note or decision to append to the shared board (used when action is "post").',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'subagent_kill',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Terminate one worker or "all", closing its agy acp process and optionally cleaning up its git worktree and branch.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Worker name or "all".',
        },
        removeWorktree: {
          type: 'boolean',
          default: false,
          description:
            "Remove the worker's git worktree directory (keeps the git branch unless deleteBranch is also true).",
        },
        deleteBranch: {
          type: 'boolean',
          default: false,
          description: 'Also delete the worker git branch (only after merging or discarding changes).',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}

function callBridge(action, args) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) {
    return Promise.resolve({
      ok: false,
      error: 'Graviton subagent bridge is not configured for this session.',
    });
  }

  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(`/mcp/subagent/${action}`, BRIDGE_URL);
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const payload = Buffer.from(
      JSON.stringify({
        sessionId: SESSION_ID,
        cwd: SESSION_CWD,
        input: args ?? {},
      }),
      'utf8',
    );

    const req = http.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
        },
        // Do not impose Node/undici 300s headers timeout: subagent_wait supports up to 1,800,000 ms.
        timeout: 0,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try {
            data = JSON.parse(raw || '{}');
          } catch {
            data = { error: `Bridge HTTP ${res.statusCode || 500}` };
          }
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            resolve({ ok: false, error: data.error || `Bridge HTTP ${res.statusCode || 500}` });
            return;
          }
          resolve({ ok: true, data });
        });
      },
    );

    req.setTimeout(0);
    req.on('error', (err) => {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });
    req.write(payload);
    req.end();
  });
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
        serverInfo: { name: 'graviton-subagents', version: '0.1.0' },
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
        serverInfo: { name: 'graviton-subagents', version: '0.1.0' },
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
    if (toolName === 'subagent_spawn') action = 'spawn';
    else if (toolName === 'subagent_wait') action = 'wait';
    else if (toolName === 'subagent_inspect') action = 'inspect';
    else if (toolName === 'subagent_message') action = 'message';
    else if (toolName === 'subagent_board') action = 'board';
    else if (toolName === 'subagent_kill') action = 'kill';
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

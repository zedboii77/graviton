/**
 * Unified in-process Streamable HTTP MCP server for Graviton's built-in tool servers
 * (`graviton-search`, `graviton-ssh`, `graviton-secrets`, `graviton-subagents`).
 *
 * When `agy acp` advertises `mcpCapabilities.http === true` (agy 1.6+), Graviton hands
 * `agy` loopback HTTP MCP specs instead of spawning 3–4 separate Node.js stdio shim processes
 * per session, saving ~50–70 MiB PSS / ~150–200 MiB RSS per active session and eliminating
 * per-session Node.js spawn latency.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` on an ephemeral port (`0`).
 * - Authenticates every request with a per-process 32-byte random Bearer token via `timingSafeEqual`.
 * - Enforces the subagent recursion guard (`isSubagentSlotId`) on `graviton-subagents`.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { executeRgFiles, executeRgSearch } from './ripgrep-service.js';
import {
  SecretService,
  SecretServiceError,
  type AcpHttpMcpServerSpec,
} from './secret-service.js';
import { SshHostError, SshHostService } from './ssh-host-service.js';
import {
  SubagentBridgeError,
  SubagentBridgeService,
  isSubagentSlotId,
} from './subagent-bridge.js';

export type BuiltInMcpServerName =
  | 'graviton-search'
  | 'graviton-ssh'
  | 'graviton-secrets'
  | 'graviton-subagents';

const MAX_BODY_BYTES = 512 * 1024;
const MAX_CWD_ROUTES = 64;
const MAX_SESSION_ROUTES = 256;
const SSE_KEEPALIVE_MS = 15_000;
const MCP_PROTOCOL_VERSION = '2025-11-25';

const SEARCH_TOOLS = [
  {
    name: 'rg_search',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Primary fast text/regex content search powered by ripgrep (`rg`). Respects `.gitignore` by default, skips binary files and `.git`, and returns `path:line: content` matches (or matching file paths when `filesOnly: true`).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description:
            'Regular expression pattern to search for (or literal string when fixedStrings is true).',
        },
        path: {
          type: 'string',
          description:
            'Optional file or directory to search (relative to workspace root or absolute). Defaults to workspace root.',
        },
        glob: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional ripgrep glob filter(s), e.g. ["*.ts", "!*.test.ts"].',
        },
        fixedStrings: {
          type: 'boolean',
          description: 'Treat pattern as a literal string (-F) instead of a regular expression.',
        },
        caseSensitive: {
          type: 'boolean',
          description: 'Force case-sensitive matching (-s). Defaults to smart-case (-S).',
        },
        ignoreCase: {
          type: 'boolean',
          description: 'Force case-insensitive matching (-i).',
        },
        hidden: {
          type: 'boolean',
          description: 'Include hidden files and directories (still skips .git).',
        },
        noIgnore: {
          type: 'boolean',
          description: 'Do not respect .gitignore / .ignore rules.',
        },
        contextLines: {
          type: 'integer',
          minimum: 0,
          maximum: 10,
          description: 'Number of lines of context before and after each match (-C).',
        },
        filesOnly: {
          type: 'boolean',
          description:
            'Only list relative file paths that contain at least one match (--files-with-matches).',
        },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description:
            'Maximum matching lines (or files when filesOnly is true) to return (default 100, max 500).',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'rg_files',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Primary fast file discovery powered by ripgrep (`rg --files`). Respects `.gitignore` by default, skips `.git`, and supports substring path filtering and glob patterns.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Optional case-insensitive filename or relative path substring filter (ranked exact basename > prefix > substring > path).',
        },
        glob: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional ripgrep glob filter(s), e.g. ["*.tsx", "!*.map"].',
        },
        path: {
          type: 'string',
          description:
            'Optional directory to search (relative to workspace root or absolute). Defaults to workspace root.',
        },
        hidden: {
          type: 'boolean',
          description: 'Include hidden files and directories (still skips .git).',
        },
        noIgnore: {
          type: 'boolean',
          description: 'Do not respect .gitignore / .ignore rules.',
        },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum file paths to return (default 100, max 500).',
        },
      },
      additionalProperties: false,
    },
  },
];

const SSH_TOOLS = [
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

const SECRET_TOOLS = [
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
          description:
            'Executable to run (by name on PATH or absolute path). No shell; for scripts use "bash" with args ["-c", "..."].',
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

const SUBAGENT_TOOLS = [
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
                description:
                  'Unique lowercase worker roster name (or base name when tasks[] is provided).',
              },
              preset: {
                type: 'string',
                description:
                  'Configured preset ID from Subagent Settings; omit to use the default model.',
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
                description:
                  'Override preset workspace isolation (use worktree for parallel file editing).',
              },
              tasks: {
                type: 'array',
                minItems: 1,
                maxItems: 8,
                items: { type: 'string' },
                description:
                  'Optional per-worker slice targets to shard this entry into <name>-1..<name>-k.',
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
          description:
            'Maximum milliseconds to wait before returning partial progress (capped at 110s per MCP call).',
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
          description:
            'Also delete the worker git branch (only after merging or discarding changes).',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
];

const TOOLS_BY_SERVER: Record<BuiltInMcpServerName, readonly Record<string, unknown>[]> = {
  'graviton-search': SEARCH_TOOLS,
  'graviton-ssh': SSH_TOOLS,
  'graviton-secrets': SECRET_TOOLS,
  'graviton-subagents': SUBAGENT_TOOLS,
};

function isValidServerName(value: string): value is BuiltInMcpServerName {
  return (
    value === 'graviton-search' ||
    value === 'graviton-ssh' ||
    value === 'graviton-secrets' ||
    value === 'graviton-subagents'
  );
}

function hashCwdKey(cwd: string): string {
  return createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 16);
}

export interface BuiltInMcpHttpServerDeps {
  secretService: SecretService;
  sshHostService: SshHostService;
  subagentService: SubagentBridgeService;
}

export class BuiltInMcpHttpServer {
  readonly token: string;
  private server?: http.Server;
  private port = 0;
  /** Deterministic `cwdHash -> resolvedCwd` for cwd-scoped servers (`graviton-search`, `graviton-ssh`). */
  private readonly cwdRoutes = new Map<string, string>();
  /** Per-session `sessionId -> resolvedCwd` for session-scoped servers (`graviton-secrets`, `graviton-subagents`). */
  private readonly sessionRoutes = new Map<string, string>();

  constructor(private readonly deps: BuiltInMcpHttpServerDeps) {
    this.token = randomBytes(32).toString('hex');
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    // Allow long-running secret cards and subagent_wait calls without premature request timeout.
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
  }

  async close(): Promise<void> {
    this.cwdRoutes.clear();
    this.sessionRoutes.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  getUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private registerCwd(cwd: string): string {
    const resolved = path.resolve(cwd || process.cwd());
    const key = hashCwdKey(resolved);
    this.cwdRoutes.delete(key);
    this.cwdRoutes.set(key, resolved);
    while (this.cwdRoutes.size > MAX_CWD_ROUTES) {
      const oldest = this.cwdRoutes.keys().next().value;
      if (oldest === undefined) break;
      this.cwdRoutes.delete(oldest);
    }
    return key;
  }

  private registerSession(sessionId: string, cwd: string): void {
    const resolved = path.resolve(cwd || process.cwd());
    this.sessionRoutes.delete(sessionId);
    this.sessionRoutes.set(sessionId, resolved);
    while (this.sessionRoutes.size > MAX_SESSION_ROUTES) {
      const oldest = this.sessionRoutes.keys().next().value;
      if (oldest === undefined) break;
      this.sessionRoutes.delete(oldest);
    }
  }

  unregisterSession(sessionId: string): void {
    this.sessionRoutes.delete(sessionId);
  }

  /**
   * Builds ACP Streamable HTTP `mcpServers` specs for a session.
   * `graviton-search` and `graviton-ssh` use deterministic cwd-scoped URLs so multiplexed
   * sessions in the same workspace share clean MCP server names with zero duplication.
   */
  getSessionMcpSpecs(
    sessionId: string,
    cwd: string,
    opts: { includeSecrets: boolean; includeSubagents: boolean },
  ): AcpHttpMcpServerSpec[] {
    const cwdKey = this.registerCwd(cwd);
    const headers = [{ name: 'Authorization', value: `Bearer ${this.token}` }];
    const baseUrl = this.getUrl();

    const specs: AcpHttpMcpServerSpec[] = [
      {
        type: 'http',
        name: 'graviton-search',
        url: `${baseUrl}/mcp/graviton-search/cwd-${cwdKey}`,
        headers,
      },
      {
        type: 'http',
        name: 'graviton-ssh',
        url: `${baseUrl}/mcp/graviton-ssh/cwd-${cwdKey}`,
        headers,
      },
    ];

    if (opts.includeSecrets || opts.includeSubagents) {
      this.registerSession(sessionId, cwd);
      const encodedId = encodeURIComponent(sessionId);
      if (opts.includeSecrets) {
        specs.push({
          type: 'http',
          name: 'graviton-secrets',
          url: `${baseUrl}/mcp/graviton-secrets/s-${encodedId}`,
          headers,
        });
      }
      if (opts.includeSubagents) {
        specs.push({
          type: 'http',
          name: 'graviton-subagents',
          url: `${baseUrl}/mcp/graviton-subagents/s-${encodedId}`,
          headers,
        });
      }
    }

    return specs;
  }

  private verifyToken(req: IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
    const raw = auth.slice('Bearer '.length);
    const a = Buffer.from(raw, 'utf8');
    const b = Buffer.from(this.token, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.writableEnded) return;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    });
    res.end(JSON.stringify(payload));
  }

  private acceptsEventStream(req: IncomingMessage): boolean {
    const accept = req.headers.accept;
    if (!accept) return false;
    const raw = Array.isArray(accept) ? accept.join(',') : accept;
    return raw.toLowerCase().includes('text/event-stream');
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.verifyToken(req)) {
      this.sendJson(res, 401, { error: 'Unauthorized built-in MCP request.' });
      return;
    }

    const rawPath = (req.url || '').split('?')[0] || '';
    const match = /^\/mcp\/([a-z0-9-]+)\/([^/]+)$/.exec(rawPath);
    if (!match || !isValidServerName(match[1]!)) {
      this.sendJson(res, 404, { error: `Unknown built-in MCP route: ${rawPath}` });
      return;
    }

    const serverName = match[1]!;
    const routeToken = match[2]!;
    const mcpSessionHeader = { 'Mcp-Session-Id': `${serverName}-${routeToken}` };

    if (req.method === 'DELETE') {
      res.writeHead(200, mcpSessionHeader);
      res.end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }

    let sessionId = '';
    let cwd = '';
    if (routeToken.startsWith('cwd-')) {
      const cwdKey = routeToken.slice('cwd-'.length);
      const foundCwd = this.cwdRoutes.get(cwdKey);
      if (!foundCwd) {
        this.sendJson(res, 404, { error: 'Unknown workspace route.' });
        return;
      }
      cwd = foundCwd;
    } else if (routeToken.startsWith('s-')) {
      try {
        sessionId = decodeURIComponent(routeToken.slice('s-'.length));
      } catch {
        this.sendJson(res, 400, { error: 'Malformed session route.' });
        return;
      }
      const foundCwd = this.sessionRoutes.get(sessionId);
      if (!foundCwd) {
        this.sendJson(res, 404, { error: 'Session MCP route is closed.' });
        return;
      }
      cwd = foundCwd;
    } else {
      this.sendJson(res, 404, { error: 'Unknown route token.' });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += b.length;
      if (total > MAX_BODY_BYTES) {
        this.sendJson(res, 413, { error: 'MCP request body too large.' });
        req.destroy();
        return;
      }
      chunks.push(b);
    }

    let msg: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(Buffer.concat(chunks, total).toString('utf8') || '{}') as typeof msg;
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const { id, method, params } = msg;
    if (id === undefined || method === 'notifications/initialized' || method?.startsWith('notifications/')) {
      res.writeHead(202, mcpSessionHeader);
      res.end();
      return;
    }

    if (method === 'server/discover') {
      this.sendJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: serverName, version: '0.1.0' },
          },
        },
        mcpSessionHeader,
      );
      return;
    }

    if (method === 'initialize') {
      const clientProto =
        typeof params?.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : MCP_PROTOCOL_VERSION;
      this.sendJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: { name: serverName, version: '0.1.0' },
          },
        },
        mcpSessionHeader,
      );
      return;
    }

    if (method === 'ping') {
      this.sendJson(res, 200, { jsonrpc: '2.0', id, result: {} }, mcpSessionHeader);
      return;
    }

    if (method === 'tools/list') {
      this.sendJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id,
          result: { tools: TOOLS_BY_SERVER[serverName] },
        },
        mcpSessionHeader,
      );
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      const rawArgs =
        params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      const useSse =
        this.acceptsEventStream(req) &&
        (serverName === 'graviton-secrets' ||
          serverName === 'graviton-subagents' ||
          serverName === 'graviton-ssh');

      if (!useSse) {
        const result = await this.dispatchToolCall(serverName, toolName, rawArgs, sessionId, cwd);
        this.sendJson(res, 200, { jsonrpc: '2.0', id, result }, mcpSessionHeader);
        return;
      }

      // Streamable HTTP SSE with periodic keepalive comments so interactive secret cards
      // and long-running subagent_wait / ssh_exec calls never hit idle socket timeouts.
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        ...mcpSessionHeader,
      });
      res.flushHeaders?.();
      let closed = false;
      const keepalive = setInterval(() => {
        if (closed || res.writableEnded) {
          clearInterval(keepalive);
          return;
        }
        try {
          res.write(': keepalive\n\n');
        } catch {
          clearInterval(keepalive);
        }
      }, SSE_KEEPALIVE_MS);
      keepalive.unref?.();
      res.once('close', () => {
        closed = true;
        clearInterval(keepalive);
      });

      try {
        const result = await this.dispatchToolCall(serverName, toolName, rawArgs, sessionId, cwd);
        if (!closed && !res.writableEnded) {
          const payload = JSON.stringify({ jsonrpc: '2.0', id, result });
          res.write(`event: message\ndata: ${payload}\n\n`);
          res.end();
        }
      } finally {
        clearInterval(keepalive);
      }
      return;
    }

    this.sendJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${String(method)}` },
      },
      mcpSessionHeader,
    );
  }

  private async dispatchToolCall(
    serverName: BuiltInMcpServerName,
    toolName: string,
    args: Record<string, unknown>,
    sessionId: string,
    cwd: string,
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    try {
      if (serverName === 'graviton-search') {
        let outcome;
        if (toolName === 'rg_search') {
          outcome = await executeRgSearch(args, cwd);
        } else if (toolName === 'rg_files') {
          outcome = await executeRgFiles(args, cwd);
        } else {
          return {
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
            isError: true,
          };
        }
        if (!outcome.ok) {
          return {
            content: [{ type: 'text', text: outcome.error || 'Search failed.' }],
            isError: true,
          };
        }
        return {
          content: [{ type: 'text', text: outcome.text }],
          isError: false,
        };
      }

      if (serverName === 'graviton-ssh') {
        let data: unknown;
        if (toolName === 'ssh_list_hosts') {
          const hosts = await this.deps.sshHostService.list();
          data = { hosts };
        } else if (toolName === 'ssh_exec') {
          const host = typeof args.host === 'string' ? args.host : '';
          const command = typeof args.command === 'string' ? args.command : '';
          const remoteCwd = typeof args.cwd === 'string' ? args.cwd : undefined;
          const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;
          data = await this.deps.sshHostService.execCommand(host, {
            command,
            cwd: remoteCwd,
            timeoutMs,
          });
        } else if (toolName === 'ssh_upload' || toolName === 'ssh_download') {
          const direction = toolName === 'ssh_upload' ? 'upload' : 'download';
          const host = typeof args.host === 'string' ? args.host : '';
          const localPath = typeof args.localPath === 'string' ? args.localPath : '';
          const remotePath = typeof args.remotePath === 'string' ? args.remotePath : '';
          const recursive = Boolean(args.recursive);
          const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;
          data = await this.deps.sshHostService.transferFile(direction, host, {
            localPath,
            remotePath,
            recursive,
            timeoutMs,
            sessionCwd: cwd,
          });
        } else if (toolName === 'ssh_test') {
          const host = typeof args.host === 'string' ? args.host : '';
          data = await this.deps.sshHostService.testHost(host);
        } else {
          return {
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: false,
        };
      }

      if (serverName === 'graviton-secrets') {
        if (!sessionId) {
          return {
            content: [{ type: 'text', text: 'sessionId is required.' }],
            isError: true,
          };
        }
        let data: unknown;
        if (toolName === 'graviton_secret_run') {
          data = await this.deps.secretService.handleRun(sessionId, cwd, args);
        } else if (toolName === 'graviton_secret_request') {
          data = await this.deps.secretService.handleRequest(sessionId, args);
        } else if (toolName === 'graviton_secret_forget') {
          data = await this.deps.secretService.handleForget(sessionId, cwd, args);
        } else {
          return {
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: false,
        };
      }

      if (serverName === 'graviton-subagents') {
        if (!sessionId) {
          return {
            content: [{ type: 'text', text: 'sessionId is required.' }],
            isError: true,
          };
        }
        if (isSubagentSlotId(sessionId)) {
          return {
            content: [{ type: 'text', text: 'Nested subagent bridge calls are forbidden.' }],
            isError: true,
          };
        }
        let data: unknown;
        if (toolName === 'subagent_spawn') {
          data = await this.deps.subagentService.handleSpawn(sessionId, cwd, args);
        } else if (toolName === 'subagent_wait') {
          data = await this.deps.subagentService.handleWait(sessionId, args);
        } else if (toolName === 'subagent_inspect') {
          data = await this.deps.subagentService.handleInspect(sessionId, args);
        } else if (toolName === 'subagent_message') {
          data = await this.deps.subagentService.handleMessage(sessionId, args);
        } else if (toolName === 'subagent_board') {
          data = this.deps.subagentService.handleBoard(sessionId, args);
        } else if (toolName === 'subagent_kill') {
          data = await this.deps.subagentService.handleKill(sessionId, args);
        } else {
          return {
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: false,
        };
      }

      return {
        content: [{ type: 'text', text: `Unknown server: ${String(serverName)}` }],
        isError: true,
      };
    } catch (err) {
      if (
        err instanceof SecretServiceError ||
        err instanceof SshHostError ||
        err instanceof SubagentBridgeError
      ) {
        return {
          content: [{ type: 'text', text: err.message }],
          isError: true,
        };
      }
      return {
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      };
    }
  }
}

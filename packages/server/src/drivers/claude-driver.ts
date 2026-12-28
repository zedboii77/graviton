/**
 * Runs Claude sessions through the Claude Agent SDK and the Claude CLI installed on this machine.
 *
 * Each Graviton session keeps one CLI process alive between turns ("slot") and resumes the same
 * conversation when that process has gone. Prompts are sent exactly as typed.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  CanUseTool,
  McpServerConfig,
  ModelInfo,
  OnElicitation,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
  SDKUserMessage,
  SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import {
  addTokenUsage,
  emptyTokenUsage,
  stripClaudeModelPrefix,
  type ElicitationFieldSchema,
  type ExecutionMode,
  type PermissionOption,
  type PlanStep,
  type ReasoningEffort,
  type SlashCommandDescriptor,
  type SubagentActivity,
  type TokenUsage,
  type ToolCallItem,
} from '@graviton/shared';
import type { ClaudeSdk, ClaudeSpawnConfig } from '../services/claude-provider.js';
import type { AcpHttpMcpServerSpec } from '../services/secret-service.js';
import { classifyContextOverflowError } from '../services/compaction-service.js';
import {
  parseElicitationFields,
  sanitizeToolParameters,
  truncateToolDiff,
  truncateToolOutput,
} from './acp-driver.js';
import type { CliDriver, DriverCallbacks, DriverSessionConfig, SteerPromptResult } from './types.js';

const INIT_TIMEOUT_MS = 60_000;
/** After this the CLI is stopped: a cancelled turn must not keep running tools. */
const INTERRUPT_TIMEOUT_MS = 5_000;
const IDLE_CLOSE_MS = 15 * 60_000;
const IDLE_SWEEP_MS = 60_000;
const MAX_IDLE_SLOTS = 4;
const STDERR_TAIL = 2_000;

const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
/** Their result is shown as the turn's plan, or as a card, instead of a tool row. */
const SILENT_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'ExitPlanMode']);
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

const DENIED_MESSAGE = 'The user declined this action. Do not try to do it another way; ask what they want instead.';

export interface ClaudeDriverOptions {
  getSpawnConfig: () => Promise<ClaudeSpawnConfig>;
  getModelInfo: (rawModelId: string) => ModelInfo | undefined;
  isFastMode: () => boolean;
  /** Graviton's own loopback MCP servers for a session. */
  getMcpServers?: (sessionId: string, cwd: string) => AcpHttpMcpServerSpec[];
  onSessionClosed?: (sessionId: string) => void;
  /**
   * Claude started a turn by itself, because something it left running in the background finished.
   * `attach` streams that turn; return false to let it pass unseen.
   */
  onBackgroundTurn?: (sessionId: string, attach: (callbacks: DriverCallbacks) => Promise<void>) => boolean;
  /** The CLI refused the stored sign-in. */
  onAuthFailed?: () => void;
  loadSdk: () => Promise<ClaudeSdk>;
  clientApp: string;
  /** The CLI refuses to skip permissions for root; Graviton then approves the calls itself. */
  isRoot?: boolean;
}

interface Run {
  callbacks?: DriverCallbacks;
  /** Events of a turn nobody is attached to yet. */
  buffered: Array<(cb: DriverCallbacks) => void>;
  startedAt: number;
  /** Prompts sent for this turn that Claude has not answered yet. */
  pending: Set<string>;
  usage: TokenUsage;
  callUsage: Map<string, TokenUsage>;
  streamedMessages: Set<string>;
  textTail: string;
  apiError?: string;
  canceled: boolean;
  compact: boolean;
  settled: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

interface Slot {
  sessionId: string;
  key: string;
  cwd: string;
  query: Query;
  input: PromptQueue;
  abort: AbortController;
  claudeSessionId?: string;
  model: string;
  effort: ReasoningEffort;
  mode: ExecutionMode;
  canBypass: boolean;
  run?: Run;
  tools: Map<string, ToolCallItem>;
  denied: Set<string>;
  subagents: Map<string, { activity: SubagentActivity; callbacks?: DriverCallbacks; background: boolean }>;
  tasks: Map<string, PlanStep>;
  pendingTasks: Map<string, string>;
  commands?: SlashCommandDescriptor[];
  contextWindow?: number;
  lastModel?: string;
  rateLimit?: SDKRateLimitInfo;
  backgroundTasks: number;
  stderr: string;
  /** False until Claude has answered once, so a failed resume can be told from a failed turn. */
  answered: boolean;
  closed: boolean;
  lastActivityAt: number;
}

class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake?: () => void;
  private ended = false;

  push(message: SDKUserMessage): void {
    this.items.push(message);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = undefined;
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function toClaudePermissionMode(mode: ExecutionMode, canBypass: boolean, supportsAuto = true): PermissionMode {
  switch (mode) {
    case 'accept-edits':
      return 'acceptEdits';
    case 'plan':
      return 'plan';
    case 'auto':
      return supportsAuto ? 'auto' : 'default';
    case 'turbo':
      return canBypass ? 'bypassPermissions' : 'default';
    default:
      return 'default';
  }
}

export function fromClaudePermissionMode(mode: PermissionMode | undefined): ExecutionMode | undefined {
  switch (mode) {
    case 'default':
    case 'dontAsk':
      return 'default';
    case 'acceptEdits':
      return 'accept-edits';
    case 'plan':
      return 'plan';
    case 'auto':
      return 'auto';
    case 'bypassPermissions':
      return 'turbo';
    default:
      return undefined;
  }
}

export function claudeToolKind(name: string): ToolCallItem['kind'] {
  if (name.startsWith('mcp__')) return 'mcp';
  if (/^(?:Read|NotebookRead)$/.test(name)) return 'read';
  if (/^(?:Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) return 'edit';
  if (/^(?:Bash|PowerShell|BashOutput|KillShell|KillBash|TaskOutput|TaskStop|Monitor)$/.test(name)) return 'command';
  if (/^(?:Grep|Glob|LS|WebSearch|WebFetch|ToolSearch)$/.test(name)) return 'search';
  if (SUBAGENT_TOOLS.has(name)) return 'subagent';
  return 'other';
}

function toolFilePath(input: Record<string, unknown>): string | undefined {
  return str(input.file_path) ?? str(input.notebook_path);
}

export function claudeToolTitle(name: string, input: Record<string, unknown>, cwd: string): string {
  const file = toolFilePath(input);
  if (file) {
    const relative = path.relative(cwd, file);
    const shown = relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file;
    return `${name} ${shown.replace(/\\/g, '/')}`;
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return `${mcp[1]}: ${mcp[2]}`;
  if (name === 'AskUserQuestion') {
    const first = Array.isArray(input.questions) ? record(input.questions[0]) : {};
    return str(first.question) ?? 'Question';
  }
  const detail =
    str(input.command) ?? str(input.pattern) ?? str(input.query) ?? str(input.url) ?? str(input.skill) ?? str(input.description);
  return detail ? (claudeToolKind(name) === 'command' ? detail : `${name} ${detail}`) : name;
}

/** Unified diff from the CLI's own patch, or from the requested edit while it has not run yet. */
export function claudeToolDiff(
  name: string,
  input: Record<string, unknown>,
  result?: unknown,
): string | undefined {
  const file = toolFilePath(input);
  if (!file || claudeToolKind(name) !== 'edit') return undefined;
  const head = `--- a/${file}\n+++ b/${file}\n`;
  const patch = record(result).structuredPatch;
  if (Array.isArray(patch) && patch.length > 0) {
    const hunks = patch.map((raw) => {
      const h = record(raw);
      const lines = Array.isArray(h.lines) ? h.lines.filter((l): l is string => typeof l === 'string') : [];
      return `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${lines.join('\n')}`;
    });
    return head + hunks.join('\n');
  }
  const lines = (text: string, sign: string) => text.split('\n').map((l) => sign + l);
  const edits = Array.isArray(input.edits) ? input.edits.map(record) : [input];
  const hunks = edits.flatMap((e) => {
    const before = str(e.old_string);
    const after = str(e.new_string) ?? str(e.content) ?? str(e.new_source);
    const body = [...(before ? lines(before, '-') : []), ...(after ? lines(after, '+') : [])];
    return body.length > 0 ? [`@@ -1 +1 @@\n${body.join('\n')}`] : [];
  });
  return hunks.length > 0 ? head + hunks.join('\n') : undefined;
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((raw) => {
      const block = record(raw);
      if (block.type === 'text') return str(block.text) ?? '';
      return block.type === 'image' ? '[image]' : '';
    })
    .filter(Boolean)
    .join('\n');
}

function toTokenUsage(raw: unknown): TokenUsage {
  const u = record(raw);
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  const inputTokens = n(u.input_tokens) + n(u.cache_creation_input_tokens);
  const cacheReadTokens = n(u.cache_read_input_tokens);
  const output = n(u.output_tokens);
  const thinkingTokens = Math.min(output, n(record(u.output_tokens_details).thinking_tokens));
  return {
    inputTokens,
    cacheReadTokens,
    // Claude counts thinking inside its output; Graviton lists the two separately.
    outputTokens: output - thinkingTokens,
    thinkingTokens,
    totalTokens: inputTokens + cacheReadTokens + output,
  };
}

function toCommands(commands: SlashCommand[]): SlashCommandDescriptor[] {
  return commands
    .filter((c) => typeof c.name === 'string' && c.name)
    .map((c) => ({
      command: `/${c.name}`,
      category: 'Tools & Tasks' as const,
      description: str(c.description) ?? 'Claude command',
      ...(str(c.argumentHint) ? { argsHint: c.argumentHint } : {}),
    }));
}

/** Claude's questions as a form: the listed answers, plus room for one of your own. */
export function questionsToFields(input: Record<string, unknown>): {
  fields: ElicitationFieldSchema[];
  toAnswers: (content: Record<string, unknown>) => Record<string, string>;
} {
  const questions = (Array.isArray(input.questions) ? input.questions : []).map(record);
  const fields = questions.flatMap((q, i): ElicitationFieldSchema[] => {
    const options = (Array.isArray(q.options) ? q.options : []).map(record).flatMap((o) => {
      const label = str(o.label);
      const description = str(o.description);
      return label ? [{ value: label, label: description ? `${label}: ${description}` : label }] : [];
    });
    const multi = q.multiSelect === true;
    return [
      {
        name: `q${i}`,
        type: multi ? 'array' : 'string',
        title: str(q.question) ?? `Question ${i + 1}`,
        ...(str(q.header) ? { description: q.header as string } : {}),
        required: false,
        ...(options.length > 0 ? { options } : {}),
        ...(multi ? { multiSelect: true } : {}),
      },
      { name: `q${i}_other`, type: 'string', title: 'Or answer in your own words', required: false },
    ];
  });
  const toAnswers = (content: Record<string, unknown>): Record<string, string> => {
    const answers: Record<string, string> = {};
    questions.forEach((q, i) => {
      const question = str(q.question);
      const picked = content[`q${i}`];
      const own = str(content[`q${i}_other`])?.trim();
      const parts = Array.isArray(picked) ? picked.filter((v) => typeof v === 'string') : [str(picked)];
      const answer = [...(own && q.multiSelect !== true ? [] : parts), own].filter(Boolean).join(', ');
      if (question && answer) answers[question] = answer;
    });
    return answers;
  };
  return { fields, toAnswers };
}

function isMissingConversation(message: string): boolean {
  return /no conversation found|session .*not found|could not find session/i.test(message);
}

/**
 * The SDK warns on every start that skipping permissions leaves `canUseTool` mostly unused. That is
 * intended: Claude's questions, plans and safety checks still arrive through it.
 */
function withoutShadowWarning<T>(start: () => T): T {
  const original = process.emitWarning;
  process.emitWarning = ((...args: Parameters<typeof original>) => {
    const options: unknown = args[1];
    if (record(options).code !== 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED') Reflect.apply(original, process, args);
  }) as typeof original;
  try {
    return start();
  } finally {
    process.emitWarning = original;
  }
}

export class ClaudeDriver implements CliDriver {
  private readonly slots = new Map<string, Slot>();
  /** Sessions whose CLI is still starting; cancelling has to wait for nothing. */
  private readonly starting = new Map<string, { canceled: boolean; ready: Promise<void> }>();
  private sweepTimer?: NodeJS.Timeout;

  constructor(private readonly options: ClaudeDriverOptions) {}

  hasActiveTurn(sessionId: string): boolean {
    return this.starting.has(sessionId) || Boolean(this.slots.get(sessionId)?.run);
  }

  getActiveSlotCount(): number {
    return this.slots.size;
  }

  // --- Prompts -------------------------------------------------------------------------------

  async sendPrompt(
    config: DriverSessionConfig,
    prompt: string,
    attachments: string[] | undefined,
    callbacks: DriverCallbacks,
  ): Promise<void> {
    const run = this.newRun(callbacks);
    let release!: () => void;
    const start = { canceled: false, ready: new Promise<void>((resolve) => (release = resolve)) };
    this.starting.set(config.sessionId, start);
    const started = () => {
      if (this.starting.get(config.sessionId) === start) this.starting.delete(config.sessionId);
      release();
    };

    try {
      let slot = await this.ensureSlot(config);
      if (start.canceled) {
        this.finish(undefined, run, { status: 'canceled' });
        return;
      }
      const send = (target: Slot, handoff: string | undefined) => {
        // A turn Claude began by itself is superseded; its remaining output joins this one.
        if (target.run) this.finish(target, target.run, { status: 'done' });
        target.run = run;
        run.compact = /^\/compact(?:\s|$)/i.test(prompt);
        run.pending.clear();
        this.push(target, run, config, prompt, attachments, handoff);
        if (target.commands) callbacks.onAvailableCommands?.(target.commands);
        if (target.claudeSessionId) callbacks.onInit?.({ cliConversationId: target.claudeSessionId });
      };
      const fresh = slot.claudeSessionId === undefined;
      send(slot, fresh ? (config.conversationHandoff ?? config.getConversationHandoff?.()) : undefined);
      started();
      const outcome = await Promise.race([run.done.then(() => 'done' as const), this.lostConversation(slot)]);
      if (outcome === 'lost' && !run.settled && !run.canceled) {
        // The conversation is gone from disk (other account, cleaned up): start over with a recap.
        await this.closeSlot(slot);
        slot = await this.ensureSlot({ ...config, cliConversationId: undefined });
        if (run.canceled) this.finish(slot, run, { status: 'canceled' });
        else send(slot, config.conversationHandoff ?? config.getConversationHandoff?.());
      }
      await run.done;
    } catch (err) {
      this.finish(this.slots.get(config.sessionId), run, { status: 'error', error: errorText(err) });
    } finally {
      started();
      this.evictIdle(config.sessionId);
    }
  }

  async steerPrompt(
    config: DriverSessionConfig,
    prompt: string,
    attachments?: string[],
  ): Promise<SteerPromptResult> {
    await this.starting.get(config.sessionId)?.ready;
    const slot = this.slots.get(config.sessionId);
    const run = slot?.run;
    if (!slot || slot.closed || !run || run.settled || run.canceled) return { outcome: 'not_running' };
    this.push(slot, run, config, prompt, attachments, undefined, 'next');
    return { outcome: 'delivered' };
  }

  private push(
    slot: Slot,
    run: Run,
    config: DriverSessionConfig,
    prompt: string,
    attachments: string[] | undefined,
    handoff: string | undefined,
    priority?: SDKUserMessage['priority'],
  ): void {
    // The typed prompt always comes first, so a leading slash command keeps working.
    const extra: string[] = handoff ? [handoff] : [];
    for (const q of config.quotes ?? []) {
      const where = q.filePath ? `${q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}` : q.source;
      const longest = Math.max(2, ...(q.text.match(/`+/g) ?? []).map((m) => m.length));
      const fence = '`'.repeat(longest + 1);
      extra.push(`Context from \`${where}\`:\n${fence}\n${q.text}\n${fence}`);
    }
    if (attachments?.length) {
      extra.push(
        `Attached files:\n${attachments.map((f) => `- ${path.isAbsolute(f) ? f : path.resolve(config.cwd, f)}`).join('\n')}`,
      );
    }
    const images = (config.images ?? []).flatMap((img) => {
      const mime = img.mimeType === 'image/jpg' ? 'image/jpeg' : img.mimeType;
      const mediaType = IMAGE_TYPES.find((t) => t === mime);
      if (!mediaType) {
        extra.push(`(The image “${img.name}” was left out: Claude cannot read ${img.mimeType}.)`);
        return [];
      }
      return [
        { type: 'image' as const, source: { type: 'base64' as const, media_type: mediaType, data: img.dataBase64 } },
      ];
    });
    const uuid = randomUUID();
    run.pending.add(uuid);
    slot.lastActivityAt = Date.now();
    slot.input.push({
      type: 'user',
      uuid,
      parent_tool_use_id: null,
      origin: { kind: 'human' },
      ...(priority ? { priority } : {}),
      message: {
        role: 'user',
        content:
          extra.length === 0 && images.length === 0
            ? prompt
            : [
                { type: 'text' as const, text: prompt },
                ...extra.map((text) => ({ type: 'text' as const, text })),
                ...images,
              ],
      },
    });
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const start = this.starting.get(sessionId);
    if (start) start.canceled = true;
    const slot = this.slots.get(sessionId);
    const run = slot?.run;
    if (!slot || !run || run.settled) return;
    run.canceled = true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), INTERRUPT_TIMEOUT_MS);
    });
    try {
      const outcome = await Promise.race([
        slot.query.interrupt().then(async (receipt) => {
          // Messages that would still run after the interrupt only stop with the process.
          if (receipt?.still_queued?.length) return 'queued' as const;
          await run.done;
          return 'done' as const;
        }),
        timeout,
      ]);
      if (outcome !== 'done') await this.closeSlot(slot);
    } catch {
      await this.closeSlot(slot);
    } finally {
      clearTimeout(timer);
      this.finish(slot, run, { status: 'canceled' });
    }
  }

  async updateSessionConfig(
    sessionId: string,
    patch: { model?: string; effort?: ReasoningEffort; mode?: ExecutionMode },
  ): Promise<void> {
    const slot = this.slots.get(sessionId);
    if (!slot || slot.closed) return;
    await this.applyConfig(slot, {
      model: patch.model !== undefined ? stripClaudeModelPrefix(patch.model) : slot.model,
      effort: patch.effort ?? slot.effort,
      mode: patch.mode ?? slot.mode,
    });
  }

  async forkSession(config: {
    sourceCliConversationId: string;
    cwd: string;
    mode: ExecutionMode;
    model: string;
    effort: ReasoningEffort;
  }): Promise<{ cliConversationId: string } | null> {
    // The SDK copies transcripts from the default config folder only. Forks in other accounts
    // return null, and the session manager carries the conversation over as a recap.
    const spawn = await this.options.getSpawnConfig();
    if (!spawn.usesDefaultConfigDir) return null;
    const sdk = await this.options.loadSdk();
    const forked = await sdk.forkSession(config.sourceCliConversationId, { dir: config.cwd });
    return { cliConversationId: forked.sessionId };
  }

  // --- Slots ---------------------------------------------------------------------------------

  private async ensureSlot(config: DriverSessionConfig): Promise<Slot> {
    const spawn = await this.options.getSpawnConfig();
    const key = JSON.stringify([spawn.key, config.cwd, [...(config.additionalDirectories ?? [])].sort()]);
    const wanted = { model: stripClaudeModelPrefix(config.model), effort: config.effort, mode: config.mode };
    const existing = this.slots.get(config.sessionId);
    if (existing && !existing.closed && existing.key === key && existing.claudeSessionId === config.cliConversationId) {
      await this.applyConfig(existing, wanted);
      return existing;
    }
    if (existing) await this.closeSlot(existing);
    return this.openSlot(config, spawn, key, wanted);
  }

  private async openSlot(
    config: DriverSessionConfig,
    spawn: ClaudeSpawnConfig,
    key: string,
    wanted: { model: string; effort: ReasoningEffort; mode: ExecutionMode },
  ): Promise<Slot> {
    const sdk = await this.options.loadSdk();
    const info = this.options.getModelInfo(wanted.model);
    const canBypass = !this.options.isRoot;
    const input = new PromptQueue();
    const abort = new AbortController();
    // Assigned right after query(); the callbacks below cannot run before that.
    let slot!: Slot;

    const mcpServers: Record<string, McpServerConfig> = {};
    for (const spec of this.options.getMcpServers?.(config.sessionId, config.cwd) ?? []) {
      mcpServers[spec.name] = {
        type: 'http',
        url: spec.url,
        headers: Object.fromEntries(spec.headers.map((h) => [h.name, h.value])),
      };
    }

    const options: Options = {
      abortController: abort,
      pathToClaudeCodeExecutable: spawn.executable,
      env: { ...spawn.env, CLAUDE_AGENT_SDK_CLIENT_APP: this.options.clientApp },
      cwd: config.cwd,
      ...(config.additionalDirectories?.length ? { additionalDirectories: config.additionalDirectories } : {}),
      model: wanted.model,
      ...this.reasoningOptions(info, wanted.effort),
      permissionMode: toClaudePermissionMode(wanted.mode, canBypass, info?.supportsAutoMode !== false),
      ...(canBypass ? { allowDangerouslySkipPermissions: true } : {}),
      canUseTool: (name, toolInput, opts) => this.askPermission(slot, name, toolInput, opts),
      onElicitation: (request, opts) => this.askElicitation(slot, request, opts),
      includePartialMessages: true,
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        ...(config.systemPromptAppend ? { append: config.systemPromptAppend } : {}),
      },
      settingSources: ['user', 'project', 'local'],
      mcpServers,
      // Headers and settings go over stdin: a command line can be read by every user of the machine.
      mcpServersDelivery: 'initialize',
      settingsDelivery: 'initialize',
      ...(this.options.isFastMode() && info?.supportsFastMode ? { settings: { fastMode: true } } : {}),
      ...(config.cliConversationId ? { resume: config.cliConversationId } : {}),
      stderr: (data) => {
        slot.stderr = (slot.stderr + data).slice(-STDERR_TAIL);
      },
    };

    slot = {
      sessionId: config.sessionId,
      key,
      cwd: config.cwd,
      query: withoutShadowWarning(() => sdk.query({ prompt: input, options })),
      input,
      abort,
      ...(config.cliConversationId ? { claudeSessionId: config.cliConversationId } : {}),
      ...wanted,
      canBypass,
      tools: new Map(),
      denied: new Set(),
      subagents: new Map(),
      tasks: new Map(),
      pendingTasks: new Map(),
      backgroundTasks: 0,
      stderr: '',
      answered: false,
      closed: false,
      lastActivityAt: Date.now(),
    };
    this.slots.set(config.sessionId, slot);
    this.startSweep();
    void this.pump(slot);

    let timer: NodeJS.Timeout | undefined;
    try {
      const init = await Promise.race([
        slot.query.initializationResult(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Claude took too long to start.')), INIT_TIMEOUT_MS);
        }),
      ]);
      slot.commands = toCommands(init.commands);
    } catch (err) {
      const detail = slot.stderr.trim().split('\n').at(-1);
      await this.closeSlot(slot);
      if (config.cliConversationId && isMissingConversation(`${errorText(err)} ${slot.stderr}`)) {
        return this.openSlot({ ...config, cliConversationId: undefined }, spawn, key, wanted);
      }
      throw new Error(`Claude could not start: ${detail || errorText(err)}`);
    } finally {
      clearTimeout(timer);
    }
    return slot;
  }

  private reasoningOptions(info: ModelInfo | undefined, effort: ReasoningEffort): Pick<Options, 'effort' | 'thinking'> {
    // Unknown (custom) models get no options they might reject; Claude picks its own defaults.
    return {
      ...(info?.supportsEffort && (info.supportedEffortLevels?.includes(effort) ?? true) ? { effort } : {}),
      ...(info?.supportsAdaptiveThinking ? { thinking: { type: 'adaptive', display: 'summarized' } } : {}),
    };
  }

  private async applyConfig(
    slot: Slot,
    next: { model: string; effort: ReasoningEffort; mode: ExecutionMode },
  ): Promise<void> {
    const modelChanged = next.model !== slot.model;
    if (modelChanged) {
      await slot.query.setModel(next.model);
      slot.model = next.model;
      slot.contextWindow = undefined;
    }
    const info = this.options.getModelInfo(slot.model);
    if (modelChanged || next.effort !== slot.effort) {
      const { effort } = this.reasoningOptions(info, next.effort);
      if (effort) await slot.query.applyFlagSettings({ effortLevel: effort });
      slot.effort = next.effort;
    }
    if (modelChanged || next.mode !== slot.mode) {
      slot.mode = next.mode;
      const wanted = toClaudePermissionMode(next.mode, slot.canBypass, info?.supportsAutoMode !== false);
      try {
        await slot.query.setPermissionMode(wanted);
      } catch {
        // Refused, for example by the organization's policy. Asking is always allowed, so fall
        // back to that and say so, never to something looser than what was chosen.
        await slot.query.setPermissionMode('default');
        slot.mode = 'default';
        slot.run?.callbacks?.onModeUpdate?.('default');
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const slot = this.slots.get(sessionId);
    if (slot) await this.closeSlot(slot);
  }

  private async closeSlot(slot: Slot): Promise<void> {
    if (slot.closed) return;
    slot.closed = true;
    if (this.slots.get(slot.sessionId) === slot) this.slots.delete(slot.sessionId);
    slot.input.end();
    slot.abort.abort();
    try {
      slot.query.close();
    } catch {
      // Already gone.
    }
    this.options.onSessionClosed?.(slot.sessionId);
  }

  /** Replaces idle processes after a settings change; busy ones are replaced before their next turn. */
  async closeIdleSessions(): Promise<void> {
    await Promise.all([...this.slots.values()].filter((s) => !s.run).map((s) => this.closeSlot(s)));
  }

  private startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      for (const slot of this.slots.values()) {
        if (this.isIdle(slot) && Date.now() - slot.lastActivityAt > IDLE_CLOSE_MS) void this.closeSlot(slot);
      }
      if (this.slots.size === 0) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = undefined;
      }
    }, IDLE_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  /** Closing the process would also stop what Claude left running in the background. */
  private isIdle(slot: Slot): boolean {
    return !slot.run && slot.backgroundTasks === 0 && !this.starting.has(slot.sessionId);
  }

  private evictIdle(keepSessionId: string): void {
    const idle = [...this.slots.values()]
      .filter((s) => s.sessionId !== keepSessionId && this.isIdle(s))
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    for (const slot of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_SLOTS))) void this.closeSlot(slot);
  }

  async dispose(): Promise<void> {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const slot of [...this.slots.values()]) {
      const { run } = slot;
      await this.closeSlot(slot);
      if (run) this.finish(slot, run, { status: 'canceled' });
    }
  }

  // --- Runs ----------------------------------------------------------------------------------

  private newRun(callbacks?: DriverCallbacks): Run {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => (resolveDone = resolve));
    return {
      ...(callbacks ? { callbacks } : {}),
      buffered: [],
      startedAt: Date.now(),
      pending: new Set(),
      usage: emptyTokenUsage(),
      callUsage: new Map(),
      streamedMessages: new Set(),
      textTail: '',
      canceled: false,
      compact: false,
      settled: false,
      done,
      resolveDone,
    };
  }

  private emit(run: Run | undefined, event: (cb: DriverCallbacks) => void): void {
    if (!run || run.settled) return;
    if (run.callbacks) event(run.callbacks);
    else run.buffered.push(event);
  }

  private finish(
    slot: Slot | undefined,
    run: Run,
    result: { status: 'done' | 'error' | 'canceled'; error?: string },
  ): void {
    if (run.settled) return;
    if (slot) {
      for (const tool of slot.tools.values()) {
        if (tool.status !== 'running' && tool.status !== 'waiting_permission') continue;
        const ended: ToolCallItem = {
          ...tool,
          status: 'error',
          error: { type: 'stopped', message: result.status === 'canceled' ? 'Stopped' : 'Did not finish' },
          finishedAt: Date.now(),
        };
        this.emit(run, (cb) => cb.onToolUpdate(ended));
      }
      slot.tools.clear();
      slot.denied.clear();
      for (const [id, sub] of slot.subagents) {
        if (sub.background && result.status === 'done') continue;
        this.updateSubagent(slot, id, { status: 'canceled', finishedAt: Date.now() });
        slot.subagents.delete(id);
      }
      if (slot.run === run) slot.run = undefined;
      slot.lastActivityAt = Date.now();
    }
    const overflow = result.status === 'error' ? classifyContextOverflowError(result.error) : undefined;
    this.emit(run, (cb) =>
      cb.onTurnComplete({
        ...result,
        ...(overflow?.isOverflow ? { errorKind: 'context_overflow' as const } : {}),
        ...(overflow?.observedContextWindow ? { observedContextWindow: overflow.observedContextWindow } : {}),
        ...(run.usage.totalTokens > 0 ? { usage: run.usage } : {}),
        ...(slot?.claudeSessionId ? { cliConversationId: slot.claudeSessionId } : {}),
        durationSeconds: (Date.now() - run.startedAt) / 1000,
      }),
    );
    run.settled = true;
    run.resolveDone();
  }

  /** The running turn, or a new one when Claude speaks up by itself. */
  private currentRun(slot: Slot): Run {
    if (slot.run) return slot.run;
    const run = this.newRun();
    slot.run = run;
    this.options.onBackgroundTurn?.(slot.sessionId, async (callbacks) => {
      if (slot.claudeSessionId) callbacks.onInit?.({ cliConversationId: slot.claudeSessionId });
      run.callbacks = callbacks;
      for (const event of run.buffered.splice(0)) event(callbacks);
      await run.done;
    });
    return run;
  }

  private lostWaiters = new WeakMap<Slot, () => void>();

  private lostConversation(slot: Slot): Promise<'lost'> {
    return new Promise((resolve) => this.lostWaiters.set(slot, () => resolve('lost')));
  }

  private async pump(slot: Slot): Promise<void> {
    let failure: string | undefined;
    try {
      for await (const message of slot.query) {
        if (slot.closed) return;
        try {
          this.handleMessage(slot, message);
        } catch (err) {
          // One message Graviton cannot show must not end the session.
          console.warn(`[Graviton] Could not handle a Claude ${message.type} message:`, errorText(err));
        }
      }
    } catch (err) {
      failure = errorText(err);
    }
    if (slot.closed) return;
    const { run } = slot;
    const detail = [failure, slot.stderr.trim()].filter(Boolean).join('\n');
    if (run && !slot.answered && isMissingConversation(detail)) {
      this.lostWaiters.get(slot)?.();
      return;
    }
    await this.closeSlot(slot);
    if (run) {
      this.finish(slot, run, run.canceled ? { status: 'canceled' } : {
        status: 'error',
        error: `Claude stopped unexpectedly.${detail ? ` ${detail.split('\n').at(-1)}` : ''}`,
      });
    }
  }

  // --- Messages ------------------------------------------------------------------------------

  private handleMessage(slot: Slot, msg: SDKMessage): void {
    slot.lastActivityAt = Date.now();
    switch (msg.type) {
      case 'system':
        this.handleSystem(slot, msg);
        return;
      case 'stream_event':
        if (msg.parent_tool_use_id === null) this.handleStream(slot, msg);
        return;
      case 'assistant':
        this.handleAssistant(slot, msg);
        return;
      case 'user':
        this.handleToolResults(slot, msg);
        return;
      case 'result':
        this.handleResult(slot, msg);
        return;
      case 'rate_limit_event':
        slot.rateLimit = msg.rate_limit_info;
        return;
      default:
    }
  }

  private handleSystem(slot: Slot, msg: Extract<SDKMessage, { type: 'system' }>): void {
    const { run } = slot;
    switch (msg.subtype) {
      case 'init':
        slot.claudeSessionId = msg.session_id;
        this.emit(run, (cb) =>
          cb.onInit?.({ cliConversationId: msg.session_id, tools: msg.tools, model: msg.model, permissionMode: msg.permissionMode }),
        );
        return;
      case 'status': {
        const mode = fromClaudePermissionMode(msg.permissionMode);
        // Where Graviton approves the calls itself, Claude rightly reports its asking mode.
        if (mode && mode !== slot.mode && !(slot.mode === 'turbo' && !slot.canBypass && mode === 'default')) {
          slot.mode = mode;
          this.emit(run, (cb) => cb.onModeUpdate?.(mode));
        }
        if (msg.compact_result === 'failed' && run) run.apiError = msg.compact_error ?? 'Claude could not compact this conversation.';
        return;
      }
      case 'compact_boundary': {
        const used = msg.compact_metadata.post_tokens;
        if (used !== undefined) this.reportContext(slot, used);
        return;
      }
      case 'local_command_output':
        this.emitText(this.currentRun(slot), msg.content);
        return;
      case 'commands_changed': {
        const commands = toCommands(msg.commands);
        slot.commands = commands;
        this.emit(run, (cb) => cb.onAvailableCommands?.(commands));
        return;
      }
      case 'permission_denied':
        slot.denied.add(msg.tool_use_id);
        return;
      case 'background_tasks_changed':
        slot.backgroundTasks = msg.tasks.filter((t) => !t.ambient).length;
        return;
      case 'task_progress':
        if (msg.tool_use_id) {
          this.updateSubagent(slot, msg.tool_use_id, {
            currentStep: msg.summary ?? msg.description,
            toolCallCount: msg.usage.tool_uses,
          });
        }
        return;
      case 'task_notification':
        if (msg.tool_use_id && slot.subagents.has(msg.tool_use_id)) {
          this.updateSubagent(slot, msg.tool_use_id, {
            status: msg.status === 'completed' ? 'done' : msg.status === 'failed' ? 'error' : 'canceled',
            summary: truncateToolOutput(msg.summary),
            finishedAt: Date.now(),
            ...(msg.usage ? { toolCallCount: msg.usage.tool_uses } : {}),
          });
          slot.subagents.delete(msg.tool_use_id);
        }
        return;
      default:
    }
  }

  private emitText(run: Run, text: string): void {
    if (!text) return;
    run.textTail = (run.textTail + text).slice(-2);
    this.emit(run, (cb) => cb.onTextDelta(text));
  }

  /** Text after a tool call is a new paragraph, not a continuation of the last sentence. */
  private startParagraph(run: Run): void {
    if (run.textTail && run.textTail !== '\n\n') this.emitText(run, run.textTail.endsWith('\n') ? '\n' : '\n\n');
  }

  private handleStream(slot: Slot, msg: SDKPartialAssistantMessage): void {
    const run = this.currentRun(slot);
    slot.answered = true;
    const { event } = msg;
    switch (event.type) {
      case 'message_start':
        run.streamedMessages.add(event.message.id);
        slot.lastModel = event.message.model;
        this.trackUsage(slot, run, event.message.id, event.message.usage);
        return;
      case 'content_block_start':
        if (event.content_block.type === 'text') this.startParagraph(run);
        return;
      case 'content_block_delta': {
        const { delta } = event;
        if (delta.type === 'text_delta') this.emitText(run, delta.text);
        else if (delta.type === 'thinking_delta' && delta.thinking) {
          this.emit(run, (cb) => cb.onThinkingDelta?.(delta.thinking));
        }
        return;
      }
      case 'message_delta': {
        const id = [...run.streamedMessages].at(-1);
        if (id) this.trackUsage(slot, run, id, event.usage);
        return;
      }
      default:
    }
  }

  /** Later reports of one API call repeat its earlier numbers, so the larger one wins. */
  private trackUsage(slot: Slot, run: Run, messageId: string, raw: unknown): void {
    const next = toTokenUsage(raw);
    const prev = run.callUsage.get(messageId) ?? emptyTokenUsage();
    const merged = {
      inputTokens: Math.max(prev.inputTokens, next.inputTokens),
      cacheReadTokens: Math.max(prev.cacheReadTokens, next.cacheReadTokens),
      outputTokens: Math.max(prev.outputTokens, next.outputTokens),
      thinkingTokens: Math.max(prev.thinkingTokens, next.thinkingTokens),
      totalTokens: 0,
    };
    merged.totalTokens = merged.inputTokens + merged.cacheReadTokens + merged.outputTokens + merged.thinkingTokens;
    if (merged.totalTokens === 0) return;
    run.callUsage.set(messageId, merged);
    const total = [...run.callUsage.values()].reduce(addTokenUsage, run.usage);
    this.emit(run, (cb) => cb.onTurnUsage?.(total));
    this.reportContext(slot, merged.totalTokens);
  }

  /** Only with a size Claude itself reported; until then the session estimates. */
  private reportContext(slot: Slot, used: number): void {
    const size = slot.contextWindow;
    if (!size) return;
    this.emit(slot.run, (cb) => cb.onContextUsage?.({ used: Math.min(used, size), size, source: 'acp', updatedAt: Date.now() }));
  }

  private handleAssistant(slot: Slot, msg: SDKAssistantMessage): void {
    const { content } = msg.message;
    if (msg.parent_tool_use_id !== null) {
      for (const block of content) {
        if (block.type !== 'tool_use') continue;
        const step = claudeToolTitle(block.name, record(block.input), slot.cwd);
        const count = (slot.subagents.get(msg.parent_tool_use_id)?.activity.toolCallCount ?? 0) + 1;
        this.updateSubagent(slot, msg.parent_tool_use_id, { currentStep: step, toolCallCount: count });
      }
      return;
    }
    const run = this.currentRun(slot);
    if (msg.error) {
      // The text of this message is the error itself; the turn reports it once, at its end.
      run.apiError = msg.error;
      return;
    }
    slot.answered = true;
    if (msg.context_usage?.raw_max_tokens) slot.contextWindow = msg.context_usage.raw_max_tokens;
    const streamed = run.streamedMessages.has(msg.message.id);
    for (const block of content) {
      if (block.type === 'text' && !streamed) {
        this.startParagraph(run);
        this.emitText(run, block.text);
      } else if (block.type === 'tool_use') {
        this.startTool(slot, run, block.id, block.name, record(block.input));
      }
    }
  }

  private startTool(slot: Slot, run: Run, id: string, name: string, input: Record<string, unknown>): void {
    if (SUBAGENT_TOOLS.has(name)) {
      const model = str(input.model);
      slot.subagents.set(id, {
        callbacks: run.callbacks,
        background: input.run_in_background === true,
        activity: {
          id,
          typeName: str(input.subagent_type) ?? 'general-purpose',
          role: str(input.description) ?? 'Subagent',
          ...(model ? { model } : {}),
          status: 'running',
          startedAt: Date.now(),
        },
      });
      this.updateSubagent(slot, id, {});
      return;
    }
    if (name === 'TodoWrite') {
      const todos = Array.isArray(input.todos) ? input.todos.map(record) : [];
      const plan = todos.map((t, i): PlanStep => ({
        id: `todo-${i}`,
        title: str(t.content) ?? '',
        status: t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending',
      }));
      this.emit(run, (cb) => cb.onPlanUpdate?.(plan));
      return;
    }
    if (name === 'TaskCreate') slot.pendingTasks.set(id, str(input.subject) ?? 'Task');
    if (name === 'TaskUpdate') this.updateTask(slot, run, input);
    if (SILENT_TOOLS.has(name)) return;

    const filePath = toolFilePath(input);
    const diff = truncateToolDiff(claudeToolDiff(name, input));
    const parameters = sanitizeToolParameters(input);
    const tool: ToolCallItem = {
      id,
      name,
      kind: claudeToolKind(name),
      status: 'running',
      title: claudeToolTitle(name, input, slot.cwd),
      ...(parameters ? { parameters } : {}),
      ...(filePath ? { filePath } : {}),
      ...(diff ? { diff } : {}),
      startedAt: Date.now(),
    };
    slot.tools.set(id, tool);
    this.emit(run, (cb) => cb.onToolUpdate(tool));
  }

  private updateTask(slot: Slot, run: Run, input: Record<string, unknown>): void {
    const id = String(input.taskId ?? '');
    const task = slot.tasks.get(id);
    if (!task) return;
    if (input.status === 'deleted') slot.tasks.delete(id);
    else {
      slot.tasks.set(id, {
        ...task,
        title: str(input.subject) ?? task.title,
        status:
          input.status === 'pending' || input.status === 'in_progress' || input.status === 'completed'
            ? input.status
            : task.status,
      });
    }
    const plan = [...slot.tasks.values()];
    this.emit(run, (cb) => cb.onPlanUpdate?.(plan));
  }

  /** Goes to the turn that started the subagent, which may have ended since. */
  private updateSubagent(slot: Slot, id: string, patch: Partial<SubagentActivity>): void {
    const sub = slot.subagents.get(id);
    if (!sub) return;
    sub.activity = { ...sub.activity, ...patch };
    const { activity } = sub;
    if (sub.callbacks) sub.callbacks.onSubagentUpdate?.(activity);
    else this.emit(slot.run, (cb) => cb.onSubagentUpdate?.(activity));
  }

  private handleToolResults(slot: Slot, msg: Extract<SDKMessage, { type: 'user' }>): void {
    if (msg.parent_tool_use_id !== null || !Array.isArray(msg.message.content)) return;
    for (const block of msg.message.content) {
      if (block.type !== 'tool_result') continue;
      const id = block.tool_use_id;
      const text = toolResultText(block.content);
      const result = record(msg.tool_use_result);

      const sub = slot.subagents.get(id);
      if (sub) {
        if (sub.background || result.status === 'async_launched') {
          sub.background = true;
          continue;
        }
        this.updateSubagent(slot, id, {
          status: block.is_error ? 'error' : 'done',
          summary: truncateToolOutput(text),
          finishedAt: Date.now(),
          ...(block.is_error ? { error: truncateToolOutput(text) } : {}),
        });
        slot.subagents.delete(id);
        continue;
      }

      const newTask = slot.pendingTasks.get(id);
      if (newTask !== undefined) {
        slot.pendingTasks.delete(id);
        const taskId = String(record(result.task).id ?? /#(\d+)/.exec(text)?.[1] ?? '');
        if (taskId && !block.is_error) {
          slot.tasks.set(taskId, { id: taskId, title: newTask, status: 'pending' });
          const plan = [...slot.tasks.values()];
          this.emit(slot.run, (cb) => cb.onPlanUpdate?.(plan));
        }
        continue;
      }

      const tool = slot.tools.get(id);
      if (!tool) continue;
      const diff = truncateToolDiff(claudeToolDiff(tool.name, { file_path: tool.filePath }, msg.tool_use_result));
      const finishedAt = Date.now();
      const done: ToolCallItem = {
        ...tool,
        status: slot.denied.has(id) ? 'denied' : block.is_error ? 'error' : 'done',
        output: truncateToolOutput(text),
        ...(diff ? { diff } : {}),
        ...(block.is_error ? { error: { type: 'tool_error', message: text.slice(0, 500) } } : {}),
        finishedAt,
        durationSeconds: (finishedAt - tool.startedAt) / 1000,
      };
      slot.tools.delete(id);
      this.emit(slot.run, (cb) => cb.onToolUpdate(done));
    }
  }

  private handleResult(slot: Slot, msg: SDKResultMessage): void {
    const { run } = slot;
    if (!run) return;
    const window = this.contextWindowFrom(slot, msg);
    if (window) slot.contextWindow = window;

    if (run.pending.size > 0) {
      const answered = [...(msg.user_message_uuids ?? []), msg.user_message_uuid].filter((u): u is string => Boolean(u));
      const ours = answered.some((u) => run.pending.has(u));
      // A turn Claude had begun by itself just ended; the prompt sent meanwhile comes next.
      if (!ours && !run.canceled && msg.origin && msg.origin.kind !== 'human') return;
      if (ours) for (const u of answered) run.pending.delete(u);
      else run.pending.clear();
    }

    // The final count replaces the running one for the part of the turn it covers.
    const segment = toTokenUsage(msg.usage);
    run.usage = addTokenUsage(
      run.usage,
      segment.totalTokens > 0 ? segment : [...run.callUsage.values()].reduce(addTokenUsage, emptyTokenUsage()),
    );
    const lastCall = [...run.callUsage.values()].at(-1);
    run.callUsage.clear();
    if (lastCall && !run.compact) this.reportContext(slot, lastCall.totalTokens);

    const aborted = run.canceled || Boolean(msg.terminal_reason?.startsWith('aborted'));
    if (aborted) {
      this.finish(slot, run, { status: 'canceled' });
      return;
    }
    const text = msg.subtype === 'success' ? msg.result : msg.errors.join('\n');
    if (msg.is_error || msg.subtype !== 'success' || run.apiError) {
      if (!slot.answered && isMissingConversation(text)) {
        this.lostWaiters.get(slot)?.();
        return;
      }
      this.finish(slot, run, { status: 'error', error: this.describeError(slot, run.apiError, text) });
      return;
    }
    // A steering message that arrived too late for this answer gets one of its own.
    if (run.pending.size > 0 && (msg.queued_turn_count ?? 0) > 0) return;
    // Local commands such as /context answer without streaming anything.
    if (!run.textTail && !run.compact && text) this.emitText(run, text);
    this.finish(slot, run, { status: 'done' });
  }

  private contextWindowFrom(slot: Slot, msg: SDKResultMessage): number | undefined {
    const entries = Object.entries(msg.modelUsage ?? {});
    const match = entries.find(([id, u]) => id === slot.lastModel || u.canonicalModel === slot.lastModel);
    return (match ?? (entries.length === 1 ? entries[0] : undefined))?.[1].contextWindow || undefined;
  }

  private describeError(slot: Slot, kind: string | undefined, text: string): string {
    switch (kind) {
      case 'authentication_failed':
        this.options.onAuthFailed?.();
        return 'Claude did not accept the sign-in or API key. Check it in Settings, Claude.';
      case 'rate_limit': {
        const reset = slot.rateLimit?.resetsAt;
        const when = reset ? ` It resets ${new Date(reset * 1000).toLocaleString()}.` : '';
        return text.trim() || `The Claude usage limit is reached.${when}`;
      }
      default:
        return text.trim() || (kind ? `Claude reported an error (${kind.replace(/_/g, ' ')}).` : 'Claude could not finish this turn.');
    }
  }

  // --- Questions to the user -----------------------------------------------------------------

  private readonly askPermission = async (
    slot: Slot,
    toolName: string,
    input: Record<string, unknown>,
    opts: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> => {
    const allow = (extra: Partial<Extract<PermissionResult, { behavior: 'allow' }>> = {}): PermissionResult => ({
      behavior: 'allow',
      updatedInput: input,
      ...extra,
    });
    const deny = (message: string, interrupt = false): PermissionResult => {
      slot.denied.add(opts.toolUseID);
      return { behavior: 'deny', message, ...(interrupt ? { interrupt } : {}) };
    };
    // Resolves with undefined when the turn is cancelled or Claude withdraws the question.
    const ask = async <T>(question: Promise<T>): Promise<T | undefined> => {
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        opts.signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([question.catch(() => undefined), aborted]);
      } finally {
        opts.signal.removeEventListener('abort', onAbort!);
      }
    };
    const callbacks = slot.run?.callbacks;
    if (!callbacks) return deny('Nobody is here to approve this right now.');

    if (toolName === 'AskUserQuestion') {
      const { fields, toAnswers } = questionsToFields(input);
      if (!callbacks.onElicitationRequest || fields.length === 0) return deny('The user cannot answer questions here.');
      const answer = await ask(
        callbacks.onElicitationRequest({
          id: randomUUID(),
          sessionId: slot.sessionId,
          mode: 'form',
          message: 'Claude has a question',
          fields,
          createdAt: Date.now(),
        }),
      );
      const answers = answer?.action === 'accept' ? toAnswers(answer.content ?? {}) : {};
      return Object.keys(answers).length > 0
        ? allow({ updatedInput: { ...input, answers } })
        : deny('The user did not answer. Continue without the answer if you can, or stop here.', !answer);
    }

    if (toolName === 'ExitPlanMode') return this.askPlan(slot, callbacks, input, ask, allow, deny);

    const command = str(input.command);
    const filePath = toolFilePath(input) ?? str(opts.blockedPath);
    // Root cannot use Claude's own skip mode, so the approval happens here. Calls that a rule or a
    // safety check singled out are still shown, as they would be in that mode.
    const singledOut = Boolean(opts.matchedAskRule) || /dangerous|could not be checked/i.test(opts.decisionReason ?? '');
    if (slot.mode === 'turbo' && !slot.canBypass && !singledOut) return allow();

    const options: PermissionOption[] = [
      { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
      ...(opts.suppressAlwaysAllowRule
        ? []
        : [{ optionId: 'allow_session', label: 'Allow for this session', kind: 'allow_always' as const }]),
      { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' },
    ];
    const waiting = slot.tools.get(opts.toolUseID);
    const setStatus = (status: ToolCallItem['status']) => {
      const tool = slot.tools.get(opts.toolUseID);
      if (!tool) return;
      const next = { ...tool, status };
      slot.tools.set(opts.toolUseID, next);
      this.emit(slot.run, (cb) => cb.onToolUpdate(next));
    };
    if (waiting) setStatus('waiting_permission');

    const decision = await ask(
      callbacks.onPermissionRequest({
        id: randomUUID(),
        sessionId: slot.sessionId,
        toolCallId: opts.toolUseID,
        toolName,
        title: opts.title ?? claudeToolTitle(toolName, input, slot.cwd),
        description:
          str(opts.decisionReason) ??
          (command ? 'Claude wants to run a command' : filePath ? `Claude wants to use ${filePath}` : 'Claude asks for your approval'),
        ...(command ? { command } : {}),
        ...(filePath ? { filePath } : {}),
        ...(claudeToolDiff(toolName, input) ? { diffPreview: truncateToolDiff(claudeToolDiff(toolName, input)) } : {}),
        options,
        createdAt: Date.now(),
      }),
    );
    if (decision?.kind === 'allow_once' || decision?.kind === 'allow_always') {
      setStatus('running');
      return allow(
        decision.kind === 'allow_always'
          ? { updatedPermissions: this.sessionRules(toolName, opts.suggestions), decisionClassification: 'user_permanent' }
          : { decisionClassification: 'user_temporary' },
      );
    }
    return decision ? deny(DENIED_MESSAGE) : deny('The user stopped this turn.', true);
  };

  /** Never written to the user's settings files: the choice ends with the session. */
  private sessionRules(toolName: string, suggestions: PermissionUpdate[] | undefined): PermissionUpdate[] {
    // A suggested mode switch would loosen far more than the one tool the user said yes to.
    const rules = (suggestions ?? []).filter((s) => s.type !== 'setMode').map((s) => ({ ...s, destination: 'session' as const }));
    return rules.length > 0
      ? rules
      : [{ type: 'addRules', rules: [{ toolName }], behavior: 'allow', destination: 'session' }];
  }

  private async askPlan(
    slot: Slot,
    callbacks: DriverCallbacks,
    input: Record<string, unknown>,
    ask: <T>(question: Promise<T>) => Promise<T | undefined>,
    allow: (extra?: Partial<Extract<PermissionResult, { behavior: 'allow' }>>) => PermissionResult,
    deny: (message: string, interrupt?: boolean) => PermissionResult,
  ): Promise<PermissionResult> {
    const plan = str(input.plan);
    if (plan && slot.run) {
      this.startParagraph(slot.run);
      this.emitText(slot.run, plan);
    }
    const decision = await ask(
      callbacks.onPermissionRequest({
        id: randomUUID(),
        sessionId: slot.sessionId,
        toolName: 'Plan',
        title: 'Start working on this plan?',
        description: 'Claude has finished planning and is ready to make the changes.',
        isUserInput: true,
        options: [
          { optionId: 'plan_accept_edits', label: 'Start, accept edits', kind: 'allow_always' },
          { optionId: 'plan_ask', label: 'Start, ask before edits', kind: 'allow_once' },
          { optionId: 'plan_keep', label: 'Keep planning', kind: 'reject_once' },
        ],
        createdAt: Date.now(),
      }),
    );
    if (decision?.kind !== 'allow_once' && decision?.kind !== 'allow_always') {
      return deny('The user wants to keep planning. Stop here and wait for their feedback.', !decision);
    }
    const mode: ExecutionMode = decision.optionId === 'plan_accept_edits' ? 'accept-edits' : 'default';
    slot.mode = mode;
    callbacks.onModeUpdate?.(mode);
    return allow({
      updatedPermissions: [
        { type: 'setMode', mode: toClaudePermissionMode(mode, slot.canBypass), destination: 'session' },
      ],
    });
  }

  private readonly askElicitation = async (
    slot: Slot,
    request: Parameters<OnElicitation>[0],
    opts: Parameters<OnElicitation>[1],
  ): Promise<Awaited<ReturnType<OnElicitation>>> => {
    const handler = slot.run?.callbacks?.onElicitationRequest;
    if (!handler) return { action: 'cancel' };
    const aborted = new Promise<undefined>((resolve) =>
      opts.signal.addEventListener('abort', () => resolve(undefined), { once: true }),
    );
    const answer = await Promise.race([
      handler({
        id: randomUUID(),
        sessionId: slot.sessionId,
        ...(request.elicitationId ? { elicitationId: request.elicitationId } : {}),
        mode: request.mode === 'url' ? 'url' : 'form',
        message: `${request.serverName}: ${request.message}`,
        ...(request.url ? { url: request.url } : {}),
        fields: parseElicitationFields(request.requestedSchema as Parameters<typeof parseElicitationFields>[0]),
        createdAt: Date.now(),
      }).catch(() => undefined),
      aborted,
    ]);
    if (!answer) return { action: 'cancel' };
    return {
      action: answer.action,
      ...(answer.action === 'accept' && answer.content
        ? { content: answer.content as Record<string, string | number | boolean | string[]> }
        : {}),
    };
  };
}

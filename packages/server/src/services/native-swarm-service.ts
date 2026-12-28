import fs from 'node:fs';
import path from 'node:path';
import type {
  SubagentWorkerTurn,
  SwarmBoardMessage,
  SwarmChannelSummary,
  SwarmPlan,
  SwarmPlanThread,
  SwarmTranscriptStep,
  SwarmWorker,
  SwarmWorkerDetail,
  SwarmWorkerStatus,
  TokenUsage,
  ToolCallItem,
  ToolCallStatus,
} from '@graviton/shared';

/**
 * Read-only inspection of Antigravity's native `/swarm` artifacts.
 *
 * Layout written by the CLI (all under a profile dir):
 *   <profileDir>/brain/<coordinatorConversationId>/.system_generated/swarm/swarm.json
 *   <profileDir>/brain/<coordinatorConversationId>/.system_generated/swarm/members.json
 *   <profileDir>/brain/<coordinatorConversationId>/.system_generated/swarm/board.jsonl
 *   <profileDir>/brain/<coordinatorConversationId>/.system_generated/swarm/plan.json
 *   <profileDir>/brain/<memberConversationId>/.system_generated/logs/transcript.jsonl
 *
 * This service never writes: it only stats/reads those files (and watches the
 * swarm directory for changes so the UI can live-refresh).
 */

const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const DEFAULT_WATCH_IDLE_MS = 5 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 200;
const WATCH_POLL_INTERVAL_MS = 2_000;
const WATCH_POLL_MAX_MS = 60_000;
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const TRANSCRIPT_MAX_STEPS = 150;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_BOARD_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_BOARD_MESSAGES = 2_000;
const MAX_TEXT_CHARS = 8_000;
const MAX_TOOL_ARGS_CHARS = 4_000;
const MAX_BOARD_CACHE_ENTRIES = 24;
const MAX_JSON_CACHE_ENTRIES = 64;
const MAX_TRANSCRIPT_CACHE_ENTRIES = 32;

type RawRecord = Record<string, unknown>;

interface BoardCacheEntry {
  ino: number;
  size: number;
  mtime: number;
  readOffset: number;
  messages: RawRecord[];
}

interface JsonCacheEntry {
  ino: number;
  size: number;
  mtime: number;
  value: unknown;
}

interface TranscriptCacheEntry {
  ino: number;
  size: number;
  mtime: number;
  steps: RawRecord[];
  summary?: WorkerTranscriptSummary;
}

interface WatchEntry {
  sessionId: string;
  cliConversationId: string;
  watcher?: fs.FSWatcher;
  pollTimer?: NodeJS.Timeout;
  pollStartedAt?: number;
  debounceTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
}

interface MemberInfo {
  name: string;
  role: string;
  conversationId?: string;
  desiredState?: string;
  desiredModel?: string;
  appliedModel?: string;
  model?: string;
  workspaceMode?: 'inherit' | 'share' | 'branch';
  workspacePath?: string;
  worktreePath?: string;
  phase?: string;
  wakeMode?: string;
  waitSince?: number;
  lastReadSeq?: number;
  killed: boolean;
  channels: string[];
}

interface WorkerTranscriptSummary {
  hasTranscript: boolean;
  stepCount: number;
  usage: TokenUsage;
  latestStepStatus?: string;
  latestStepType?: string;
  activity?: string;
  lastContent?: string;
  model?: string;
  toolCallCount: number;
  turnCount: number;
  updatedAt?: number;
}

interface LoadedSwarm {
  profileDir: string;
  brainDir: string;
  swarmDir: string;
  swarmId: string;
  title?: string;
  workers: SwarmWorker[];
  messages: SwarmBoardMessage[];
  channels: SwarmChannelSummary[];
  plan?: SwarmPlan;
  totalTokens: number;
  updatedAt: number;
  memberNames: string[];
  members: Map<string, MemberInfo>;
}

export interface NativeSwarmServiceOptions {
  /** Resolves every Antigravity profile (app data) dir that may hold a `brain/` tree. */
  getProfileDirs: () => string[];
  /** Fired (debounced) when a watched swarm's files change. */
  onSwarmChange?: (sessionId: string, cliConversationId: string) => void;
  /** Close a watcher after this long without changes (default 5 min). */
  watchIdleMs?: number;
}

export interface NativeSwarmData {
  swarmId: string;
  title?: string;
  workers: SwarmWorker[];
  messages: SwarmBoardMessage[];
  channels: SwarmChannelSummary[];
  plan?: SwarmPlan;
  totalTokens: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
}

function addUsage(acc: TokenUsage, delta: TokenUsage | undefined): TokenUsage {
  if (!delta) return acc;
  return {
    inputTokens: acc.inputTokens + (delta.inputTokens || 0),
    outputTokens: acc.outputTokens + (delta.outputTokens || 0),
    thinkingTokens: acc.thinkingTokens + (delta.thinkingTokens || 0),
    cacheReadTokens: acc.cacheReadTokens + (delta.cacheReadTokens || 0),
    totalTokens: acc.totalTokens + (delta.totalTokens || 0),
  };
}

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1).trimEnd()}…` : text;
}

function oneLine(text: string, maxLen = 96): string {
  const out = text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

/** Native board tool args are JSON-quoted strings, e.g. `"\\"Reading foo.ts\\""`. */
function unquote(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function safeJsonStringify(value: unknown, maxLen = MAX_TOOL_ARGS_CHARS): string | undefined {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? truncate(json, maxLen) : undefined;
  } catch {
    return undefined;
  }
}

function statFile(filePath: string): fs.Stats | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function statDir(dirPath: string): fs.Stats | null {
  try {
    const stat = fs.statSync(dirPath);
    return stat.isDirectory() ? stat : null;
  } catch {
    return null;
  }
}

/**
 * Resolves `segments` under `baseDir`, returning null unless the result stays
 * strictly inside `baseDir` (defense in depth on top of id validation).
 */
function resolveWithin(baseDir: string, ...segments: string[]): string | null {
  const base = path.resolve(baseDir);
  for (const segment of segments) {
    if (!segment || segment === '..' || segment.includes('/') || segment.includes('\\')) return null;
  }
  const target = path.resolve(base, ...segments);
  const relative = path.relative(base, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return target;
}

function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value);
}

/**
 * Board times are `YYYY-MM-DD HH:MM:SS` in the host's local zone; transcripts
 * use ISO strings; some writers store epoch ms (or epoch seconds) numbers.
 */
export function parseNativeSwarmTimestamp(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Epoch seconds are ~1e9 today; anything below 1e11 is not a modern ms stamp.
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return Date.now();
    if (/^\d+$/.test(text)) {
      const numeric = Number(text);
      if (Number.isFinite(numeric) && numeric > 0) {
        return numeric < 1e11 ? Math.round(numeric * 1000) : Math.round(numeric);
      }
    }
    const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(text);
    if (local) {
      const date = new Date(
        Number(local[1]),
        Number(local[2]) - 1,
        Number(local[3]),
        Number(local[4]),
        Number(local[5]),
        Number(local[6]),
        Number(local[7] ?? 0),
      );
      const ms = date.getTime();
      if (Number.isFinite(ms)) return ms;
    }
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

const NAME_RUNE_RE = /[\p{L}\p{Nd}_-]/u;

function runeBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  // Spreading the last two code units yields the whole preceding rune even
  // when it is a surrogate pair.
  return [...text.slice(Math.max(0, index - 2), index)].pop();
}

/** Mirrors the board's `@name` matching: word-start `@`, name, non-name rune. */
function matchesMentionToken(lowerText: string, lowerName: string): boolean {
  if (!lowerName) return false;
  for (let at = lowerText.indexOf('@'); at >= 0; at = lowerText.indexOf('@', at + 1)) {
    const before = runeBefore(lowerText, at);
    if (before && NAME_RUNE_RE.test(before)) continue;
    if (!lowerText.startsWith(lowerName, at + 1)) continue;
    const end = at + 1 + lowerName.length;
    if (end >= lowerText.length) return true;
    const next = String.fromCodePoint(lowerText.codePointAt(end) as number);
    if (!NAME_RUNE_RE.test(next)) return true;
  }
  return false;
}

/**
 * Names a board post calls on: exact `@name`, the copy prefix for `<prefix>-<N>`
 * workers (so `@coder` rings `coder-1`/`coder-2`), plus the literal `all` entry
 * for `@all`. Case-insensitive and word-boundary safe (`foo@coder` matches none).
 */
export function extractSwarmMentions(text: string, memberNames: string[]): string[] {
  if (typeof text !== 'string' || !text) return [];
  const lowerText = text.toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of memberNames) {
    if (typeof candidate !== 'string') continue;
    const name = candidate.trim();
    if (!name) continue;
    const lowerName = name.toLowerCase();
    if (seen.has(lowerName)) continue;
    const direct = matchesMentionToken(lowerText, lowerName);
    const prefix = /^(.+)-\d+$/.exec(lowerName);
    const viaPrefix = !direct && prefix ? matchesMentionToken(lowerText, prefix[1]) : false;
    if (direct || viaPrefix) {
      seen.add(lowerName);
      out.push(name);
    }
  }
  if (!seen.has('all') && matchesMentionToken(lowerText, 'all')) out.push('all');
  return out;
}

// ---------------------------------------------------------------------------
// Board / plan / member parsing
// ---------------------------------------------------------------------------

function parseBoardLines(buffer: Buffer): RawRecord[] {
  const out: RawRecord[] = [];
  for (const line of buffer.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) out.push(parsed);
    } catch {
      // A torn final line is picked up on the next read; malformed lines are skipped.
    }
  }
  return out;
}

function sanitizeControl(raw: unknown): SwarmBoardMessage['control'] | undefined {
  if (!isRecord(raw)) return undefined;
  const control: NonNullable<SwarmBoardMessage['control']> = { op: asString(raw.op) ?? '' };
  const channel = asString(raw.channel);
  if (channel) control.channel = channel;
  const topic = asString(raw.topic);
  if (topic) control.topic = topic;
  if (Array.isArray(raw.members)) {
    const members = raw.members
      .filter((member): member is string => typeof member === 'string' && Boolean(member.trim()))
      .map((member) => member.trim());
    if (members.length) control.members = members;
  }
  return control;
}

function parsePlan(raw: unknown): SwarmPlan | undefined {
  if (!isRecord(raw)) return undefined;
  const plan: SwarmPlan = {};
  if (isRecord(raw.goal)) {
    const goal: { title?: string; line?: string } = {};
    const title = asString(raw.goal.title);
    const line = asString(raw.goal.line);
    if (title) goal.title = title;
    if (line) goal.line = line;
    if (Object.keys(goal).length) plan.goal = goal;
  }
  if (isRecord(raw.tasks)) {
    const tasks: Record<string, string> = {};
    for (const [name, task] of Object.entries(raw.tasks)) {
      if (typeof task === 'string' && task.trim()) tasks[name] = task.trim();
    }
    if (Object.keys(tasks).length) plan.tasks = tasks;
  }
  if (Array.isArray(raw.threads)) {
    const threads: SwarmPlanThread[] = [];
    for (const thread of raw.threads) {
      if (!isRecord(thread)) continue;
      const id = asString(thread.id);
      const title = asString(thread.title);
      if (!id || !title) continue;
      const goal = asString(thread.goal);
      const tasks = Array.isArray(thread.tasks)
        ? thread.tasks
            .filter((task): task is string => typeof task === 'string' && Boolean(task.trim()))
            .map((task) => task.trim())
        : [];
      threads.push({ id, title, ...(goal ? { goal } : {}), tasks });
    }
    if (threads.length) plan.threads = threads;
  }
  return Object.keys(plan).length ? plan : undefined;
}

function resolveRole(name: string, raw: RawRecord): string {
  const stored = asString(raw.role);
  if (stored && stored !== 'worker') return stored;
  const named = /^(coordinator|narrator|monitor)(?:-\d+)?$/.exec(name);
  return named ? named[1] : stored ?? 'worker';
}

function parseMembers(raw: unknown): { title?: string; channels: unknown[]; members: Map<string, MemberInfo> } {
  const members = new Map<string, MemberInfo>();
  if (!isRecord(raw)) return { channels: [], members };
  const rawMembers = isRecord(raw.members) ? raw.members : {};
  for (const [name, value] of Object.entries(rawMembers)) {
    if (!isRecord(value)) continue;
    const conversationId = isConversationId(value.conversation_id) ? value.conversation_id : undefined;
    const workspaceMode = value.workspace_mode;
    const phase = asString(value.phase);
    const desiredState = asString(value.desired_state);
    const killed =
      value.killed === true || desiredState === 'KILLED' || (phase ? phase.toUpperCase() === 'KILLED' : false);
    const channels = Array.isArray(value.channels)
      ? value.channels.filter((channel): channel is string => typeof channel === 'string' && Boolean(channel.trim()))
      : [];
    members.set(name, {
      name,
      role: resolveRole(name, value),
      ...(conversationId ? { conversationId } : {}),
      ...(desiredState ? { desiredState } : {}),
      ...(asString(value.desired_model) ? { desiredModel: asString(value.desired_model) } : {}),
      ...(asString(value.applied_model) ? { appliedModel: asString(value.applied_model) } : {}),
      ...(asString(value.model) ? { model: asString(value.model) } : {}),
      ...(workspaceMode === 'inherit' || workspaceMode === 'share' || workspaceMode === 'branch'
        ? { workspaceMode }
        : {}),
      ...(asString(value.workspace_path) ? { workspacePath: asString(value.workspace_path) } : {}),
      ...(asString(value.worktree_path) ? { worktreePath: asString(value.worktree_path) } : {}),
      ...(phase ? { phase } : {}),
      ...(asString(value.wake_mode) ? { wakeMode: asString(value.wake_mode) } : {}),
      ...(asNumber(value.wait_since) !== undefined ? { waitSince: asNumber(value.wait_since) } : {}),
      ...(asNumber(value.last_read_seq) !== undefined ? { lastReadSeq: asNumber(value.last_read_seq) } : {}),
      killed,
      channels,
    });
  }
  const title = asString(raw.title);
  const channels = Array.isArray(raw.channels) ? raw.channels : [];
  return { ...(title ? { title } : {}), channels, members };
}

// ---------------------------------------------------------------------------
// Transcript step helpers
// ---------------------------------------------------------------------------

function stepUsage(step: RawRecord): TokenUsage | undefined {
  const inputTokens = asNumber(step.input_tokens) ?? 0;
  const cacheReadTokens = asNumber(step.cache_read_tokens) ?? asNumber(step.cached_read_tokens) ?? 0;
  const outputTokens = asNumber(step.output_tokens) ?? 0;
  const thinkingTokens = asNumber(step.thinking_tokens) ?? asNumber(step.thought_tokens) ?? 0;
  if (!inputTokens && !cacheReadTokens && !outputTokens && !thinkingTokens) return undefined;
  // `cache_read_tokens` is prompt-cache reuse already counted in `input_tokens`,
  // so it is reported separately and not added to the total.
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    totalTokens: inputTokens + outputTokens + thinkingTokens,
  };
}

function stepText(step: RawRecord): string | undefined {
  const content = typeof step.content === 'string' ? step.content : typeof step.text === 'string' ? step.text : undefined;
  return content && content.trim() ? content : undefined;
}

const BOARD_ACTIVITY: Record<string, string> = {
  swarm_wait: 'Waiting for posts',
  read_board: 'Reading the board',
  post_message: 'Posting to the board',
};

function describeToolCall(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const name = asString(raw.name);
  if (!name) return undefined;
  if (BOARD_ACTIVITY[name]) return BOARD_ACTIVITY[name];
  const args = isRecord(raw.args) ? raw.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const filePath = unquote(args.Path) || unquote(args.AbsolutePath) || unquote(args.TargetFile);
  if (filePath) {
    const verb: Record<string, string> = { read_file: 'Read', write_file: 'Write', edit_file: 'Edit' };
    if (verb[name]) return `${verb[name]} ${path.basename(filePath)}`;
  }
  if (name === 'code_search' && args.Query) return oneLine(`Search ${unquote(args.Query)}`);
  if (name === 'swarm' && args.action) return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name)}`);
  return oneLine(name);
}

function thinkingHeading(thinking: string | undefined): string | undefined {
  if (!thinking) return undefined;
  const headings = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return headings.length ? oneLine(headings[headings.length - 1][1]) : undefined;
}

function rawToolCalls(step: RawRecord): RawRecord[] {
  return Array.isArray(step.tool_calls) ? step.tool_calls.filter(isRecord) : [];
}

/** A short "what is this member doing" label from its newest planner step. */
function describeStepActivity(step: RawRecord | undefined): string | undefined {
  if (!step || String(step.type ?? '') !== 'PLANNER_RESPONSE') return undefined;
  const labels = rawToolCalls(step)
    .map((call) => describeToolCall(call))
    .filter((label): label is string => Boolean(label));
  const label = labels[labels.length - 1];
  if (label) return label;
  const heading = thinkingHeading(asString(step.thinking));
  if (heading) return heading;
  const content = stepText(step);
  if (!content) return undefined;
  const firstLine = content.split('\n').find((line) => line.trim());
  return firstLine ? oneLine(firstLine.trim()) : undefined;
}

function inferToolKind(name: string): ToolCallItem['kind'] {
  const lower = name.toLowerCase();
  if (lower.includes('subagent')) return 'subagent';
  if (lower.startsWith('mcp') || lower.includes('_mcp')) return 'mcp';
  if (lower.includes('read') || lower.includes('list_dir')) return 'read';
  if (lower.includes('write') || lower.includes('edit') || lower.includes('replace') || lower.includes('patch')) {
    return 'edit';
  }
  if (lower.includes('command') || lower.includes('terminal') || lower.includes('shell') || lower.includes('exec')) {
    return 'command';
  }
  if (
    lower.includes('search') ||
    lower.includes('grep') ||
    lower.includes('find') ||
    lower.startsWith('rg_') ||
    lower.includes('_rg_')
  ) {
    return 'search';
  }
  return 'other';
}

function mapToolStatus(raw: string | undefined): ToolCallStatus {
  const status = (raw ?? '').toUpperCase();
  if (status === 'RUNNING' || status === 'PENDING' || status === 'IN_PROGRESS') return 'running';
  if (status === 'ERROR' || status === 'FAILED' || status === 'INVALID') return 'error';
  if (status === 'DENIED') return 'denied';
  if (status === 'WAITING_PERMISSION') return 'waiting_permission';
  return 'done';
}

function mapTurnStatus(raw: string | undefined): SubagentWorkerTurn['status'] {
  const status = (raw ?? '').toUpperCase();
  if (status === 'RUNNING' || status === 'PENDING' || status === 'IN_PROGRESS') return 'running';
  if (status === 'ERROR' || status === 'FAILED' || status === 'INVALID') return 'error';
  if (status === 'CANCELED' || status === 'CANCELLED') return 'canceled';
  return 'done';
}

function toToolCallItem(raw: RawRecord, step: RawRecord, index: number, startedAt: number): ToolCallItem {
  const name = asString(raw.name) ?? 'tool';
  const args = isRecord(raw.args) ? raw.args : undefined;
  const title = describeToolCall(raw) ?? name;
  const parameters = args ? { ...args } : undefined;
  const stepStatus = asString(step.status);
  return {
    id: `${asNumber(step.step_index) ?? index}-${index}-${name}`,
    name,
    kind: inferToolKind(name),
    status: mapToolStatus(stepStatus),
    title,
    ...(parameters ? { parameters, hasParameters: true } : {}),
    startedAt,
    ...(stepStatus ? { finishedAt: startedAt } : {}),
  };
}

function toTranscriptStep(step: RawRecord, fallbackIndex: number): SwarmTranscriptStep {
  const createdRaw = step.created_at;
  const createdAt =
    typeof createdRaw === 'string'
      ? createdRaw
      : typeof createdRaw === 'number' && Number.isFinite(createdRaw)
        ? new Date(parseNativeSwarmTimestamp(createdRaw)).toISOString()
        : undefined;
  const toolCalls = rawToolCalls(step).map((call) => {
    const title = describeToolCall(call);
    const args = isRecord(call.args) ? safeJsonStringify(call.args) : undefined;
    const status = asString(call.status) ?? asString(step.status);
    return {
      name: asString(call.name) ?? 'tool',
      ...(title ? { title } : {}),
      ...(args ? { args } : {}),
      ...(status ? { status } : {}),
    };
  });
  const thinking = asString(step.thinking);
  const content = stepText(step);
  const usage = stepUsage(step);
  const source = asString(step.source);
  const status = asString(step.status);
  const model = asString(step.model);
  return {
    index: asNumber(step.step_index) ?? fallbackIndex,
    type: String(step.type ?? ''),
    ...(source ? { source } : {}),
    ...(status ? { status } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking: truncate(thinking, MAX_TEXT_CHARS) } : {}),
    ...(content ? { content: truncate(content, MAX_TEXT_CHARS) } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(usage ? { usage } : {}),
  };
}

/** Strips the CLI's `<USER_REQUEST>` wrapper so turn headers read naturally. */
function cleanPrompt(text: string | undefined): string {
  if (!text) return '';
  const stripped = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<\/?USER_REQUEST>/g, '')
    .trim();
  return stripped || text.trim();
}

interface TurnDraft {
  prompt: string;
  responseParts: string[];
  thinkingParts: string[];
  toolCalls: ToolCallItem[];
  startedAt: number;
  finishedAt?: number;
  status: SubagentWorkerTurn['status'];
  error?: string;
  usage: TokenUsage;
  hasUsage: boolean;
}

function newTurnDraft(prompt: string, startedAt: number): TurnDraft {
  return {
    prompt,
    responseParts: [],
    thinkingParts: [],
    toolCalls: [],
    startedAt,
    status: 'done',
    usage: emptyUsage(),
    hasUsage: false,
  };
}

function flushTurn(draft: TurnDraft): SubagentWorkerTurn {
  const response = draft.responseParts.join('\n\n').trim();
  const thinking = draft.thinkingParts.join('\n\n').trim();
  return {
    prompt: draft.prompt,
    response,
    ...(thinking ? { thinking } : {}),
    toolCalls: draft.toolCalls,
    startedAt: draft.startedAt,
    ...(draft.finishedAt !== undefined ? { finishedAt: draft.finishedAt } : {}),
    status: draft.status,
    ...(draft.error ? { error: draft.error } : {}),
    ...(draft.hasUsage ? { usage: draft.usage } : {}),
  };
}

/**
 * Groups raw transcript steps into coordinator-friendly turns: a new turn
 * starts at user input, and model responses/thinking/tool calls accumulate on
 * it until the next prompt.
 */
function synthesizeTurns(steps: RawRecord[]): SubagentWorkerTurn[] {
  const turns: SubagentWorkerTurn[] = [];
  let current: TurnDraft | undefined;

  const flush = () => {
    if (!current) return;
    turns.push(flushTurn(current));
    current = undefined;
  };

  for (const step of steps) {
    const type = String(step.type ?? '');
    const at = parseNativeSwarmTimestamp(step.created_at ?? step.time);
    if (type === 'USER_INPUT') {
      flush();
      current = newTurnDraft(cleanPrompt(stepText(step)), at);
      continue;
    }
    if (!current) {
      if (type === 'SYSTEM_MESSAGE') {
        current = newTurnDraft(cleanPrompt(stepText(step)), at);
        continue;
      }
      current = newTurnDraft('(autonomous)', at);
    }
    if (type === 'SYSTEM_MESSAGE') continue;

    if (type === 'PLANNER_RESPONSE') {
      const content = stepText(step);
      if (content) current.responseParts.push(content.trim());
      const thinking = asString(step.thinking);
      if (thinking) current.thinkingParts.push(thinking.trim());
      rawToolCalls(step).forEach((call, index) => {
        current?.toolCalls.push(toToolCallItem(call, step, index, at));
      });
    }

    const status = asString(step.status);
    if (status) {
      current.status = mapTurnStatus(status);
      if (current.status === 'error') {
        const error = asString(step.error);
        current.error = error ? truncate(error, 500) : current.error;
      }
    }
    const usage = stepUsage(step);
    if (usage) {
      current.usage = addUsage(current.usage, usage);
      current.hasUsage = true;
    }
    current.finishedAt = at;
  }
  flush();
  return turns;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class NativeSwarmService {
  private readonly options: NativeSwarmServiceOptions;
  private readonly idleMs: number;
  private readonly boardCache = new Map<string, BoardCacheEntry>();
  private readonly jsonCache = new Map<string, JsonCacheEntry>();
  private readonly transcriptCache = new Map<string, TranscriptCacheEntry>();
  private readonly watches = new Map<string, WatchEntry>();
  private cacheEvictTimer?: NodeJS.Timeout;

  constructor(options: NativeSwarmServiceOptions) {
    this.options = options;
    const idle = Number(options.watchIdleMs);
    this.idleMs = Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_WATCH_IDLE_MS;
  }

  // -- path discovery -------------------------------------------------------

  private profileDirs(): string[] {
    let raw: string[];
    try {
      raw = this.options.getProfileDirs() ?? [];
    } catch {
      return [];
    }
    const seen = new Set<string>();
    const dirs: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      const resolved = path.resolve(entry);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      dirs.push(resolved);
    }
    return dirs;
  }

  /** Locates `<profileDir>/brain/<conv>/.system_generated/swarm`, if it exists. */
  findSwarmDir(cliConversationId: string): { profileDir: string; brainDir: string; swarmDir: string } | null {
    if (!isConversationId(cliConversationId)) return null;
    for (const profileDir of this.profileDirs()) {
      const brainDir = resolveWithin(profileDir, 'brain', cliConversationId);
      if (!brainDir) continue;
      const swarmDir = resolveWithin(brainDir, '.system_generated', 'swarm');
      if (!swarmDir) continue;
      if (statDir(swarmDir)) return { profileDir, brainDir, swarmDir };
    }
    return null;
  }

  private transcriptPathFor(profileDir: string, conversationId: string | undefined): string | null {
    if (!isConversationId(conversationId)) return null;
    const brainRoot = path.join(profileDir, 'brain');
    return resolveWithin(brainRoot, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  }

  // -- cached reads ---------------------------------------------------------

  private readRange(filePath: string, position: number, length: number): Buffer | null {
    if (length <= 0) return Buffer.alloc(0);
    let fd = -1;
    try {
      fd = fs.openSync(filePath, 'r');
      const buffer = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const read = fs.readSync(fd, buffer, total, length - total, position + total);
        if (read <= 0) break;
        total += read;
      }
      return total === length ? buffer : buffer.subarray(0, total);
    } catch {
      return null;
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private setLru<T>(cache: Map<string, T>, key: string, value: T, maxEntries: number): void {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > maxEntries) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
  }

  /** Reads `board.jsonl`, appending only bytes past the last complete newline (LRU + size bounded). */
  private readBoardMessages(filePath: string): { messages: RawRecord[]; mtime: number } {
    const stat = statFile(filePath);
    if (!stat) {
      this.boardCache.delete(filePath);
      return { messages: [], mtime: 0 };
    }
    const cached = this.boardCache.get(filePath);
    if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtime === stat.mtimeMs) {
      this.setLru(this.boardCache, filePath, cached, MAX_BOARD_CACHE_ENTRIES);
      return { messages: cached.messages, mtime: cached.mtime };
    }
    if (
      cached &&
      cached.ino === stat.ino &&
      stat.size > cached.size &&
      cached.readOffset <= stat.size &&
      stat.size - cached.readOffset <= MAX_BOARD_TAIL_BYTES
    ) {
      const delta = this.readRange(filePath, cached.readOffset, stat.size - cached.readOffset);
      if (delta) {
        const lastNewline = delta.lastIndexOf(0x0a);
        const complete = lastNewline >= 0 ? delta.subarray(0, lastNewline + 1) : Buffer.alloc(0);
        const appended = parseBoardLines(complete);
        if (appended.length > 0) {
          cached.messages.push(...appended);
          if (cached.messages.length > MAX_BOARD_MESSAGES) {
            cached.messages.splice(0, cached.messages.length - MAX_BOARD_MESSAGES);
          }
        }
        const entry: BoardCacheEntry = {
          ino: stat.ino,
          size: stat.size,
          mtime: stat.mtimeMs,
          readOffset: cached.readOffset + complete.length,
          messages: cached.messages,
        };
        this.setLru(this.boardCache, filePath, entry, MAX_BOARD_CACHE_ENTRIES);
        return { messages: entry.messages, mtime: entry.mtime };
      }
    }
    // Missing/truncated/replaced file (or huge jump): read bounded tail.
    const start = Math.max(0, stat.size - MAX_BOARD_TAIL_BYTES);
    const buffer = this.readRange(filePath, start, stat.size - start);
    if (!buffer) {
      this.boardCache.delete(filePath);
      return { messages: [], mtime: 0 };
    }
    let sliceStart = 0;
    if (start > 0) {
      const firstNl = buffer.indexOf(0x0a);
      sliceStart = firstNl >= 0 ? firstNl + 1 : buffer.length;
    }
    const lastNewline = buffer.lastIndexOf(0x0a);
    const complete =
      lastNewline >= sliceStart ? buffer.subarray(sliceStart, lastNewline + 1) : Buffer.alloc(0);
    const messages = parseBoardLines(complete);
    if (messages.length > MAX_BOARD_MESSAGES) {
      messages.splice(0, messages.length - MAX_BOARD_MESSAGES);
    }
    const entry: BoardCacheEntry = {
      ino: stat.ino,
      size: stat.size,
      mtime: stat.mtimeMs,
      readOffset: start + (lastNewline >= sliceStart ? lastNewline + 1 : sliceStart),
      messages,
    };
    this.setLru(this.boardCache, filePath, entry, MAX_BOARD_CACHE_ENTRIES);
    return { messages, mtime: entry.mtime };
  }

  /** Reads a small JSON artifact, cached by (ino, size, mtime) in a bounded LRU. */
  private readJsonCached(filePath: string): { value: unknown; mtime: number } {
    const stat = statFile(filePath);
    if (!stat) {
      this.jsonCache.delete(filePath);
      return { value: undefined, mtime: 0 };
    }
    const cached = this.jsonCache.get(filePath);
    if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtime === stat.mtimeMs) {
      this.setLru(this.jsonCache, filePath, cached, MAX_JSON_CACHE_ENTRIES);
      return { value: cached.value, mtime: cached.mtime };
    }
    if (stat.size > MAX_JSON_BYTES) return { value: undefined, mtime: stat.mtimeMs };
    const buffer = this.readRange(filePath, 0, stat.size);
    if (!buffer) {
      this.jsonCache.delete(filePath);
      return { value: undefined, mtime: 0 };
    }
    let value: unknown;
    try {
      value = JSON.parse(buffer.toString('utf8'));
    } catch {
      value = undefined;
    }
    this.setLru(
      this.jsonCache,
      filePath,
      { ino: stat.ino, size: stat.size, mtime: stat.mtimeMs, value },
      MAX_JSON_CACHE_ENTRIES,
    );
    return { value, mtime: stat.mtimeMs };
  }

  /** Reads the newest steps of a member transcript, bounded to the last 512 KB, with true LRU. */
  private readTranscriptEntry(filePath: string): TranscriptCacheEntry | null {
    const stat = statFile(filePath);
    if (!stat) {
      this.transcriptCache.delete(filePath);
      return null;
    }
    const cached = this.transcriptCache.get(filePath);
    if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtime === stat.mtimeMs) {
      this.setLru(this.transcriptCache, filePath, cached, MAX_TRANSCRIPT_CACHE_ENTRIES);
      return cached;
    }
    const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
    const buffer = this.readRange(filePath, start, stat.size - start);
    if (!buffer) return null;
    let text = buffer.toString('utf8');
    if (start > 0) {
      // The window starts mid-line; drop that partial first line.
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    const steps: RawRecord[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) steps.push(parsed);
      } catch {
        // Torn final line or malformed entry: skip.
      }
    }
    const entry: TranscriptCacheEntry = { ino: stat.ino, size: stat.size, mtime: stat.mtimeMs, steps };
    this.setLru(this.transcriptCache, filePath, entry, MAX_TRANSCRIPT_CACHE_ENTRIES);
    return entry;
  }

  private readTranscriptSteps(filePath: string): RawRecord[] {
    return this.readTranscriptEntry(filePath)?.steps ?? [];
  }

  private summarizeTranscript(profileDir: string, conversationId: string | undefined): WorkerTranscriptSummary {
    const empty: WorkerTranscriptSummary = {
      hasTranscript: false,
      stepCount: 0,
      usage: emptyUsage(),
      toolCallCount: 0,
      turnCount: 0,
    };
    const transcriptPath = this.transcriptPathFor(profileDir, conversationId);
    if (!transcriptPath) return empty;
    const entry = this.readTranscriptEntry(transcriptPath);
    if (!entry) return empty;
    if (entry.summary) return entry.summary;
    const steps = entry.steps;
    if (!steps.length) {
      entry.summary = { ...empty, hasTranscript: true, updatedAt: entry.mtime };
      return entry.summary;
    }
    let usage = emptyUsage();
    let toolCallCount = 0;
    let turnCount = 0;
    for (const step of steps) {
      const stepTokens = stepUsage(step);
      if (stepTokens) usage = addUsage(usage, stepTokens);
      toolCallCount += rawToolCalls(step).length;
      if (String(step.type ?? '') === 'USER_INPUT') turnCount += 1;
    }
    const latest = steps[steps.length - 1];
    let lastContent: string | undefined;
    let model: string | undefined;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (String(steps[i].type ?? '') !== 'PLANNER_RESPONSE') continue;
      const content = stepText(steps[i]);
      if (content) lastContent = oneLine(content.split('\n').find((line) => line.trim()) ?? '', 200);
      model = asString(steps[i].model);
      break;
    }
    const lastIndex = asNumber(latest.step_index);
    const activity = describeStepActivity(latest);
    const summary: WorkerTranscriptSummary = {
      hasTranscript: true,
      stepCount: lastIndex !== undefined && lastIndex >= 0 ? Math.floor(lastIndex) + 1 : steps.length,
      usage,
      ...(asString(latest.status) ? { latestStepStatus: asString(latest.status) } : {}),
      ...(asString(latest.type) ? { latestStepType: asString(latest.type) } : {}),
      ...(activity ? { activity } : {}),
      ...(lastContent ? { lastContent } : {}),
      ...(model ? { model } : {}),
      toolCallCount,
      turnCount,
      updatedAt: entry.mtime,
    };
    entry.summary = summary;
    return summary;
  }

  // -- data assembly --------------------------------------------------------

  private buildMessages(rawMessages: RawRecord[], memberNames: string[]): SwarmBoardMessage[] {
    return rawMessages.map((raw, index) => {
      const text = typeof raw.text === 'string' ? raw.text : '';
      const seq = asNumber(raw.seq);
      const control = sanitizeControl(raw.control);
      const kind: NonNullable<SwarmBoardMessage['kind']> = control
        ? 'control'
        : raw.kind === 'brief'
          ? 'brief'
          : 'post';
      const channel = asString(raw.channel) ?? 'main';
      const author = asString(raw.agent) ?? 'system';
      return {
        id: `native-${seq ?? index}`,
        source: 'swarm',
        ...(seq !== undefined ? { seq } : {}),
        author,
        text,
        createdAt: parseNativeSwarmTimestamp(raw.time ?? raw.created_at),
        kind,
        channel,
        mentions: extractSwarmMentions(text, memberNames),
        ...(control ? { control } : {}),
      };
    });
  }

  private buildChannels(rawChannels: unknown[], messages: SwarmBoardMessage[]): SwarmChannelSummary[] {
    const map = new Map<string, SwarmChannelSummary>();
    const ensure = (name: string | undefined, topic?: string): SwarmChannelSummary | undefined => {
      const key = name?.trim();
      if (!key) return undefined;
      let entry = map.get(key);
      if (!entry) {
        entry = { name: key, messageCount: 0 };
        map.set(key, entry);
      }
      if (topic && !entry.topic) entry.topic = topic;
      return entry;
    };

    if (messages.length) ensure('main');
    for (const raw of rawChannels) {
      if (!isRecord(raw)) continue;
      const entry = ensure(asString(raw.name), asString(raw.topic));
      if (entry && raw.archived === true) entry.archived = true;
    }
    for (const message of messages) {
      const control = message.control;
      if (control?.op === 'create') {
        const entry = ensure(control.channel, control.topic);
        if (entry) entry.archived = false;
      } else if (control?.op === 'archive') {
        const entry = ensure(control.channel);
        if (entry) entry.archived = true;
      }
      ensure(message.channel);
    }
    for (const message of messages) {
      const entry = message.channel ? map.get(message.channel) : undefined;
      if (entry) entry.messageCount += 1;
    }
    return [...map.values()];
  }

  private deriveStatus(
    member: MemberInfo,
    summary: WorkerTranscriptSummary,
    opts?: { sessionRunning?: boolean },
  ): SwarmWorkerStatus {
    if (member.killed) return 'killed';
    const phase = (member.phase ?? '').toUpperCase();
    if (phase === 'STOPPED') return 'stopped';
    const latest = (summary.latestStepStatus ?? '').toUpperCase();
    if (latest === 'RUNNING' || latest === 'PENDING' || latest === 'IN_PROGRESS') return 'running';
    if ((member.wakeMode === 'working' || phase === 'WORKING') && opts?.sessionRunning !== false) return 'running';
    return 'waiting';
  }

  private currentStepFor(member: MemberInfo, summary: WorkerTranscriptSummary): string | undefined {
    if (summary.activity) return summary.activity;
    switch (member.wakeMode) {
      case 'working':
        return 'Working';
      case 'mentions':
        return 'Waiting for mentions';
      case 'anything':
        return 'Waiting for posts';
      default:
        return member.phase;
    }
  }

  private buildWorker(
    member: MemberInfo,
    summary: WorkerTranscriptSummary,
    plan: SwarmPlan | undefined,
    postCount: number,
    opts?: { sessionRunning?: boolean },
  ): SwarmWorker {
    const status = this.deriveStatus(member, summary, opts);
    const isKilled = status === 'killed';
    const model = member.appliedModel ?? member.desiredModel ?? member.model ?? summary.model;
    const currentStep = isKilled ? undefined : this.currentStepFor(member, summary);
    const task = plan?.tasks?.[member.name];
    const worktreePath = member.worktreePath ?? member.workspacePath;
    return {
      id: member.name,
      source: 'swarm',
      name: member.name,
      role: member.role,
      status,
      ...(model ? { model } : {}),
      ...(member.workspaceMode ? { workspaceMode: member.workspaceMode } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(member.conversationId ? { conversationId: member.conversationId } : {}),
      ...(currentStep ? { currentStep } : {}),
      ...(summary.lastContent ? { summary: summary.lastContent } : {}),
      ...(task ? { task } : {}),
      ...(summary.hasTranscript ? { toolCallCount: summary.toolCallCount } : {}),
      ...(summary.hasTranscript ? { turnCount: summary.turnCount } : {}),
      postCount,
      ...(summary.hasTranscript ? { usage: summary.usage } : {}),
      ...(member.phase ? { phase: member.phase } : {}),
      ...(member.wakeMode ? { wakeMode: member.wakeMode } : {}),
      ...(member.lastReadSeq !== undefined ? { lastReadSeq: member.lastReadSeq } : {}),
      ...(member.channels.length ? { channels: member.channels } : {}),
      canMessage: !isKilled && member.role !== 'coordinator',
      canKill: !isKilled && member.role !== 'coordinator',
      canRespawn: false,
      canInspectTranscript: Boolean(member.conversationId),
      canInspectDiff: false,
      hasWorktree: member.workspaceMode === 'share' || member.workspaceMode === 'branch',
    };
  }

  private workerSortRank(worker: SwarmWorker): number {
    if (worker.role === 'coordinator') return 0;
    if (worker.status === 'running') return 1;
    if (worker.status === 'waiting') return 2;
    return 3;
  }

  private loadSwarm(cliConversationId: string, opts?: { sessionRunning?: boolean }): LoadedSwarm | null {
    const found = this.findSwarmDir(cliConversationId);
    if (!found) return null;
    const { profileDir, brainDir, swarmDir } = found;
    const swarmPath = path.join(swarmDir, 'swarm.json');
    const membersPath = path.join(swarmDir, 'members.json');
    const boardPath = path.join(swarmDir, 'board.jsonl');
    const planPath = path.join(swarmDir, 'plan.json');

    const swarmRead = this.readJsonCached(swarmPath);
    const membersRead = this.readJsonCached(membersPath);
    const boardRead = this.readBoardMessages(boardPath);
    const planRead = this.readJsonCached(planPath);

    const swarm = isRecord(swarmRead.value) ? swarmRead.value : {};
    const parsedMembers = parseMembers(membersRead.value);
    const rawMessages = boardRead.messages;
    const plan = parsePlan(planRead.value);

    const memberNames = [...parsedMembers.members.keys()];
    const messages = this.buildMessages(rawMessages, memberNames);
    const channels = this.buildChannels(parsedMembers.channels, messages);

    const postCounts = new Map<string, number>();
    for (const message of messages) {
      const key = message.author.toLowerCase();
      postCounts.set(key, (postCounts.get(key) ?? 0) + 1);
    }

    const workers: SwarmWorker[] = [];
    let totalTokens = 0;
    for (const member of parsedMembers.members.values()) {
      const summary = this.summarizeTranscript(profileDir, member.conversationId);
      const worker = this.buildWorker(member, summary, plan, postCounts.get(member.name.toLowerCase()) ?? 0, opts);
      totalTokens += worker.usage?.totalTokens ?? 0;
      workers.push(worker);
    }
    workers.sort(
      (a, b) => this.workerSortRank(a) - this.workerSortRank(b) || a.name.localeCompare(b.name),
    );

    const updatedAt =
      Math.max(swarmRead.mtime, membersRead.mtime, boardRead.mtime, planRead.mtime) || Date.now();

    const title = asString(swarm.title) ?? parsedMembers.title;
    const swarmId = asString(swarm.swarm_id) ?? cliConversationId;
    return {
      profileDir,
      brainDir,
      swarmDir,
      swarmId,
      ...(title ? { title } : {}),
      workers,
      messages,
      channels,
      ...(plan ? { plan } : {}),
      totalTokens,
      updatedAt,
      memberNames,
      members: parsedMembers.members,
    };
  }

  // -- public reads ---------------------------------------------------------

  getSwarmData(cliConversationId: string, opts?: { sessionRunning?: boolean }): NativeSwarmData | null {
    const loaded = this.loadSwarm(cliConversationId, opts);
    if (!loaded) return null;
    return {
      swarmId: loaded.swarmId,
      ...(loaded.title ? { title: loaded.title } : {}),
      workers: loaded.workers,
      messages: loaded.messages,
      channels: loaded.channels,
      ...(loaded.plan ? { plan: loaded.plan } : {}),
      totalTokens: loaded.totalTokens,
      updatedAt: loaded.updatedAt,
    };
  }

  getWorkerDetail(
    cliConversationId: string,
    workerIdOrName: string,
    opts?: { sessionRunning?: boolean },
  ): SwarmWorkerDetail | null {
    if (typeof workerIdOrName !== 'string' || !workerIdOrName.trim()) return null;
    const loaded = this.loadSwarm(cliConversationId, opts);
    if (!loaded) return null;
    const target = workerIdOrName.trim();
    const lower = target.toLowerCase();
    const worker =
      loaded.workers.find((entry) => entry.id === target) ??
      loaded.workers.find((entry) => entry.name === target) ??
      loaded.workers.find((entry) => entry.name.toLowerCase() === lower) ??
      loaded.workers.find((entry) => entry.conversationId === target);
    if (!worker) return null;

    const member = loaded.members.get(worker.name);
    const transcriptPath = this.transcriptPathFor(loaded.profileDir, member?.conversationId);
    const steps = transcriptPath ? this.readTranscriptSteps(transcriptPath) : [];
    const recentSteps = steps.slice(-TRANSCRIPT_MAX_STEPS).map((step, index) => toTranscriptStep(step, index));
    return {
      worker,
      turns: synthesizeTurns(steps),
      recentSteps,
    };
  }

  // -- watching -------------------------------------------------------------

  watchSession(sessionId: string, cliConversationId: string): void {
    if (typeof sessionId !== 'string' || !sessionId || !isConversationId(cliConversationId)) return;
    if (this.cacheEvictTimer) {
      clearTimeout(this.cacheEvictTimer);
      this.cacheEvictTimer = undefined;
    }
    const existing = this.watches.get(sessionId);
    if (existing && existing.cliConversationId === cliConversationId) {
      // Already watching this conversation: refresh idle timer without destroying active fs.watch or resetting poll budget.
      this.armIdleTimer(existing);
      return;
    }
    this.unwatchSession(sessionId);
    if (this.cacheEvictTimer) {
      clearTimeout(this.cacheEvictTimer);
      this.cacheEvictTimer = undefined;
    }
    const entry: WatchEntry = { sessionId, cliConversationId };
    this.watches.set(sessionId, entry);
    this.armIdleTimer(entry);
    const found = this.findSwarmDir(cliConversationId);
    if (found) {
      this.startFsWatch(entry, found.swarmDir);
    } else {
      this.startPolling(entry);
    }
  }

  unwatchSession(sessionId: string): void {
    const entry = this.watches.get(sessionId);
    if (!entry) return;
    this.watches.delete(sessionId);
    this.clearEntry(entry);
    if (this.watches.size === 0 && !this.cacheEvictTimer) {
      this.cacheEvictTimer = setTimeout(() => {
        this.cacheEvictTimer = undefined;
        if (this.watches.size === 0) {
          this.boardCache.clear();
          this.jsonCache.clear();
          this.transcriptCache.clear();
        }
      }, 60_000);
      this.cacheEvictTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.cacheEvictTimer) {
      clearTimeout(this.cacheEvictTimer);
      this.cacheEvictTimer = undefined;
    }
    for (const sessionId of [...this.watches.keys()]) {
      this.unwatchSession(sessionId);
    }
    if (this.cacheEvictTimer) {
      clearTimeout(this.cacheEvictTimer);
      this.cacheEvictTimer = undefined;
    }
    this.watches.clear();
    this.boardCache.clear();
    this.jsonCache.clear();
    this.transcriptCache.clear();
  }

  private clearEntry(entry: WatchEntry): void {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = undefined;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (entry.pollTimer) {
      clearInterval(entry.pollTimer);
      entry.pollTimer = undefined;
    }
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {
        /* ignore */
      }
      entry.watcher = undefined;
    }
  }

  private armIdleTimer(entry: WatchEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      this.unwatchSession(entry.sessionId);
    }, this.idleMs);
    entry.idleTimer.unref?.();
  }

  private startFsWatch(entry: WatchEntry, swarmDir: string): void {
    try {
      const watcher = fs.watch(swarmDir, { persistent: false }, () => {
        this.scheduleEmit(entry);
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {
          /* ignore */
        }
        if (entry.watcher !== watcher) return;
        entry.watcher = undefined;
        this.startPolling(entry);
      });
      entry.watcher = watcher;
    } catch {
      this.startPolling(entry);
    }
  }

  private scheduleEmit(entry: WatchEntry): void {
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = undefined;
      if (!this.watches.has(entry.sessionId)) return;
      if (!this.findSwarmDir(entry.cliConversationId)) {
        // Swarm dir vanished (session cleaned up): drop back to polling.
        if (entry.watcher) {
          try {
            entry.watcher.close();
          } catch {
            /* ignore */
          }
          entry.watcher = undefined;
        }
        this.startPolling(entry);
        return;
      }
      this.emitChange(entry);
    }, WATCH_DEBOUNCE_MS);
    entry.debounceTimer.unref?.();
  }

  private startPolling(entry: WatchEntry): void {
    if (entry.pollTimer) return;
    entry.pollStartedAt = Date.now();
    const timer = setInterval(() => {
      if (!this.watches.has(entry.sessionId)) {
        clearInterval(timer);
        return;
      }
      const found = this.findSwarmDir(entry.cliConversationId);
      if (found) {
        clearInterval(timer);
        entry.pollTimer = undefined;
        this.startFsWatch(entry, found.swarmDir);
        this.emitChange(entry);
        return;
      }
      if (Date.now() - (entry.pollStartedAt ?? Date.now()) >= WATCH_POLL_MAX_MS) {
        clearInterval(timer);
        entry.pollTimer = undefined;
      }
    }, WATCH_POLL_INTERVAL_MS);
    timer.unref?.();
    entry.pollTimer = timer;
  }

  private emitChange(entry: WatchEntry): void {
    if (!this.watches.has(entry.sessionId)) return;
    this.armIdleTimer(entry);
    try {
      this.options.onSwarmChange?.(entry.sessionId, entry.cliConversationId);
    } catch {
      // A throwing listener must not break the watcher.
    }
  }
}

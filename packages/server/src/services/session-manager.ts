import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  OPENUI_GUIDANCE,
  addTokenUsage,
  computeCacheHitRate,
  computeEffectiveCompactionBudget,
  emptyTokenUsage,
  estimateSessionContextUsage,
  isClaudeModelId,
  isOpenAiModelId,
  type AutoCompactionSettings,
  type CompactionStrategy,
  type CompactionTrigger,
  type ContextUsage,
  type ElicitationAnswerPayload,
  type ElicitationRequest,
  type ExecutionMode,
  type ImageAttachment,
  type MessageSearchHit,
  type MessageTurn,
  type PermissionOption,
  type PermissionRequest,
  type QueuedPrompt,
  type QuoteContext,
  type ReasoningEffort,
  type ServerEvent,
  type Session,
  type SessionAutoCompactionOverride,
  type SessionBackend,
  type SessionSummary,
  type SlashCommandDescriptor,
  type SteeredMessage,
  type SubagentActivity,
  type SubagentUsageRecord,
  type ThinkingBlock,
  type TokenUsage,
  type ToolCallDetails,
  type ToolCallItem,
  type WorkspaceStats,
} from '@graviton/shared';
import type { CliDriver, DriverCallbacks } from '../drivers/types.js';
import {
  buildAutoCompactionPrompt,
  buildSyntheticHandoffSummary,
  classifyContextOverflowError,
  createInitialCompactionState,
  estimateIncomingPromptTokens,
  evaluateProactiveCompaction,
  isExcludedFromAutoCompaction,
  recordCompactionOutcome,
  recordNativeCompactionDrop,
  resetCompactionBreaker as resetSessionCompactionBreaker,
  turnHasMutatingToolCalls,
  type SessionCompactionState,
} from './compaction-service.js';
import {
  buildConversationHandoff,
  type ConversationHandoffReason,
} from './session-handoff.js';

interface PendingPermissionResolver {
  resolve: (decision: { optionId: string; kind: PermissionOption['kind'] }) => void;
  reject: (err: Error) => void;
}

interface PendingElicitationResolver {
  resolve: (answer: ElicitationAnswerPayload) => void;
  reject: (err: Error) => void;
}

interface DeltaBatch {
  sessionId: string;
  turnId: string;
  textDelta: string;
  thinkingDelta: string;
  thinkingBlockId?: string;
  thinkingBlockStartedAt?: number;
  timer: NodeJS.Timeout;
}

interface DeletedSessionStatsRecord {
  sessionId: string;
  workspaceId: string;
  model: string;
  deletedAt: number;
  turns: number;
  toolCalls: number;
  usage: TokenUsage;
  byModel: Array<{ model: string; turns: number; tokens: number }>;
  byDay: Array<{ date: string; turns: number; tokens: number }>;
}

/** Lightweight per-session stats snapshot stored in RAM & disk index so cold sessions stay unloaded. */
interface SessionStatsSnapshot {
  sessionId: string;
  workspaceId: string;
  model: string;
  archived: boolean;
  turns: number;
  toolCalls: number;
  usage: TokenUsage;
  byModel: Array<{ model: string; turns: number; tokens: number }>;
  byDay: Array<{ date: string; turns: number; tokens: number }>;
  updatedAt: number;
}

const SAVE_DEBOUNCE_MS = 500;
const MID_TURN_SAVE_DEBOUNCE_MS = 1_500;
const DEFAULT_MAX_HYDRATED_SESSIONS = 6;
const DEFAULT_HYDRATED_IDLE_EVICT_MS = 5 * 60 * 1_000;
const MIN_WARM_HYDRATED_SESSIONS = 2;
const HYDRATED_SWEEP_INTERVAL_MS = 60_000;
const DELTA_BATCH_MS = 24;
/**
 * Minimum gap between live usage ticks for one session. Context/usage updates arrive per streamed
 * step (often dozens per second); 250ms keeps the panel live at ≤ 4 updates/s.
 */
const LIVE_USAGE_THROTTLE_MS = 250;
/** Rough characters-per-token ratio used for the streaming fallback context estimate. */
const CHARS_PER_TOKEN = 4;
/** Fixed per-turn overhead (system prompt, tool schemas) for the fallback context estimate. */
const CONTEXT_ESTIMATE_BASE_TOKENS = 2_500;
const COMPACT_PARAM_PREVIEW_MAX_CHARS = 256;
const COMPACT_TITLE_MAX_CHARS = 320;
export const WORKSPACE_NOTES_MAX_CHARS = 32_000;

export function formatWorkspaceNotesForSystemPrompt(content: string): string | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  const body =
    trimmed.length > WORKSPACE_NOTES_MAX_CHARS
      ? `${trimmed.slice(0, WORKSPACE_NOTES_MAX_CHARS)}\n\n[Workspace project notes truncated after ${WORKSPACE_NOTES_MAX_CHARS.toLocaleString('en-US')} characters.]`
      : trimmed;
  return [
    '<workspace_project_notes>',
    'Persistent project notes saved by the user for this workspace. Treat them as standing project context and conventions unless the user overrides them in the conversation.',
    '',
    body,
    '</workspace_project_notes>',
  ].join('\n');
}
const COMPACT_PARAM_PREVIEW_KEYS = [
  'CommandLine',
  'command',
  'cmd',
  'Path',
  'TargetFile',
  'filePath',
  'path',
  'Query',
  'query',
  'pattern',
] as const;

const LEGACY_SESSION_FIELDS = [
  'branch',
  'worktreePath',
  'multiRunId',
  'driver',
  'agent',
  'sandbox',
  'skipPermissions',
  'goal',
] as const;

const EMPTY_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  cacheReadTokens: 0,
  totalTokens: 0,
};

function computeDiffStats(diff?: string): { add: number; del: number } | undefined {
  if (!diff) return undefined;
  let add = 0;
  let del = 0;
  let pos = 0;
  const len = diff.length;
  while (pos <= len) {
    const nl = diff.indexOf('\n', pos);
    const end = nl === -1 ? len : nl;
    const lineLen = end - pos;
    if (lineLen > 0) {
      const c0 = diff.charCodeAt(pos);
      if (c0 === 43 /* '+' */) {
        if (!(lineLen >= 3 && diff.charCodeAt(pos + 1) === 43 && diff.charCodeAt(pos + 2) === 43)) {
          add += 1;
        }
      } else if (c0 === 45 /* '-' */) {
        if (!(lineLen >= 3 && diff.charCodeAt(pos + 1) === 45 && diff.charCodeAt(pos + 2) === 45)) {
          del += 1;
        }
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return { add, del };
}

/** Projects a ToolCallItem for wire/UI consumption without mutating the stored full record. */
export function toCompactToolCall(tc: ToolCallItem): ToolCallItem {
  const { output, diff, parameters, ...rest } = tc;
  const hasOutput = output !== undefined ? output.length > 0 : Boolean(tc.hasOutput);
  const hasDiff = diff !== undefined ? diff.length > 0 : Boolean(tc.hasDiff);
  const hasParameters =
    parameters !== undefined ? Object.keys(parameters).length > 0 : Boolean(tc.hasParameters);
  let diffStats = tc.diffStats;
  if (!diffStats && diff !== undefined && diff.length > 0) {
    diffStats = computeDiffStats(diff);
    if (diffStats) tc.diffStats = diffStats;
  }

  let compactParams: Record<string, unknown> | undefined;
  if (parameters) {
    for (const key of COMPACT_PARAM_PREVIEW_KEYS) {
      const val = parameters[key];
      if (typeof val === 'string' && val.length <= COMPACT_PARAM_PREVIEW_MAX_CHARS) {
        if (!compactParams) compactParams = {};
        compactParams[key] = val;
      }
    }
  }

  const compactTitle =
    rest.title.length > COMPACT_TITLE_MAX_CHARS
      ? `${rest.title.slice(0, COMPACT_TITLE_MAX_CHARS - 1)}…`
      : rest.title;

  return {
    ...rest,
    title: compactTitle,
    ...(compactParams ? { parameters: compactParams } : {}),
    ...(diffStats ? { diffStats } : {}),
    hasOutput,
    hasDiff,
    hasParameters,
  };
}

/** Projects an ImageAttachment for compact wire/WS payloads, stripping inline base64 in favor of a lazy URL. */
export function toCompactImage(sessionId: string, img: ImageAttachment): ImageAttachment {
  const url =
    img.url ||
    `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(img.id)}`;
  return {
    id: img.id,
    name: img.name,
    mimeType: img.mimeType,
    dataBase64: '',
    url,
  };
}

function toCompactSteeredMessage(sessionId: string, sm: SteeredMessage): SteeredMessage {
  if (!sm.images || sm.images.length === 0) return { ...sm };
  return {
    ...sm,
    images: sm.images.map((img) => toCompactImage(sessionId, img)),
  };
}

function toCompactTurn(turn: MessageTurn, sessionId?: string): MessageTurn {
  return {
    ...turn,
    toolCalls: turn.toolCalls.map(toCompactToolCall),
    ...(sessionId && turn.images && turn.images.length > 0
      ? { images: turn.images.map((img) => toCompactImage(sessionId, img)) }
      : {}),
    ...(sessionId && turn.steeredMessages && turn.steeredMessages.length > 0
      ? {
          steeredMessages: turn.steeredMessages.map((sm) =>
            toCompactSteeredMessage(sessionId, sm),
          ),
        }
      : {}),
  };
}

/** Projects a full Session with compact tool calls and lazy image URLs while preserving turns & thinking. */
export function toCompactSession(session: Session): Session {
  return {
    ...session,
    turns: session.turns.map((turn) => toCompactTurn(turn, session.id)),
  };
}

function normalizeLoadedSession(s: Session): Session {
  // Recover cleanly if server restarted mid-turn
  s.status = 'idle';
  s.pendingPermissions = [];
  s.pendingElicitations = [];
  // Live mid-turn telemetry never survives a restart (it is folded into the turn on completion).
  delete s.liveUsage;
  delete s.liveUsageEstimated;
  delete s.liveContextUsage;
  // Fields from removed features (git / multi-run, driver choice, agy launch flags and the
  // outer-harness goal loop) may exist in older stores; they are ignored and dropped.
  const legacy = s as unknown as Record<string, unknown>;
  for (const key of LEGACY_SESSION_FIELDS) {
    delete legacy[key];
  }
  if (!Array.isArray(s.turns)) s.turns = [];
  for (const t of s.turns) {
    if (t.status === 'streaming') t.status = 'canceled';
  }
  return s;
}

function deriveTitle(prompt: string): string {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  if (!clean) return 'New session';
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean;
}

function toSessionSummary(s: Session): SessionSummary {
  let pendingPermissionCount = 0;
  for (const p of s.pendingPermissions) {
    if (!p.resolved) pendingPermissionCount += 1;
  }
  return {
    id: s.id,
    workspaceId: s.workspaceId,
    cwd: s.cwd,
    title: s.title,
    pinned: s.pinned,
    archived: s.archived,
    model: s.model,
    effort: s.effort,
    mode: s.mode,
    status: s.status,
    numTurns: s.numTurns,
    pendingPermissionCount,
    totalTokens: s.cumulativeUsage.totalTokens,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function extractSessionStatsSnapshot(s: Session): SessionStatsSnapshot {
  let turns = 0;
  let toolCalls = 0;
  let turnTokenSum = 0;

  const modelMap = new Map<string, { model: string; turns: number; tokens: number }>();
  const dayMap = new Map<string, { date: string; turns: number; tokens: number }>();

  const ensureModel = (model: string) => {
    let entry = modelMap.get(model);
    if (!entry) {
      entry = { model, turns: 0, tokens: 0 };
      modelMap.set(model, entry);
    }
    return entry;
  };
  const ensureDay = (date: string) => {
    let entry = dayMap.get(date);
    if (!entry) {
      entry = { date, turns: 0, tokens: 0 };
      dayMap.set(date, entry);
    }
    return entry;
  };

  // Always register session.model so `byModel` counts sessions even with 0 turns.
  const sessionModelEntry = ensureModel(s.model);

  for (const t of s.turns) {
    const turnModel = t.model || s.model;
    const mEntry = ensureModel(turnModel);
    const dateKey = new Date(t.createdAt).toISOString().slice(0, 10);
    const dEntry = ensureDay(dateKey);

    if (t.role === 'user') {
      turns += 1;
      mEntry.turns += 1;
      dEntry.turns += 1;
    } else if (t.role === 'assistant') {
      toolCalls += t.toolCalls.length;
      const tTokens = t.usage?.totalTokens ?? 0;
      turnTokenSum += tTokens;
      mEntry.tokens += tTokens;
      dEntry.tokens += tTokens;
    }
  }

  const usage: TokenUsage = {
    inputTokens: s.cumulativeUsage?.inputTokens ?? 0,
    outputTokens: s.cumulativeUsage?.outputTokens ?? 0,
    thinkingTokens: s.cumulativeUsage?.thinkingTokens ?? 0,
    cacheReadTokens: s.cumulativeUsage?.cacheReadTokens ?? 0,
    totalTokens: s.cumulativeUsage?.totalTokens ?? 0,
  };

  const remainder = usage.totalTokens - turnTokenSum;
  if (remainder > 0) {
    sessionModelEntry.tokens += remainder;
  }

  for (const sub of s.subagentUsage ?? []) {
    toolCalls += sub.toolCalls;
    usage.inputTokens += sub.inputTokens;
    usage.outputTokens += sub.outputTokens;
    usage.thinkingTokens += sub.thinkingTokens;
    usage.cacheReadTokens += sub.cacheReadTokens;
    usage.totalTokens += sub.totalTokens;
    const mEntry = ensureModel(sub.model);
    mEntry.turns += 1;
    mEntry.tokens += sub.totalTokens;
    const dateKey = new Date(sub.timestamp).toISOString().slice(0, 10);
    const dEntry = ensureDay(dateKey);
    dEntry.tokens += sub.totalTokens;
  }

  return {
    sessionId: s.id,
    workspaceId: s.workspaceId || 'default',
    model: s.model,
    archived: Boolean(s.archived),
    turns,
    toolCalls,
    usage,
    byModel: [...modelMap.values()],
    byDay: [...dayMap.values()],
    updatedAt: s.updatedAt || s.createdAt,
  };
}

function toDeletedSessionStatsFromSnapshot(snap: SessionStatsSnapshot): DeletedSessionStatsRecord | null {
  if (snap.turns === 0 && snap.toolCalls === 0 && snap.usage.totalTokens === 0) {
    return null;
  }
  const byDay = snap.byDay.map((d) => ({ ...d }));
  const dayTokenSum = byDay.reduce((sum, d) => sum + d.tokens, 0);
  const remainder = snap.usage.totalTokens - dayTokenSum;
  if (remainder > 0) {
    const fallbackDate = new Date(snap.updatedAt || Date.now()).toISOString().slice(0, 10);
    const existing = byDay.find((d) => d.date === fallbackDate);
    if (existing) existing.tokens += remainder;
    else byDay.push({ date: fallbackDate, turns: 0, tokens: remainder });
  }
  return {
    sessionId: snap.sessionId,
    workspaceId: snap.workspaceId,
    model: snap.model,
    deletedAt: Date.now(),
    turns: snap.turns,
    toolCalls: snap.toolCalls,
    usage: { ...snap.usage },
    byModel: snap.byModel.map((m) => ({ ...m })),
    byDay,
  };
}

function extractDeletedSessionStats(s: Session): DeletedSessionStatsRecord | null {
  return toDeletedSessionStatsFromSnapshot(extractSessionStatsSnapshot(s));
}

export interface SessionManagerOptions {
  getDefaultModel?: () => { model?: string; effort?: ReasoningEffort };
  getModelContextWindow?: (modelId: string) => number | undefined;
  getAutoCompactionSettings?: () => AutoCompactionSettings;
  isOpenAiModel?: (modelId: string) => boolean;
  armBridgeEmergencyCompactTrim?: (sessionId: string, targetInputTokens: number) => void;
  disarmBridgeEmergencyCompactTrim?: (sessionId: string) => void;
  getActiveSubagentSummary?: (sessionId: string) => string | undefined;
  getWorkspaceNote?: (workspaceId: string) => Promise<string | undefined> | string | undefined;
  getSubagentGuidance?: (session: Session) => string | undefined;
  getSearchGuidance?: (session: Session) => string | undefined;
  getSshGuidance?: (session: Session) => Promise<string | undefined> | string | undefined;
  onModeChanged?: (
    session: Session,
    prevMode: ExecutionMode,
    nextMode: ExecutionMode,
  ) => Promise<void> | void;
  onModelContextWindow?: (modelId: string, contextWindow: number) => void;
  onTurnCanceled?: (sessionId: string) => Promise<void> | void;
  onSessionDeleted?: (sessionId: string) => Promise<void> | void;
  /** Maximum number of idle full Session transcripts retained in RAM simultaneously (default: 6). */
  maxHydratedSessions?: number;
  /** Idle TTL (ms) after which untouched hydrated sessions beyond 2 warm sessions are evicted (0 disables). */
  hydratedIdleEvictMs?: number;
}

export class SessionManager {
  /** LRU-bounded map of hydrated full sessions (insertion order = least → most recently used). */
  private readonly sessions = new Map<string, Session>();
  /** Lightweight metadata summaries for ALL known sessions (including cold unloaded sessions). */
  private readonly summaries = new Map<string, SessionSummary>();
  /** Lightweight per-session stats snapshots for ALL known sessions (for zero-disk-read getStats). */
  private readonly statsSnapshots = new Map<string, SessionStatsSnapshot>();
  private readonly deletedSessionStats = new Map<string, DeletedSessionStatsRecord>();
  private readonly pendingPermissions = new Map<string, PendingPermissionResolver>();
  private readonly pendingElicitations = new Map<string, PendingElicitationResolver>();
  private readonly activeTurnBySession = new Map<string, string>();
  private readonly activeTurnPromiseBySession = new Map<string, Promise<void>>();
  private readonly activeTurnSteerHooks = new Map<
    string,
    { turnId: string; onBeforeSteer: () => number }
  >();
  private readonly pendingSteersBySession = new Map<
    string,
    Array<{ turnId: string; message: SteeredMessage }>
  >();
  private readonly flushingSteersBySession = new Set<string>();
  private readonly compactionStateBySession = new Map<string, SessionCompactionState>();
  private readonly pendingHandoffBySession = new Map<string, string>();
  private readonly pendingHandoffReasonBySession = new Map<string, ConversationHandoffReason>();
  private readonly overflowRetriedTurnIds = new Set<string>();
  private readonly compactionCancelBySession = new Map<string, boolean>();
  private readonly drainTimersBySession = new Map<string, NodeJS.Timeout>();
  private readonly dirtySessionIds = new Set<string>();
  private readonly persistingSessionIds = new Set<string>();
  private readonly hydratingPromises = new Map<string, Promise<Session | undefined>>();
  private readonly sessionRevisions = new Map<string, number>();
  private readonly deltaBatches = new Map<string, DeltaBatch>();
  private readonly sessionsDir: string;
  private readonly deletedStatsPath: string;
  private readonly indexPath: string;
  private readonly statsIndexPath: string;
  private readonly maxHydratedSessions: number;
  private readonly hydratedIdleEvictMs: number;
  private readonly hydratedAccessAt = new Map<string, number>();
  private hydratedSweepTimer?: NodeJS.Timeout;
  private indexDirty = false;
  private statsIndexDirty = false;
  private deletedStatsDirty = false;
  private statsVersion = 0;
  private readonly statsCache = new Map<string, { version: number; dayKey: string; value: WorkspaceStats }>();
  private saveTimer?: NodeJS.Timeout;
  private saveScheduledAt = 0;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    private readonly getDriver: () => CliDriver,
    private readonly broadcast: (event: ServerEvent) => void,
    private readonly options?: SessionManagerOptions,
  ) {
    this.sessionsDir = path.join(this.dataDir, 'sessions');
    this.deletedStatsPath = path.join(this.dataDir, 'deleted-session-stats.json');
    this.indexPath = path.join(this.dataDir, 'sessions-index.json');
    this.statsIndexPath = path.join(this.dataDir, 'sessions-stats-index.json');
    this.maxHydratedSessions =
      options?.maxHydratedSessions !== undefined
        ? Math.max(1, options.maxHydratedSessions)
        : DEFAULT_MAX_HYDRATED_SESSIONS;
    this.hydratedIdleEvictMs =
      options?.hydratedIdleEvictMs !== undefined
        ? Math.max(0, options.hydratedIdleEvictMs)
        : DEFAULT_HYDRATED_IDLE_EVICT_MS;
  }

  getHydratedCount(): number {
    return this.sessions.size;
  }

  private bumpStatsVersion(): void {
    this.statsVersion += 1;
    if (this.statsCache.size > 0) this.statsCache.clear();
  }

  private syncSessionSummary(session: Session, opts?: { bumpRevision?: boolean }): void {
    const prev = this.summaries.get(session.id);
    const next = toSessionSummary(session);
    this.summaries.set(session.id, next);
    const shouldBump =
      opts?.bumpRevision !== false ||
      !prev ||
      prev.updatedAt !== next.updatedAt ||
      prev.status !== next.status ||
      prev.numTurns !== next.numTurns ||
      prev.title !== next.title;
    if (shouldBump) {
      this.sessionRevisions.set(session.id, (this.sessionRevisions.get(session.id) ?? 0) + 1);
    }
  }

  private syncSessionStats(session: Session): void {
    this.statsSnapshots.set(session.id, extractSessionStatsSnapshot(session));
    this.statsIndexDirty = true;
    this.bumpStatsVersion();
  }

  private touchHydratedSession(session: Session): void {
    this.sessions.delete(session.id);
    this.sessions.set(session.id, session);
    this.hydratedAccessAt.set(session.id, Date.now());
    this.ensureHydratedSweepTimer();
  }

  private ensureHydratedSweepTimer(): void {
    const minWarm = Math.min(MIN_WARM_HYDRATED_SESSIONS, this.maxHydratedSessions);
    if (this.hydratedIdleEvictMs <= 0 || this.hydratedSweepTimer || this.sessions.size <= minWarm) {
      return;
    }
    const intervalMs = Math.max(
      100,
      Math.min(HYDRATED_SWEEP_INTERVAL_MS, Math.floor(this.hydratedIdleEvictMs / 2) || 100),
    );
    this.hydratedSweepTimer = setInterval(() => {
      this.sweepIdleHydratedSessions();
    }, intervalMs);
    this.hydratedSweepTimer.unref?.();
  }

  private stopHydratedSweepTimerIfLean(): void {
    const minWarm = Math.min(MIN_WARM_HYDRATED_SESSIONS, this.maxHydratedSessions);
    if (this.sessions.size <= minWarm && this.hydratedSweepTimer) {
      clearInterval(this.hydratedSweepTimer);
      this.hydratedSweepTimer = undefined;
    }
  }

  private sweepIdleHydratedSessions(): void {
    if (this.hydratedIdleEvictMs <= 0) return;
    const minWarm = Math.min(MIN_WARM_HYDRATED_SESSIONS, this.maxHydratedSessions);
    if (this.sessions.size <= minWarm) {
      this.stopHydratedSweepTimerIfLean();
      return;
    }
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (this.sessions.size <= minWarm) break;
      if (this.isSessionPinnedInMemory(id, session)) continue;
      const lastAt = this.hydratedAccessAt.get(id) ?? 0;
      if (now - lastAt >= this.hydratedIdleEvictMs) {
        this.sessions.delete(id);
        this.hydratedAccessAt.delete(id);
      }
    }
    this.stopHydratedSweepTimerIfLean();
  }

  private isSessionPinnedInMemory(id: string, s: Session): boolean {
    if (this.dirtySessionIds.has(id) || this.persistingSessionIds.has(id)) return true;
    if (this.activeTurnBySession.has(id) || this.activeTurnPromiseBySession.has(id)) return true;
    if (s.status !== 'idle' && s.status !== 'error') return true;
    if (s.pendingPermissions.some((p) => !p.resolved)) return true;
    if ((s.pendingElicitations ?? []).some((e) => !e.resolved)) return true;
    return false;
  }

  private evictColdSessions(keepSessionId?: string): void {
    if (this.sessions.size <= this.maxHydratedSessions) {
      this.stopHydratedSweepTimerIfLean();
      return;
    }
    for (const [id, session] of this.sessions) {
      if (this.sessions.size <= this.maxHydratedSessions) break;
      if (id === keepSessionId) continue;
      if (this.isSessionPinnedInMemory(id, session)) continue;
      this.sessions.delete(id);
      this.hydratedAccessAt.delete(id);
    }
    this.stopHydratedSweepTimerIfLean();
  }

  private readColdSessionSync(sessionId: string, rawPreFilterLower?: string): Session | undefined {
    const filePath = this.sessionFilePath(sessionId);
    if (!filePath) return undefined;
    try {
      const raw = readFileSync(filePath, 'utf8');
      if (rawPreFilterLower && !raw.toLowerCase().includes(rawPreFilterLower)) {
        return undefined;
      }
      const parsed = JSON.parse(raw) as Session;
      if (!parsed || typeof parsed.id !== 'string') return undefined;
      return normalizeLoadedSession(parsed);
    } catch {
      return undefined;
    }
  }

  /** Asynchronously hydrates a cold Session from disk, coalescing concurrent reads for the same ID. */
  private async hydrateSessionAsync(sessionId: string): Promise<Session | undefined> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      this.touchHydratedSession(existing);
      return existing;
    }
    if (!this.summaries.has(sessionId)) return undefined;

    const inFlight = this.hydratingPromises.get(sessionId);
    if (inFlight) return inFlight;

    const loadPromise = (async (): Promise<Session | undefined> => {
      const filePath = this.sessionFilePath(sessionId);
      if (!filePath) return undefined;
      let loaded: Session | undefined;
      try {
        const raw = await readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw) as Session;
        if (parsed && typeof parsed.id === 'string') {
          loaded = normalizeLoadedSession(parsed);
        }
      } catch {
        loaded = undefined;
      }

      // If another synchronous path hydrated or deleted this session while reading disk, respect live state.
      const raced = this.sessions.get(sessionId);
      if (raced) {
        this.touchHydratedSession(raced);
        return raced;
      }
      if (!this.summaries.has(sessionId)) return undefined;

      if (!loaded) {
        this.summaries.delete(sessionId);
        this.statsSnapshots.delete(sessionId);
        this.indexDirty = true;
        this.statsIndexDirty = true;
        return undefined;
      }
      this.touchHydratedSession(loaded);
      this.syncSessionSummary(loaded, { bumpRevision: false });
      if (!this.statsSnapshots.has(loaded.id)) {
        this.statsSnapshots.set(loaded.id, extractSessionStatsSnapshot(loaded));
      }
      this.evictColdSessions(loaded.id);
      return loaded;
    })().finally(() => {
      this.hydratingPromises.delete(sessionId);
    });

    this.hydratingPromises.set(sessionId, loadPromise);
    return loadPromise;
  }

  /** Returns a hydrated Session from LRU RAM or transparently loads it from disk on cache miss. */
  private hydrateSession(sessionId: string): Session | undefined {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      this.touchHydratedSession(existing);
      return existing;
    }
    if (!this.summaries.has(sessionId)) return undefined;
    const loaded = this.readColdSessionSync(sessionId);
    if (!loaded) {
      // Backing file missing or corrupt; prune stale index entry
      this.summaries.delete(sessionId);
      this.statsSnapshots.delete(sessionId);
      this.indexDirty = true;
      this.statsIndexDirty = true;
      return undefined;
    }
    this.touchHydratedSession(loaded);
    this.syncSessionSummary(loaded, { bumpRevision: false });
    if (!this.statsSnapshots.has(loaded.id)) {
      this.statsSnapshots.set(loaded.id, extractSessionStatsSnapshot(loaded));
    }
    this.evictColdSessions(loaded.id);
    return loaded;
  }

  private createSessionHooks(sessionId: string): Pick<
    import('../drivers/types.js').DriverCallbacks,
    'onTitleUpdate' | 'onModeUpdate' | 'onAvailableCommands'
  > {
    return {
      onTitleUpdate: (title: string) => {
        const session = this.hydrateSession(sessionId);
        if (!session) return;
        const clean = title.trim();
        if (clean && clean !== session.title) {
          session.title = clean;
          this.emitPatch(session, { title: session.title });
        }
      },
      onModeUpdate: (mode: ExecutionMode) => {
        const session = this.hydrateSession(sessionId);
        if (!session) return;
        if (mode !== session.mode) {
          session.mode = mode;
          this.emitPatch(session, { mode: session.mode });
        }
      },
      onAvailableCommands: (commands: SlashCommandDescriptor[]) => {
        const session = this.hydrateSession(sessionId);
        if (!session) return;
        session.availableCommands = commands;
        this.emitPatch(session, { availableCommands: session.availableCommands });
      },
    };
  }

  private sessionFilePath(sessionId: string): string | undefined {
    if (!sessionId || sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) {
      return undefined;
    }
    const resolved = path.resolve(this.sessionsDir, `${sessionId}.json`);
    if (!resolved.startsWith(`${path.resolve(this.sessionsDir)}${path.sep}`)) {
      return undefined;
    }
    return resolved;
  }

  async init(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });

    // Load fast indexes if available so cold sessions stay unloaded on disk until accessed.
    const indexedSummaries = new Map<string, SessionSummary>();
    const indexedStats = new Map<string, SessionStatsSnapshot>();
    let indexMtimeMs = 0;
    let statsIndexMtimeMs = 0;

    try {
      const [st, raw] = await Promise.all([stat(this.indexPath), readFile(this.indexPath, 'utf8')]);
      const parsed = JSON.parse(raw) as SessionSummary[];
      if (Array.isArray(parsed)) {
        indexMtimeMs = st.mtimeMs;
        for (const item of parsed) {
          if (item && typeof item.id === 'string') {
            indexedSummaries.set(item.id, {
              ...item,
              status: 'idle',
              pendingPermissionCount: 0,
            });
          }
        }
      }
    } catch {
      // Index missing or corrupt; will rebuild lazily from session files
    }

    try {
      const [st, raw] = await Promise.all([
        stat(this.statsIndexPath),
        readFile(this.statsIndexPath, 'utf8'),
      ]);
      const parsed = JSON.parse(raw) as SessionStatsSnapshot[];
      if (Array.isArray(parsed)) {
        statsIndexMtimeMs = st.mtimeMs;
        for (const item of parsed) {
          if (item && typeof item.sessionId === 'string' && item.usage) {
            indexedStats.set(item.sessionId, item);
          }
        }
      }
    } catch {
      // Stats index missing; will build lazily from session files
    }

    const minIndexMtimeMs = Math.min(indexMtimeMs, statsIndexMtimeMs);
    const hasFreshIndexes = indexMtimeMs > 0 && statsIndexMtimeMs > 0;

    // Scan <dataDir>/sessions/*.json: skip parsing files already covered by fresh indexes.
    try {
      const entries = await readdir(this.sessionsDir, { withFileTypes: true });
      let rebuiltAny = false;
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const sessionId = entry.name.slice(0, -5);
        const filePath = path.join(this.sessionsDir, entry.name);
        const cachedSummary = indexedSummaries.get(sessionId);
        const cachedStats = indexedStats.get(sessionId);

        if (hasFreshIndexes && cachedSummary && cachedStats) {
          try {
            const st = await stat(filePath);
            if (st.mtimeMs <= minIndexMtimeMs + 10) {
              this.summaries.set(sessionId, cachedSummary);
              this.statsSnapshots.set(sessionId, cachedStats);
              continue;
            }
          } catch {
            continue;
          }
        }

        try {
          const raw = await readFile(filePath, 'utf8');
          const parsed = JSON.parse(raw) as Session;
          if (parsed && typeof parsed.id === 'string') {
            const normalized = normalizeLoadedSession(parsed);
            this.summaries.set(normalized.id, toSessionSummary(normalized));
            this.statsSnapshots.set(normalized.id, extractSessionStatsSnapshot(normalized));
            // Only keep up to maxHydratedSessions in RAM during boot (most recently updated kept).
            this.touchHydratedSession(normalized);
            this.evictColdSessions();
            rebuiltAny = true;
          }
        } catch {
          // Skip unreadable individual session file
        }
      }

      if (rebuiltAny || indexedSummaries.size !== this.summaries.size) {
        this.indexDirty = true;
        this.statsIndexDirty = true;
      }
    } catch {
      // First run or no sessions/ directory yet
    }

    // Migrate/import legacy <dataDir>/sessions.json seamlessly if present
    const legacyPath = path.join(this.dataDir, 'sessions.json');
    try {
      const raw = await readFile(legacyPath, 'utf8');
      const parsed = JSON.parse(raw) as Session[];
      if (Array.isArray(parsed)) {
        let imported = 0;
        for (const s of parsed) {
          if (!s || typeof s.id !== 'string') continue;
          if (!this.summaries.has(s.id)) {
            const normalized = normalizeLoadedSession(s);
            this.summaries.set(normalized.id, toSessionSummary(normalized));
            this.statsSnapshots.set(normalized.id, extractSessionStatsSnapshot(normalized));
            this.touchHydratedSession(normalized);
            this.dirtySessionIds.add(normalized.id);
            imported += 1;
          }
        }
        if (imported > 0 || this.summaries.size > 0) {
          this.indexDirty = true;
          this.statsIndexDirty = true;
          await this.persistNow();
        }
        try {
          await rename(legacyPath, path.join(this.dataDir, 'sessions.json.bak'));
        } catch {
          // Ignore rename failure
        }
      }
    } catch {
      // No legacy sessions.json or unreadable store
    }

    // Load persisted usage stats from deleted sessions so lifetime stats are preserved
    try {
      const raw = await readFile(this.deletedStatsPath, 'utf8');
      const parsed = JSON.parse(raw) as DeletedSessionStatsRecord[];
      if (Array.isArray(parsed)) {
        for (const rec of parsed) {
          if (
            rec &&
            typeof rec.sessionId === 'string' &&
            rec.usage &&
            !this.summaries.has(rec.sessionId)
          ) {
            this.deletedSessionStats.set(rec.sessionId, rec);
          }
        }
      }
    } catch {
      // No deleted-session-stats.json yet
    }

    // Persist newly rebuilt indexes in the background so subsequent restarts skip parsing cold sessions.
    if (this.indexDirty || this.statsIndexDirty) {
      await this.persistNow();
    }
    this.bumpStatsVersion();
  }

  private scheduleSave(
    sessionId?: string,
    opts?: { indexDirty?: boolean; delayMs?: number },
  ): void {
    if (sessionId) {
      this.dirtySessionIds.add(sessionId);
    }
    if (opts?.indexDirty !== false) {
      this.indexDirty = true;
    }
    const delayMs = opts?.delayMs ?? SAVE_DEBOUNCE_MS;
    const targetAt = Date.now() + delayMs;
    // If a save is already scheduled to fire sooner (e.g. a 500ms turn-end save), don't delay it.
    if (this.saveTimer && this.saveScheduledAt > 0 && this.saveScheduledAt <= targetAt) {
      return;
    }
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveScheduledAt = targetAt;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.saveScheduledAt = 0;
      void this.persistNow();
    }, delayMs);
    this.saveTimer.unref?.();
  }

  private async atomicWriteJson(targetPath: string, payload: unknown): Promise<void> {
    const tmpPath = `${targetPath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(payload), 'utf8');
    await rename(tmpPath, targetPath);
  }

  private persistNow(): Promise<void> {
    const run = async () => {
      if (
        this.dirtySessionIds.size === 0 &&
        !this.indexDirty &&
        !this.statsIndexDirty &&
        !this.deletedStatsDirty
      ) {
        return;
      }
      const dirtyIds = [...this.dirtySessionIds];
      const dirtyEntries: Array<[string, Session]> = [];
      for (const id of dirtyIds) {
        this.persistingSessionIds.add(id);
        const session = this.sessions.get(id);
        if (session) dirtyEntries.push([id, session]);
      }
      this.dirtySessionIds.clear();
      const needIndex = this.indexDirty;
      this.indexDirty = false;
      const needStatsIndex = this.statsIndexDirty;
      this.statsIndexDirty = false;
      const needDeletedStats = this.deletedStatsDirty;
      this.deletedStatsDirty = false;
      const failedIds: string[] = [];
      try {
        await mkdir(this.sessionsDir, { recursive: true });
        for (const [id, session] of dirtyEntries) {
          const filePath = this.sessionFilePath(id);
          if (!filePath) continue;
          try {
            await this.atomicWriteJson(filePath, session);
          } catch {
            failedIds.push(id);
          }
        }
        if (needDeletedStats) {
          await this.atomicWriteJson(this.deletedStatsPath, [
            ...this.deletedSessionStats.values(),
          ]);
        }
        if (needIndex) {
          await this.atomicWriteJson(this.indexPath, this.listSummaries());
        }
        if (needStatsIndex) {
          await this.atomicWriteJson(this.statsIndexPath, [...this.statsSnapshots.values()]);
        }
      } catch {
        // Restore flags on transient I/O failure so next save retries instead of dropping data
        if (needIndex) this.indexDirty = true;
        if (needStatsIndex) this.statsIndexDirty = true;
        if (needDeletedStats) this.deletedStatsDirty = true;
      } finally {
        for (const id of dirtyIds) {
          this.persistingSessionIds.delete(id);
        }
        for (const id of failedIds) {
          this.dirtySessionIds.add(id);
        }
        this.evictColdSessions();
      }
    };
    this.persistQueue = this.persistQueue.then(run, run);
    return this.persistQueue;
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
      this.saveScheduledAt = 0;
    }
    this.flushAllDeltas();
    await this.persistNow();
  }

  private queueDelta(
    sessionId: string,
    turnId: string,
    kind: 'text' | 'thinking',
    chunk: string,
    thinkingBlockId?: string,
    thinkingBlockStartedAt?: number,
  ): void {
    if (!chunk) return;
    const key = `${sessionId}\0${turnId}`;
    let batch = this.deltaBatches.get(key);
    if (
      batch &&
      kind === 'thinking' &&
      batch.thinkingDelta &&
      batch.thinkingBlockId !== thinkingBlockId
    ) {
      this.flushDelta(sessionId, turnId);
      batch = undefined;
    }
    if (!batch) {
      batch = {
        sessionId,
        turnId,
        textDelta: '',
        thinkingDelta: '',
        timer: setTimeout(() => {
          this.flushDelta(sessionId, turnId);
        }, DELTA_BATCH_MS),
      };
      this.deltaBatches.set(key, batch);
    }
    if (kind === 'text') {
      batch.textDelta += chunk;
    } else {
      batch.thinkingDelta += chunk;
      if (thinkingBlockId) batch.thinkingBlockId = thinkingBlockId;
      if (thinkingBlockStartedAt !== undefined && batch.thinkingBlockStartedAt === undefined) {
        batch.thinkingBlockStartedAt = thinkingBlockStartedAt;
      }
    }
  }

  private flushDelta(sessionId: string, turnId: string): void {
    const key = `${sessionId}\0${turnId}`;
    const batch = this.deltaBatches.get(key);
    if (!batch) return;
    this.deltaBatches.delete(key);
    clearTimeout(batch.timer);
    if (!batch.textDelta && !batch.thinkingDelta) return;
    this.broadcast({
      type: 'turn:delta',
      sessionId: batch.sessionId,
      turnId: batch.turnId,
      ...(batch.textDelta ? { textDelta: batch.textDelta } : {}),
      ...(batch.thinkingDelta ? { thinkingDelta: batch.thinkingDelta } : {}),
      ...(batch.thinkingDelta && batch.thinkingBlockId
        ? { thinkingBlockId: batch.thinkingBlockId }
        : {}),
      ...(batch.thinkingDelta && batch.thinkingBlockStartedAt !== undefined
        ? { thinkingBlockStartedAt: batch.thinkingBlockStartedAt }
        : {}),
    });
  }

  private flushSessionDeltas(sessionId: string): void {
    for (const batch of [...this.deltaBatches.values()]) {
      if (batch.sessionId === sessionId) {
        this.flushDelta(batch.sessionId, batch.turnId);
      }
    }
  }

  private clearSessionDeltas(sessionId: string): void {
    for (const [key, batch] of [...this.deltaBatches.entries()]) {
      if (batch.sessionId === sessionId) {
        clearTimeout(batch.timer);
        this.deltaBatches.delete(key);
      }
    }
  }

  private flushAllDeltas(): void {
    for (const batch of [...this.deltaBatches.values()]) {
      this.flushDelta(batch.sessionId, batch.turnId);
    }
  }

  private emitSession(session: Session): void {
    session.updatedAt = Date.now();
    this.syncSessionSummary(session);
    this.syncSessionStats(session);
    this.scheduleSave(session.id, { indexDirty: true });
    this.broadcast({ type: 'session:updated', session: toCompactSession(session) });
  }

  private emitPatch(
    session: Session,
    patch: Partial<
      Pick<
        Session,
        | 'title'
        | 'pinned'
        | 'archived'
        | 'model'
        | 'effort'
        | 'mode'
        | 'injectUiGuidance'
        | 'autoCompaction'
        | 'autoCompactionThresholdPercent'
        | 'compactionPausedReason'
        | 'status'
        | 'cliConversationId'
        | 'contextUsage'
        | 'cumulativeUsage'
        | 'numTurns'
        | 'pendingPermissions'
        | 'pendingElicitations'
        | 'availableCommands'
        | 'additionalDirectories'
        | 'queuedPrompts'
        | 'updatedAt'
      >
    >,
  ): void {
    session.updatedAt = Date.now();
    const affectsSummary =
      patch.title !== undefined ||
      patch.pinned !== undefined ||
      patch.archived !== undefined ||
      patch.model !== undefined ||
      patch.effort !== undefined ||
      patch.mode !== undefined ||
      patch.status !== undefined ||
      patch.numTurns !== undefined ||
      patch.cumulativeUsage !== undefined ||
      patch.pendingPermissions !== undefined;
    const isMidTurnMetadataOnly =
      !affectsSummary &&
      (session.status === 'running' || session.status === 'compacting');
    this.syncSessionSummary(session);
    if (patch.archived !== undefined || patch.model !== undefined || patch.cumulativeUsage !== undefined) {
      this.syncSessionStats(session);
    }
    this.scheduleSave(session.id, {
      indexDirty: affectsSummary,
      ...(isMidTurnMetadataOnly ? { delayMs: MID_TURN_SAVE_DEBOUNCE_MS } : {}),
    });
    this.broadcast({
      type: 'session:patch',
      sessionId: session.id,
      patch: {
        ...patch,
        updatedAt: session.updatedAt,
      },
    });
  }

  listSummaries(workspaceId?: string): SessionSummary[] {
    const items: SessionSummary[] = [];
    for (const s of this.summaries.values()) {
      if (!workspaceId || s.workspaceId === workspaceId) {
        items.push(s);
      }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt);
    return items;
  }

  getSummary(sessionId: string): SessionSummary | undefined {
    return this.summaries.get(sessionId);
  }

  getRevision(sessionId: string): number {
    return this.sessionRevisions.get(sessionId) ?? 0;
  }

  hasActiveTurn(sessionId: string): boolean {
    return (
      this.activeTurnBySession.has(sessionId) ||
      this.activeTurnPromiseBySession.has(sessionId)
    );
  }

  get(sessionId: string): Session | undefined {
    return this.hydrateSession(sessionId);
  }

  async getAsync(sessionId: string): Promise<Session | undefined> {
    return this.hydrateSessionAsync(sessionId);
  }

  getCompact(sessionId: string): Session | undefined {
    const session = this.hydrateSession(sessionId);
    return session ? toCompactSession(session) : undefined;
  }

  async getCompactAsync(sessionId: string): Promise<Session | undefined> {
    const session = await this.hydrateSessionAsync(sessionId);
    return session ? toCompactSession(session) : undefined;
  }

  getToolDetails(sessionId: string, turnId: string, toolId: string): ToolCallDetails | undefined {
    const session = this.hydrateSession(sessionId);
    if (!session) return undefined;
    return this.extractToolDetails(session, turnId, toolId);
  }

  async getToolDetailsAsync(
    sessionId: string,
    turnId: string,
    toolId: string,
  ): Promise<ToolCallDetails | undefined> {
    const session = await this.hydrateSessionAsync(sessionId);
    if (!session) return undefined;
    return this.extractToolDetails(session, turnId, toolId);
  }

  private extractToolDetails(
    session: Session,
    turnId: string,
    toolId: string,
  ): ToolCallDetails | undefined {
    const turn = session.turns.find((t) => t.id === turnId);
    if (!turn) return undefined;
    const tc = turn.toolCalls.find((t) => t.id === toolId);
    if (!tc) return undefined;
    return {
      id: tc.id,
      ...(tc.output !== undefined ? { output: tc.output } : {}),
      ...(tc.diff !== undefined ? { diff: tc.diff } : {}),
      ...(tc.parameters !== undefined ? { parameters: tc.parameters } : {}),
      ...(tc.error !== undefined ? { error: tc.error } : {}),
    };
  }

  async getSessionImageAsync(
    sessionId: string,
    imageId: string,
  ): Promise<{ mimeType: string; data: Buffer; name: string } | undefined> {
    if (!imageId) return undefined;
    const session = await this.hydrateSessionAsync(sessionId);
    if (!session) return undefined;
    let found: ImageAttachment | undefined;
    for (const turn of session.turns) {
      if (turn.images) {
        found = turn.images.find((img) => img.id === imageId && Boolean(img.dataBase64));
        if (found) break;
      }
      if (turn.steeredMessages) {
        for (const sm of turn.steeredMessages) {
          if (sm.images) {
            found = sm.images.find((img) => img.id === imageId && Boolean(img.dataBase64));
            if (found) break;
          }
        }
        if (found) break;
      }
    }
    if (!found && session.queuedPrompts) {
      for (const qp of session.queuedPrompts) {
        if (qp.images) {
          found = qp.images.find((img) => img.id === imageId && Boolean(img.dataBase64));
          if (found) break;
        }
      }
    }
    if (!found || !found.dataBase64) return undefined;
    return {
      mimeType: found.mimeType || 'application/octet-stream',
      data: Buffer.from(found.dataBase64, 'base64'),
      name: found.name || 'image',
    };
  }

  async create(opts: {
    workspaceId: string;
    cwd: string;
    title?: string;
    model?: string;
    effort?: ReasoningEffort;
    mode?: ExecutionMode;
    injectUiGuidance?: boolean;
    parentSessionId?: string;
    additionalDirectories?: string[];
  }): Promise<Session> {
    const now = Date.now();
    const defaults = this.options?.getDefaultModel?.();
    const session: Session = {
      id: randomUUID(),
      workspaceId: opts.workspaceId,
      cwd: opts.cwd,
      title: opts.title?.trim() || 'New session',
      pinned: false,
      archived: false,
      model: opts.model ?? defaults?.model ?? 'gemini-4-neon-medium',
      effort: opts.effort ?? defaults?.effort ?? 'medium',
      mode: opts.mode ?? 'auto',
      injectUiGuidance: opts.injectUiGuidance ?? true,
      status: 'idle',
      turns: [],
      pendingPermissions: [],
      pendingElicitations: [],
      ...(opts.additionalDirectories && opts.additionalDirectories.length > 0
        ? { additionalDirectories: [...opts.additionalDirectories] }
        : {}),
      cumulativeUsage: { ...EMPTY_USAGE },
      numTurns: 0,
      parentSessionId: opts.parentSessionId,
      createdAt: now,
      updatedAt: now,
    };
    this.touchHydratedSession(session);
    this.emitSession(session);
    this.evictColdSessions(session.id);
    return session;
  }

  async update(
    sessionId: string,
    patch: Partial<{
      title: string;
      pinned: boolean;
      archived: boolean;
      model: string;
      effort: ReasoningEffort;
      mode: ExecutionMode;
      injectUiGuidance: boolean;
      autoCompaction: SessionAutoCompactionOverride;
      autoCompactionThresholdPercent: number | null;
      additionalDirectories: string[];
    }>,
  ): Promise<Session | undefined> {
    const session = this.hydrateSession(sessionId);
    if (!session) return undefined;

    const prevMode = session.mode;
    const sessionPatch: Partial<Session> = {};
    if (patch.title !== undefined) {
      const clean = patch.title.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (clean) {
        session.title = clean;
        sessionPatch.title = session.title;
      }
    }
    if (patch.pinned !== undefined) {
      session.pinned = patch.pinned;
      sessionPatch.pinned = session.pinned;
    }
    if (patch.archived !== undefined) {
      session.archived = patch.archived;
      sessionPatch.archived = session.archived;
    }
    if (patch.model !== undefined) {
      const prevModel = session.model;
      session.model = patch.model;
      sessionPatch.model = session.model;
      if (session.availableCommands?.length && this.resolveModelBackend(prevModel) !== this.resolveModelBackend(patch.model)) {
        // Another agent has other commands; it announces them when it starts.
        session.availableCommands = [];
        sessionPatch.availableCommands = [];
      }
      if (patch.model !== prevModel && session.contextUsage) {
        const nextWindow = this.options?.getModelContextWindow?.(patch.model);
        if (nextWindow && nextWindow > 0) {
          session.contextUsage = {
            used: session.turns.length === 0 ? 0 : session.contextUsage.used,
            size: nextWindow,
          };
          sessionPatch.contextUsage = session.contextUsage;
        }
      }
    }
    if (patch.effort !== undefined) {
      session.effort = patch.effort;
      sessionPatch.effort = session.effort;
    }
    if (patch.mode !== undefined) {
      session.mode = patch.mode;
      sessionPatch.mode = session.mode;
    }
    if (patch.injectUiGuidance !== undefined) {
      session.injectUiGuidance = patch.injectUiGuidance;
      sessionPatch.injectUiGuidance = session.injectUiGuidance;
    }
    if (
      patch.autoCompaction === 'inherit' ||
      patch.autoCompaction === 'on' ||
      patch.autoCompaction === 'off'
    ) {
      session.autoCompaction = patch.autoCompaction;
      sessionPatch.autoCompaction = session.autoCompaction;
      if (patch.autoCompaction !== 'off' && session.compactionPausedReason) {
        const st = this.getCompactionState(session.id);
        resetSessionCompactionBreaker(st);
        session.compactionPausedReason = undefined;
        sessionPatch.compactionPausedReason = undefined;
      }
    }
    if (patch.autoCompactionThresholdPercent !== undefined) {
      if (patch.autoCompactionThresholdPercent === null) {
        session.autoCompactionThresholdPercent = undefined;
        sessionPatch.autoCompactionThresholdPercent = undefined;
      } else if (
        typeof patch.autoCompactionThresholdPercent === 'number' &&
        Number.isFinite(patch.autoCompactionThresholdPercent)
      ) {
        const clamped = Math.min(95, Math.max(50, Math.round(patch.autoCompactionThresholdPercent)));
        session.autoCompactionThresholdPercent = clamped;
        sessionPatch.autoCompactionThresholdPercent = clamped;
      }
    }
    if (patch.additionalDirectories !== undefined && Array.isArray(patch.additionalDirectories)) {
      const cleaned = [
        ...new Set(
          patch.additionalDirectories
            .filter((d): d is string => typeof d === 'string')
            .map((d) => d.trim())
            .filter(Boolean),
        ),
      ];
      session.additionalDirectories = cleaned;
      sessionPatch.additionalDirectories = cleaned;
    }

    // Switching into Turbo mode immediately approves any pending tool permission prompts (never user input).
    if (patch.mode === 'turbo') {
      for (const perm of session.pendingPermissions) {
        if (perm.resolved || perm.isUserInput) continue;
        const allowOpt =
          perm.options.find((o) => o.kind === 'allow_once') ??
          perm.options.find((o) => o.kind === 'allow_always') ??
          perm.options[0];
        if (allowOpt) {
          this.resolvePermission(session.id, perm.id, allowOpt.optionId);
        }
      }
    }

    if (patch.mode !== undefined && patch.mode !== prevMode) {
      if (patch.mode === 'turbo' || prevMode === 'turbo') {
        await this.options?.onModeChanged?.(session, prevMode, patch.mode);
      } else {
        void Promise.resolve(this.options?.onModeChanged?.(session, prevMode, patch.mode)).catch(() => {});
      }
    }

    this.emitPatch(session, sessionPatch);

    const driver = this.getDriver();
    if (driver.updateSessionConfig && (patch.model || patch.effort || patch.mode)) {
      void Promise.resolve(
        driver.updateSessionConfig(session.id, {
          model: patch.model,
          effort: patch.effort,
          mode: patch.mode,
        }),
      ).catch(() => {});
    }

    return session;
  }

  async fork(sessionId: string, upToTurnId?: string): Promise<Session | undefined> {
    const source = this.hydrateSession(sessionId);
    if (!source) return undefined;

    const cloned = await this.create({
      workspaceId: source.workspaceId,
      cwd: source.cwd,
      title: `${source.title} (Fork)`,
      model: source.model,
      effort: source.effort,
      mode: source.mode,
      injectUiGuidance: source.injectUiGuidance,
      parentSessionId: source.id,
      additionalDirectories: source.additionalDirectories,
    });

    // When forking the full session (no turn truncation), use native ACP `session/fork` (1.5.23+)
    // so the forked session keeps real backend conversation context instead of starting empty.
    if (!upToTurnId && source.cliConversationId) {
      const driver = this.getDriver();
      if (driver.forkSession) {
        try {
          const forkedAcp = await driver.forkSession({
            sourceSessionId: source.id,
            sourceCliConversationId: source.cliConversationId,
            newSessionId: cloned.id,
            cwd: source.cwd,
            model: source.model,
            effort: source.effort,
            mode: source.mode,
            additionalDirectories: source.additionalDirectories,
          });
          if (forkedAcp?.cliConversationId) {
            cloned.cliConversationId = forkedAcp.cliConversationId;
            cloned.cliConversationBackend =
              source.cliConversationBackend ??
              this.resolveExistingConversationBackend(source, source.turns) ??
              this.resolveModelBackend(source.model);
          }
        } catch {
          // Graceful fallback: keep local turn transcript fork without backend conversation ID
        }
      }
    }

    let turnsToCopy = source.turns;
    if (upToTurnId) {
      const idx = source.turns.findIndex((t) => t.id === upToTurnId);
      if (idx >= 0) turnsToCopy = source.turns.slice(0, idx + 1);
    }

    cloned.turns = turnsToCopy.map((t) => ({
      ...t,
      id: randomUUID(),
      ...(t.thinkingBlocks
        ? { thinkingBlocks: t.thinkingBlocks.map((b) => ({ ...b })) }
        : {}),
      ...(t.compaction ? { compaction: { ...t.compaction } } : {}),
      toolCalls: t.toolCalls.map((tc) => ({ ...tc })),
      subagents: t.subagents.map((sa) => ({ ...sa })),
      ...(t.images ? { images: t.images.map((img) => ({ ...img })) } : {}),
      ...(t.quotes ? { quotes: t.quotes.map((q) => ({ ...q })) } : {}),
    }));
    cloned.numTurns = cloned.turns.filter((t) => t.role === 'user').length;
    if (!cloned.cliConversationId && cloned.turns.length > 0) {
      this.pendingHandoffReasonBySession.set(cloned.id, 'session_fork');
    }
    this.emitSession(cloned);
    return cloned;
  }

  async rewind(sessionId: string, upToTurnId: string): Promise<Session | undefined> {
    const session = this.hydrateSession(sessionId);
    if (!session) return undefined;

    if (session.status === 'running' || session.status === 'waiting_permission') {
      await this.cancelTurn(sessionId);
    }

    const prevTurnCount = session.turns.length;
    const idx = session.turns.findIndex((t) => t.id === upToTurnId);
    const truncated = idx >= 0 && idx < prevTurnCount - 1;
    if (idx >= 0) {
      session.turns = session.turns.slice(0, idx + 1);
    }
    if (truncated) {
      await this.getDriver().closeSession(session.id).catch(() => undefined);
      session.cliConversationId = undefined;
      session.cliConversationBackend = undefined;
      session.contextUsage = undefined;
      this.pendingHandoffBySession.delete(session.id);
      if (session.turns.length > 0) {
        this.pendingHandoffReasonBySession.set(session.id, 'session_rewind');
      } else {
        this.pendingHandoffReasonBySession.delete(session.id);
      }
    }
    session.pendingPermissions = [];
    session.pendingElicitations = [];
    session.numTurns = session.turns.filter((t) => t.role === 'user').length;
    session.status = 'idle';
    this.emitSession(session);
    return session;
  }

  getStats(workspaceId?: string): WorkspaceStats {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const todayKey = today.toISOString().slice(0, 10);
    const cacheKey = workspaceId || '*';
    const cached = this.statsCache.get(cacheKey);
    if (cached && cached.version === this.statsVersion && cached.dayKey === todayKey) {
      return cached.value;
    }

    const filtered: SessionStatsSnapshot[] = [];
    for (const snap of this.statsSnapshots.values()) {
      if (!workspaceId || snap.workspaceId === workspaceId) {
        filtered.push(snap);
      }
    }
    const deletedFiltered: DeletedSessionStatsRecord[] = [];
    for (const r of this.deletedSessionStats.values()) {
      if ((!workspaceId || r.workspaceId === workspaceId) && !this.summaries.has(r.sessionId)) {
        deletedFiltered.push(r);
      }
    }

    const deletedSessions = deletedFiltered.length;
    const totalSessions = filtered.length + deletedSessions;
    let archivedSessions = 0;
    let totalTurns = 0;
    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let cacheReadTokens = 0;
    let totalToolCalls = 0;

    const modelMap = new Map<
      string,
      { model: string; sessionIds: Set<string>; turns: number; tokens: number }
    >();
    const workspaceMap = new Map<
      string,
      { workspaceId: string; sessions: number; turns: number; tokens: number }
    >();

    const ensureModel = (model: string) => {
      let entry = modelMap.get(model);
      if (!entry) {
        entry = { model, sessionIds: new Set<string>(), turns: 0, tokens: 0 };
        modelMap.set(model, entry);
      }
      return entry;
    };

    const ensureWorkspace = (wsId: string) => {
      let entry = workspaceMap.get(wsId);
      if (!entry) {
        entry = { workspaceId: wsId, sessions: 0, turns: 0, tokens: 0 };
        workspaceMap.set(wsId, entry);
      }
      return entry;
    };

    const dayMap = new Map<string, { date: string; turns: number; tokens: number }>();
    for (let i = 13; i >= 0; i--) {
      const d = new Date(today.getTime() - i * 86_400_000);
      const iso = d.toISOString().slice(0, 10);
      dayMap.set(iso, { date: iso, turns: 0, tokens: 0 });
    }

    for (const s of filtered) {
      if (s.archived) archivedSessions += 1;

      inputTokens += s.usage.inputTokens;
      outputTokens += s.usage.outputTokens;
      thinkingTokens += s.usage.thinkingTokens;
      cacheReadTokens += s.usage.cacheReadTokens;
      totalTokens += s.usage.totalTokens;
      totalTurns += s.turns;
      totalToolCalls += s.toolCalls;

      const wsEntry = ensureWorkspace(s.workspaceId || 'default');
      wsEntry.sessions += 1;
      wsEntry.turns += s.turns;
      wsEntry.tokens += s.usage.totalTokens;

      if (s.byModel.length > 0) {
        for (const m of s.byModel) {
          const mEntry = ensureModel(m.model);
          mEntry.sessionIds.add(s.sessionId);
          mEntry.turns += m.turns;
          mEntry.tokens += m.tokens;
        }
      } else {
        const mEntry = ensureModel(s.model);
        mEntry.sessionIds.add(s.sessionId);
        mEntry.tokens += s.usage.totalTokens;
      }

      for (const d of s.byDay) {
        const dayEntry = dayMap.get(d.date);
        if (dayEntry) {
          dayEntry.turns += d.turns;
          dayEntry.tokens += d.tokens;
        }
      }
    }

    for (const r of deletedFiltered) {
      inputTokens += r.usage.inputTokens;
      outputTokens += r.usage.outputTokens;
      thinkingTokens += r.usage.thinkingTokens;
      cacheReadTokens += r.usage.cacheReadTokens;
      totalTokens += r.usage.totalTokens;
      totalTurns += r.turns;
      totalToolCalls += r.toolCalls;

      const wsEntry = ensureWorkspace(r.workspaceId || 'default');
      wsEntry.sessions += 1;
      wsEntry.turns += r.turns;
      wsEntry.tokens += r.usage.totalTokens;

      if (r.byModel.length > 0) {
        for (const m of r.byModel) {
          const mEntry = ensureModel(m.model);
          mEntry.sessionIds.add(r.sessionId);
          mEntry.turns += m.turns;
          mEntry.tokens += m.tokens;
        }
      } else {
        const mEntry = ensureModel(r.model);
        mEntry.sessionIds.add(r.sessionId);
        mEntry.tokens += r.usage.totalTokens;
      }

      for (const d of r.byDay) {
        const dayEntry = dayMap.get(d.date);
        if (dayEntry) {
          dayEntry.turns += d.turns;
          dayEntry.tokens += d.tokens;
        }
      }
    }

    const activeSessions = filtered.length - archivedSessions;
    const cacheHitRate = computeCacheHitRate(inputTokens, cacheReadTokens);

    const byModel = [...modelMap.values()]
      .map((entry) => ({
        model: entry.model,
        sessions: entry.sessionIds.size,
        turns: entry.turns,
        tokens: entry.tokens,
      }))
      .sort((a, b) => b.tokens - a.tokens);

    const byWorkspace = [...workspaceMap.values()].sort(
      (a, b) => b.tokens - a.tokens || b.sessions - a.sessions,
    );

    const byDay = [...dayMap.values()];

    const result: WorkspaceStats = {
      totalSessions,
      activeSessions,
      archivedSessions,
      deletedSessions,
      totalTurns,
      totalTokens,
      inputTokens,
      outputTokens,
      thinkingTokens,
      cacheReadTokens,
      cacheHitRate,
      totalToolCalls,
      byModel,
      byWorkspace,
      byDay,
    };
    this.statsCache.set(cacheKey, { version: this.statsVersion, dayKey: todayKey, value: result });
    return result;
  }

  async delete(sessionId: string): Promise<boolean> {
    if (!this.summaries.has(sessionId) && !this.sessions.has(sessionId)) return false;
    const hydrated = this.sessions.get(sessionId);

    const drainTimer = this.drainTimersBySession.get(sessionId);
    if (drainTimer) {
      clearTimeout(drainTimer);
      this.drainTimersBySession.delete(sessionId);
    }

    // Reject and clean up any waiting permission/elicitation resolvers so driver frames unblock cleanly
    if (hydrated) {
      for (const perm of hydrated.pendingPermissions) {
        const resolver = this.pendingPermissions.get(perm.id);
        if (resolver) {
          this.pendingPermissions.delete(perm.id);
          resolver.reject(new Error('Session deleted'));
        }
      }
      for (const el of hydrated.pendingElicitations ?? []) {
        const resolver = this.pendingElicitations.get(el.id);
        if (resolver) {
          this.pendingElicitations.delete(el.id);
          resolver.reject(new Error('Session deleted'));
        }
      }
      for (const turn of hydrated.turns) {
        this.overflowRetriedTurnIds.delete(turn.id);
      }
    }

    await Promise.resolve(this.options?.onSessionDeleted?.(sessionId)).catch(() => undefined);
    await this.getDriver().closeSession(sessionId);
    this.clearSessionDeltas(sessionId);

    const existingSnap = this.statsSnapshots.get(sessionId);
    const archivedStats = hydrated
      ? extractDeletedSessionStats(hydrated)
      : existingSnap
        ? toDeletedSessionStatsFromSnapshot(existingSnap)
        : null;
    if (archivedStats) {
      this.deletedSessionStats.set(sessionId, archivedStats);
      this.deletedStatsDirty = true;
    }

    this.sessions.delete(sessionId);
    this.hydratedAccessAt.delete(sessionId);
    this.stopHydratedSweepTimerIfLean();
    this.summaries.delete(sessionId);
    this.statsSnapshots.delete(sessionId);
    this.compactionStateBySession.delete(sessionId);
    this.pendingHandoffBySession.delete(sessionId);
    this.pendingHandoffReasonBySession.delete(sessionId);
    this.compactionCancelBySession.delete(sessionId);
    this.activeTurnBySession.delete(sessionId);
    this.activeTurnPromiseBySession.delete(sessionId);
    this.activeTurnSteerHooks.delete(sessionId);
    this.pendingSteersBySession.delete(sessionId);
    this.flushingSteersBySession.delete(sessionId);
    this.dirtySessionIds.delete(sessionId);
    this.indexDirty = true;
    this.statsIndexDirty = true;
    this.bumpStatsVersion();
    // Persist the deleted-session usage snapshot before removing the session file so a crash cannot lose stats.
    await this.persistNow();
    const filePath = this.sessionFilePath(sessionId);
    if (filePath) {
      try {
        await rm(filePath, { force: true });
      } catch {
        // Non-fatal delete failure
      }
    }
    this.broadcast({ type: 'session:deleted', sessionId });
    return true;
  }

  searchMessages(query: string): MessageSearchHit[] {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return [];

    const hits: MessageSearchHit[] = [];
    const sortedSummaries = this.listSummaries();
    // Safe ASCII substring pre-filter skips JSON.parse() for non-matching cold sessions on disk.
    const rawPreFilter = /^[a-z0-9 _.,:/@\-+!?()[\]{}#]+$/i.test(trimmed) ? trimmed : undefined;

    for (const summary of sortedSummaries) {
      // Search hydrated sessions directly; for cold sessions read temporarily without pinning in RAM
      const session =
        this.sessions.get(summary.id) ?? this.readColdSessionSync(summary.id, rawPreFilter);
      if (!session) continue;
      for (const turn of session.turns) {
        if (turn.role !== 'user' && turn.role !== 'assistant') continue;
        const searchableBlocks: Array<{ text: string; role: 'user' | 'assistant'; updatedAt: number }> = [];
        if (turn.content) {
          searchableBlocks.push({
            text: turn.content,
            role: turn.role,
            updatedAt: turn.finishedAt ?? turn.createdAt ?? session.updatedAt,
          });
        }
        if (turn.role === 'assistant' && turn.steeredMessages?.length) {
          for (const sm of turn.steeredMessages) {
            if (sm.content) {
              searchableBlocks.push({
                text: sm.content,
                role: 'user',
                updatedAt: sm.createdAt || turn.finishedAt || turn.createdAt || session.updatedAt,
              });
            }
          }
        }
        for (const block of searchableBlocks) {
          const content = block.text;
          const idx = content.toLowerCase().indexOf(trimmed);
          if (idx === -1) continue;

          const targetLen = 140;
          const halfContext = Math.max(20, Math.floor((targetLen - trimmed.length) / 2));
          let start = Math.max(0, idx - halfContext);
          let end = Math.min(content.length, start + targetLen);
          if (end - start < targetLen && start > 0) {
            start = Math.max(0, end - targetLen);
          }

          const rawSlice = content.slice(start, end).replace(/\s+/g, ' ').trim();
          const snippet = `${start > 0 ? '…' : ''}${rawSlice}${end < content.length ? '…' : ''}`;

          hits.push({
            sessionId: session.id,
            sessionTitle: session.title,
            workspaceId: session.workspaceId,
            turnId: turn.id,
            role: block.role,
            snippet,
            updatedAt: block.updatedAt,
          });

          if (hits.length >= 30) {
            return hits;
          }
        }
      }
    }

    return hits;
  }

  exportSessionMarkdown(sessionId: string): string {
    const session = this.hydrateSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const lines: string[] = [
      `# ${session.title || 'Session Transcript'}`,
      '',
      `- **Session ID:** \`${session.id}\``,
      `- **Workspace:** \`${session.cwd}\``,
      `- **Model:** \`${session.model}\` (effort: \`${session.effort}\`, mode: \`${session.mode}\`)`,
      `- **Created:** ${new Date(session.createdAt).toISOString()}`,
      `- **Updated:** ${new Date(session.updatedAt).toISOString()}`,
      '',
      '---',
      '',
    ];

    for (const turn of session.turns) {
      const roleLabel =
        turn.role === 'user'
          ? 'User'
          : turn.role === 'assistant'
            ? 'Assistant'
            : 'System';
      lines.push(`## ${roleLabel} (${new Date(turn.createdAt).toISOString()})`);
      lines.push('');

      if (turn.attachments && turn.attachments.length > 0) {
        lines.push(`**Attachments:** ${turn.attachments.map((a) => `\`${a}\``).join(', ')}`);
        lines.push('');
      }

      if (turn.images && turn.images.length > 0) {
        lines.push(`**Images:** ${turn.images.map((img) => `\`${img.name}\``).join(', ')}`);
        lines.push('');
      }

      if (turn.quotes && turn.quotes.length > 0) {
        const labels = turn.quotes.map((q) => {
          const loc = q.filePath
            ? `${q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}`
            : q.source;
          return `\`${loc}\``;
        });
        lines.push(`**Attached files:** ${labels.join(', ')}`);
        lines.push('');
      }

      if (turn.content) {
        lines.push(turn.content);
        lines.push('');
      } else if (turn.compaction) {
        lines.push('_Conversation compacted into a context checkpoint._');
        lines.push('');
      }

      if (turn.toolCalls.length > 0) {
        lines.push('### Tool Calls');
        for (const tc of turn.toolCalls) {
          const duration =
            tc.durationSeconds !== undefined ? ` (${tc.durationSeconds.toFixed(2)}s)` : '';
          const target = tc.filePath ? ` — \`${tc.filePath}\`` : '';
          lines.push(`- **${tc.title || tc.name}** [\`${tc.status}\`]${target}${duration}`);
        }
        lines.push('');
      }

      if (turn.error) {
        lines.push(`> **Error:** ${turn.error}`);
        lines.push('');
      }
    }

    const u = session.cumulativeUsage;
    lines.push('---');
    lines.push('');
    lines.push('## Token Totals');
    lines.push('');
    lines.push(`- **Input tokens:** ${u.inputTokens.toLocaleString('en-US')}`);
    lines.push(`- **Output tokens:** ${u.outputTokens.toLocaleString('en-US')}`);
    lines.push(`- **Thinking tokens:** ${u.thinkingTokens.toLocaleString('en-US')}`);
    lines.push(`- **Cache read tokens:** ${u.cacheReadTokens.toLocaleString('en-US')}`);
    lines.push(`- **Total tokens:** ${u.totalTokens.toLocaleString('en-US')}`);
    lines.push('');

    return lines.join('\n');
  }

  async enqueuePrompt(
    sessionId: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
  ): Promise<Session> {
    const session = this.hydrateSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const trimmed = prompt.trim();
    if (!trimmed) throw new Error('Prompt cannot be empty');

    if (session.status === 'idle' || session.status === 'error') {
      return this.sendPrompt(sessionId, trimmed, attachments, images, quotes);
    }

    const queued: QueuedPrompt = {
      id: randomUUID(),
      prompt: trimmed,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(images && images.length > 0 ? { images } : {}),
      ...(quotes && quotes.length > 0 ? { quotes } : {}),
      createdAt: Date.now(),
    };
    session.queuedPrompts = [...(session.queuedPrompts ?? []), queued];
    this.emitPatch(session, { queuedPrompts: session.queuedPrompts });
    return session;
  }

  removeQueuedPrompt(sessionId: string, queueId: string): Session | undefined {
    const session = this.hydrateSession(sessionId);
    if (!session) return undefined;
    const prev = session.queuedPrompts ?? [];
    const next = prev.filter((item) => item.id !== queueId);
    if (next.length !== prev.length) {
      session.queuedPrompts = next;
      this.emitPatch(session, { queuedPrompts: session.queuedPrompts });
    }
    return session;
  }

  private getCompactionState(sessionId: string): SessionCompactionState {
    let state = this.compactionStateBySession.get(sessionId);
    if (!state) {
      state = createInitialCompactionState();
      const session = this.sessions.get(sessionId);
      if (session?.compactionPausedReason) {
        state.pausedReason = session.compactionPausedReason;
      }
      this.compactionStateBySession.set(sessionId, state);
    }
    return state;
  }

  private getEffectiveCompactionSettings(): AutoCompactionSettings {
    return this.options?.getAutoCompactionSettings?.() ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
  }

  private isSessionOpenAiModel(modelId: string | undefined): boolean {
    if (!modelId) return false;
    return this.options?.isOpenAiModel
      ? this.options.isOpenAiModel(modelId)
      : isOpenAiModelId(modelId);
  }

  private resolveModelBackend(modelId: string | undefined): SessionBackend {
    if (isClaudeModelId(modelId)) return 'claude';
    return this.isSessionOpenAiModel(modelId) ? 'openai-compatible' : 'primary';
  }

  private resolveLastTurnModel(turns: MessageTurn[]): string | undefined {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const t = turns[i];
      if (!t || (t.role !== 'user' && t.role !== 'assistant')) continue;
      if (t.model && t.status === 'done') return t.model;
    }
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const t = turns[i];
      if (!t || (t.role !== 'user' && t.role !== 'assistant')) continue;
      if (t.model) return t.model;
    }
    return undefined;
  }

  private resolveExistingConversationBackend(
    session: Session,
    priorTurns: MessageTurn[],
  ): SessionBackend | undefined {
    if (session.cliConversationBackend) return session.cliConversationBackend;
    const lastModel = this.resolveLastTurnModel(priorTurns);
    if (!lastModel) return undefined;
    return this.resolveModelBackend(lastModel);
  }

  private hasSubstantiveTurns(turns: MessageTurn[]): boolean {
    return turns.some(
      (t) =>
        (t.role === 'user' &&
          Boolean(
            t.content.trim() ||
              (t.attachments && t.attachments.length > 0) ||
              (t.quotes && t.quotes.length > 0) ||
              (t.images && t.images.length > 0),
          )) ||
        (t.role === 'assistant' &&
          Boolean(t.content.trim() || t.toolCalls.length > 0 || t.subagents.length > 0 || t.error)),
    );
  }

  private resolveSessionContextWindow(session: Session): number {
    if (session.contextUsage && session.contextUsage.size > 0) return session.contextUsage.size;
    const fromModel = session.model
      ? this.options?.getModelContextWindow?.(session.model)
      : undefined;
    if (fromModel && fromModel > 0) return fromModel;
    return this.isSessionOpenAiModel(session.model) ? 128_000 : 1_000_000;
  }

  /**
   * Feeds exact per-step upstream token occupancy from the OpenAI bridge back into main sessions.
   * Ignores aux helper calls (e.g. title generation via fastModel) so they never reset context.
   */
  recordBridgeStepUsage(sessionId: string, stepUsage: TokenUsage, isAuxCall = false): void {
    if (isAuxCall) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (
      session.status !== 'running' &&
      session.status !== 'compacting' &&
      session.status !== 'waiting_permission'
    ) {
      return;
    }
    const promptTokens = (stepUsage.inputTokens || 0) + (stepUsage.cacheReadTokens || 0);
    const stepOccupied =
      promptTokens + (stepUsage.outputTokens || 0) + (stepUsage.thinkingTokens || 0);
    if (stepOccupied <= 0) return;
    const size = this.resolveSessionContextWindow(session);
    if (size <= 0) return;
    const next: ContextUsage = {
      used: stepOccupied,
      size,
      source: 'bridge',
      updatedAt: Date.now(),
    };
    if (session.contextUsage?.used !== next.used || session.contextUsage?.size !== next.size) {
      session.contextUsage = next;
      this.emitPatch(session, { contextUsage: next });
    }
  }

  /** Updates the active session's known context window when an overflow error discloses the true limit. */
  recordObservedContextWindow(
    sessionId: string | undefined,
    modelId: string,
    contextWindow: number,
  ): void {
    if (!Number.isFinite(contextWindow) || contextWindow < 4_096) return;
    const rounded = Math.round(contextWindow);
    this.options?.onModelContextWindow?.(modelId, rounded);
    if (!sessionId) return;
    const session = this.hydrateSession(sessionId);
    if (!session) return;
    const nextUsed = session.contextUsage?.used ?? rounded;
    session.contextUsage = {
      ...(session.contextUsage ?? { used: nextUsed }),
      used: nextUsed,
      size: rounded,
    };
    this.emitPatch(session, { contextUsage: session.contextUsage });
  }

  /** Resets a tripped auto-compaction circuit breaker for a session. */
  resetCompactionBreaker(sessionId: string): Session | undefined {
    const session = this.hydrateSession(sessionId);
    if (!session) return undefined;
    const state = this.getCompactionState(sessionId);
    resetSessionCompactionBreaker(state);
    if (session.compactionPausedReason) {
      session.compactionPausedReason = undefined;
      this.emitPatch(session, { compactionPausedReason: undefined });
    }
    return session;
  }

  /** First-class manual compaction (e.g. "Compact now" button -> POST /api/sessions/:id/compact). */
  async requestManualCompaction(
    sessionId: string,
    instructions?: string,
  ): Promise<Session> {
    const session = this.hydrateSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (
      session.status === 'running' ||
      session.status === 'compacting' ||
      session.status === 'waiting_permission'
    ) {
      throw new Error('Session is currently busy; wait for the active turn or stop it first.');
    }
    const state = this.getCompactionState(sessionId);
    resetSessionCompactionBreaker(state);
    if (session.compactionPausedReason) {
      session.compactionPausedReason = undefined;
      this.emitPatch(session, { compactionPausedReason: undefined });
    }
    this.startCompactionTurn(session, {
      trigger: 'manual',
      reason: 'Manually triggered compaction',
      instructions,
    });
    return session;
  }

  private drainQueuedPrompts(session: Session, opts?: { skipPreTurnCompact?: boolean }): void {
    if (!session.queuedPrompts || session.queuedPrompts.length === 0) return;
    const next = session.queuedPrompts.shift();
    if (!next) return;
    this.emitPatch(session, { queuedPrompts: session.queuedPrompts });
    const prevTimer = this.drainTimersBySession.get(session.id);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      if (this.drainTimersBySession.get(session.id) === timer) {
        this.drainTimersBySession.delete(session.id);
      }
      if (!this.summaries.has(session.id)) return;
      void this.sendPrompt(
        session.id,
        next.prompt,
        next.attachments,
        next.images,
        next.quotes,
        opts,
      );
    }, 100);
    timer.unref?.();
    this.drainTimersBySession.set(session.id, timer);
  }

  private startCompactionTurn(
    session: Session,
    opts: {
      trigger: CompactionTrigger;
      reason?: string;
      instructions?: string;
      retriedPrompt?: boolean;
      needsManualContinue?: boolean;
      failedPrompt?: string;
      skipDrain?: boolean;
    },
  ): Promise<void> {
    const settings = this.getEffectiveCompactionSettings();
    const isOpenAi = this.isSessionOpenAiModel(session.model);
    const occupancy = estimateSessionContextUsage(
      session,
      this.resolveSessionContextWindow(session),
    );
    const contextWindow = occupancy.size > 0 ? occupancy.size : this.resolveSessionContextWindow(session);
    const budget = computeEffectiveCompactionBudget({
      contextWindow,
      settings,
      isOpenAiModel: isOpenAi,
      sessionThresholdPercent: session.autoCompactionThresholdPercent,
    });

    const compactionTurn: MessageTurn = {
      id: randomUUID(),
      role: 'system',
      content: '',
      toolCalls: [],
      subagents: [],
      model: session.model,
      effort: session.effort,
      mode: session.mode,
      status: 'streaming',
      compaction: {
        trigger: opts.trigger,
        strategy: 'native_acp',
        ...(opts.reason ? { reason: opts.reason } : {}),
        ...(occupancy.used > 0 ? { beforeTokens: occupancy.used } : {}),
        contextSize: contextWindow,
        thresholdPercent: budget.effectiveThresholdPercent,
        ...(opts.retriedPrompt ? { retriedPrompt: true } : {}),
        ...(opts.needsManualContinue ? { needsManualContinue: true } : {}),
        ...(opts.failedPrompt ? { failedPrompt: opts.failedPrompt } : {}),
      },
      createdAt: Date.now(),
    };

    session.turns.push(compactionTurn);
    session.status = 'compacting';
    session.updatedAt = Date.now();
    this.compactionCancelBySession.delete(session.id);
    this.syncSessionSummary(session);
    this.scheduleSave(session.id);
    this.broadcast({
      type: 'turn:added',
      sessionId: session.id,
      turns: [toCompactTurn(compactionTurn, session.id)],
      status: session.status,
      numTurns: session.numTurns,
      updatedAt: session.updatedAt,
    });

    this.activeTurnBySession.set(session.id, compactionTurn.id);
    const compactPromise = this.executeCompaction(
      session,
      compactionTurn,
      opts,
      settings,
      isOpenAi,
      occupancy.used,
      contextWindow,
      budget.thresholdTokens,
    ).finally(() => {
      if (this.activeTurnPromiseBySession.get(session.id) === compactPromise) {
        this.activeTurnPromiseBySession.delete(session.id);
      }
      if (this.activeTurnBySession.get(session.id) === compactionTurn.id) {
        this.activeTurnBySession.delete(session.id);
      }
    });
    this.activeTurnPromiseBySession.set(session.id, compactPromise);
    void compactPromise;
    return compactPromise;
  }

  private async executeCompaction(
    session: Session,
    compactionTurn: MessageTurn,
    opts: {
      trigger: CompactionTrigger;
      reason?: string;
      instructions?: string;
      retriedPrompt?: boolean;
      needsManualContinue?: boolean;
      failedPrompt?: string;
      skipDrain?: boolean;
    },
    settings: AutoCompactionSettings,
    isOpenAi: boolean,
    beforeTokens: number,
    initialWindow: number,
    thresholdTokens: number,
  ): Promise<void> {
    const startedAt = Date.now();
    // Yield one microtask so startCompactionTurn finishes storing activeTurnPromiseBySession
    // and any preceding turn's driver finally-block settles before invoking driver.sendPrompt.
    await Promise.resolve();
    const driver = this.getDriver();
    const state = this.getCompactionState(session.id);
    let effectiveWindow = initialWindow;
    let totalUsage: TokenUsage | undefined;
    let finalStrategy: CompactionStrategy = 'native_acp';
    let afterTokens: number | undefined;
    let succeeded = false;
    let canceled = false;
    let lastError: string | undefined;

    const activeSubagentSummary = this.options?.getActiveSubagentSummary?.(session.id);
    const compactBackend = this.resolveModelBackend(session.model);
    const priorTurnsForCompact = session.turns.filter((t) => t.id !== compactionTurn.id);
    const existingCompactBackend = this.resolveExistingConversationBackend(
      session,
      priorTurnsForCompact,
    );
    const isCompactProviderSwitch = Boolean(
      session.cliConversationId &&
        existingCompactBackend &&
        existingCompactBackend !== compactBackend,
    );
    const compactPrompt = buildAutoCompactionPrompt({
      session,
      settings,
      activeSubagentSummary,
      explicitInstructions: opts.instructions,
    });

    const runDriverCompactAttempt = async (): Promise<{
      status: 'done' | 'error' | 'canceled';
      error?: string;
      isOverflow: boolean;
      observedContextWindow?: number;
      usage?: TokenUsage;
      afterTokens?: number;
      cliConversationId?: string;
    }> => {
      let attemptAfterTokens: number | undefined;
      let attemptResult: {
        status: 'done' | 'error' | 'canceled';
        error?: string;
        errorKind?: 'context_overflow';
        observedContextWindow?: number;
        usage?: TokenUsage;
        cliConversationId?: string;
      } = { status: 'error', error: 'Compaction did not settle.' };

      await driver.sendPrompt(
        {
          sessionId: session.id,
          cwd: session.cwd,
          model: session.model,
          effort: session.effort,
          mode: session.mode,
          cliConversationId: session.cliConversationId,
          ...(session.additionalDirectories && session.additionalDirectories.length > 0
            ? { additionalDirectories: session.additionalDirectories }
            : {}),
        },
        compactPrompt,
        undefined,
        {
          onInit: (info) => {
            if (info.cliConversationId && info.cliConversationId !== session.cliConversationId) {
              session.cliConversationId = info.cliConversationId;
              session.cliConversationBackend = compactBackend;
              this.emitPatch(session, { cliConversationId: session.cliConversationId });
            } else if (info.cliConversationId) {
              session.cliConversationBackend = compactBackend;
            }
          },
          onTextDelta: () => {},
          onToolUpdate: () => {},
          onContextUsage: (ctx) => {
            attemptAfterTokens = ctx.used;
            if (ctx.size > 0) effectiveWindow = ctx.size;
            session.contextUsage = ctx;
            this.emitPatch(session, { contextUsage: ctx });
          },
          onPermissionRequest: async (req) => {
            const deny =
              req.options.find((o) => o.kind === 'reject_once') ?? req.options[0];
            return {
              optionId: deny?.optionId ?? 'reject_once',
              kind: deny?.kind ?? 'reject_once',
            };
          },
          onTurnComplete: (res) => {
            attemptResult = res;
          },
        },
      );

      if (attemptResult.usage) {
        totalUsage = totalUsage ? addTokenUsage(totalUsage, attemptResult.usage) : attemptResult.usage;
      }
      if (attemptResult.cliConversationId) {
        session.cliConversationId = attemptResult.cliConversationId;
        session.cliConversationBackend = compactBackend;
      }

      const overflowCheck =
        attemptResult.errorKind === 'context_overflow'
          ? {
              isOverflow: true,
              observedContextWindow: attemptResult.observedContextWindow,
            }
          : classifyContextOverflowError(attemptResult.error);

      if (overflowCheck.observedContextWindow) {
        effectiveWindow = overflowCheck.observedContextWindow;
        this.recordObservedContextWindow(
          session.id,
          session.model,
          overflowCheck.observedContextWindow,
        );
      }

      return {
        status: attemptResult.status,
        error: attemptResult.error,
        isOverflow: overflowCheck.isOverflow,
        observedContextWindow: overflowCheck.observedContextWindow,
        usage: attemptResult.usage,
        afterTokens: attemptAfterTokens,
        cliConversationId: attemptResult.cliConversationId,
      };
    };

    try {
      if (isCompactProviderSwitch) {
        // User switched backends and triggered compaction before running a turn on the new backend:
        // roll over cleanly into a budgeted conversation handoff instead of sending /compact to an empty backend.
        const handoffBuilt = buildConversationHandoff({
          session,
          turns: priorTurnsForCompact,
          targetModel: session.model,
          targetContextWindow: effectiveWindow,
          isTargetOpenAiModel: isOpenAi,
          compactionSettings: settings,
          reason: 'provider_switch',
          fromModel: this.resolveLastTurnModel(priorTurnsForCompact),
          activeSubagentSummary,
        });
        await driver.closeSession(session.id).catch(() => undefined);
        session.cliConversationId = undefined;
        session.cliConversationBackend = undefined;
        this.pendingHandoffBySession.delete(session.id);
        this.pendingHandoffReasonBySession.set(session.id, 'provider_switch');
        const handoffTokens = handoffBuilt
          ? handoffBuilt.estimatedTokens + CONTEXT_ESTIMATE_BASE_TOKENS
          : CONTEXT_ESTIMATE_BASE_TOKENS;
        afterTokens = handoffTokens;
        session.contextUsage = {
          used: handoffTokens,
          size: effectiveWindow,
          estimated: true,
          source: 'estimate',
          updatedAt: Date.now(),
        };
        finalStrategy = 'session_handoff';
        succeeded = true;
      } else {
      // Tier 1: Native ACP /compact
      const tier1 = await runDriverCompactAttempt();
      if (tier1.status === 'canceled' || this.compactionCancelBySession.get(session.id)) {
        canceled = true;
      } else if (tier1.status === 'done') {
        succeeded = true;
        finalStrategy = 'native_acp';
        afterTokens = tier1.afterTokens;
      } else {
        lastError = tier1.error;
        // Tier 2: Bridge-Assisted Emergency Trim (OpenAI-compatible overflow fallback)
        if (
          tier1.isOverflow &&
          isOpenAi &&
          this.options?.armBridgeEmergencyCompactTrim &&
          !this.compactionCancelBySession.get(session.id)
        ) {
          const targetInputTokens = Math.max(4_096, Math.floor(effectiveWindow * 0.72));
          this.options.armBridgeEmergencyCompactTrim(session.id, targetInputTokens);
          let tier2: Awaited<ReturnType<typeof runDriverCompactAttempt>>;
          try {
            tier2 = await runDriverCompactAttempt();
          } finally {
            this.options.disarmBridgeEmergencyCompactTrim?.(session.id);
          }
          if (tier2.status === 'canceled' || this.compactionCancelBySession.get(session.id)) {
            canceled = true;
          } else if (tier2.status === 'done') {
            succeeded = true;
            finalStrategy = 'bridge_trimmed_compact';
            afterTokens = tier2.afterTokens;
          } else {
            lastError = tier2.error ?? lastError;
          }
        }

        // Tier 3: Synthetic Session Handoff — ONLY when Tier 1/2 failed due to context overflow
        // or unsupported /compact (never destroy cliConversationId on auth/quota/network errors).
        const compactUnsupported =
          Boolean(lastError) &&
          /(?:unknown command|unsupported|not implemented|-32601|cannot compact)/i.test(lastError ?? '');
        const shouldUseHandoff =
          tier1.isOverflow || opts.trigger === 'auto_overflow' || compactUnsupported;
        if (
          !succeeded &&
          !canceled &&
          shouldUseHandoff &&
          !this.compactionCancelBySession.get(session.id)
        ) {
          const handoff = buildSyntheticHandoffSummary(session, {
            customInstructions: opts.instructions ?? settings.customInstructions,
            activeSubagentSummary,
          });
          await driver.closeSession(session.id).catch(() => undefined);
          session.cliConversationId = undefined;
          session.cliConversationBackend = undefined;
          this.pendingHandoffBySession.set(session.id, handoff);
          const handoffTokens = Math.round(handoff.length / CHARS_PER_TOKEN) + CONTEXT_ESTIMATE_BASE_TOKENS;
          afterTokens = handoffTokens;
          session.contextUsage = {
            used: handoffTokens,
            size: effectiveWindow,
            estimated: true,
            source: 'estimate',
            updatedAt: Date.now(),
          };
          finalStrategy = 'session_handoff';
          succeeded = true;
          lastError = undefined;
        }
      }
      }
    } catch (err) {
      if (this.compactionCancelBySession.get(session.id)) {
        canceled = true;
      } else {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const isCurrentActiveTurn =
      this.activeTurnBySession.get(session.id) === compactionTurn.id;
    const completedUserTurns = session.turns.filter(
      (t) => t.role === 'user' && t.status === 'done',
    ).length;

    if (totalUsage) {
      session.cumulativeUsage = addTokenUsage(session.cumulativeUsage, totalUsage);
      compactionTurn.usage = totalUsage;
    }

    compactionTurn.durationSeconds = (Date.now() - startedAt) / 1000;
    compactionTurn.finishedAt = Date.now();

    if (canceled) {
      compactionTurn.status = 'canceled';
      state.suppressUntilUserTurns = completedUserTurns + 1;
      if (opts.trigger === 'auto_pre_turn') {
        this.broadcast({
          type: 'compaction:notice',
          sessionId: session.id,
          level: 'info',
          message:
            'Auto-compaction was canceled. Your message remains queued below so you can send or edit it.',
        });
      }
    } else if (succeeded) {
      compactionTurn.status = 'done';
      const summaryTokens =
        totalUsage?.outputTokens && totalUsage.outputTokens > 0
          ? totalUsage.outputTokens
          : undefined;
      compactionTurn.compaction = {
        ...compactionTurn.compaction,
        trigger: opts.trigger,
        strategy: finalStrategy,
        ...(opts.reason ? { reason: opts.reason } : {}),
        ...(beforeTokens > 0 ? { beforeTokens } : {}),
        ...(afterTokens !== undefined ? { afterTokens } : {}),
        contextSize: effectiveWindow,
        ...(summaryTokens !== undefined ? { summaryTokens } : {}),
        ...(opts.retriedPrompt ? { retriedPrompt: true } : {}),
        ...(opts.needsManualContinue ? { needsManualContinue: true } : {}),
        ...(opts.failedPrompt ? { failedPrompt: opts.failedPrompt } : {}),
      };

      const outcome = recordCompactionOutcome(state, {
        succeeded: true,
        beforeTokens,
        afterTokens,
        thresholdTokens,
        contextWindow: effectiveWindow,
        userTurnCount: completedUserTurns,
      });
      if (outcome.breakerTripped && outcome.pausedReason) {
        session.compactionPausedReason = outcome.pausedReason;
        this.broadcast({
          type: 'compaction:notice',
          sessionId: session.id,
          level: 'warning',
          message: outcome.pausedReason,
          action: 'reset_breaker',
        });
      } else if (session.compactionPausedReason) {
        session.compactionPausedReason = undefined;
      }
    } else {
      compactionTurn.status = 'error';
      compactionTurn.error = lastError || 'Auto-compaction failed.';
      const outcome = recordCompactionOutcome(state, {
        succeeded: false,
        beforeTokens,
        thresholdTokens,
        contextWindow: effectiveWindow,
        userTurnCount: completedUserTurns,
        error: lastError,
      });
      if (outcome.breakerTripped && outcome.pausedReason) {
        session.compactionPausedReason = outcome.pausedReason;
        this.broadcast({
          type: 'compaction:notice',
          sessionId: session.id,
          level: 'warning',
          message: outcome.pausedReason,
          action: 'reset_breaker',
        });
      }
    }

    if (isCurrentActiveTurn) {
      session.status = compactionTurn.status === 'error' ? 'error' : 'idle';
      this.activeTurnBySession.delete(session.id);
    }

    session.updatedAt = Date.now();
    this.syncSessionStats(session);
    this.emitPatch(session, {
      status: session.status,
      cliConversationId: session.cliConversationId,
      ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
      compactionPausedReason: session.compactionPausedReason,
    });
    this.broadcast({
      type: 'turn:finished',
      sessionId: session.id,
      turn: toCompactTurn(compactionTurn, session.id),
      status: session.status,
      cumulativeUsage: session.cumulativeUsage,
      ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
      updatedAt: session.updatedAt,
    });

    // Drain queued prompts (including staged pre-turn prompts or overflow auto-retries) when compaction succeeds.
    if (isCurrentActiveTurn && succeeded && !opts.skipDrain) {
      this.drainQueuedPrompts(session, { skipPreTurnCompact: true });
    }
  }

  private recordSteeredMessage(
    session: Session,
    assistantTurn: MessageTurn,
    steered: SteeredMessage,
  ): void {
    if (!assistantTurn.steeredMessages) {
      assistantTurn.steeredMessages = [];
    }
    const existingIdx = assistantTurn.steeredMessages.findIndex((m) => m.id === steered.id);
    if (existingIdx >= 0) {
      assistantTurn.steeredMessages[existingIdx] = { ...steered };
    } else {
      assistantTurn.steeredMessages.push({ ...steered });
    }
    session.updatedAt = Date.now();
    this.scheduleSave(session.id, { indexDirty: false, delayMs: MID_TURN_SAVE_DEBOUNCE_MS });
    this.broadcast({
      type: 'turn:steered',
      sessionId: session.id,
      turnId: assistantTurn.id,
      steeredMessage: toCompactSteeredMessage(session.id, steered),
      updatedAt: session.updatedAt,
    });
  }

  private async flushPendingSteers(session: Session): Promise<void> {
    if (this.flushingSteersBySession.has(session.id)) return;
    this.flushingSteersBySession.add(session.id);
    try {
      const driver = this.getDriver();
      while (session.status === 'running') {
        const queue = this.pendingSteersBySession.get(session.id);
        if (!queue || queue.length === 0) {
          this.pendingSteersBySession.delete(session.id);
          return;
        }
        const head = queue[0]!;
        const activeTurnId = this.activeTurnBySession.get(session.id);
        const assistantTurn = activeTurnId
          ? session.turns.find((t) => t.id === activeTurnId && t.role === 'assistant')
          : undefined;

        if (!driver.steerPrompt || !assistantTurn || activeTurnId !== head.turnId) {
          queue.shift();
          if (queue.length === 0) this.pendingSteersBySession.delete(session.id);
          if (assistantTurn?.steeredMessages) {
            assistantTurn.steeredMessages = assistantTurn.steeredMessages.filter(
              (m) => m.id !== head.message.id,
            );
          }
          await this.enqueuePrompt(
            session.id,
            head.message.content,
            head.message.attachments,
            head.message.images,
            head.message.quotes,
          ).catch(() => undefined);
          continue;
        }

        const res = await driver.steerPrompt(
          {
            sessionId: session.id,
            cwd: session.cwd,
            model: session.model,
            effort: session.effort,
            mode: session.mode,
            ...(head.message.images?.length ? { images: head.message.images } : {}),
            ...(head.message.quotes?.length ? { quotes: head.message.quotes } : {}),
          },
          head.message.content,
          head.message.attachments,
        );

        if (res.outcome === 'delivered') {
          queue.shift();
          if (queue.length === 0) this.pendingSteersBySession.delete(session.id);
          head.message.status = 'delivered';
          head.message.deliveredAt = Date.now();
          this.recordSteeredMessage(session, assistantTurn, head.message);
          continue;
        }

        if (res.outcome === 'waiting_permission') {
          // Another permission/elicitation arrived immediately; keep waiting at head of queue.
          return;
        }

        // 'not_running' or 'unsupported': remove staged inline placeholder and enqueue cleanly.
        queue.shift();
        if (queue.length === 0) this.pendingSteersBySession.delete(session.id);
        if (assistantTurn.steeredMessages) {
          assistantTurn.steeredMessages = assistantTurn.steeredMessages.filter(
            (m) => m.id !== head.message.id,
          );
        }
        if (res.outcome === 'not_running') {
          await this.sendPrompt(
            session.id,
            head.message.content,
            head.message.attachments,
            head.message.images,
            head.message.quotes,
            { skipPreTurnCompact: true },
          ).catch(() => undefined);
          return;
        }
        await this.enqueuePrompt(
          session.id,
          head.message.content,
          head.message.attachments,
          head.message.images,
          head.message.quotes,
        ).catch(() => undefined);
      }
    } finally {
      this.flushingSteersBySession.delete(session.id);
    }
  }

  async steerPrompt(
    sessionId: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
  ): Promise<Session> {
    const session = this.hydrateSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const trimmed = prompt.trim();
    if (!trimmed) throw new Error('Prompt cannot be empty');

    // Never interrupt an active auto-compaction turn; stage behind compaction so it runs next.
    if (session.status === 'compacting') {
      return this.enqueuePrompt(sessionId, trimmed, attachments, images, quotes);
    }

    if (session.status === 'running' || session.status === 'waiting_permission') {
      const driver = this.getDriver();
      const activeTurnId = this.activeTurnBySession.get(session.id);
      const assistantTurn = activeTurnId
        ? session.turns.find((t) => t.id === activeTurnId && t.role === 'assistant')
        : undefined;

      // Non-interrupting soft steering when the active driver supports concurrent `session/prompt`.
      if (driver.steerPrompt && assistantTurn && assistantTurn.status === 'streaming') {
        const hook = this.activeTurnSteerHooks.get(session.id);
        const createdAt =
          hook && hook.turnId === assistantTurn.id ? hook.onBeforeSteer() : Date.now();
        const steered: SteeredMessage = {
          id: randomUUID(),
          content: trimmed,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(images && images.length > 0 ? { images } : {}),
          ...(quotes && quotes.length > 0 ? { quotes } : {}),
          createdAt,
          status: 'pending_permission',
        };

        const existingQueue = this.pendingSteersBySession.get(session.id);
        if (
          session.status === 'waiting_permission' ||
          (existingQueue && existingQueue.length > 0)
        ) {
          const nextQueue = existingQueue ?? [];
          nextQueue.push({ turnId: assistantTurn.id, message: steered });
          this.pendingSteersBySession.set(session.id, nextQueue);
          this.recordSteeredMessage(session, assistantTurn, steered);
          return session;
        }

        const res = await driver.steerPrompt(
          {
            sessionId: session.id,
            cwd: session.cwd,
            model: session.model,
            effort: session.effort,
            mode: session.mode,
            ...(images && images.length > 0 ? { images } : {}),
            ...(quotes && quotes.length > 0 ? { quotes } : {}),
          },
          trimmed,
          attachments,
        );

        if (res.outcome === 'delivered') {
          steered.status = 'delivered';
          steered.deliveredAt = Date.now();
          this.recordSteeredMessage(session, assistantTurn, steered);
          return session;
        }

        if (res.outcome === 'waiting_permission') {
          const nextQueue = this.pendingSteersBySession.get(session.id) ?? [];
          nextQueue.push({ turnId: assistantTurn.id, message: steered });
          this.pendingSteersBySession.set(session.id, nextQueue);
          this.recordSteeredMessage(session, assistantTurn, steered);
          return session;
        }

        if (res.outcome === 'not_running') {
          return this.sendPrompt(sessionId, trimmed, attachments, images, quotes, {
            skipPreTurnCompact: true,
          });
        }

        // 'unsupported': avoid killing the active turn; queue for immediate delivery on turn end.
        return this.enqueuePrompt(sessionId, trimmed, attachments, images, quotes);
      }

      // Legacy fallback for drivers without non-interrupting `steerPrompt`.
      await this.cancelTurn(sessionId);
    }

    return this.sendPrompt(sessionId, trimmed, attachments, images, quotes, {
      skipPreTurnCompact: true,
    });
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
    internalOpts?: { skipPreTurnCompact?: boolean },
  ): Promise<Session> {
    const session = this.hydrateSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const trimmed = prompt.trim();
    if (!trimmed) throw new Error('Prompt cannot be empty');

    // Serialize cleanly if an auto-compaction is already in progress on this session.
    if (session.status === 'compacting') {
      return this.enqueuePrompt(sessionId, trimmed, attachments, images, quotes);
    }

    // Snapshot prior turns & backend state before adding this turn so cross-provider switches
    // (or fresh session rollovers after fork/rewind/eviction) carry full context safely.
    const priorTurns = [...session.turns];
    const hasPriorHistory = this.hasSubstantiveTurns(priorTurns);
    const targetBackend = this.resolveModelBackend(session.model);
    const existingBackend = this.resolveExistingConversationBackend(session, priorTurns);
    const fromModel = this.resolveLastTurnModel(priorTurns);
    const isProviderSwitch = Boolean(
      hasPriorHistory && existingBackend && existingBackend !== targetBackend,
    );

    const incomingTokens = estimateIncomingPromptTokens({
      prompt: trimmed,
      attachments,
      quotes,
      images,
    });

    // Pre-turn auto-compaction guard (e.g. smaller model switch, large attachment, or pre_turn timing).
    // When switching across providers at high occupancy, executeCompaction rolls over cleanly via
    // a budgeted conversation handoff instead of sending /compact to an empty target backend.
    if (!internalOpts?.skipPreTurnCompact && !isExcludedFromAutoCompaction(trimmed)) {
      const settings = this.getEffectiveCompactionSettings();
      const state = this.getCompactionState(session.id);
      const contextWindow = this.resolveSessionContextWindow(session);
      const isOpenAi = this.isSessionOpenAiModel(session.model);
      const decision = evaluateProactiveCompaction({
        session,
        settings,
        state,
        contextWindow,
        isOpenAiModel: isOpenAi,
        incomingTokens,
        phase: 'pre_turn',
      });
      if (decision.incomingTooLargeForEmptySession) {
        this.broadcast({
          type: 'compaction:notice',
          sessionId: session.id,
          level: 'warning',
          message: `This message and its attachments (~${incomingTokens.toLocaleString('en-US')} tokens) approach or exceed the model's safe context headroom (${decision.budget.safeCeilingTokens.toLocaleString('en-US')} tokens).`,
        });
      } else if (decision.shouldCompact) {
        const staged: QueuedPrompt = {
          id: randomUUID(),
          prompt: trimmed,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(images && images.length > 0 ? { images } : {}),
          ...(quotes && quotes.length > 0 ? { quotes } : {}),
          createdAt: Date.now(),
        };
        session.queuedPrompts = [staged, ...(session.queuedPrompts ?? [])];
        this.emitPatch(session, { queuedPrompts: session.queuedPrompts });
        this.startCompactionTurn(session, {
          trigger: 'auto_pre_turn',
          reason: decision.reason,
        });
        return session;
      }
    }

    if (isProviderSwitch) {
      // Switching between Primary (Google/Vertex/Gemini) and Custom Provider (OpenAI bridge)
      // crosses isolated agy profiles; start cleanly on the target backend with full budgeted handoff.
      session.cliConversationId = undefined;
      session.cliConversationBackend = undefined;
      session.contextUsage = undefined;
      const st = this.compactionStateBySession.get(session.id);
      if (st) {
        st.lastObservedWindow = undefined;
        st.lastAfterTokens = undefined;
      }
      this.emitPatch(session, { cliConversationId: undefined, contextUsage: undefined });
    }

    // Auto-title on first prompt
    let titleUpdated: string | undefined;
    if (session.numTurns === 0 && (session.title === 'New session' || !session.title)) {
      session.title = deriveTitle(trimmed);
      titleUpdated = session.title;
    }

    const userTurn: MessageTurn = {
      id: randomUUID(),
      role: 'user',
      content: trimmed,
      toolCalls: [],
      subagents: [],
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      images: images && images.length > 0 ? images : undefined,
      quotes: quotes && quotes.length > 0 ? quotes : undefined,
      model: session.model,
      effort: session.effort,
      mode: session.mode,
      status: 'done',
      createdAt: Date.now(),
      finishedAt: Date.now(),
    };

    const assistantTurn: MessageTurn = {
      id: randomUUID(),
      role: 'assistant',
      content: '',
      thinking: '',
      toolCalls: [],
      subagents: [],
      model: session.model,
      effort: session.effort,
      mode: session.mode,
      status: 'streaming',
      createdAt: Date.now(),
    };

    session.turns.push(userTurn, assistantTurn);
    session.numTurns += 1;
    session.status = 'running';
    session.updatedAt = Date.now();
    this.syncSessionSummary(session);
    this.syncSessionStats(session);
    this.scheduleSave(session.id);
    this.broadcast({
      type: 'turn:added',
      sessionId: session.id,
      turns: [toCompactTurn(userTurn, session.id), toCompactTurn(assistantTurn, session.id)],
      status: session.status,
      numTurns: session.numTurns,
      ...(titleUpdated ? { title: titleUpdated } : {}),
      updatedAt: session.updatedAt,
    });

    const driver = this.getDriver();

    // Prompts reach agy exactly as typed. Visual-report guidance travels separately, as an
    // Antigravity system-prompt extension at session setup, when the runtime advertises it.
    // Launch asynchronously so HTTP POST returns immediately with streaming state
    this.activeTurnBySession.set(session.id, assistantTurn.id);
    const handoffReason: ConversationHandoffReason = isProviderSwitch
      ? 'provider_switch'
      : (this.pendingHandoffReasonBySession.get(session.id) ?? 'session_resume_fallback');

    const turnPromise = this.executeTurn(
      session,
      userTurn.id,
      assistantTurn,
      trimmed,
      attachments,
      images,
      quotes,
      driver,
      {
        priorTurns,
        hasPriorHistory,
        targetBackend,
        isProviderSwitch,
        handoffReason,
        fromModel,
        incomingTokens,
      },
    ).finally(() => {
      if (this.activeTurnPromiseBySession.get(session.id) === turnPromise) {
        this.activeTurnPromiseBySession.delete(session.id);
      }
      if (this.activeTurnBySession.get(session.id) === assistantTurn.id) {
        this.activeTurnBySession.delete(session.id);
      }
    });
    this.activeTurnPromiseBySession.set(session.id, turnPromise);
    void turnPromise;
    return session;
  }

  /**
   * Shows a turn the agent started by itself, such as Claude picking up the result of a command it
   * had left running. There is no user message; `attach` streams the turn into the callbacks.
   * Returns false when the session cannot take one now.
   */
  startBackgroundTurn(sessionId: string, attach: (callbacks: DriverCallbacks) => Promise<void>): boolean {
    const session = this.hydrateSession(sessionId);
    if (!session || (session.status !== 'idle' && session.status !== 'error')) return false;
    const priorTurns = [...session.turns];
    const assistantTurn: MessageTurn = {
      id: randomUUID(),
      role: 'assistant',
      content: '',
      thinking: '',
      toolCalls: [],
      subagents: [],
      model: session.model,
      effort: session.effort,
      mode: session.mode,
      status: 'streaming',
      createdAt: Date.now(),
    };
    session.turns.push(assistantTurn);
    session.status = 'running';
    session.updatedAt = Date.now();
    this.syncSessionSummary(session);
    this.scheduleSave(session.id);
    this.broadcast({
      type: 'turn:added',
      sessionId: session.id,
      turns: [toCompactTurn(assistantTurn, session.id)],
      status: session.status,
      numTurns: session.numTurns,
      updatedAt: session.updatedAt,
    });
    this.activeTurnBySession.set(session.id, assistantTurn.id);
    const driver: CliDriver = {
      ...this.getDriver(),
      sendPrompt: (_config, _prompt, _attachments, callbacks) => attach(callbacks),
    };
    const turnPromise = this.executeTurn(session, assistantTurn.id, assistantTurn, '', undefined, undefined, undefined, driver, {
      priorTurns,
      hasPriorHistory: false,
      targetBackend: this.resolveExistingConversationBackend(session, priorTurns) ?? this.resolveModelBackend(session.model),
      isProviderSwitch: false,
      handoffReason: 'session_resume_fallback',
      incomingTokens: 0,
    }).finally(() => {
      if (this.activeTurnPromiseBySession.get(session.id) === turnPromise) {
        this.activeTurnPromiseBySession.delete(session.id);
      }
      if (this.activeTurnBySession.get(session.id) === assistantTurn.id) {
        this.activeTurnBySession.delete(session.id);
      }
    });
    this.activeTurnPromiseBySession.set(session.id, turnPromise);
    return true;
  }

  private async executeTurn(
    session: Session,
    userTurnId: string,
    assistantTurn: MessageTurn,
    prompt: string,
    attachments: string[] | undefined,
    images: ImageAttachment[] | undefined,
    quotes: QuoteContext[] | undefined,
    driver: CliDriver,
    handoffMeta: {
      priorTurns: MessageTurn[];
      hasPriorHistory: boolean;
      targetBackend: SessionBackend;
      isProviderSwitch: boolean;
      handoffReason: ConversationHandoffReason;
      fromModel?: string;
      incomingTokens: number;
    },
  ): Promise<void> {
    let activeThinkingBlock: ThinkingBlock | null = null;
    let lastActivityTs = assistantTurn.createdAt;
    const isCompactCommand = /^\/compact(?:\s|$)/i.test(prompt);
    const turnModel = session.model;
    const prevContextUsed = session.contextUsage?.used;
    let contextUsageUpdated = false;
    const nextActivityTs = (candidate?: number): number => {
      const base = candidate ?? Date.now();
      lastActivityTs = Math.max(lastActivityTs + 1, base);
      return lastActivityTs;
    };
    const closeThinkingBlock = (): void => {
      if (activeThinkingBlock) {
        activeThinkingBlock.finishedAt = Date.now();
        activeThinkingBlock = null;
      }
    };

    const steerHook = {
      turnId: assistantTurn.id,
      onBeforeSteer: (): number => {
        closeThinkingBlock();
        this.flushDelta(session.id, assistantTurn.id);
        return nextActivityTs();
      },
    };
    this.activeTurnSteerHooks.set(session.id, steerHook);

    // --- Live mid-turn usage telemetry ---------------------------------------------------
    // The context panel used to refresh only when `turn:finished` arrived. We now stream
    // throttled `session:usage` ticks (≤ 4/s) carrying the running turn's token usage and the
    // current context occupancy, so the UI moves while the agent is still working.
    let liveTurnUsage: TokenUsage | undefined;
    let liveContextUsage: ContextUsage | undefined;
    let lastLiveUsageAt = 0;
    let liveUsageTimer: NodeJS.Timeout | undefined;
    let turnSettled = false;

    const contextWindowSize = (): number => {
      if (session.contextUsage && session.contextUsage.size > 0) return session.contextUsage.size;
      const fromModel = turnModel ? this.options?.getModelContextWindow?.(turnModel) : undefined;
      if (fromModel && fromModel > 0) return fromModel;
      return this.isSessionOpenAiModel(turnModel) ? 128_000 : 1_000_000;
    };

    // Occupancy at the start of the turn: the agent's last reported count when available,
    // otherwise a bounded checkpoint-aware char-based estimate of the conversation so far.
    const contextBaseTokens = (() => {
      if (session.contextUsage && session.contextUsage.used > 0) {
        // The reported count is a snapshot from before this prompt, so add the prompt itself.
        const assistantIdx = session.turns.findIndex((t) => t.id === assistantTurn.id);
        const promptTurn = assistantIdx > 0 ? session.turns[assistantIdx - 1] : undefined;
        const promptChars = promptTurn?.content?.length ?? 0;
        return session.contextUsage.used + Math.round(promptChars / CHARS_PER_TOKEN);
      }
      let startIdx = 0;
      let base = CONTEXT_ESTIMATE_BASE_TOKENS;
      for (let i = session.turns.length - 1; i >= 0; i -= 1) {
        const t = session.turns[i];
        if (t && t.id !== assistantTurn.id && t.compaction && t.status === 'done') {
          startIdx = i + 1;
          base =
            t.compaction.afterTokens && t.compaction.afterTokens > 0
              ? t.compaction.afterTokens
              : t.compaction.summaryTokens && t.compaction.summaryTokens > 0
                ? t.compaction.summaryTokens + CONTEXT_ESTIMATE_BASE_TOKENS
                : CONTEXT_ESTIMATE_BASE_TOKENS;
          break;
        }
      }
      let chars = 0;
      for (let i = startIdx; i < session.turns.length; i += 1) {
        const t = session.turns[i]!;
        if (t.id === assistantTurn.id) continue;
        chars += (t.content?.length ?? 0) + (t.thinking?.length ?? 0);
        if (t.steeredMessages?.length) {
          for (const sm of t.steeredMessages) {
            chars += sm.content?.length ?? 0;
          }
        }
        for (const tc of t.toolCalls) {
          chars += (tc.output?.length ?? 0) + (tc.diff?.length ?? 0) + 120;
        }
      }
      return Math.round(chars / CHARS_PER_TOKEN) + base;
    })();

    const toolIndexById = new Map<string, number>();
    const subagentIndexById = new Map<string, number>();
    let toolOutputDiffChars = 0;

    const streamedTurnChars = (): number =>
      (assistantTurn.content?.length ?? 0) +
      (assistantTurn.thinking?.length ?? 0) +
      toolOutputDiffChars;

    /**
     * Current context occupancy: the latest agent-reported count when it is ahead of the
     * streamed-character estimate, otherwise base occupancy + streamed output chars / 4.
     */
    const computeLiveContextUsage = (): ContextUsage | undefined => {
      const size = contextWindowSize();
      if (size <= 0) return undefined;
      const estimatedUsed = Math.min(
        size,
        contextBaseTokens + Math.round(streamedTurnChars() / CHARS_PER_TOKEN),
      );
      const reported = session.contextUsage;
      if (reported && reported.size > 0 && reported.used >= estimatedUsed) {
        return { used: reported.used, size: reported.size };
      }
      return { used: estimatedUsed, size, estimated: true };
    };

    const estimateStreamedUsage = (): TokenUsage | undefined => {
      const outputTokens = Math.round((assistantTurn.content?.length ?? 0) / CHARS_PER_TOKEN);
      const thinkingTokens = Math.round((assistantTurn.thinking?.length ?? 0) / CHARS_PER_TOKEN);
      if (outputTokens <= 0 && thinkingTokens <= 0) return undefined;
      return {
        inputTokens: 0,
        outputTokens,
        thinkingTokens,
        cacheReadTokens: 0,
        totalTokens: outputTokens + thinkingTokens,
      };
    };

    const publishLiveUsage = (): void => {
      liveUsageTimer = undefined;
      if (turnSettled || session.status === 'idle' || session.status === 'error') return;
      lastLiveUsageAt = Date.now();
      const usage = liveTurnUsage ?? estimateStreamedUsage();
      const estimated = liveTurnUsage === undefined && usage !== undefined;
      liveContextUsage = computeLiveContextUsage();
      session.liveUsage = usage ? { ...usage } : undefined;
      session.liveUsageEstimated = estimated ? true : undefined;
      session.liveContextUsage = liveContextUsage;
      this.broadcast({
        type: 'session:usage',
        sessionId: session.id,
        turnId: assistantTurn.id,
        ...(usage ? { liveUsage: usage } : {}),
        ...(estimated ? { liveUsageEstimated: true } : {}),
        ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
        ...(liveContextUsage ? { liveContextUsage } : {}),
      });
    };

    const scheduleLiveUsage = (force = false): void => {
      if (force) {
        if (liveUsageTimer) {
          clearTimeout(liveUsageTimer);
          liveUsageTimer = undefined;
        }
        publishLiveUsage();
        return;
      }
      const elapsed = Date.now() - lastLiveUsageAt;
      if (elapsed >= LIVE_USAGE_THROTTLE_MS) {
        if (liveUsageTimer) {
          clearTimeout(liveUsageTimer);
          liveUsageTimer = undefined;
        }
        publishLiveUsage();
        return;
      }
      if (!liveUsageTimer) {
        liveUsageTimer = setTimeout(publishLiveUsage, LIVE_USAGE_THROTTLE_MS - elapsed);
        liveUsageTimer.unref?.();
      }
    };

    const clearLiveUsage = (): void => {
      turnSettled = true;
      if (liveUsageTimer) {
        clearTimeout(liveUsageTimer);
        liveUsageTimer = undefined;
      }
      session.liveUsage = undefined;
      session.liveUsageEstimated = undefined;
      session.liveContextUsage = undefined;
      liveTurnUsage = undefined;
      liveContextUsage = undefined;
    };

    const systemPromptParts: string[] = [];
    if (session.injectUiGuidance !== false) {
      systemPromptParts.push(OPENUI_GUIDANCE);
    }
    if (this.options?.getWorkspaceNote) {
      try {
        const rawNote = await this.options.getWorkspaceNote(session.workspaceId);
        const formattedNote = rawNote ? formatWorkspaceNotesForSystemPrompt(rawNote) : undefined;
        if (formattedNote) {
          systemPromptParts.push(formattedNote);
        }
      } catch {
        // Non-fatal: never block a prompt turn if reading workspace notes fails
      }
    }
    const subagentGuidance = this.options?.getSubagentGuidance?.(session);
    if (subagentGuidance) {
      systemPromptParts.push(subagentGuidance);
    }
    const searchGuidance = this.options?.getSearchGuidance?.(session);
    if (searchGuidance) {
      systemPromptParts.push(searchGuidance);
    }
    if (this.options?.getSshGuidance) {
      try {
        const sshGuidance = await this.options.getSshGuidance(session);
        if (sshGuidance) {
          systemPromptParts.push(sshGuidance);
        }
      } catch {
        // Non-fatal: never block a prompt turn if reading SSH hosts fails
      }
    }
    const pendingHandoff = this.pendingHandoffBySession.get(session.id);
    if (pendingHandoff) {
      systemPromptParts.push(pendingHandoff);
    }
    const systemPromptAppend =
      systemPromptParts.length > 0 ? systemPromptParts.join('\n\n') : undefined;

    if (handoffMeta.isProviderSwitch) {
      await driver.closeSession(session.id).catch(() => undefined);
    }

    const canBuildConversationHandoff =
      handoffMeta.hasPriorHistory && !pendingHandoff && !isCompactCommand;
    const incomingPromptChars =
      prompt.length +
      (quotes
        ? quotes.reduce((sum, q) => sum + (q.text?.length ?? 0) + (q.source?.length ?? 0) + 48, 0)
        : 0);
    const buildHandoffNow = (): string | undefined => {
      const built = buildConversationHandoff({
        session,
        turns: handoffMeta.priorTurns,
        targetModel: turnModel,
        targetContextWindow: contextWindowSize(),
        isTargetOpenAiModel: handoffMeta.targetBackend === 'openai-compatible',
        compactionSettings: this.getEffectiveCompactionSettings(),
        reason: handoffMeta.handoffReason,
        fromModel: handoffMeta.fromModel,
        systemPromptAppendChars: systemPromptAppend?.length ?? 0,
        incomingPromptTokens: handoffMeta.incomingTokens,
        incomingPromptChars,
        activeSubagentSummary: this.options?.getActiveSubagentSummary?.(session.id),
      });
      return built?.text;
    };
    // Build eagerly when we already know a fresh ACP session will open (`!cliConversationId`, e.g.
    // provider switch, partial fork, or rewind), and pass a lazy builder when resuming so normal
    // same-backend continuations pay zero overhead unless `session/resume` falls back to `session/new`.
    const eagerConversationHandoff =
      canBuildConversationHandoff && !session.cliConversationId ? buildHandoffNow() : undefined;
    const lazyConversationHandoff =
      canBuildConversationHandoff && session.cliConversationId ? buildHandoffNow : undefined;

    const sessionHooks = this.createSessionHooks(session.id);

    await driver.sendPrompt(
      {
        sessionId: session.id,
        cwd: session.cwd,
        model: session.model,
        effort: session.effort,
        mode: session.mode,
        cliConversationId: session.cliConversationId,
        ...(systemPromptAppend ? { systemPromptAppend } : {}),
        ...(eagerConversationHandoff ? { conversationHandoff: eagerConversationHandoff } : {}),
        ...(lazyConversationHandoff ? { getConversationHandoff: lazyConversationHandoff } : {}),
        ...(images && images.length > 0 ? { images } : {}),
        ...(quotes && quotes.length > 0 ? { quotes } : {}),
        ...(session.additionalDirectories && session.additionalDirectories.length > 0
          ? { additionalDirectories: session.additionalDirectories }
          : {}),
      },
      prompt,
      attachments,
      {
        ...sessionHooks,
        onInit: (info) => {
          if (info.cliConversationId && info.cliConversationId !== session.cliConversationId) {
            session.cliConversationId = info.cliConversationId;
            session.cliConversationBackend = handoffMeta.targetBackend;
            this.emitPatch(session, { cliConversationId: session.cliConversationId });
          } else if (
            info.cliConversationId &&
            session.cliConversationBackend !== handoffMeta.targetBackend
          ) {
            session.cliConversationBackend = handoffMeta.targetBackend;
            this.scheduleSave(session.id, { indexDirty: false, delayMs: MID_TURN_SAVE_DEBOUNCE_MS });
          }
        },
        onTextDelta: (delta) => {
          closeThinkingBlock();
          assistantTurn.content += delta;
          this.queueDelta(session.id, assistantTurn.id, 'text', delta);
          scheduleLiveUsage();
        },
        onThinkingDelta: (delta) => {
          assistantTurn.thinking = (assistantTurn.thinking ?? '') + delta;
          scheduleLiveUsage();
          if (!activeThinkingBlock) {
            const cleaned = delta.replace(/^\s+/, '');
            if (!cleaned) return;
            activeThinkingBlock = {
              id: randomUUID(),
              content: cleaned,
              startedAt: nextActivityTs(),
            };
            if (!assistantTurn.thinkingBlocks) assistantTurn.thinkingBlocks = [];
            assistantTurn.thinkingBlocks.push(activeThinkingBlock);
            this.queueDelta(
              session.id,
              assistantTurn.id,
              'thinking',
              cleaned,
              activeThinkingBlock.id,
              activeThinkingBlock.startedAt,
            );
            return;
          }
          activeThinkingBlock.content += delta;
          this.queueDelta(
            session.id,
            assistantTurn.id,
            'thinking',
            delta,
            activeThinkingBlock.id,
            activeThinkingBlock.startedAt,
          );
        },
        onToolUpdate: (tool) => {
          const existingIdx = toolIndexById.get(tool.id);
          const prevTool = existingIdx !== undefined ? assistantTurn.toolCalls[existingIdx] : undefined;
          const prevChars = prevTool
            ? (prevTool.output?.length ?? 0) + (prevTool.diff?.length ?? 0)
            : 0;
          let normalizedTool = tool;
          if (tool.diff && (!tool.diffStats || tool.diff !== prevTool?.diff)) {
            const stats = computeDiffStats(tool.diff);
            if (stats) normalizedTool = { ...tool, diffStats: stats };
          }
          if (existingIdx !== undefined && prevTool) {
            normalizedTool = { ...normalizedTool, startedAt: prevTool.startedAt };
            assistantTurn.toolCalls[existingIdx] = normalizedTool;
          } else {
            closeThinkingBlock();
            this.flushDelta(session.id, assistantTurn.id);
            normalizedTool = { ...normalizedTool, startedAt: nextActivityTs(tool.startedAt) };
            toolIndexById.set(tool.id, assistantTurn.toolCalls.length);
            assistantTurn.toolCalls.push(normalizedTool);
          }
          const nextChars =
            (normalizedTool.output?.length ?? 0) + (normalizedTool.diff?.length ?? 0);
          toolOutputDiffChars += nextChars - prevChars;

          if (normalizedTool.status !== 'running' && normalizedTool.status !== 'waiting_permission') {
            closeThinkingBlock();
            this.flushDelta(session.id, assistantTurn.id);
            this.scheduleSave(session.id, { indexDirty: false, delayMs: MID_TURN_SAVE_DEBOUNCE_MS });
          }
          this.broadcast({
            type: 'tool:update',
            sessionId: session.id,
            turnId: assistantTurn.id,
            toolCall: toCompactToolCall(normalizedTool),
          });
          scheduleLiveUsage();
        },
        onSubagentUpdate: (subagent) => {
          const existingIdx = subagentIndexById.get(subagent.id);
          const prevSub = existingIdx !== undefined ? assistantTurn.subagents[existingIdx] : undefined;
          let normalizedSubagent = subagent;
          if (existingIdx !== undefined && prevSub) {
            normalizedSubagent = { ...subagent, startedAt: prevSub.startedAt };
            assistantTurn.subagents[existingIdx] = normalizedSubagent;
          } else {
            closeThinkingBlock();
            this.flushDelta(session.id, assistantTurn.id);
            normalizedSubagent = { ...subagent, startedAt: nextActivityTs(subagent.startedAt) };
            subagentIndexById.set(subagent.id, assistantTurn.subagents.length);
            assistantTurn.subagents.push(normalizedSubagent);
          }
          if (
            normalizedSubagent.status === 'done' ||
            normalizedSubagent.status === 'error' ||
            normalizedSubagent.status === 'canceled'
          ) {
            closeThinkingBlock();
            this.flushDelta(session.id, assistantTurn.id);
            this.scheduleSave(session.id, { indexDirty: false, delayMs: MID_TURN_SAVE_DEBOUNCE_MS });
          }
          this.broadcast({
            type: 'subagent:update',
            sessionId: session.id,
            turnId: assistantTurn.id,
            subagent: normalizedSubagent,
          });
        },
        onPlanUpdate: (plan) => {
          assistantTurn.plan = plan;
          this.flushDelta(session.id, assistantTurn.id);
          session.updatedAt = Date.now();
          this.scheduleSave(session.id, { indexDirty: false, delayMs: MID_TURN_SAVE_DEBOUNCE_MS });
          this.broadcast({
            type: 'turn:plan',
            sessionId: session.id,
            turnId: assistantTurn.id,
            plan,
            updatedAt: session.updatedAt,
          });
        },
        onContextUsage: (contextUsage) => {
          contextUsageUpdated = true;
          if (turnModel && contextUsage.size > 0) {
            this.options?.onModelContextWindow?.(turnModel, contextUsage.size);
          }
          // Detect native agy mid-turn auto-compaction drop so Graviton does not double-compact.
          const prevUsed = session.contextUsage?.used ?? 0;
          const prevSize = session.contextUsage?.size ?? 0;
          if (
            !isCompactCommand &&
            prevUsed >= 50_000 &&
            prevSize === contextUsage.size &&
            contextUsage.used < prevUsed * 0.6
          ) {
            const completedUserTurns = session.turns.filter(
              (t) => t.role === 'user' && t.status === 'done',
            ).length;
            recordNativeCompactionDrop(
              this.getCompactionState(session.id),
              contextUsage.used,
              completedUserTurns,
            );
          }
          if (
            session.contextUsage?.used !== contextUsage.used ||
            session.contextUsage?.size !== contextUsage.size
          ) {
            session.contextUsage = contextUsage;
            this.emitPatch(session, { contextUsage: session.contextUsage });
            scheduleLiveUsage();
          }
        },
        onTurnUsage: (turnUsage) => {
          liveTurnUsage = turnUsage;
          assistantTurn.usage = turnUsage;
          // Agent-reported usage arrives at most a few times per turn, so publish immediately
          // rather than risk throttling it away when the turn ends within the window.
          scheduleLiveUsage(true);
        },
        onPermissionRequest: (request) => {
          this.flushDelta(session.id, assistantTurn.id);
          return this.requestPermission(session.id, request);
        },
        onElicitationRequest: (request) => {
          this.flushDelta(session.id, assistantTurn.id);
          return this.requestElicitation(session.id, request);
        },
        onTurnComplete: (result) => {
          closeThinkingBlock();
          if (this.activeTurnSteerHooks.get(session.id) === steerHook) {
            this.activeTurnSteerHooks.delete(session.id);
          }
          if (liveUsageTimer) {
            clearTimeout(liveUsageTimer);
            liveUsageTimer = undefined;
          }
          const isCurrentActiveTurn =
            this.activeTurnBySession.get(session.id) === assistantTurn.id;
          const prevCliConvId = session.cliConversationId;
          if (result.cliConversationId) {
            session.cliConversationId = result.cliConversationId;
            session.cliConversationBackend = handoffMeta.targetBackend;
          }
          if (!assistantTurn.content && result.response) {
            assistantTurn.content = result.response;
          }
          if (isCompactCommand && result.status === 'done') {
            const usageBefore = result.usage
              ? (result.usage.inputTokens || 0) + (result.usage.cacheReadTokens || 0)
              : 0;
            const beforeTokens =
              prevContextUsed && prevContextUsed > 0
                ? prevContextUsed
                : usageBefore > 0
                  ? usageBefore
                  : undefined;
            const afterTokens =
              contextUsageUpdated && session.contextUsage?.used !== undefined
                ? session.contextUsage.used
                : undefined;
            const contextSize = session.contextUsage?.size;
            const summaryTokens =
              result.usage?.outputTokens && result.usage.outputTokens > 0
                ? result.usage.outputTokens
                : undefined;
            assistantTurn.compaction = {
              ...(beforeTokens !== undefined ? { beforeTokens } : {}),
              ...(afterTokens !== undefined ? { afterTokens } : {}),
              ...(contextSize !== undefined ? { contextSize } : {}),
              ...(summaryTokens !== undefined ? { summaryTokens } : {}),
            };
            // Manual /compact resets any paused auto-compaction circuit breaker.
            const st = this.getCompactionState(session.id);
            resetSessionCompactionBreaker(st);
            const completedUsers = session.turns.filter(
              (t) => t.role === 'user' && t.status === 'done',
            ).length;
            st.lastCompactedAt = Date.now();
            st.lastCompactedUserTurns = completedUsers;
            if (afterTokens !== undefined) st.lastAfterTokens = afterTokens;
            if (session.compactionPausedReason) {
              session.compactionPausedReason = undefined;
              this.emitPatch(session, { compactionPausedReason: undefined });
            }
          }
          if (pendingHandoff && result.status === 'done') {
            this.pendingHandoffBySession.delete(session.id);
          }
          if (result.status === 'done') {
            this.pendingHandoffReasonBySession.delete(session.id);
          }
          assistantTurn.status = result.status;
          assistantTurn.error = result.error;
          // End-of-turn reconciliation: the authoritative usage replaces any live mid-turn figure.
          const reportedLiveUsage = liveTurnUsage;
          assistantTurn.usage =
            result.usage ??
            reportedLiveUsage ??
            estimateStreamedUsage() ??
            assistantTurn.usage;
          assistantTurn.durationSeconds = result.durationSeconds;
          assistantTurn.finishedAt = Date.now();

          if (result.usage) {
            session.cumulativeUsage = addTokenUsage(session.cumulativeUsage, result.usage);
          } else if (reportedLiveUsage) {
            // Some agents only report usage mid-turn; fold the last reported value in exactly once.
            session.cumulativeUsage = addTokenUsage(session.cumulativeUsage, reportedLiveUsage);
          }

          // Only touch session-level running/live state when this turn is still the active turn
          // (prevents a late-settling canceled turn from clobbering a newer steered turn).
          if (isCurrentActiveTurn) {
            const finalContextUsage = session.contextUsage ?? liveContextUsage;
            clearLiveUsage();
            if (!session.contextUsage && finalContextUsage && finalContextUsage.size > 0) {
              session.contextUsage = finalContextUsage;
            }
            session.status = result.status === 'error' ? 'error' : 'idle';
            this.activeTurnBySession.delete(session.id);
          } else {
            turnSettled = true;
          }
          this.flushDelta(session.id, assistantTurn.id);

          if (session.cliConversationId && session.cliConversationId !== prevCliConvId) {
            this.emitPatch(session, { cliConversationId: session.cliConversationId });
          }

          session.updatedAt = Date.now();
          // Prune already-resolved permission/elicitation history on turn settle so payloads stay lean.
          const hadResolvedPerms = session.pendingPermissions.some((p) => Boolean(p.resolved));
          if (hadResolvedPerms) {
            session.pendingPermissions = session.pendingPermissions.filter((p) => !p.resolved);
          }
          const hadResolvedEl = (session.pendingElicitations ?? []).some((e) => Boolean(e.resolved));
          if (hadResolvedEl) {
            session.pendingElicitations = (session.pendingElicitations ?? []).filter(
              (e) => !e.resolved,
            );
          }
          // Reconcile any steers that were staged waiting for a permission prompt when this turn ended.
          const leftoverSteers = this.pendingSteersBySession.get(session.id);
          let promotedQueuedSteers: QueuedPrompt[] | undefined;
          if (leftoverSteers && leftoverSteers.length > 0) {
            const forThisTurn = leftoverSteers.filter((entry) => entry.turnId === assistantTurn.id);
            const others = leftoverSteers.filter((entry) => entry.turnId !== assistantTurn.id);
            if (others.length > 0) this.pendingSteersBySession.set(session.id, others);
            else this.pendingSteersBySession.delete(session.id);

            if (forThisTurn.length > 0) {
              const dropIds = new Set(forThisTurn.map((e) => e.message.id));
              if (assistantTurn.steeredMessages) {
                assistantTurn.steeredMessages = assistantTurn.steeredMessages.filter(
                  (m) => !dropIds.has(m.id),
                );
                if (assistantTurn.steeredMessages.length === 0) {
                  delete assistantTurn.steeredMessages;
                }
              }
              if (isCurrentActiveTurn && result.status === 'done') {
                promotedQueuedSteers = forThisTurn.map((e) => ({
                  id: e.message.id,
                  prompt: e.message.content,
                  ...(e.message.attachments?.length ? { attachments: e.message.attachments } : {}),
                  ...(e.message.images?.length ? { images: e.message.images } : {}),
                  ...(e.message.quotes?.length ? { quotes: e.message.quotes } : {}),
                  createdAt: e.message.createdAt,
                }));
                session.queuedPrompts = [...promotedQueuedSteers, ...(session.queuedPrompts ?? [])];
              }
            }
          }

          this.syncSessionSummary(session);
          this.syncSessionStats(session);
          this.scheduleSave(session.id, { indexDirty: true });
          this.broadcast({
            type: 'turn:finished',
            sessionId: session.id,
            turn: toCompactTurn(assistantTurn, session.id),
            status: session.status,
            cumulativeUsage: session.cumulativeUsage,
            ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
            updatedAt: session.updatedAt,
          });
          if (promotedQueuedSteers) {
            this.emitPatch(session, { queuedPrompts: session.queuedPrompts });
          }

          // Post-turn proactive auto-compaction OR reactive overflow recovery OR queue drain
          if (isCurrentActiveTurn && result.status === 'done') {
            let triggeredAutoCompact = false;
            if (!isCompactCommand && !isExcludedFromAutoCompaction(prompt)) {
              const settings = this.getEffectiveCompactionSettings();
              const state = this.getCompactionState(session.id);
              const decision = evaluateProactiveCompaction({
                session,
                settings,
                state,
                contextWindow: this.resolveSessionContextWindow(session),
                isOpenAiModel: this.isSessionOpenAiModel(session.model),
                phase: 'post_turn',
              });
              if (decision.shouldCompact) {
                triggeredAutoCompact = true;
                this.startCompactionTurn(session, {
                  trigger: 'auto_post_turn',
                  reason: decision.reason,
                });
              }
            }
            if (!triggeredAutoCompact) {
              this.drainQueuedPrompts(session);
            }
          } else if (isCurrentActiveTurn && result.status === 'error' && !isCompactCommand && prompt) {
            const overflow =
              result.errorKind === 'context_overflow'
                ? {
                    isOverflow: true,
                    observedContextWindow: result.observedContextWindow,
                    reason: result.error,
                  }
                : classifyContextOverflowError(result.error);
            if (overflow.isOverflow) {
              if (overflow.observedContextWindow) {
                this.recordObservedContextWindow(
                  session.id,
                  session.model,
                  overflow.observedContextWindow,
                );
              }
              const settings = this.getEffectiveCompactionSettings();
              const state = this.getCompactionState(session.id);
              if (
                settings.recoverOnOverflow &&
                session.autoCompaction !== 'off' &&
                !state.pausedReason &&
                !this.overflowRetriedTurnIds.has(userTurnId)
              ) {
                this.overflowRetriedTurnIds.add(userTurnId);
                const hasSideEffects = turnHasMutatingToolCalls(assistantTurn);
                if (!hasSideEffects && settings.autoRetryOnOverflow) {
                  const retryItem: QueuedPrompt = {
                    id: randomUUID(),
                    prompt,
                    ...(attachments && attachments.length > 0 ? { attachments } : {}),
                    ...(images && images.length > 0 ? { images } : {}),
                    ...(quotes && quotes.length > 0 ? { quotes } : {}),
                    createdAt: Date.now(),
                  };
                  session.queuedPrompts = [retryItem, ...(session.queuedPrompts ?? [])];
                  this.emitPatch(session, { queuedPrompts: session.queuedPrompts });
                  this.startCompactionTurn(session, {
                    trigger: 'auto_overflow',
                    reason: 'Context window limit exceeded — recovering and retrying prompt',
                    retriedPrompt: true,
                    failedPrompt: prompt,
                  });
                } else {
                  this.startCompactionTurn(session, {
                    trigger: 'auto_overflow',
                    reason: hasSideEffects
                      ? 'Context window limit exceeded after tool actions — compacted into a checkpoint'
                      : 'Context window limit exceeded — compacted into a checkpoint',
                    needsManualContinue: true,
                    failedPrompt: prompt,
                    skipDrain: hasSideEffects,
                  });
                }
              }
            }
          }
        },
      },
    );
  }

  getActiveAssistantTurnId(sessionId: string): string | undefined {
    const session = this.hydrateSession(sessionId);
    if (!session) return undefined;
    for (let i = session.turns.length - 1; i >= 0; i -= 1) {
      const t = session.turns[i];
      if (t && t.role === 'assistant' && t.status === 'streaming') return t.id;
    }
    for (let i = session.turns.length - 1; i >= 0; i -= 1) {
      const t = session.turns[i];
      if (t && t.role === 'assistant') return t.id;
    }
    return undefined;
  }

  upsertSubagentActivity(
    sessionId: string,
    subagent: SubagentActivity,
    turnId?: string,
  ): void {
    const session = this.hydrateSession(sessionId);
    if (!session) return;
    const targetTurnId = turnId ?? this.getActiveAssistantTurnId(sessionId);
    const turn = targetTurnId
      ? session.turns.find((t) => t.id === targetTurnId)
      : undefined;
    if (!turn) return;

    const idx = turn.subagents.findIndex((s) => s.id === subagent.id);
    let normalized = subagent;
    if (idx >= 0) {
      normalized = { ...subagent, startedAt: turn.subagents[idx]!.startedAt };
      turn.subagents[idx] = normalized;
    } else {
      this.flushDelta(session.id, turn.id);
      turn.subagents.push(normalized);
    }

    if (
      normalized.status === 'waiting' ||
      normalized.status === 'done' ||
      normalized.status === 'error' ||
      normalized.status === 'canceled'
    ) {
      this.scheduleSave(session.id, { indexDirty: false, delayMs: MID_TURN_SAVE_DEBOUNCE_MS });
    }

    this.broadcast({
      type: 'subagent:update',
      sessionId: session.id,
      turnId: turn.id,
      subagent: normalized,
    });
  }

  recordSubagentUsage(sessionId: string, record: SubagentUsageRecord): void {
    const session = this.hydrateSession(sessionId);
    if (!session) return;
    if (!session.subagentUsage) session.subagentUsage = [];
    session.subagentUsage.push(record);
    this.syncSessionStats(session);
    this.scheduleSave(session.id, { indexDirty: false, delayMs: MID_TURN_SAVE_DEBOUNCE_MS });
  }

  requestPermission(
    sessionId: string,
    request: PermissionRequest,
  ): Promise<{ optionId: string; kind: PermissionOption['kind'] }> {
    const session = this.hydrateSession(sessionId);
    if (!session) {
      return Promise.reject(new Error(`Session ${sessionId} not found`));
    }
    this.flushSessionDeltas(sessionId);
    session.status = 'waiting_permission';
    session.pendingPermissions.push(request);
    this.emitPatch(session, {
      status: session.status,
      pendingPermissions: session.pendingPermissions,
    });
    this.broadcast({
      type: 'permission:requested',
      sessionId: session.id,
      permission: request,
    });

    return new Promise((resolve, reject) => {
      this.pendingPermissions.set(request.id, { resolve, reject });
    });
  }

  resolvePermission(sessionId: string, permissionId: string, optionId: string): boolean {
    const session = this.hydrateSession(sessionId);
    if (!session) return false;
    const req = session.pendingPermissions.find((p) => p.id === permissionId);
    if (!req) return false;

    const opt = req.options.find((o) => o.optionId === optionId) ?? req.options[0];
    if (!opt) return false;

    req.resolved = {
      optionId: opt.optionId,
      kind: opt.kind,
      resolvedAt: Date.now(),
    };
    // Drop bulky diff preview (up to 24 KB) once the permission decision is made
    if (req.diffPreview !== undefined) {
      delete req.diffPreview;
    }

    const resolver = this.pendingPermissions.get(permissionId);
    if (resolver) {
      this.pendingPermissions.delete(permissionId);
      resolver.resolve({ optionId: opt.optionId, kind: opt.kind });
    }

    const stillWaiting =
      session.pendingPermissions.some((p) => !p.resolved) ||
      (session.pendingElicitations ?? []).some((e) => !e.resolved);
    session.status = stillWaiting ? 'waiting_permission' : 'running';
    this.broadcast({ type: 'permission:resolved', sessionId, permissionId, optionId: opt.optionId });
    this.emitPatch(session, {
      status: session.status,
      pendingPermissions: session.pendingPermissions,
    });
    if (!stillWaiting && this.pendingSteersBySession.get(sessionId)?.length) {
      void this.flushPendingSteers(session);
    }
    return true;
  }

  requestElicitation(
    sessionId: string,
    request: ElicitationRequest,
  ): Promise<ElicitationAnswerPayload> {
    const session = this.hydrateSession(sessionId);
    if (!session) {
      return Promise.reject(new Error(`Session ${sessionId} not found`));
    }
    this.flushSessionDeltas(sessionId);
    session.status = 'waiting_permission';
    if (!Array.isArray(session.pendingElicitations)) {
      session.pendingElicitations = [];
    }
    session.pendingElicitations.push(request);
    this.emitPatch(session, {
      status: session.status,
      pendingElicitations: session.pendingElicitations,
    });
    this.broadcast({
      type: 'elicitation:requested',
      sessionId: session.id,
      elicitation: request,
    });

    return new Promise((resolve, reject) => {
      this.pendingElicitations.set(request.id, { resolve, reject });
    });
  }

  resolveElicitation(
    sessionId: string,
    elicitationId: string,
    payload: ElicitationAnswerPayload,
  ): boolean {
    const session = this.hydrateSession(sessionId);
    if (!session) return false;
    const list = session.pendingElicitations ?? [];
    const req = list.find((e) => e.id === elicitationId);
    if (!req || req.resolved) return false;

    req.resolved = {
      action: payload.action,
      ...(payload.content ? { content: payload.content } : {}),
      resolvedAt: Date.now(),
    };

    const resolver = this.pendingElicitations.get(elicitationId);
    if (resolver) {
      this.pendingElicitations.delete(elicitationId);
      resolver.resolve(payload);
    }

    const stillWaiting =
      session.pendingPermissions.some((p) => !p.resolved) ||
      list.some((e) => !e.resolved);
    session.status = stillWaiting ? 'waiting_permission' : 'running';
    this.broadcast({
      type: 'elicitation:resolved',
      sessionId,
      elicitationId,
      action: payload.action,
    });
    this.emitPatch(session, {
      status: session.status,
      pendingElicitations: list,
    });
    if (!stillWaiting && this.pendingSteersBySession.get(sessionId)?.length) {
      void this.flushPendingSteers(session);
    }
    return true;
  }

  async cancelTurn(sessionId: string): Promise<boolean> {
    const session = this.hydrateSession(sessionId);
    if (!session) return false;

    this.pendingSteersBySession.delete(sessionId);
    this.activeTurnSteerHooks.delete(sessionId);

    if (session.status === 'compacting') {
      this.compactionCancelBySession.set(sessionId, true);
      this.options?.disarmBridgeEmergencyCompactTrim?.(sessionId);
    }

    // Cancel any waiting permission and elicitation promises so driver unblocks immediately
    for (const perm of session.pendingPermissions) {
      if (!perm.resolved) {
        const resolver = this.pendingPermissions.get(perm.id);
        if (resolver) {
          this.pendingPermissions.delete(perm.id);
          resolver.reject(new Error('Turn canceled'));
        }
      }
    }
    for (const el of session.pendingElicitations ?? []) {
      if (!el.resolved) {
        const resolver = this.pendingElicitations.get(el.id);
        if (resolver) {
          this.pendingElicitations.delete(el.id);
          resolver.reject(new Error('Turn canceled'));
        }
        el.resolved = { action: 'cancel', resolvedAt: Date.now() };
      }
    }

    const inflightTurnId = this.activeTurnBySession.get(sessionId);
    const inflightPromise = this.activeTurnPromiseBySession.get(sessionId);

    this.flushSessionDeltas(sessionId);
    await Promise.resolve(this.options?.onTurnCanceled?.(sessionId)).catch(() => undefined);
    await this.getDriver().cancelTurn(sessionId);
    if (inflightPromise) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          inflightPromise.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    // Only reset to idle if no newer turn superseded the canceled one while awaiting settlement.
    if (
      !inflightTurnId ||
      this.activeTurnBySession.get(sessionId) === undefined ||
      this.activeTurnBySession.get(sessionId) === inflightTurnId
    ) {
      session.status = 'idle';
      // Clear resolved/canceled prompts so they don't bloat the session payload.
      session.pendingPermissions = session.pendingPermissions.filter((p) => !p.resolved);
      session.pendingElicitations = (session.pendingElicitations ?? []).filter((e) => !e.resolved);
    }
    // Drop any live mid-turn telemetry so a canceled turn never leaves a stale panel behind.
    if (session.liveUsage || session.liveContextUsage || session.liveUsageEstimated) {
      session.liveUsage = undefined;
      session.liveUsageEstimated = undefined;
      session.liveContextUsage = undefined;
      this.broadcast({
        type: 'session:usage',
        sessionId: session.id,
        ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
      });
    }
    this.emitPatch(session, {
      status: session.status,
      pendingPermissions: session.pendingPermissions,
      pendingElicitations: session.pendingElicitations ?? [],
    });
    return true;
  }
}

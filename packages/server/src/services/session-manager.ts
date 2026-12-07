import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  OPENUI_GUIDANCE,
  addTokenUsage,
  computeCacheHitRate,
  emptyTokenUsage,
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
  type SessionSummary,
  type SlashCommandDescriptor,
  type SubagentActivity,
  type SubagentUsageRecord,
  type ThinkingBlock,
  type TokenUsage,
  type ToolCallDetails,
  type ToolCallItem,
  type WorkspaceStats,
} from '@graviton/shared';
import type { CliDriver } from '../drivers/types.js';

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

const SAVE_DEBOUNCE_MS = 500;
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
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) add += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) del += 1;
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
  const diffStats = diff !== undefined && diff.length > 0 ? computeDiffStats(diff) : tc.diffStats;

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

  return {
    ...rest,
    ...(compactParams ? { parameters: compactParams } : {}),
    ...(diffStats ? { diffStats } : {}),
    hasOutput,
    hasDiff,
    hasParameters,
  };
}

function toCompactTurn(turn: MessageTurn): MessageTurn {
  return {
    ...turn,
    toolCalls: turn.toolCalls.map(toCompactToolCall),
  };
}

/** Projects a full Session with compact tool calls while preserving turns, thinking, and user images. */
export function toCompactSession(session: Session): Session {
  return {
    ...session,
    turns: session.turns.map(toCompactTurn),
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

function extractDeletedSessionStats(s: Session): DeletedSessionStatsRecord | null {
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
    ensureModel(s.model).tokens += remainder;
    const fallbackDate = new Date(s.updatedAt || s.createdAt).toISOString().slice(0, 10);
    ensureDay(fallbackDate).tokens += remainder;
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

  // Skip recording completely empty sessions (no prompts, tool calls, or token usage)
  if (turns === 0 && toolCalls === 0 && usage.totalTokens === 0) {
    return null;
  }

  return {
    sessionId: s.id,
    workspaceId: s.workspaceId || 'default',
    model: s.model,
    deletedAt: Date.now(),
    turns,
    toolCalls,
    usage,
    byModel: [...modelMap.values()],
    byDay: [...dayMap.values()],
  };
}

export interface SessionManagerOptions {
  getDefaultModel?: () => { model?: string; effort?: ReasoningEffort };
  getModelContextWindow?: (modelId: string) => number | undefined;
  getWorkspaceNote?: (workspaceId: string) => Promise<string | undefined> | string | undefined;
  getSubagentGuidance?: (session: Session) => string | undefined;
  getSearchGuidance?: (session: Session) => string | undefined;
  onModeChanged?: (
    session: Session,
    prevMode: ExecutionMode,
    nextMode: ExecutionMode,
  ) => Promise<void> | void;
  onModelContextWindow?: (modelId: string, contextWindow: number) => void;
  onTurnCanceled?: (sessionId: string) => Promise<void> | void;
  onSessionDeleted?: (sessionId: string) => Promise<void> | void;
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly deletedSessionStats = new Map<string, DeletedSessionStatsRecord>();
  private readonly pendingPermissions = new Map<string, PendingPermissionResolver>();
  private readonly pendingElicitations = new Map<string, PendingElicitationResolver>();
  private readonly activeTurnBySession = new Map<string, string>();
  private readonly activeTurnPromiseBySession = new Map<string, Promise<void>>();
  private readonly dirtySessionIds = new Set<string>();
  private readonly deltaBatches = new Map<string, DeltaBatch>();
  private readonly sessionsDir: string;
  private readonly deletedStatsPath: string;
  private indexDirty = false;
  private deletedStatsDirty = false;
  private saveTimer?: NodeJS.Timeout;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    private readonly getDriver: () => CliDriver,
    private readonly broadcast: (event: ServerEvent) => void,
    private readonly options?: SessionManagerOptions,
  ) {
    this.sessionsDir = path.join(this.dataDir, 'sessions');
    this.deletedStatsPath = path.join(this.dataDir, 'deleted-session-stats.json');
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

    // Load per-session files from <dataDir>/sessions/*.json if present
    try {
      const entries = await readdir(this.sessionsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        try {
          const raw = await readFile(path.join(this.sessionsDir, entry.name), 'utf8');
          const parsed = JSON.parse(raw) as Session;
          if (parsed && typeof parsed.id === 'string') {
            this.sessions.set(parsed.id, normalizeLoadedSession(parsed));
          }
        } catch {
          // Skip unreadable individual session file
        }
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
          if (!this.sessions.has(s.id)) {
            this.sessions.set(s.id, normalizeLoadedSession(s));
            this.dirtySessionIds.add(s.id);
            imported += 1;
          }
        }
        if (imported > 0 || this.sessions.size > 0) {
          this.indexDirty = true;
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
            !this.sessions.has(rec.sessionId)
          ) {
            this.deletedSessionStats.set(rec.sessionId, rec);
          }
        }
      }
    } catch {
      // No deleted-session-stats.json yet
    }
  }

  private scheduleSave(sessionId?: string): void {
    if (sessionId) {
      this.dirtySessionIds.add(sessionId);
    }
    this.indexDirty = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.persistNow();
    }, SAVE_DEBOUNCE_MS);
  }

  private persistNow(): Promise<void> {
    const run = async () => {
      if (this.dirtySessionIds.size === 0 && !this.indexDirty && !this.deletedStatsDirty) return;
      const dirtyIds = [...this.dirtySessionIds];
      this.dirtySessionIds.clear();
      const needIndex = this.indexDirty;
      this.indexDirty = false;
      const needDeletedStats = this.deletedStatsDirty;
      this.deletedStatsDirty = false;
      try {
        await mkdir(this.sessionsDir, { recursive: true });
        for (const id of dirtyIds) {
          const session = this.sessions.get(id);
          if (!session) continue;
          const filePath = this.sessionFilePath(id);
          if (!filePath) continue;
          await writeFile(filePath, JSON.stringify(session), 'utf8');
        }
        if (needDeletedStats) {
          const tmpPath = `${this.deletedStatsPath}.tmp`;
          await writeFile(
            tmpPath,
            JSON.stringify([...this.deletedSessionStats.values()]),
            'utf8',
          );
          await rename(tmpPath, this.deletedStatsPath);
        }
        if (needIndex) {
          await writeFile(
            path.join(this.dataDir, 'sessions-index.json'),
            JSON.stringify(this.listSummaries()),
            'utf8',
          );
        }
      } catch {
        // Non-fatal persistence failure
      }
    };
    this.persistQueue = this.persistQueue.then(run, run);
    return this.persistQueue;
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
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
    this.scheduleSave(session.id);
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
    this.scheduleSave(session.id);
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
    const items = [...this.sessions.values()]
      .filter((s) => (!workspaceId || s.workspaceId === workspaceId))
      .sort((a, b) => b.updatedAt - a.updatedAt);

    return items.map((s) => ({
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
      pendingPermissionCount: s.pendingPermissions.filter((p) => !p.resolved).length,
      totalTokens: s.cumulativeUsage.totalTokens,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
  }

  get(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  getCompact(sessionId: string): Session | undefined {
    const session = this.sessions.get(sessionId);
    return session ? toCompactSession(session) : undefined;
  }

  getToolDetails(sessionId: string, turnId: string, toolId: string): ToolCallDetails | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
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
    this.sessions.set(session.id, session);
    this.emitSession(session);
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
      additionalDirectories: string[];
    }>,
  ): Promise<Session | undefined> {
    const session = this.sessions.get(sessionId);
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
    const source = this.sessions.get(sessionId);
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
    this.emitSession(cloned);
    return cloned;
  }

  async rewind(sessionId: string, upToTurnId: string): Promise<Session | undefined> {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;

    if (session.status === 'running' || session.status === 'waiting_permission') {
      await this.cancelTurn(sessionId);
    }

    const idx = session.turns.findIndex((t) => t.id === upToTurnId);
    if (idx >= 0) {
      session.turns = session.turns.slice(0, idx + 1);
    }
    session.pendingPermissions = [];
    session.pendingElicitations = [];
    session.numTurns = session.turns.filter((t) => t.role === 'user').length;
    session.status = 'idle';
    this.emitSession(session);
    return session;
  }

  getStats(workspaceId?: string): WorkspaceStats {
    const filtered = [...this.sessions.values()].filter(
      (s) => !workspaceId || s.workspaceId === workspaceId,
    );
    const deletedFiltered = [...this.deletedSessionStats.values()].filter(
      (r) => (!workspaceId || r.workspaceId === workspaceId) && !this.sessions.has(r.sessionId),
    );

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
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    for (let i = 13; i >= 0; i--) {
      const d = new Date(today.getTime() - i * 86_400_000);
      const iso = d.toISOString().slice(0, 10);
      dayMap.set(iso, { date: iso, turns: 0, tokens: 0 });
    }

    for (const s of filtered) {
      if (s.archived) archivedSessions += 1;

      inputTokens += s.cumulativeUsage.inputTokens;
      outputTokens += s.cumulativeUsage.outputTokens;
      thinkingTokens += s.cumulativeUsage.thinkingTokens;
      cacheReadTokens += s.cumulativeUsage.cacheReadTokens;
      totalTokens += s.cumulativeUsage.totalTokens;

      const wsEntry = ensureWorkspace(s.workspaceId || 'default');
      wsEntry.sessions += 1;
      wsEntry.tokens += s.cumulativeUsage.totalTokens;

      const sessionModelEntry = ensureModel(s.model);
      sessionModelEntry.sessionIds.add(s.id);

      let turnTokenSum = 0;
      for (const t of s.turns) {
        const turnModel = t.model || s.model;
        const mEntry = ensureModel(turnModel);
        mEntry.sessionIds.add(s.id);

        const dateKey = new Date(t.createdAt).toISOString().slice(0, 10);
        const dayEntry = dayMap.get(dateKey);

        if (t.role === 'user') {
          totalTurns += 1;
          mEntry.turns += 1;
          wsEntry.turns += 1;
          if (dayEntry) dayEntry.turns += 1;
        } else if (t.role === 'assistant') {
          totalToolCalls += t.toolCalls.length;
          const tTokens = t.usage?.totalTokens ?? 0;
          turnTokenSum += tTokens;
          mEntry.tokens += tTokens;
          if (dayEntry) dayEntry.tokens += tTokens;
        }
      }

      const remainder = s.cumulativeUsage.totalTokens - turnTokenSum;
      if (remainder > 0) {
        sessionModelEntry.tokens += remainder;
      }

      for (const sub of s.subagentUsage ?? []) {
        inputTokens += sub.inputTokens;
        outputTokens += sub.outputTokens;
        thinkingTokens += sub.thinkingTokens;
        cacheReadTokens += sub.cacheReadTokens;
        totalTokens += sub.totalTokens;
        totalToolCalls += sub.toolCalls;
        wsEntry.tokens += sub.totalTokens;

        const mEntry = ensureModel(sub.model);
        mEntry.sessionIds.add(s.id);
        mEntry.turns += 1;
        mEntry.tokens += sub.totalTokens;

        const dateKey = new Date(sub.timestamp).toISOString().slice(0, 10);
        const dayEntry = dayMap.get(dateKey);
        if (dayEntry) {
          dayEntry.tokens += sub.totalTokens;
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

    return {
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
  }

  async delete(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    await Promise.resolve(this.options?.onSessionDeleted?.(sessionId)).catch(() => undefined);
    await this.getDriver().closeSession(sessionId);
    this.clearSessionDeltas(sessionId);

    const archivedStats = extractDeletedSessionStats(session);
    if (archivedStats) {
      this.deletedSessionStats.set(sessionId, archivedStats);
      this.deletedStatsDirty = true;
    }

    this.sessions.delete(sessionId);
    this.dirtySessionIds.delete(sessionId);
    this.indexDirty = true;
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
    const sortedSessions = [...this.sessions.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );

    for (const session of sortedSessions) {
      for (const turn of session.turns) {
        if (turn.role !== 'user' && turn.role !== 'assistant') continue;
        const content = turn.content || '';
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
          role: turn.role,
          snippet,
          updatedAt: turn.finishedAt ?? turn.createdAt ?? session.updatedAt,
        });

        if (hits.length >= 30) {
          return hits;
        }
      }
    }

    return hits;
  }

  exportSessionMarkdown(sessionId: string): string {
    const session = this.sessions.get(sessionId);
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
    const session = this.sessions.get(sessionId);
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
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    const prev = session.queuedPrompts ?? [];
    const next = prev.filter((item) => item.id !== queueId);
    if (next.length !== prev.length) {
      session.queuedPrompts = next;
      this.emitPatch(session, { queuedPrompts: session.queuedPrompts });
    }
    return session;
  }

  async steerPrompt(
    sessionId: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
  ): Promise<Session> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const trimmed = prompt.trim();
    if (!trimmed) throw new Error('Prompt cannot be empty');

    if (session.status === 'running' || session.status === 'waiting_permission') {
      await this.cancelTurn(sessionId);
    }

    return this.sendPrompt(sessionId, trimmed, attachments, images, quotes);
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
  ): Promise<Session> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const trimmed = prompt.trim();
    if (!trimmed) throw new Error('Prompt cannot be empty');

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
    this.scheduleSave(session.id);
    this.broadcast({
      type: 'turn:added',
      sessionId: session.id,
      turns: [toCompactTurn(userTurn), toCompactTurn(assistantTurn)],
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
    const turnPromise = this.executeTurn(
      session,
      assistantTurn,
      trimmed,
      attachments,
      images,
      quotes,
      driver,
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

  private async executeTurn(
    session: Session,
    assistantTurn: MessageTurn,
    prompt: string,
    attachments: string[] | undefined,
    images: ImageAttachment[] | undefined,
    quotes: QuoteContext[] | undefined,
    driver: CliDriver,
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
      return 1_000_000;
    };

    // Occupancy at the start of the turn: the agent's last reported count when available,
    // otherwise a bounded char-based estimate of the conversation so far.
    const contextBaseTokens = (() => {
      if (session.contextUsage && session.contextUsage.used > 0) {
        // The reported count is a snapshot from before this prompt, so add the prompt itself.
        const assistantIdx = session.turns.findIndex((t) => t.id === assistantTurn.id);
        const promptTurn = assistantIdx > 0 ? session.turns[assistantIdx - 1] : undefined;
        const promptChars = promptTurn?.content?.length ?? 0;
        return session.contextUsage.used + Math.round(promptChars / CHARS_PER_TOKEN);
      }
      let chars = 0;
      for (const t of session.turns) {
        if (t.id === assistantTurn.id) continue;
        chars += (t.content?.length ?? 0) + (t.thinking?.length ?? 0);
        for (const tc of t.toolCalls) {
          chars += (tc.output?.length ?? 0) + (tc.diff?.length ?? 0) + 120;
        }
      }
      return Math.round(chars / CHARS_PER_TOKEN) + CONTEXT_ESTIMATE_BASE_TOKENS;
    })();

    const streamedTurnChars = (): number => {
      let chars = (assistantTurn.content?.length ?? 0) + (assistantTurn.thinking?.length ?? 0);
      for (const tc of assistantTurn.toolCalls) {
        chars += (tc.output?.length ?? 0) + (tc.diff?.length ?? 0);
      }
      return chars;
    };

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
    const systemPromptAppend =
      systemPromptParts.length > 0 ? systemPromptParts.join('\n\n') : undefined;

    await driver.sendPrompt(
      {
        sessionId: session.id,
        cwd: session.cwd,
        model: session.model,
        effort: session.effort,
        mode: session.mode,
        cliConversationId: session.cliConversationId,
        ...(systemPromptAppend ? { systemPromptAppend } : {}),
        ...(images && images.length > 0 ? { images } : {}),
        ...(quotes && quotes.length > 0 ? { quotes } : {}),
        ...(session.additionalDirectories && session.additionalDirectories.length > 0
          ? { additionalDirectories: session.additionalDirectories }
          : {}),
      },
      prompt,
      attachments,
      {
        onInit: (info) => {
          if (info.cliConversationId && info.cliConversationId !== session.cliConversationId) {
            session.cliConversationId = info.cliConversationId;
            this.emitPatch(session, { cliConversationId: session.cliConversationId });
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
          const idx = assistantTurn.toolCalls.findIndex((t) => t.id === tool.id);
          let normalizedTool = tool;
          if (idx >= 0) {
            normalizedTool = { ...tool, startedAt: assistantTurn.toolCalls[idx].startedAt };
            assistantTurn.toolCalls[idx] = normalizedTool;
          } else {
            closeThinkingBlock();
            this.flushDelta(session.id, assistantTurn.id);
            normalizedTool = { ...tool, startedAt: nextActivityTs(tool.startedAt) };
            assistantTurn.toolCalls.push(normalizedTool);
          }
          if (normalizedTool.status !== 'running' && normalizedTool.status !== 'waiting_permission') {
            closeThinkingBlock();
            this.flushDelta(session.id, assistantTurn.id);
            this.scheduleSave(session.id);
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
          const idx = assistantTurn.subagents.findIndex((s) => s.id === subagent.id);
          let normalizedSubagent = subagent;
          if (idx >= 0) {
            normalizedSubagent = { ...subagent, startedAt: assistantTurn.subagents[idx].startedAt };
            assistantTurn.subagents[idx] = normalizedSubagent;
          } else {
            closeThinkingBlock();
            this.flushDelta(session.id, assistantTurn.id);
            normalizedSubagent = { ...subagent, startedAt: nextActivityTs(subagent.startedAt) };
            assistantTurn.subagents.push(normalizedSubagent);
          }
          if (
            normalizedSubagent.status === 'done' ||
            normalizedSubagent.status === 'error' ||
            normalizedSubagent.status === 'canceled'
          ) {
            closeThinkingBlock();
            this.flushDelta(session.id, assistantTurn.id);
            this.scheduleSave(session.id);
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
          this.scheduleSave(session.id);
          this.broadcast({
            type: 'turn:plan',
            sessionId: session.id,
            turnId: assistantTurn.id,
            plan,
            updatedAt: session.updatedAt,
          });
        },
        onTitleUpdate: (title) => {
          const clean = title.trim();
          if (clean && clean !== session.title) {
            session.title = clean;
            this.emitPatch(session, { title: session.title });
          }
        },
        onModeUpdate: (mode) => {
          if (mode !== session.mode) {
            session.mode = mode;
            this.emitPatch(session, { mode: session.mode });
          }
        },
        onAvailableCommands: (commands: SlashCommandDescriptor[]) => {
          session.availableCommands = commands;
          this.emitPatch(session, { availableCommands: session.availableCommands });
        },
        onContextUsage: (contextUsage) => {
          contextUsageUpdated = true;
          if (turnModel && contextUsage.size > 0) {
            this.options?.onModelContextWindow?.(turnModel, contextUsage.size);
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
          if (liveUsageTimer) {
            clearTimeout(liveUsageTimer);
            liveUsageTimer = undefined;
          }
          const isCurrentActiveTurn =
            this.activeTurnBySession.get(session.id) === assistantTurn.id;
          const prevCliConvId = session.cliConversationId;
          if (result.cliConversationId) {
            session.cliConversationId = result.cliConversationId;
          }
          if (!assistantTurn.content && result.response) {
            assistantTurn.content = result.response;
          }
          if (isCompactCommand && result.status === 'done' && !assistantTurn.content.trim()) {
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
          this.scheduleSave(session.id);
          this.broadcast({
            type: 'turn:finished',
            sessionId: session.id,
            turn: toCompactTurn(assistantTurn),
            status: session.status,
            cumulativeUsage: session.cumulativeUsage,
            ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
            updatedAt: session.updatedAt,
          });

          // Auto-drain queued prompts when the active turn completes cleanly
          if (
            isCurrentActiveTurn &&
            result.status === 'done' &&
            session.queuedPrompts &&
            session.queuedPrompts.length > 0
          ) {
            const next = session.queuedPrompts.shift();
            if (next) {
              this.emitPatch(session, { queuedPrompts: session.queuedPrompts });
              setTimeout(() => {
                void this.sendPrompt(
                  session.id,
                  next.prompt,
                  next.attachments,
                  next.images,
                  next.quotes,
                );
              }, 150);
            }
          }
        },
      },
    );
  }

  getActiveAssistantTurnId(sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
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
    const session = this.sessions.get(sessionId);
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
      this.scheduleSave(session.id);
    }

    this.broadcast({
      type: 'subagent:update',
      sessionId: session.id,
      turnId: turn.id,
      subagent: normalized,
    });
  }

  recordSubagentUsage(sessionId: string, record: SubagentUsageRecord): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (!session.subagentUsage) session.subagentUsage = [];
    session.subagentUsage.push(record);
    this.scheduleSave(session.id);
  }

  requestPermission(
    sessionId: string,
    request: PermissionRequest,
  ): Promise<{ optionId: string; kind: PermissionOption['kind'] }> {
    const session = this.sessions.get(sessionId);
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
    const session = this.sessions.get(sessionId);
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
    return true;
  }

  requestElicitation(
    sessionId: string,
    request: ElicitationRequest,
  ): Promise<ElicitationAnswerPayload> {
    const session = this.sessions.get(sessionId);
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
    const session = this.sessions.get(sessionId);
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
    return true;
  }

  async cancelTurn(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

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
      await Promise.race([
        inflightPromise.catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
    }
    // Only reset to idle if no newer turn superseded the canceled one while awaiting settlement.
    if (
      !inflightTurnId ||
      this.activeTurnBySession.get(sessionId) === undefined ||
      this.activeTurnBySession.get(sessionId) === inflightTurnId
    ) {
      session.status = 'idle';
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

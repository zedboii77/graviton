import type {
  AutoCompactionSettings,
  AutoCompactionTiming,
  ContextUsage,
  ModelDescriptor,
  ReasoningEffort,
  Session,
  SlashCommandDescriptor,
  TokenUsage,
} from './types.js';

export const DEFAULT_AUTO_COMPACTION_SETTINGS: AutoCompactionSettings = {
  enabled: true,
  thresholdPercent: 80,
  reserveTokens: 24_000,
  timing: 'both',
  recoverOnOverflow: true,
  autoRetryOnOverflow: true,
  preserveWorkContext: true,
  applyToSubagents: true,
};

const VALID_COMPACTION_TIMINGS: ReadonlySet<AutoCompactionTiming> = new Set([
  'both',
  'post_turn',
  'pre_turn',
]);

/** Validates and clamps partial auto-compaction settings onto safe defaults. */
export function sanitizeAutoCompactionSettings(
  raw: unknown,
  base: AutoCompactionSettings = DEFAULT_AUTO_COMPACTION_SETTINGS,
): AutoCompactionSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base };
  }
  const obj = raw as Record<string, unknown>;
  const clampInt = (val: unknown, min: number, max: number, fallback: number): number => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, Math.round(val)));
  };

  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled;
  const thresholdPercent = clampInt(obj.thresholdPercent, 50, 95, base.thresholdPercent);
  const reserveTokens = clampInt(obj.reserveTokens, 4_000, 128_000, base.reserveTokens);
  const timing: AutoCompactionTiming =
    typeof obj.timing === 'string' && VALID_COMPACTION_TIMINGS.has(obj.timing as AutoCompactionTiming)
      ? (obj.timing as AutoCompactionTiming)
      : base.timing;
  const recoverOnOverflow =
    typeof obj.recoverOnOverflow === 'boolean' ? obj.recoverOnOverflow : base.recoverOnOverflow;
  const autoRetryOnOverflow =
    typeof obj.autoRetryOnOverflow === 'boolean'
      ? obj.autoRetryOnOverflow
      : base.autoRetryOnOverflow;
  const preserveWorkContext =
    typeof obj.preserveWorkContext === 'boolean'
      ? obj.preserveWorkContext
      : base.preserveWorkContext;
  const applyToSubagents =
    typeof obj.applyToSubagents === 'boolean' ? obj.applyToSubagents : base.applyToSubagents;

  let maxContextTokens = base.maxContextTokens;
  if (obj.maxContextTokens === null || obj.maxContextTokens === '' || obj.maxContextTokens === 0) {
    maxContextTokens = undefined;
  } else if (typeof obj.maxContextTokens === 'number' && Number.isFinite(obj.maxContextTokens)) {
    maxContextTokens = clampInt(obj.maxContextTokens, 16_000, 10_000_000, 250_000);
  }

  let openaiThresholdPercent = base.openaiThresholdPercent;
  if (obj.openaiThresholdPercent === null || obj.openaiThresholdPercent === '') {
    openaiThresholdPercent = undefined;
  } else if (
    typeof obj.openaiThresholdPercent === 'number' &&
    Number.isFinite(obj.openaiThresholdPercent)
  ) {
    openaiThresholdPercent = clampInt(obj.openaiThresholdPercent, 50, 95, thresholdPercent);
  }

  let customInstructions = base.customInstructions;
  if (obj.customInstructions === null) {
    customInstructions = undefined;
  } else if (typeof obj.customInstructions === 'string') {
    const trimmed = obj.customInstructions.trim().slice(0, 1_000);
    customInstructions = trimmed || undefined;
  }

  return {
    enabled,
    thresholdPercent,
    reserveTokens,
    ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
    timing,
    recoverOnOverflow,
    autoRetryOnOverflow,
    preserveWorkContext,
    ...(customInstructions ? { customInstructions } : {}),
    applyToSubagents,
    ...(openaiThresholdPercent !== undefined ? { openaiThresholdPercent } : {}),
  };
}

export interface EffectiveCompactionBudget {
  contextWindow: number;
  reserveTokens: number;
  safeCeilingTokens: number;
  thresholdPercent: number;
  thresholdTokens: number;
  effectiveThresholdPercent: number;
}

/**
 * Computes the effective compaction threshold in tokens and percent, factoring in:
 * - model window size (W)
 * - reserve headroom (clamped to <= 35% of W for smaller local models)
 * - percentage threshold (with optional OpenAI or per-session override)
 * - optional absolute soft token ceiling
 */
export function computeEffectiveCompactionBudget(input: {
  contextWindow: number;
  settings: AutoCompactionSettings;
  isOpenAiModel?: boolean;
  sessionThresholdPercent?: number;
}): EffectiveCompactionBudget {
  const contextWindow = Math.max(1_024, Math.round(input.contextWindow));
  const rawPct =
    input.sessionThresholdPercent ??
    (input.isOpenAiModel ? input.settings.openaiThresholdPercent : undefined) ??
    input.settings.thresholdPercent;
  const thresholdPercent = Math.min(95, Math.max(50, Math.round(rawPct)));
  const maxReserve = Math.floor(contextWindow * 0.35);
  const reserveTokens = Math.min(Math.max(0, Math.round(input.settings.reserveTokens)), maxReserve);
  const safeCeilingTokens = Math.max(1, contextWindow - reserveTokens);
  const pctTokens = Math.floor((contextWindow * thresholdPercent) / 100);
  const absCap =
    input.settings.maxContextTokens && input.settings.maxContextTokens > 0
      ? Math.round(input.settings.maxContextTokens)
      : undefined;
  const thresholdTokens = Math.max(
    1,
    Math.min(safeCeilingTokens, pctTokens, ...(absCap !== undefined ? [absCap] : [])),
  );
  const effectiveThresholdPercent = Math.min(
    99,
    Math.max(1, Math.round((thresholdTokens / contextWindow) * 100)),
  );
  return {
    contextWindow,
    reserveTokens,
    safeCeilingTokens,
    thresholdPercent,
    thresholdTokens,
    effectiveThresholdPercent,
  };
}

export function emptyTokenUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  };
}

/** Sums two usage records field by field (never negative). */
export function addTokenUsage(a: TokenUsage, b?: TokenUsage): TokenUsage {
  if (!b) return { ...a };
  const safe = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
  return {
    inputTokens: safe(a.inputTokens) + safe(b.inputTokens),
    outputTokens: safe(a.outputTokens) + safe(b.outputTokens),
    thinkingTokens: safe(a.thinkingTokens) + safe(b.thinkingTokens),
    cacheReadTokens: safe(a.cacheReadTokens) + safe(b.cacheReadTokens),
    totalTokens: safe(a.totalTokens) + safe(b.totalTokens),
  };
}

/** Token usage including the in-flight turn's live usage (which is not yet in `cumulativeUsage`). */
export function effectiveSessionUsage(session: Session | null | undefined): TokenUsage {
  if (!session) return emptyTokenUsage();
  return addTokenUsage(session.cumulativeUsage ?? emptyTokenUsage(), session.liveUsage);
}

/**
 * Cache hit rate in [0, 1].
 * In ACP, `inputTokens` is uncached input and `cacheReadTokens` is cached input,
 * so total prompt input is `inputTokens + cacheReadTokens`.
 */
export function computeCacheHitRate(inputTokens: number, cacheReadTokens: number): number {
  const uncached = Math.max(0, inputTokens);
  const cached = Math.max(0, cacheReadTokens);
  const totalInput = uncached + cached;
  return totalInput > 0 ? Math.min(1, cached / totalInput) : 0;
}

/**
 * Returns the live ACP context window usage when available, or a bounded char-based
 * estimate for legacy sessions saved before `usage_update` tracking (never cumulative billed tokens).
 */
export function estimateSessionContextUsage(
  session: Session | null | undefined,
  fallbackContextWindow: number,
): ContextUsage {
  const safeWindow = Math.max(1, fallbackContextWindow);
  if (!session) return { used: 0, size: safeWindow };

  const reported =
    session.contextUsage && session.contextUsage.size > 0
      ? {
          used: Math.max(0, session.contextUsage.used),
          size: session.contextUsage.size,
          ...(session.contextUsage.estimated ? { estimated: true } : {}),
          ...(session.contextUsage.source ? { source: session.contextUsage.source } : {}),
          ...(session.contextUsage.updatedAt ? { updatedAt: session.contextUsage.updatedAt } : {}),
        }
      : undefined;

  // While a turn is streaming the server may publish a live occupancy estimate. It grows with the
  // streamed output, so prefer it when it is ahead of the last agent-reported count.
  const live =
    session.liveContextUsage && session.liveContextUsage.size > 0
      ? session.liveContextUsage
      : undefined;
  if (
    live &&
    (session.status === 'running' ||
      session.status === 'waiting_permission' ||
      session.status === 'compacting')
  ) {
    if (!reported || live.used > reported.used) {
      return {
        used: Math.max(0, live.used),
        size: live.size,
        ...(live.estimated ? { estimated: true } : {}),
        ...(live.source ? { source: live.source } : {}),
        ...(live.updatedAt ? { updatedAt: live.updatedAt } : {}),
      };
    }
  }

  if (reported) return reported;
  if (live) {
    return {
      used: Math.max(0, live.used),
      size: live.size,
      ...(live.estimated ? { estimated: true } : {}),
      ...(live.source ? { source: live.source } : {}),
      ...(live.updatedAt ? { updatedAt: live.updatedAt } : {}),
    };
  }
  if (session.turns.length === 0) return { used: 0, size: safeWindow };

  // Start character estimation strictly after the most recent completed compaction checkpoint
  // so earlier compacted turns do not double-count into estimated context usage.
  let startIndex = 0;
  let baseTokens = 2_500;
  for (let i = session.turns.length - 1; i >= 0; i -= 1) {
    const turn = session.turns[i];
    if (turn && turn.compaction && turn.status === 'done') {
      startIndex = i + 1;
      baseTokens =
        turn.compaction.afterTokens && turn.compaction.afterTokens > 0
          ? turn.compaction.afterTokens
          : turn.compaction.summaryTokens && turn.compaction.summaryTokens > 0
            ? turn.compaction.summaryTokens + 2_500
            : 2_500;
      break;
    }
  }

  let chars = 0;
  for (let i = startIndex; i < session.turns.length; i += 1) {
    const t = session.turns[i]!;
    chars += (t.content?.length ?? 0) + (t.thinking?.length ?? 0);
    for (const tc of t.toolCalls) {
      chars += (tc.output?.length ?? 0) + (tc.diff?.length ?? 0) + 120;
    }
  }
  const estimated = Math.min(safeWindow, Math.round(chars / 4) + baseTokens);
  return { used: estimated, size: safeWindow, estimated: true, source: 'estimate' };
}

const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;

/** Namespace prefix applied to OpenAI-compatible model IDs when coexisting with a primary account. */
export const OPENAI_MODEL_PREFIX = 'openai:';

export function isOpenAiModelId(modelId?: string): boolean {
  return Boolean(modelId && modelId.startsWith(OPENAI_MODEL_PREFIX));
}

export function toOpenAiModelId(rawId: string): string {
  const clean = rawId.trim();
  if (!clean) return '';
  return clean.startsWith(OPENAI_MODEL_PREFIX) ? clean : `${OPENAI_MODEL_PREFIX}${clean}`;
}

export function stripOpenAiModelPrefix(modelId: string): string {
  return modelId.startsWith(OPENAI_MODEL_PREFIX)
    ? modelId.slice(OPENAI_MODEL_PREFIX.length)
    : modelId;
}

/** Namespace prefix of models served by the Claude CLI, so they never collide with agy's own Claude models. */
export const CLAUDE_MODEL_PREFIX = 'claude:';

export function isClaudeModelId(modelId?: string): boolean {
  return Boolean(modelId && modelId.startsWith(CLAUDE_MODEL_PREFIX));
}

export function toClaudeModelId(rawId: string): string {
  const clean = rawId.trim();
  return !clean || clean.startsWith(CLAUDE_MODEL_PREFIX) ? clean : `${CLAUDE_MODEL_PREFIX}${clean}`;
}

export function stripClaudeModelPrefix(modelId: string): string {
  return modelId.startsWith(CLAUDE_MODEL_PREFIX) ? modelId.slice(CLAUDE_MODEL_PREFIX.length) : modelId;
}

/** Splits a legacy or variant model ID (e.g. `gemini-4-neon-medium`) into its base ID and effort. */
export function splitModelEffortSuffix(
  modelId: string,
): { baseId: string; effort?: ReasoningEffort } {
  const match = modelId.match(EFFORT_SUFFIX_RE);
  if (!match) return { baseId: modelId };
  return {
    baseId: match[1],
    effort: match[2].toLowerCase() as ReasoningEffort,
  };
}

/** Finds a model descriptor by exact ID, OpenAI namespace/upstream ID, or primary-account effort-stripped base ID. */
export function findModelDescriptor(
  models: ModelDescriptor[],
  modelId: string | undefined,
): ModelDescriptor | undefined {
  if (!modelId || models.length === 0) return undefined;
  const exact = models.find((m) => m.id === modelId);
  if (exact) return exact;

  // Claude IDs are exact: an unknown one must never fall back to another provider's model.
  if (isClaudeModelId(modelId)) return undefined;

  if (isOpenAiModelId(modelId)) {
    const raw = stripOpenAiModelPrefix(modelId);
    return models.find(
      (m) =>
        m.provider === 'openai-compatible' &&
        (m.upstreamModelId === raw || m.id === raw),
    );
  }

  const primaryModels = models.filter((m) => m.provider !== 'openai-compatible' && m.provider !== 'claude');
  const { baseId } = splitModelEffortSuffix(modelId);
  if (baseId !== modelId) {
    const byBase = primaryModels.find((m) => m.id === baseId);
    if (byBase) return byBase;
  }
  const byPrimaryBase = primaryModels.find((m) => splitModelEffortSuffix(m.id).baseId === baseId);
  if (byPrimaryBase) return byPrimaryBase;

  // Legacy unprefixed OpenAI model ID saved in an older session
  return models.find(
    (m) => m.provider === 'openai-compatible' && (m.upstreamModelId === modelId || m.id === modelId),
  );
}

export const DEFAULT_MODELS: ModelDescriptor[] = [
  {
    id: 'gemini-4-neon-medium',
    label: 'Gemini 4 Neon',
    family: 'Gemini 4',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'medium',
    description: 'Frontier reasoning and coding model — balanced default for deep tasks',
    badge: 'Default',
  },
  {
    id: 'gemini-4-neon-xhigh',
    label: 'Gemini 4 Neon (XHigh)',
    family: 'Gemini 4',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'xhigh',
    description: 'Maximum reasoning depth for architecture, refactors, and tricky bugs',
    badge: 'Deep',
  },
  {
    id: 'gemini-helium-high',
    label: 'Gemini Helium',
    family: 'Gemini 4',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    description: 'Best-in-class intelligence with speed — built for high-frequency loops and parallel subagents',
    badge: 'New',
  },
  {
    id: 'gemini-4-hydrogen-medium',
    label: 'Gemini 4 Hydrogen',
    family: 'Gemini 4',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'medium',
    description: 'Fast, cost-efficient agentic worker model — ideal for subagents & rapid loops',
    badge: 'Fast',
  },
  {
    id: 'gemini-4-hydrogen-high',
    label: 'Gemini 4 Hydrogen (High)',
    family: 'Gemini 4',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    description: 'High-effort Hydrogen for fast multi-file edits and verification',
  },
  {
    id: 'gemini-4-carbon-high',
    label: 'Gemini 4 Carbon',
    family: 'Gemini 4',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    description: 'High-precision reasoning for complex planning and code audits',
  },
  {
    id: 'gemini-4-argon-high',
    label: 'Gemini 4 Argon',
    family: 'Gemini 4',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    description: '1M-context workhorse for large repositories (Gemini Enterprise only; deprecated in the Gemini API)',
  },
  {
    id: 'gemini-pro-orchestrator-neon',
    label: 'Orchestrator (Neon + Hydrogen)',
    family: 'Orchestrator',
    contextWindow: 1_000_000,
    efforts: ['medium', 'high'],
    defaultEffort: 'high',
    description: 'Plans with Gemini 4 Neon and delegates execution to Gemini 4 Hydrogen',
    badge: 'Multi-Model',
  },
  {
    id: 'gemini-pro-orchestrator',
    label: 'Orchestrator (Carbon + Hydrogen)',
    family: 'Orchestrator',
    contextWindow: 1_000_000,
    efforts: ['medium', 'high'],
    defaultEffort: 'high',
    description: 'Pairs Gemini 4 Carbon planner with Gemini 4 Hydrogen executor',
  },
  {
    id: 'gemini-3.8-flash-medium',
    label: 'Gemini 3.8 Flash',
    family: 'Gemini 3',
    contextWindow: 1_000_000,
    efforts: ['medium', 'high'],
    defaultEffort: 'medium',
    description: 'Lightweight legacy fast model for quick questions and scripting (Gemini Enterprise only)',
  },
];

export const ANTIGRAVITY_SLASH_COMMANDS: SlashCommandDescriptor[] = [
  {
    command: '/plan',
    category: 'Planning',
    description: 'Explore codebase, clarify requirements, and draft an implementation plan',
    argsHint: '[task]',
  },
  {
    command: '/grill-me',
    category: 'Planning',
    description: 'Interview you one question at a time to lock down design decisions',
    argsHint: '[task]',
  },
  {
    command: '/goal',
    category: 'Reasoning',
    description: 'Give agy an objective to pursue on its own until it verifies the goal is met (agy native goal)',
    argsHint: '<objective>',
  },
  {
    command: '/boost',
    category: 'Reasoning',
    description: 'Run on-demand multi-agent deep reasoning loop',
    argsHint: '<task>',
  },
  {
    command: '/swarm',
    category: 'Reasoning',
    description: 'Launch a swarm of named workers and a verifier on a shared board',
    argsHint: '<task>',
  },
  {
    command: '/cswarm',
    category: 'Reasoning',
    description:
      "Graviton's custom swarm — orchestrate configured custom-provider subagent workers (git worktrees + parallel execution)",
    argsHint: '<task>',
  },
  {
    command: '/teamwork',
    category: 'Reasoning',
    description: 'Start collaborative multi-agent team for long-horizon work',
    argsHint: '<task>',
  },
  {
    command: '/compact',
    category: 'Conversations',
    description: 'Summarize conversation into a compaction checkpoint to reclaim context',
    argsHint: '[message]',
  },
  {
    command: '/btw',
    category: 'Utilities',
    description: 'Ask a side question without interrupting the main thread',
    argsHint: '<query>',
  },
  {
    command: '/learn',
    category: 'Tools & Tasks',
    description: 'Capture session corrections as reusable rules or skills',
    argsHint: '[instruction]',
  },
  {
    command: '/diff',
    category: 'Utilities',
    description: 'Review workspace changes and recent turns',
    standaloneOnly: true,
  },
  {
    command: '/model',
    category: 'Configurations',
    description: 'Inspect or run a standalone model query via agy -p /model',
    standaloneOnly: true,
  },
  {
    command: '/usage',
    category: 'Utilities',
    description: 'Inspect current Antigravity model quota and usage',
    standaloneOnly: true,
  },
  {
    command: '/changelog',
    category: 'Utilities',
    description: 'Print Antigravity CLI release notes',
    standaloneOnly: true,
  },
];

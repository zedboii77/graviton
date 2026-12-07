import type {
  ContextUsage,
  ModelDescriptor,
  ReasoningEffort,
  Session,
  SlashCommandDescriptor,
  TokenUsage,
} from './types.js';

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
        }
      : undefined;

  // While a turn is streaming the server may publish a live occupancy estimate. It grows with the
  // streamed output, so prefer it when it is ahead of the last agent-reported count.
  const live =
    session.liveContextUsage && session.liveContextUsage.size > 0
      ? session.liveContextUsage
      : undefined;
  if (live && (session.status === 'running' || session.status === 'waiting_permission')) {
    if (!reported || live.used > reported.used) {
      return {
        used: Math.max(0, live.used),
        size: live.size,
        ...(live.estimated ? { estimated: true } : {}),
      };
    }
  }

  if (reported) return reported;
  if (live) {
    return {
      used: Math.max(0, live.used),
      size: live.size,
      ...(live.estimated ? { estimated: true } : {}),
    };
  }
  if (session.turns.length === 0) return { used: 0, size: safeWindow };
  let chars = 0;
  for (const t of session.turns) {
    chars += (t.content?.length ?? 0) + (t.thinking?.length ?? 0);
    for (const tc of t.toolCalls) {
      chars += (tc.output?.length ?? 0) + (tc.diff?.length ?? 0) + 120;
    }
  }
  const estimated = Math.min(safeWindow, Math.round(chars / 4) + 2500);
  return { used: estimated, size: safeWindow };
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

  if (isOpenAiModelId(modelId)) {
    const raw = stripOpenAiModelPrefix(modelId);
    return models.find(
      (m) =>
        m.provider === 'openai-compatible' &&
        (m.upstreamModelId === raw || m.id === raw),
    );
  }

  const primaryModels = models.filter((m) => m.provider !== 'openai-compatible');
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
    description: '1M-context workhorse for large repositories and cross-file analysis',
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
    description: 'Lightweight legacy fast model for quick questions and scripting',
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

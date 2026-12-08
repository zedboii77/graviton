import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  computeEffectiveCompactionBudget,
  estimateSessionContextUsage,
  type AutoCompactionSettings,
  type ContextUsage,
  type EffectiveCompactionBudget,
  type ImageAttachment,
  type MessageTurn,
  type QuoteContext,
  type Session,
} from '@graviton/shared';

const CHARS_PER_TOKEN = 4;
const TOKENS_PER_IMAGE_ESTIMATE = 1_600;
const TOKENS_PER_ATTACHMENT_ESTIMATE = 1_500;
const MAX_FOCUS_PROMPT_CHARS = 900;
const MAX_HANDOFF_CHARS = 12_000;

/** Minimum fractional reduction required for a compaction to count as effective when still over threshold. */
export const MIN_EFFECTIVE_REDUCTION_RATIO = 0.10;
/** Max consecutive failures or no-ops before tripping the per-session circuit breaker. */
export const COMPACTION_BREAKER_LIMIT = 2;

export interface ContextOverflowClassification {
  isOverflow: boolean;
  /** True context window disclosed by the upstream error, when parseable. */
  observedContextWindow?: number;
  /** Prompt/input token count reported by the upstream error, when parseable. */
  requestedTokens?: number;
  reason?: string;
}

const OVERFLOW_PATTERNS: ReadonlyArray<RegExp> = [
  /context_length_exceeded/i,
  /context[_ ]?window[_ ]?exceeded/i,
  /maximum context length/i,
  /prompt is too long/i,
  /input length and .*max_tokens.*exceed/i,
  /exceeds? (?:the )?(?:maximum|model'?s?) (?:number of )?(?:context |input )?tokens/i,
  /input token count .* exceeds/i,
  /token count .* exceeds .* limit/i,
  /too many tokens/i,
  /request_too_large/i,
  /payload too large/i,
  /prompt tokens? .* exceed/i,
  /context limit exceeded/i,
  /reduce the length of the messages/i,
];

const NON_OVERFLOW_EXCLUSIONS: ReadonlyArray<RegExp> = [
  /rate[_ ]?limit/i,
  /tokens per minute/i,
  /requests per minute/i,
  /\btpm\b/i,
  /\brpm\b/i,
  /quota/i,
  /billing/i,
  /insufficient.*credits/i,
  /5-hour|5 hour|rolling/i,
];

function parseClampedWindow(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw.replace(/[,_\s]/g, ''), 10);
  if (!Number.isFinite(n) || n < 4_096 || n > 10_000_000) return undefined;
  return n;
}

/**
 * Classifies whether an upstream/ACP error indicates context-window overflow,
 * and extracts the true context window limit whenever the provider discloses it.
 */
export function classifyContextOverflowError(
  message: string | undefined,
  httpStatus?: number,
): ContextOverflowClassification {
  const rawText = (message ?? '').trim();
  const text = rawText.length > 4_096 ? rawText.slice(0, 4_096) : rawText;
  if (!text && httpStatus !== 413) {
    return { isOverflow: false };
  }
  // Never misclassify rate limits / TPM / quota exhaustion as context-window overflow.
  if (httpStatus === 429 || NON_OVERFLOW_EXCLUSIONS.some((re) => re.test(text))) {
    return { isOverflow: false };
  }

  const matched =
    httpStatus === 413 || OVERFLOW_PATTERNS.some((re) => re.test(text));
  if (!matched) {
    return { isOverflow: false };
  }

  let observedContextWindow: number | undefined;
  let requestedTokens: number | undefined;

  // Pattern 1: Anthropic / OpenRouter: "prompt is too long: 215432 tokens > 200000 maximum"
  const anthropicMatch = text.match(/(\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)\s*(?:maximum|max|limit)/i);
  if (anthropicMatch) {
    requestedTokens = parseClampedWindow(anthropicMatch[1]);
    observedContextWindow = parseClampedWindow(anthropicMatch[2]);
  }

  // Pattern 2: OpenAI / DeepSeek / vLLM: "maximum context length is 131072 tokens... resulted in 145000 tokens"
  if (!observedContextWindow) {
    const maxLenMatch = text.match(
      /(?:maximum context length|context window|max(?:imum)?(?: input)? tokens?(?: limit)?|limit)\s*(?:is|of|:|=|\()\s*(\d[\d,]*)/i,
    );
    observedContextWindow = parseClampedWindow(maxLenMatch?.[1]);
  }
  if (!requestedTokens) {
    const reqMatch = text.match(
      /(?:resulted in|requested|received|input token count\s*\(?|got)\s*(\d[\d,]*)\s*(?:tokens?)?/i,
    );
    requestedTokens = parseClampedWindow(reqMatch?.[1]);
  }

  return {
    isOverflow: true,
    ...(observedContextWindow ? { observedContextWindow } : {}),
    ...(requestedTokens ? { requestedTokens } : {}),
    reason: text.slice(0, 240) || 'Context window limit exceeded',
  };
}

const EXCLUDED_SLASH_CMD_RE = /^\/(?:compact|btw|usage|diff|model|changelog)(?:\s|$)/i;

/** Commands that should never trigger pre-turn or post-turn auto-compaction. */
export function isExcludedFromAutoCompaction(prompt: string): boolean {
  return EXCLUDED_SLASH_CMD_RE.test(prompt.trim());
}

/** Rough token estimate for an incoming prompt before it is sent to the agent. */
export function estimateIncomingPromptTokens(input: {
  prompt: string;
  attachments?: string[];
  quotes?: QuoteContext[];
  images?: ImageAttachment[];
}): number {
  let chars = input.prompt.length;
  if (input.quotes) {
    for (const q of input.quotes) {
      chars += (q.text?.length ?? 0) + (q.filePath?.length ?? 0) + 64;
    }
  }
  const imageTokens = (input.images?.length ?? 0) * TOKENS_PER_IMAGE_ESTIMATE;
  const attachmentTokens = (input.attachments?.length ?? 0) * TOKENS_PER_ATTACHMENT_ESTIMATE;
  return Math.round(chars / CHARS_PER_TOKEN) + imageTokens + attachmentTokens;
}

const MUTATING_TOOL_KINDS = new Set(['edit', 'command', 'mcp', 'subagent']);

/**
 * Returns true if the turn executed any tool call that may have mutated disk, git, or external state.
 * Read-only tools (`read`, `search`) and denied tool calls do not count as side effects.
 */
export function turnHasMutatingToolCalls(turn: MessageTurn): boolean {
  for (const tc of turn.toolCalls) {
    if (tc.status === 'denied') continue;
    if (tc.diff || tc.hasDiff) return true;
    if (MUTATING_TOOL_KINDS.has(tc.kind)) return true;
  }
  return false;
}

export interface SessionCompactionState {
  lastCompactedAt?: number;
  lastCompactedUserTurns?: number;
  lastAfterTokens?: number;
  lastObservedWindow?: number;
  consecutiveFailures: number;
  consecutiveNoOps: number;
  pausedReason?: string;
  /** Skip proactive triggers until user turn count reaches this number (set on user cancel). */
  suppressUntilUserTurns?: number;
}

export function createInitialCompactionState(): SessionCompactionState {
  return {
    consecutiveFailures: 0,
    consecutiveNoOps: 0,
  };
}

export function resetCompactionBreaker(state: SessionCompactionState): void {
  state.consecutiveFailures = 0;
  state.consecutiveNoOps = 0;
  state.pausedReason = undefined;
  state.suppressUntilUserTurns = undefined;
}

export interface CompactionOutcomeInput {
  succeeded: boolean;
  beforeTokens?: number;
  afterTokens?: number;
  thresholdTokens: number;
  contextWindow: number;
  userTurnCount: number;
  error?: string;
}

export function recordCompactionOutcome(
  state: SessionCompactionState,
  outcome: CompactionOutcomeInput,
): { breakerTripped: boolean; pausedReason?: string } {
  state.lastObservedWindow = outcome.contextWindow;
  if (!outcome.succeeded) {
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= COMPACTION_BREAKER_LIMIT) {
      state.pausedReason =
        `Auto-compaction paused after ${state.consecutiveFailures} consecutive failures` +
        (outcome.error ? ` (${outcome.error.slice(0, 120)})` : '') +
        '. Run manual compaction or click Resume to re-enable.';
      return { breakerTripped: true, pausedReason: state.pausedReason };
    }
    return { breakerTripped: false };
  }

  state.consecutiveFailures = 0;
  state.lastCompactedAt = Date.now();
  state.lastCompactedUserTurns = outcome.userTurnCount;
  if (outcome.afterTokens !== undefined && outcome.afterTokens >= 0) {
    state.lastAfterTokens = outcome.afterTokens;
  }

  // Detect no-op compactions: compaction finished, but context stayed at/above threshold AND freed < 10%.
  const before = outcome.beforeTokens ?? 0;
  const after = outcome.afterTokens;
  const stillOverThreshold = after !== undefined && after >= outcome.thresholdTokens;
  const minimalReduction =
    before > 0 && after !== undefined && (before - after) / before < MIN_EFFECTIVE_REDUCTION_RATIO;

  if (stillOverThreshold && minimalReduction) {
    state.consecutiveNoOps += 1;
    if (state.consecutiveNoOps >= COMPACTION_BREAKER_LIMIT) {
      state.pausedReason =
        'Auto-compaction paused because context could not be reduced below threshold (check large system prompts, MCP tools, or workspace notes).';
      return { breakerTripped: true, pausedReason: state.pausedReason };
    }
  } else {
    state.consecutiveNoOps = 0;
    state.pausedReason = undefined;
  }

  return { breakerTripped: false };
}

/** Records a native agy mid-turn compaction drop so Graviton does not immediately double-compact. */
export function recordNativeCompactionDrop(
  state: SessionCompactionState,
  afterTokens: number,
  userTurnCount: number,
): void {
  state.lastCompactedAt = Date.now();
  state.lastCompactedUserTurns = userTurnCount;
  state.lastAfterTokens = afterTokens;
  state.consecutiveNoOps = 0;
  state.consecutiveFailures = 0;
}

export interface CompactionEvalInput {
  session: Session;
  settings: AutoCompactionSettings;
  state: SessionCompactionState;
  contextWindow: number;
  isOpenAiModel: boolean;
  incomingTokens?: number;
  phase: 'post_turn' | 'pre_turn';
}

export interface CompactionEvalDecision {
  shouldCompact: boolean;
  reason?: string;
  budget: EffectiveCompactionBudget;
  occupancy: ContextUsage;
  /** True when the session has 0 turns yet incoming prompt/attachments alone exceed safe ceiling. */
  incomingTooLargeForEmptySession?: boolean;
}

export function isAutoCompactionEnabledForSession(
  session: Pick<Session, 'autoCompaction'>,
  settings: AutoCompactionSettings,
): boolean {
  if (session.autoCompaction === 'off') return false;
  if (session.autoCompaction === 'on') return true;
  return settings.enabled;
}

/**
 * Pure policy decision for proactive post-turn and pre-turn auto-compaction.
 */
export function evaluateProactiveCompaction(input: CompactionEvalInput): CompactionEvalDecision {
  const settings = input.settings ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
  const occupancy = estimateSessionContextUsage(input.session, input.contextWindow);
  const effectiveWindow = occupancy.size > 0 ? occupancy.size : input.contextWindow;
  const budget = computeEffectiveCompactionBudget({
    contextWindow: effectiveWindow,
    settings,
    isOpenAiModel: input.isOpenAiModel,
    sessionThresholdPercent: input.session.autoCompactionThresholdPercent,
  });

  if (!isAutoCompactionEnabledForSession(input.session, settings)) {
    return { shouldCompact: false, budget, occupancy };
  }

  if (input.state.pausedReason) {
    return { shouldCompact: false, budget, occupancy };
  }

  if (input.phase === 'post_turn' && settings.timing === 'pre_turn') {
    return { shouldCompact: false, budget, occupancy };
  }
  if (input.phase === 'pre_turn' && settings.timing === 'post_turn') {
    // Still allow pre-turn guard when switching to a smaller model put occupancy over safe ceiling!
    const projected = occupancy.used + (input.incomingTokens ?? 0);
    if (projected < budget.safeCeilingTokens) {
      return { shouldCompact: false, budget, occupancy };
    }
  }

  // Never proactively compact while permissions or elicitations are pending.
  if (
    input.session.pendingPermissions.some((p) => !p.resolved) ||
    (input.session.pendingElicitations ?? []).some((e) => !e.resolved)
  ) {
    return { shouldCompact: false, budget, occupancy };
  }

  const completedUserTurns = input.session.turns.filter(
    (t) => t.role === 'user' && t.status === 'done',
  ).length;

  const incoming = Math.max(0, input.incomingTokens ?? 0);
  if (completedUserTurns === 0) {
    if (input.phase === 'pre_turn' && incoming >= budget.safeCeilingTokens) {
      return {
        shouldCompact: false,
        budget,
        occupancy,
        incomingTooLargeForEmptySession: true,
      };
    }
    return { shouldCompact: false, budget, occupancy };
  }

  // Respect user cancel suppression window unless occupancy is already over hard safe ceiling.
  const projected = occupancy.used + incoming;
  const windowShrank =
    input.state.lastObservedWindow !== undefined && effectiveWindow < input.state.lastObservedWindow;

  if (
    input.state.suppressUntilUserTurns !== undefined &&
    completedUserTurns < input.state.suppressUntilUserTurns &&
    projected < budget.safeCeilingTokens &&
    !windowShrank
  ) {
    return { shouldCompact: false, budget, occupancy };
  }

  // Anti-loop cooldown: require at least 1 new user turn OR meaningful token growth OR smaller model switch.
  if (input.state.lastCompactedUserTurns !== undefined && !windowShrank) {
    const turnsSince = completedUserTurns - input.state.lastCompactedUserTurns;
    const minGrowth = Math.max(8_000, Math.round(effectiveWindow * 0.05));
    const grewEnough =
      input.state.lastAfterTokens !== undefined &&
      projected - input.state.lastAfterTokens >= minGrowth;
    if (turnsSince < 1 && !grewEnough && projected < budget.safeCeilingTokens) {
      return { shouldCompact: false, budget, occupancy };
    }
  }

  // Conservative gate when only a rough char estimate is available (no ACP or bridge reading yet).
  const isAuthoritative = !occupancy.estimated && occupancy.source !== 'estimate';
  const activeThreshold = isAuthoritative
    ? budget.thresholdTokens
    : Math.min(budget.safeCeilingTokens, Math.floor(effectiveWindow * 0.90));

  if (input.phase === 'post_turn') {
    if (occupancy.used >= activeThreshold) {
      const pct = Math.round((occupancy.used / effectiveWindow) * 100);
      return {
        shouldCompact: true,
        reason: `Context reached ${pct}% (${occupancy.used.toLocaleString('en-US')} / ${effectiveWindow.toLocaleString('en-US')} tokens)`,
        budget,
        occupancy,
      };
    }
    return { shouldCompact: false, budget, occupancy };
  }

  // Pre-turn check
  if (occupancy.used >= activeThreshold) {
    const pct = Math.round((occupancy.used / effectiveWindow) * 100);
    return {
      shouldCompact: true,
      reason: windowShrank
        ? `Model context window shrank (${pct}% of ${effectiveWindow.toLocaleString('en-US')} tokens used)`
        : `Context already at ${pct}% before sending prompt`,
      budget,
      occupancy,
    };
  }
  if (incoming > 0 && projected >= budget.safeCeilingTokens) {
    return {
      shouldCompact: true,
      reason: `Incoming prompt + context (~${projected.toLocaleString('en-US')} tokens) would exceed safe headroom`,
      budget,
      occupancy,
    };
  }

  return { shouldCompact: false, budget, occupancy };
}

/**
 * Builds the `/compact [focus]` instruction passed to ACP when auto-compacting.
 */
export function buildAutoCompactionPrompt(input: {
  session: Session;
  settings: AutoCompactionSettings;
  activeSubagentSummary?: string;
  explicitInstructions?: string;
}): string {
  const custom = (input.explicitInstructions ?? input.settings.customInstructions ?? '').trim();
  if (!input.settings.preserveWorkContext && !custom) {
    return '/compact';
  }

  const parts: string[] = [];
  if (input.settings.preserveWorkContext) {
    parts.push(
      'Preserve: active user goal, agreed decisions, exact modified/referenced file paths, unresolved errors, and remaining tasks.',
    );

    // Collect recently modified files from edit tool calls (most recent first, max 6)
    const editedFiles: string[] = [];
    const seen = new Set<string>();
    for (let i = input.session.turns.length - 1; i >= 0 && editedFiles.length < 6; i -= 1) {
      const turn = input.session.turns[i];
      if (!turn) continue;
      for (let j = turn.toolCalls.length - 1; j >= 0 && editedFiles.length < 6; j -= 1) {
        const tc = turn.toolCalls[j];
        if (!tc?.filePath || seen.has(tc.filePath)) continue;
        if (tc.kind === 'edit' || tc.diff || tc.hasDiff) {
          seen.add(tc.filePath);
          editedFiles.push(tc.filePath);
        }
      }
    }
    if (editedFiles.length > 0) {
      parts.push(`Edited files: ${editedFiles.join(', ')}.`);
    }

    // Collect unfinished plan steps from the most recent turn with a plan
    for (let i = input.session.turns.length - 1; i >= 0; i -= 1) {
      const plan = input.session.turns[i]?.plan;
      if (plan && plan.length > 0) {
        const openSteps = plan
          .filter((s) => s.status !== 'completed')
          .slice(0, 5)
          .map((s) => `${s.status === 'in_progress' ? '[in progress]' : '[pending]'} ${s.title}`);
        if (openSteps.length > 0) {
          parts.push(`Open plan steps: ${openSteps.join('; ')}.`);
        }
        break;
      }
    }

    if (input.activeSubagentSummary?.trim()) {
      parts.push(`Active subagents: ${input.activeSubagentSummary.trim()}.`);
    }
  }

  if (custom) {
    parts.push(custom);
  }

  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined) return '/compact';
  const bounded =
    joined.length > MAX_FOCUS_PROMPT_CHARS
      ? `${joined.slice(0, MAX_FOCUS_PROMPT_CHARS - 1)}…`
      : joined;
  return `/compact ${bounded}`;
}

/**
 * Tier-3 fallback: constructs a deterministic, bounded handoff summary from Graviton's
 * persisted session turns when native `/compact` and bridge-trimmed compaction both fail.
 */
export function buildSyntheticHandoffSummary(
  session: Session,
  options?: { customInstructions?: string; activeSubagentSummary?: string },
): string {
  const lines: string[] = [
    '<CONTEXT_HANDOFF>',
    'This session was automatically rolled over into a fresh context window after context overflow.',
    `Session title: ${session.title || 'Untitled session'}`,
    `Working directory: ${session.cwd}`,
  ];

  // Original user request
  const firstUser = session.turns.find((t) => t.role === 'user' && t.content.trim());
  if (firstUser) {
    lines.push('', '## Initial Goal', firstUser.content.trim().slice(0, 1_000));
  }

  // Modified files
  const editedFiles: string[] = [];
  const seenFiles = new Set<string>();
  for (const t of session.turns) {
    for (const tc of t.toolCalls) {
      if (tc.filePath && (tc.kind === 'edit' || tc.diff || tc.hasDiff) && !seenFiles.has(tc.filePath)) {
        seenFiles.add(tc.filePath);
        editedFiles.push(tc.filePath);
      }
    }
  }
  if (editedFiles.length > 0) {
    lines.push('', '## Modified Files', ...editedFiles.slice(-20).map((f) => `- ${f}`));
  }

  // Latest active plan
  for (let i = session.turns.length - 1; i >= 0; i -= 1) {
    const plan = session.turns[i]?.plan;
    if (plan && plan.length > 0) {
      lines.push(
        '',
        '## Current Plan',
        ...plan.map((p) => `- [${p.status}] ${p.title}`),
      );
      break;
    }
  }

  if (options?.activeSubagentSummary?.trim()) {
    lines.push('', '## Active Subagents', options.activeSubagentSummary.trim());
  }

  // Recent conversation tail (last 6 non-empty user/assistant turns)
  const recent = session.turns
    .filter((t) => (t.role === 'user' || t.role === 'assistant') && (t.content.trim() || t.error))
    .slice(-6);
  if (recent.length > 0) {
    lines.push('', '## Recent Conversation Excerpts');
    for (const t of recent) {
      const role = t.role === 'user' ? 'User' : 'Assistant';
      const body = t.content.trim()
        ? t.content.trim().slice(0, 1_200)
        : t.error
          ? `[Error: ${t.error.slice(0, 300)}]`
          : '';
      if (body) {
        lines.push(`### ${role}`, body);
      }
    }
  }

  if (options?.customInstructions?.trim()) {
    lines.push('', '## Standing Compaction Notes', options.customInstructions.trim().slice(0, 600));
  }

  lines.push('</CONTEXT_HANDOFF>');
  const full = lines.join('\n');
  if (full.length <= MAX_HANDOFF_CHARS) return full;
  return `${full.slice(0, MAX_HANDOFF_CHARS - 25)}\n[Handoff truncated]\n</CONTEXT_HANDOFF>`;
}

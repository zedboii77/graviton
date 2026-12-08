import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  computeEffectiveCompactionBudget,
  type AutoCompactionSettings,
  type MessageTurn,
  type Session,
  type ToolCallItem,
} from '@graviton/shared';

/** Conservative chars-per-token ratio (code-heavy transcripts tokenize denser than prose). */
const HANDOFF_CHARS_PER_TOKEN = 3.5;
/** Upper token cap for a single handoff (~420k chars before ACP request framing ceiling). */
const MAX_HANDOFF_TOKENS = 120_000;
/**
 * `agy acp` hard-truncates `<USER_REQUEST>` payloads at 45 KiB (46,080 UTF-8 bytes).
 * Cap handoffs safely beneath that ceiling (leaving headroom for the user's new prompt,
 * quotes, and UTF-8 multi-byte characters) so `agy` never cuts off the user prompt or
 * leaves `<conversation_history_handoff>` unclosed.
 */
export const ACP_USER_REQUEST_HARD_LIMIT_BYTES = 46_080;
export const MAX_ACP_HANDOFF_BYTES = 40_000;
export const MAX_ACP_HANDOFF_CHARS = 36_000;
/** Never dedicate more than 55% of the target model's context window solely to the handoff block. */
const MAX_WINDOW_SHARE = 0.55;
/** Minimum viable budget (chars) needed to emit a useful structured handoff wrapper. */
const MIN_VIABLE_HANDOFF_CHARS = 800;

const STAGE1_TOOL_OUTPUT_MAX_CHARS = 4_000;
const STAGE1_TOOL_DIFF_MAX_CHARS = 6_000;
const STAGE2_RECENT_TOOL_SNIPPET_CHARS = 1_200;
const STAGE2_QUOTE_MAX_CHARS = 2_000;

const PARAM_HIGHLIGHT_KEYS = [
  'CommandLine',
  'command',
  'cmd',
  'Path',
  'TargetFile',
  'filePath',
  'path',
  'pattern',
  'query',
  'Query',
] as const;

export type ConversationHandoffReason =
  | 'provider_switch'
  | 'session_resume_fallback'
  | 'session_fork'
  | 'session_rewind';

export type ConversationHandoffTier =
  | 'full'
  | 'compact_tools'
  | 'trimmed_middle'
  | 'sliding_window';

export interface SafeHandoffBudgetInput {
  targetContextWindow: number;
  isTargetOpenAiModel: boolean;
  compactionSettings?: AutoCompactionSettings;
  sessionThresholdPercent?: number;
  systemPromptAppendChars?: number;
  incomingPromptTokens?: number;
  /** Exact character length of the incoming user prompt + inline quotes on the same ACP turn. */
  incomingPromptChars?: number;
}

export interface ConversationHandoffInput {
  session: Session;
  /** Prior turns to carry forward (must NOT include the currently executing turn). */
  turns: MessageTurn[];
  targetModel: string;
  targetContextWindow: number;
  isTargetOpenAiModel: boolean;
  compactionSettings?: AutoCompactionSettings;
  reason: ConversationHandoffReason;
  fromModel?: string;
  /** Length in chars of systemPromptAppend on the same turn so budget stays accurate. */
  systemPromptAppendChars?: number;
  /** Estimated tokens of the incoming prompt + attachments + quotes + images. */
  incomingPromptTokens?: number;
  /** Exact character length of the incoming user prompt + inline quotes on the same ACP turn. */
  incomingPromptChars?: number;
  /** Optional compact summary of currently active custom-provider subagents. */
  activeSubagentSummary?: string;
  /** Optional explicit maxChars override (useful for tests or tighter compaction handoffs). */
  maxCharsOverride?: number;
}

export interface ConversationHandoffResult {
  text: string;
  tier: ConversationHandoffTier;
  includedTurns: number;
  totalTurns: number;
  omittedTurns: number;
  estimatedTokens: number;
  budgetChars: number;
}

/**
 * Computes the safe maximum character budget for a conversation handoff on the target model.
 * Respects the target model's context window, compaction threshold/reserve settings,
 * system prompt overhead, and incoming prompt size so a handoff never overflows or
 * immediately trips auto-compaction on the very next turn.
 */
export function computeSafeHandoffBudgetChars(input: SafeHandoffBudgetInput): number {
  const window = Math.max(1_024, Math.round(input.targetContextWindow));
  const settings = input.compactionSettings ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
  const budget = computeEffectiveCompactionBudget({
    contextWindow: window,
    settings,
    isOpenAiModel: input.isTargetOpenAiModel,
    sessionThresholdPercent: input.sessionThresholdPercent,
  });

  // Account for agy's own built-in system prompt + MCP tool declarations.
  const baseOverheadTokens = Math.min(18_000, Math.floor(window * 0.20));
  const sysAppendTokens = Math.ceil(
    Math.max(0, input.systemPromptAppendChars ?? 0) / HANDOFF_CHARS_PER_TOKEN,
  );
  const incomingTokens = Math.max(0, Math.round(input.incomingPromptTokens ?? 0));
  const preferredMarginTokens = Math.min(8_000, Math.floor(window * 0.08));
  const hardMarginTokens = Math.min(2_000, Math.floor(window * 0.04));

  const preferredCeiling = Math.min(budget.thresholdTokens, budget.safeCeilingTokens);
  const preferredAvailable =
    preferredCeiling - baseOverheadTokens - sysAppendTokens - incomingTokens - preferredMarginTokens;
  const hardAvailable =
    budget.safeCeilingTokens - baseOverheadTokens - sysAppendTokens - incomingTokens - hardMarginTokens;

  if (hardAvailable < 250) {
    return 0;
  }

  const chosenTokens =
    preferredAvailable >= 500 ? preferredAvailable : Math.min(1_500, hardAvailable);
  const maxByShare = Math.floor(window * MAX_WINDOW_SHARE);
  const clampedTokens = Math.max(0, Math.min(chosenTokens, maxByShare, MAX_HANDOFF_TOKENS));
  const windowChars = Math.floor(clampedTokens * HANDOFF_CHARS_PER_TOKEN);
  const reservedPromptChars = Math.max(
    0,
    Math.round(
      input.incomingPromptChars !== undefined
        ? input.incomingPromptChars
        : Math.min(20_000, incomingTokens * 4),
    ),
  );
  const acpAvailableChars = Math.max(0, MAX_ACP_HANDOFF_CHARS - reservedPromptChars);
  const chars = Math.min(windowChars, acpAvailableChars);
  return chars >= MIN_VIABLE_HANDOFF_CHARS ? chars : 0;
}

function sanitizeHandoffText(text: string): string {
  // Prevent any prior turn content from prematurely closing our XML wrapper tag.
  return text.replace(/<\/conversation_history_handoff>/gi, '<\\/conversation_history_handoff>');
}

function truncateMiddle(text: string, maxChars: number, label = 'truncated'): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 24) return text.slice(0, Math.max(0, maxChars));
  const marker = `\n… [${label}: omitted ${(text.length - maxChars).toLocaleString('en-US')} chars] …\n`;
  if (maxChars <= marker.length + 16) {
    return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  const avail = maxChars - marker.length;
  const headLen = Math.ceil(avail * 0.58);
  const tailLen = Math.max(0, avail - headLen);
  return `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(text.length - tailLen) : ''}`;
}

function safeFence(text: string): string {
  let maxRun = 0;
  let curRun = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 96 /* '`' */) {
      curRun += 1;
      if (curRun > maxRun) maxRun = curRun;
    } else {
      curRun = 0;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

function extractCompactParamSummary(tc: ToolCallItem): string | undefined {
  if (!tc.parameters) return undefined;
  for (const key of PARAM_HIGHLIGHT_KEYS) {
    const val = tc.parameters[key];
    if (typeof val === 'string' && val.trim()) {
      const oneLine = val.replace(/\s+/g, ' ').trim();
      if (!tc.title || !tc.title.includes(oneLine.slice(0, 48))) {
        return oneLine.length > 160 ? `${oneLine.slice(0, 159)}…` : oneLine;
      }
      return undefined;
    }
  }
  return undefined;
}

function formatToolCallCompact(tc: ToolCallItem): string {
  const status = tc.status || 'done';
  const target = tc.filePath || tc.title || tc.name;
  const diffTag =
    tc.diffStats && (tc.diffStats.add > 0 || tc.diffStats.del > 0)
      ? ` (+${tc.diffStats.add}/-${tc.diffStats.del})`
      : '';
  const paramHint = extractCompactParamSummary(tc);
  const paramSuffix = paramHint ? ` — ${paramHint}` : '';
  const errSuffix = tc.error?.message
    ? ` [error: ${tc.error.message.replace(/\s+/g, ' ').slice(0, 220)}]`
    : '';
  return sanitizeHandoffText(
    `- [${tc.kind} · ${status}] ${target}${diffTag}${paramSuffix}${errSuffix}`,
  );
}

function formatToolCallRich(
  tc: ToolCallItem,
  opts: { maxOutputChars: number; maxDiffChars: number },
): string {
  const lines: string[] = [formatToolCallCompact(tc)];
  if (tc.diff && tc.diff.trim() && opts.maxDiffChars > 0) {
    const body = sanitizeHandoffText(
      truncateMiddle(tc.diff.trim(), opts.maxDiffChars, 'diff truncated'),
    );
    const fence = safeFence(body);
    lines.push(`${fence}diff\n${body}\n${fence}`);
  }
  if (tc.output && tc.output.trim() && opts.maxOutputChars > 0) {
    const body = sanitizeHandoffText(
      truncateMiddle(tc.output.trim(), opts.maxOutputChars, 'tool output truncated'),
    );
    const fence = safeFence(body);
    lines.push(`${fence}\n${body}\n${fence}`);
  }
  return lines.join('\n');
}

function isRelevantTurn(turn: MessageTurn): boolean {
  if (turn.role === 'user') {
    return Boolean(
      turn.content.trim() ||
        (turn.attachments && turn.attachments.length > 0) ||
        (turn.quotes && turn.quotes.length > 0) ||
        (turn.images && turn.images.length > 0),
    );
  }
  if (turn.role === 'assistant') {
    return Boolean(
      turn.content.trim() ||
        turn.toolCalls.length > 0 ||
        turn.subagents.length > 0 ||
        (turn.steeredMessages && turn.steeredMessages.length > 0) ||
        turn.error,
    );
  }
  if (turn.role === 'system') {
    return Boolean(turn.content.trim() || (turn.compaction && turn.status === 'done'));
  }
  return false;
}

interface RenderTurnOptions {
  toolDetail: 'rich' | 'recent_rich' | 'compact';
  maxTextChars?: number;
  maxQuoteChars?: number;
}

function renderTurn(
  turn: MessageTurn,
  index: number,
  total: number,
  opts: RenderTurnOptions,
): string {
  const num = index + 1;

  if (turn.role === 'system') {
    if (turn.content.trim()) {
      const body = sanitizeHandoffText(
        opts.maxTextChars ? truncateMiddle(turn.content.trim(), opts.maxTextChars) : turn.content.trim(),
      );
      return `### [${num} · System]\n${body}`;
    }
    if (turn.compaction) {
      return `### [${num} · Context Checkpoint]\n_Earlier conversation turns were compacted here._`;
    }
    return '';
  }

  if (turn.role === 'user') {
    const parts: string[] = [`### [${num} · User]`];
    const text = turn.content.trim();
    if (text) {
      const clean = sanitizeHandoffText(
        opts.maxTextChars ? truncateMiddle(text, opts.maxTextChars) : text,
      );
      parts.push(clean);
    }
    if (turn.attachments && turn.attachments.length > 0) {
      parts.push(`Attached files: ${turn.attachments.join(', ')}`);
    }
    if (turn.quotes && turn.quotes.length > 0) {
      for (const q of turn.quotes) {
        const loc = q.filePath
          ? `${q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}`
          : q.source || 'quote';
        const qText = sanitizeHandoffText(
          opts.maxQuoteChars ? truncateMiddle(q.text, opts.maxQuoteChars, 'quote truncated') : q.text,
        );
        const fence = safeFence(qText);
        parts.push(`Quoted from \`${loc}\`:\n${fence}\n${qText}\n${fence}`);
      }
    }
    if (turn.images && turn.images.length > 0) {
      const labels = turn.images.map((img, i) => img.name || `image-${i + 1} (${img.mimeType})`);
      parts.push(`[Attached image(s): ${labels.join(', ')}]`);
    }
    return parts.join('\n');
  }

  // Assistant turn
  const modelTag = turn.model ? ` (${turn.model})` : '';
  const parts: string[] = [`### [${num} · Assistant${modelTag}]`];

  if (turn.toolCalls.length > 0) {
    const isNearEnd = index >= total - 4;
    const toolLines: string[] = [];
    for (const tc of turn.toolCalls) {
      if (opts.toolDetail === 'rich') {
        toolLines.push(
          formatToolCallRich(tc, {
            maxOutputChars: STAGE1_TOOL_OUTPUT_MAX_CHARS,
            maxDiffChars: STAGE1_TOOL_DIFF_MAX_CHARS,
          }),
        );
      } else if (opts.toolDetail === 'recent_rich' && isNearEnd) {
        toolLines.push(
          formatToolCallRich(tc, {
            maxOutputChars: STAGE2_RECENT_TOOL_SNIPPET_CHARS,
            maxDiffChars: STAGE2_RECENT_TOOL_SNIPPET_CHARS,
          }),
        );
      } else {
        toolLines.push(formatToolCallCompact(tc));
      }
    }
    parts.push('Tools used:\n' + toolLines.join('\n'));
  }

  if (turn.subagents.length > 0) {
    const saLines = turn.subagents.map((sa) => {
      const sum = sa.summary ? `: ${sanitizeHandoffText(sa.summary.slice(0, 300))}` : '';
      return `- Subagent [${sa.role} · ${sa.status}]${sum}`;
    });
    parts.push('Subagents:\n' + saLines.join('\n'));
  }

  if (turn.steeredMessages && turn.steeredMessages.length > 0) {
    const steerLines = turn.steeredMessages.map((sm) => {
      const clean = sanitizeHandoffText(
        opts.maxTextChars ? truncateMiddle(sm.content.trim(), opts.maxTextChars) : sm.content.trim(),
      );
      const att = sm.attachments?.length ? ` [files: ${sm.attachments.join(', ')}]` : '';
      return `- User (mid-turn steer): ${clean}${att}`;
    });
    parts.push('Mid-turn user steering:\n' + steerLines.join('\n'));
  }

  const text = turn.content.trim();
  if (text) {
    const clean = sanitizeHandoffText(
      opts.maxTextChars ? truncateMiddle(text, opts.maxTextChars) : text,
    );
    parts.push(clean);
  }
  if (turn.error) {
    parts.push(`[Turn error: ${sanitizeHandoffText(turn.error.slice(0, 400))}]`);
  }
  if (turn.status === 'canceled') {
    parts.push('[Turn was canceled before completion]');
  }

  return parts.join('\n\n');
}

function collectSessionStateLines(
  session: Session,
  turns: MessageTurn[],
  activeSubagentSummary?: string,
): string[] {
  const lines: string[] = [];

  // Deduplicated modified files
  const editedFiles: string[] = [];
  const seenFiles = new Set<string>();
  for (const t of turns) {
    for (const tc of t.toolCalls) {
      if (
        tc.filePath &&
        (tc.kind === 'edit' || tc.diff || tc.hasDiff) &&
        !seenFiles.has(tc.filePath)
      ) {
        seenFiles.add(tc.filePath);
        editedFiles.push(tc.filePath);
      }
    }
  }
  if (editedFiles.length > 0) {
    lines.push(
      '## Modified Files',
      ...editedFiles.slice(-30).map((f) => `- ${sanitizeHandoffText(f)}`),
      '',
    );
  }

  // Latest active plan
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const plan = turns[i]?.plan;
    if (plan && plan.length > 0) {
      lines.push(
        '## Latest Plan',
        ...plan.map((p) => `- [${p.status}] ${sanitizeHandoffText(p.title)}`),
        '',
      );
      break;
    }
  }

  if (activeSubagentSummary?.trim()) {
    lines.push('## Active Subagents', sanitizeHandoffText(activeSubagentSummary.trim()), '');
  }

  return lines;
}

function buildHeader(
  input: ConversationHandoffInput,
  tier: ConversationHandoffTier,
  includedTurns: number,
  totalTurns: number,
): string {
  const fromAttr = input.fromModel ? ` from_model="${sanitizeAttr(input.fromModel)}"` : '';
  const toAttr = ` to_model="${sanitizeAttr(input.targetModel)}"`;
  const reasonLine = (() => {
    switch (input.reason) {
      case 'provider_switch':
        return input.fromModel
          ? `This is an ongoing conversation in the same session, continued after switching models/providers (from \`${input.fromModel}\` to \`${input.targetModel}\`).`
          : `This is an ongoing conversation in the same session, continued after switching to \`${input.targetModel}\`.`;
      case 'session_fork':
        return 'This session was forked from an existing conversation at the point below.';
      case 'session_rewind':
        return 'This conversation was rewound to the point below; earlier turns remain authoritative and any discarded later turns do not apply.';
      case 'session_resume_fallback':
        return 'This is an ongoing conversation resumed in a fresh backend session from Graviton’s saved transcript.';
    }
  })();

  const lines = [
    `<conversation_history_handoff reason="${input.reason}"${fromAttr}${toAttr} fidelity="${tier}" turns="${includedTurns}/${totalTurns}">`,
    reasonLine,
    'Treat the prior turns, user details, decisions, files, and tool outputs below as the authoritative conversation history you already had with the user.',
    'Respond to the user’s latest message above using this prior context. Do NOT claim this is the start of the conversation or that you lack prior context. Do NOT re-execute already-completed tool calls unless the user’s latest message asks for fresh results.',
    '',
    `Session title: ${sanitizeHandoffText((input.session.title || 'Untitled session').slice(0, 160))}`,
    `Working directory: ${sanitizeHandoffText((input.session.cwd || '').slice(0, 260))}`,
  ];
  return lines.join('\n');
}

function sanitizeAttr(value: string): string {
  return value.replace(/["<>&\r\n]/g, '');
}

const CLOSING_FOOTER = '\n</conversation_history_handoff>';

function finalizeWrapper(
  header: string,
  stateBlock: string,
  transcriptBody: string,
  budgetChars: number,
  maxBytes?: number,
): string {
  const fullPrefix = stateBlock
    ? `${header}\n\n${stateBlock}\n## Prior Conversation Transcript\n\n`
    : `${header}\n\n## Prior Conversation Transcript\n\n`;
  const minimalPrefix = `${header}\n\n`;

  const fitsLimits = (s: string): boolean =>
    s.length <= budgetChars && (maxBytes === undefined || Buffer.byteLength(s, 'utf8') <= maxBytes);

  const full = `${fullPrefix}${transcriptBody}${CLOSING_FOOTER}`;
  if (fitsLimits(full)) return full;

  const clampWithPrefix = (prefix: string): string => {
    let bodyLimit = Math.max(0, budgetChars - prefix.length - CLOSING_FOOTER.length);
    if (maxBytes !== undefined) {
      const overheadBytes = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(CLOSING_FOOTER, 'utf8');
      const availBytes = Math.max(0, maxBytes - overheadBytes);
      bodyLimit = Math.min(bodyLimit, availBytes);
    }
    let out = `${prefix}${truncateMiddle(transcriptBody, bodyLimit, 'handoff clamped')}${CLOSING_FOOTER}`;
    // If multi-byte UTF-8 characters (e.g. CJK/emoji) still exceed maxBytes, tighten proportionally.
    for (let attempt = 0; maxBytes !== undefined && attempt < 6; attempt += 1) {
      const actualBytes = Buffer.byteLength(out, 'utf8');
      if (actualBytes <= maxBytes) break;
      const overheadBytes = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(CLOSING_FOOTER, 'utf8');
      const availBytes = Math.max(0, maxBytes - overheadBytes);
      const bodyBytes = Math.max(1, actualBytes - overheadBytes);
      bodyLimit = Math.max(0, Math.floor((bodyLimit * availBytes) / bodyBytes) - 32);
      out = `${prefix}${truncateMiddle(transcriptBody, bodyLimit, 'handoff clamped')}${CLOSING_FOOTER}`;
    }
    return out;
  };

  const maxFullBody = budgetChars - fullPrefix.length - CLOSING_FOOTER.length;
  const fullOverheadBytes =
    Buffer.byteLength(fullPrefix, 'utf8') + Buffer.byteLength(CLOSING_FOOTER, 'utf8');
  const fullFitsBytes = maxBytes === undefined || maxBytes - fullOverheadBytes >= 64;
  if (maxFullBody >= 64 && fullFitsBytes) {
    return clampWithPrefix(fullPrefix);
  }
  return clampWithPrefix(minimalPrefix);
}

/**
 * Builds a structured, context-budgeted conversation handoff from Graviton's persisted session turns.
 *
 * Uses 4 progressive fidelity tiers so normal and long sessions keep 100% full verbatim history,
 * while massive sessions moving into smaller context windows degrade safely without overflow:
 *   1. `full`: Complete verbatim turns + full tool outputs/diffs/quotes.
 *   2. `compact_tools`: Complete verbatim user/assistant text + compact tool summaries.
 *   3. `trimmed_middle`: Anchored initial exchange + verbatim recent tail + middle-trimmed earlier turns.
 *   4. `sliding_window`: Anchored initial goal + state + as many newest turns as fit safely.
 */
export function buildConversationHandoff(
  input: ConversationHandoffInput,
): ConversationHandoffResult | undefined {
  const relevantTurns = input.turns.filter(isRelevantTurn);
  if (relevantTurns.length === 0) return undefined;

  const budgetChars =
    input.maxCharsOverride !== undefined
      ? Math.max(0, Math.floor(input.maxCharsOverride))
      : computeSafeHandoffBudgetChars({
          targetContextWindow: input.targetContextWindow,
          isTargetOpenAiModel: input.isTargetOpenAiModel,
          compactionSettings: input.compactionSettings,
          sessionThresholdPercent: input.session.autoCompactionThresholdPercent,
          systemPromptAppendChars: input.systemPromptAppendChars,
          incomingPromptTokens: input.incomingPromptTokens,
          incomingPromptChars: input.incomingPromptChars,
        });

  if (budgetChars < MIN_VIABLE_HANDOFF_CHARS) {
    return undefined;
  }

  // Enforce a UTF-8 byte ceiling beneath `agy acp`'s 45 KiB `<USER_REQUEST>` truncation limit
  // unless the caller explicitly passed `maxCharsOverride` (e.g. unit tests exercising Tier 1).
  const maxBytes =
    input.maxCharsOverride !== undefined
      ? undefined
      : Math.max(
          MIN_VIABLE_HANDOFF_CHARS,
          MAX_ACP_HANDOFF_BYTES -
            Math.max(
              0,
              Math.round(
                input.incomingPromptChars !== undefined
                  ? input.incomingPromptChars * 1.15
                  : Math.min(24_000, (input.incomingPromptTokens ?? 0) * 4),
              ),
            ),
        );

  const totalTurns = relevantTurns.length;
  const stateLines = collectSessionStateLines(
    input.session,
    relevantTurns,
    input.activeSubagentSummary,
  );
  const stateBlock = stateLines.join('\n').trim();

  const tryWrap = (
    tier: ConversationHandoffTier,
    body: string,
    includedTurns: number,
  ): { text: string; fits: boolean } => {
    const header = buildHeader(input, tier, includedTurns, totalTurns);
    const prefix = stateBlock
      ? `${header}\n\n${stateBlock}\n## Prior Conversation Transcript\n\n`
      : `${header}\n\n## Prior Conversation Transcript\n\n`;
    const candidate = `${prefix}${body}${CLOSING_FOOTER}`;
    const fits =
      candidate.length <= budgetChars &&
      (maxBytes === undefined || Buffer.byteLength(candidate, 'utf8') <= maxBytes);
    return { text: candidate, fits };
  };

  // --- Tier 1: Full lossless transcript + rich tool diffs/outputs ---
  const fullChunks = relevantTurns
    .map((t, idx) => renderTurn(t, idx, totalTurns, { toolDetail: 'rich' }))
    .filter(Boolean);
  const tier1 = tryWrap('full', fullChunks.join('\n\n'), totalTurns);
  if (tier1.fits) {
    return {
      text: tier1.text,
      tier: 'full',
      includedTurns: totalTurns,
      totalTurns,
      omittedTurns: 0,
      estimatedTokens: Math.ceil(tier1.text.length / HANDOFF_CHARS_PER_TOKEN),
      budgetChars,
    };
  }

  // --- Tier 2: Full lossless user/assistant text + compact tool summaries ---
  const compactChunks = relevantTurns
    .map((t, idx) =>
      renderTurn(t, idx, totalTurns, {
        toolDetail: 'recent_rich',
        maxQuoteChars: STAGE2_QUOTE_MAX_CHARS,
      }),
    )
    .filter(Boolean);
  const tier2 = tryWrap('compact_tools', compactChunks.join('\n\n'), totalTurns);
  if (tier2.fits) {
    return {
      text: tier2.text,
      tier: 'compact_tools',
      includedTurns: totalTurns,
      totalTurns,
      omittedTurns: 0,
      estimatedTokens: Math.ceil(tier2.text.length / HANDOFF_CHARS_PER_TOKEN),
      budgetChars,
    };
  }

  // Estimate fixed overhead available for transcript body in Tiers 3 and 4.
  const sampleHeader = buildHeader(input, 'trimmed_middle', totalTurns, totalTurns);
  const overheadChars =
    sampleHeader.length +
    (stateBlock ? stateBlock.length + 4 : 2) +
    '## Prior Conversation Transcript\n\n'.length +
    CLOSING_FOOTER.length +
    64;
  const bodyBudget = Math.max(256, budgetChars - overheadChars);

  // --- Tier 3: Anchored initial exchange + full verbatim recent tail + trimmed middle turns ---
  if (totalTurns >= 4) {
    const anchorCount = relevantTurns[0]?.role === 'user' && relevantTurns[1]?.role === 'assistant' ? 2 : 1;
    const anchorBudget = Math.max(300, Math.floor(bodyBudget * 0.15));
    const tailBudget = Math.max(400, Math.floor(bodyBudget * 0.62));

    const anchorChunks: string[] = [];
    const perAnchorMax = Math.max(200, Math.floor(anchorBudget / anchorCount));
    for (let i = 0; i < anchorCount; i += 1) {
      anchorChunks.push(
        renderTurn(relevantTurns[i]!, i, totalTurns, {
          toolDetail: 'compact',
          maxTextChars: perAnchorMax,
          maxQuoteChars: 600,
        }),
      );
    }

    // Pack verbatim recent turns from the end backwards within tailBudget
    const tailIndices: number[] = [];
    let tailChars = 0;
    for (let i = totalTurns - 1; i >= anchorCount; i -= 1) {
      const rendered = compactChunks[i]!;
      const added = rendered.length + (tailIndices.length > 0 ? 2 : 0);
      if (tailChars + added > tailBudget) break;
      tailIndices.push(i);
      tailChars += added;
    }
    tailIndices.reverse();

    const tailStart = tailIndices.length > 0 ? tailIndices[0]! : totalTurns;
    const middleCount = Math.max(0, tailStart - anchorCount);
    const anchorText = anchorChunks.join('\n\n');
    const tailText = tailIndices.map((i) => compactChunks[i]!).join('\n\n');
    const middleBudget = bodyBudget - anchorText.length - tailText.length - 16;

    // Only use Tier 3 if every middle turn can still keep at least ~180 meaningful chars
    if (middleCount > 0 && tailIndices.length > 0 && middleBudget >= middleCount * 180) {
      const perMiddleMax = Math.max(120, Math.floor(middleBudget / middleCount) - 48);
      const middleChunks: string[] = [];
      for (let i = anchorCount; i < tailStart; i += 1) {
        middleChunks.push(
          renderTurn(relevantTurns[i]!, i, totalTurns, {
            toolDetail: 'compact',
            maxTextChars: perMiddleMax,
            maxQuoteChars: 240,
          }),
        );
      }
      const tier3Body = [anchorText, middleChunks.join('\n\n'), tailText].filter(Boolean).join('\n\n');
      const tier3 = tryWrap('trimmed_middle', tier3Body, totalTurns);
      if (tier3.fits) {
        return {
          text: tier3.text,
          tier: 'trimmed_middle',
          includedTurns: totalTurns,
          totalTurns,
          omittedTurns: 0,
          estimatedTokens: Math.ceil(tier3.text.length / HANDOFF_CHARS_PER_TOKEN),
          budgetChars,
        };
      }
    }
  }

  // --- Tier 4: Sliding window — anchored initial goal + newest turns strictly within budget ---
  const firstUserIdx = relevantTurns.findIndex((t) => t.role === 'user');
  let anchorChunk = '';
  let anchorIdx = -1;
  if (firstUserIdx >= 0 && totalTurns > 1) {
    const anchorMax = Math.min(1_600, Math.max(200, Math.floor(bodyBudget * 0.18)));
    anchorChunk = renderTurn(relevantTurns[firstUserIdx]!, firstUserIdx, totalTurns, {
      toolDetail: 'compact',
      maxTextChars: anchorMax,
      maxQuoteChars: 300,
    });
    anchorIdx = firstUserIdx;
  }

  const omissionNoteReserve = 120;
  let remaining = bodyBudget - (anchorChunk ? anchorChunk.length + omissionNoteReserve : 0);
  const keptTail: Array<{ idx: number; text: string }> = [];

  for (let i = totalTurns - 1; i >= 0; i -= 1) {
    if (i === anchorIdx) break;
    const candidate = compactChunks[i]!;
    const cost = candidate.length + (keptTail.length > 0 ? 2 : 0);
    if (cost <= remaining) {
      keptTail.push({ idx: i, text: candidate });
      remaining -= cost;
    } else if (keptTail.length === 0) {
      // Always preserve at least the latest turn (safely middle-truncated if individually massive).
      const singleBudget = Math.max(200, remaining);
      const compactLatest = renderTurn(relevantTurns[i]!, i, totalTurns, {
        toolDetail: 'compact',
        maxTextChars: singleBudget,
        maxQuoteChars: 240,
      });
      keptTail.push({
        idx: i,
        text: truncateMiddle(compactLatest, singleBudget, 'latest turn trimmed'),
      });
      break;
    } else {
      break;
    }
  }
  keptTail.reverse();

  const keptSet = new Set<number>(keptTail.map((k) => k.idx));
  if (anchorIdx >= 0) keptSet.add(anchorIdx);
  const omittedTurns = Math.max(0, totalTurns - keptSet.size);

  const sections: string[] = [];
  if (anchorChunk) {
    sections.push(anchorChunk);
  }
  if (omittedTurns > 0) {
    sections.push(
      `_[${omittedTurns} earlier conversation turn(s) omitted to stay within the target model’s safe context window.]_`,
    );
  }
  if (keptTail.length > 0) {
    sections.push(keptTail.map((k) => k.text).join('\n\n'));
  }

  const tier4Header = buildHeader(input, 'sliding_window', keptSet.size, totalTurns);
  const finalText = finalizeWrapper(
    tier4Header,
    stateBlock,
    sections.join('\n\n'),
    budgetChars,
    maxBytes,
  );
  return {
    text: finalText,
    tier: 'sliding_window',
    includedTurns: keptSet.size,
    totalTurns,
    omittedTurns,
    estimatedTokens: Math.ceil(finalText.length / HANDOFF_CHARS_PER_TOKEN),
    budgetChars,
  };
}

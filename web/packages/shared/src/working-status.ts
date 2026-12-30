import { findModelDescriptor, stripClaudeModelPrefix, stripOpenAiModelPrefix } from './catalog.js';
import type {
  MessageTurn,
  ModelDescriptor,
  Session,
  SwarmWorker,
  ToolCallItem,
} from './types.js';

export type WorkingPhase =
  | 'thinking'
  | 'exploring'
  | 'editing'
  | 'command'
  | 'subagent'
  | 'writing'
  | 'compacting'
  | 'waiting_permission';

export interface WorkingSnapshot {
  phase: WorkingPhase;
  /** Compact factual pill label, e.g. "Thinking", "Bash", "Edit", "2 agents". */
  phaseLabel: string;
  /** Active tool kind when executing a tool call. */
  toolKind?: ToolCallItem['kind'];
  /** Number of currently active subagents on this turn. */
  activeSubagentCount: number;
  /** Concise, conversational model name used in "{model} is …". */
  modelDisplayName: string;
  /** Full model label for tooltips and accessibility. */
  modelFullName: string;
  /** Raw model identifier for icon/family resolution. */
  modelId?: string;
  /** Matching model catalog descriptor, if available. */
  modelMeta?: ModelDescriptor;
  /** Epoch ms when the active work began. */
  startedAt: number;
  /** Active turn ID (used to stabilize clocks and phrase decks). */
  turnId?: string;
  /** True while an optimistic client turn is awaiting server reconciliation. */
  isOptimistic?: boolean;
}

/** Playful, phase-aware status predicates paired with "{modelName} {phrase}". */
export const WORKING_PHRASES: Readonly<Record<WorkingPhase, readonly string[]>> = {
  thinking: [
    'is scratching its head',
    'is discovering your secret stash',
    'is gaining new experience',
    'is consulting the rubber duck council',
    'is untangling quantum spaghetti',
    'is overclocking its last two brain cells',
    'is negotiating with a stray semicolon',
    'is squinting really hard at the problem',
    'is flipping through 10,000 mental sticky notes',
    'is summoning the ghost of Dijkstra',
    'is pondering the meaning of undefined',
    'is brewing a suspiciously strong espresso',
    'is staring into the void (and the void blinked)',
    'is connecting dots you did not know existed',
    'is pretending to understand that legacy file',
    'is doing mental parkour across the codebase',
    'is bribing the garbage collector',
    'is aligning the cosmic curly braces',
    'is reverse-engineering your master plan',
    'is silently judging a TODO from 2021',
    'is chasing a heisenbug in the dark',
    'is double-checking if 0 equals false',
    'is sharpening its favorite regular expression',
    'is folding spacetime for a cleaner solution',
    'is whispering sweet nothings to the compiler',
    'is rummaging for that one bright idea',
  ],
  exploring: [
    'is discovering your secret stash',
    'is snooping through your files (respectfully)',
    'is rummaging through the repo attic',
    'is excavating ancient git fossils',
    'is speed-reading your entire codebase',
    'is following breadcrumbs through imports',
    'is playing hide-and-seek with a helper',
    'is reading the fine print nobody reads',
    'is hunting down a mysterious constant',
    'is dusting off forgotten utility files',
    'is decoding cryptic variable names',
    'is rifling through your digital drawers',
  ],
  editing: [
    'is performing open-heart surgery on your code',
    'is crafting artisanal, locally-sourced syntax',
    'is gently nudging bits into place',
    'is painting happy little functions',
    'is carefully not breaking prod (probably)',
    'is rewriting history one diff at a time',
    'is polishing brackets until they sparkle',
    'is upgrading spaghetti to fine ravioli',
    'is typing furiously with invisible fingers',
    'is taping together a small masterpiece',
  ],
  command: [
    'is mashing keys like a movie hacker',
    'is crossing its fingers and running the command',
    'is feeding your CPU some fresh workloads',
    'is poking the shell to see if it pokes back',
    'is waiting for stdout to spill the tea',
    'is summoning the spirit of exit code 0',
    'is daring the test suite to complain',
    'is politely asking bash to cooperate',
    'is negotiating with the terminal',
  ],
  subagent: [
    'is herding a squad of tiny assistant bots',
    'is delegating like a seasoned manager',
    'is orchestrating a symphony of subagents',
    'is sending clones down the rabbit hole',
    'is running a quick stand-up with itself',
    'is synchronizing hive-mind frequencies',
    'is letting the helper bots do the heavy lifting',
  ],
  writing: [
    'is translating brainwaves into prose',
    'is putting a shiny bow on the answer',
    'is typesetting an Oscar-worthy reply',
    'is distilling pure wisdom into markdown',
    'is furiously scribbling down the verdict',
    'is crafting the grand reveal',
    'is gaining new experience',
    'is narrating its own triumph',
  ],
  compacting: [
    'is vacuum-sealing old memories',
    'is folding spacetime into a tidy pocket',
    'is tidying up the context window',
    'is squishing a novel into a crisp haiku',
    'is packing light for the next chapter',
    'is compressing lore into pure essence',
  ],
  waiting_permission: [
    'is waiting for your green light',
    'is holding the scissors until you nod',
    'paused at the velvet rope for your approval',
    'is waiting politely for your input',
  ],
};

/** Bonus phrases blended into long-running turns (>= 45s). */
export const MARATHON_WORKING_PHRASES: readonly string[] = [
  'is still cooking — do not open the oven yet',
  'is entering a deep philosophical trance',
  'is forging something legendary (takes a moment)',
  'is three layers deep in a dream within a dream',
  'is earning bonus XP for persistence',
  'is brewing the slow-drip director’s cut',
  'is refusing to settle for a mediocre answer',
];

/** Concise, factual fallback predicates when playful working status is disabled. */
export const SERIOUS_WORKING_PHRASES: Readonly<Record<WorkingPhase, string>> = {
  thinking: 'is thinking',
  exploring: 'is exploring the workspace',
  editing: 'is editing files',
  command: 'is running a command',
  subagent: 'is coordinating subagents',
  writing: 'is writing a response',
  compacting: 'is compacting context',
  waiting_permission: 'is waiting for your approval',
};

const TRAILING_EFFORT_PAREN_RE = /\s*\((?:low|medium|high|xhigh|max)\)\s*$/i;
const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;

/**
 * Formats a concise, natural-reading model name for working status prose
 * (e.g. "Gemini 4 Neon (XHigh)" -> "Gemini 4 Neon", "openai:deepseek/deepseek-r1" -> "deepseek-r1").
 */
export function formatWorkingModelName(
  modelId?: string | null,
  models?: ModelDescriptor[],
): { displayName: string; fullName: string; descriptor?: ModelDescriptor } {
  const rawId = modelId?.trim() || undefined;
  const descriptor = rawId && models ? findModelDescriptor(models, rawId) : undefined;
  const fullName =
    descriptor?.label?.trim() || (rawId ? stripClaudeModelPrefix(stripOpenAiModelPrefix(rawId)).trim() : '') || 'Agent';

  let displayName = fullName.replace(TRAILING_EFFORT_PAREN_RE, '').trim();
  if (!descriptor && displayName.includes('/')) {
    const tail = displayName.split('/').pop()?.trim();
    if (tail) displayName = tail;
  }
  if (!displayName) displayName = 'Agent';

  return { displayName, fullName, descriptor };
}

/** Combines a model display name and status predicate into a readable sentence fragment. */
export function formatWorkingLine(modelDisplayName: string, phrase: string): string {
  const model = modelDisplayName.trim() || 'Agent';
  const body = phrase.trim();
  return body ? `${model} ${body}` : model;
}

/**
 * Formats a live elapsed duration in milliseconds using fixed-width-friendly units:
 * - < 60s: `4.2s` (or `4s` when `tenths: false`)
 * - < 1h:  `1m 04s` (zero-padded seconds prevent horizontal jitter)
 * - >= 1h: `1h 02m 09s`
 */
export function formatElapsedClock(
  elapsedMs: number,
  options: { tenths?: boolean } = {},
): string {
  const tenths = options.tenths ?? true;
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;

  if (safeMs < 60_000) {
    if (tenths) {
      return `${(safeMs / 1000).toFixed(1)}s`;
    }
    return `${Math.floor(safeMs / 1000)}s`;
  }

  const totalSec = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad2 = (n: number) => String(n).padStart(2, '0');

  if (hours > 0) {
    return `${hours}h ${pad2(mins)}m ${pad2(secs)}s`;
  }
  return `${mins}m ${pad2(secs)}s`;
}

function findLatestRunningTool(turn?: MessageTurn): ToolCallItem | undefined {
  if (!turn || turn.toolCalls.length === 0) return undefined;
  let candidate: ToolCallItem | undefined;
  for (let i = turn.toolCalls.length - 1; i >= 0; i -= 1) {
    const tc = turn.toolCalls[i]!;
    if (tc.status === 'running' || tc.status === 'waiting_permission') {
      if (!candidate || tc.startedAt >= candidate.startedAt) {
        candidate = tc;
      }
    }
  }
  return candidate;
}

function phaseForTool(
  tool: ToolCallItem,
  activeSubagentCount: number,
): { phase: WorkingPhase; label: string } {
  switch (tool.kind) {
    case 'read':
      return { phase: 'exploring', label: 'Reading' };
    case 'search':
      return { phase: 'exploring', label: 'Searching' };
    case 'edit':
      return { phase: 'editing', label: 'Editing' };
    case 'command':
      return { phase: 'command', label: 'Bash' };
    case 'subagent':
      return {
        phase: 'subagent',
        label: activeSubagentCount > 1 ? `${activeSubagentCount} agents` : 'Subagent',
      };
    case 'mcp':
      return { phase: 'exploring', label: 'MCP' };
    default:
      return { phase: 'thinking', label: 'Working' };
  }
}

/**
 * Derives the current working state snapshot for an active chat session.
 * Returns `null` when the session is idle and no turn is streaming.
 */
export function deriveWorkingSnapshot(
  session: Session | null | undefined,
  models?: ModelDescriptor[],
  pendingSecretCount = 0,
  fallbackNow: number = Date.now(),
): WorkingSnapshot | null {
  if (!session) return null;

  let streamingTurn: MessageTurn | undefined;
  let streamingIdx = -1;
  for (let i = session.turns.length - 1; i >= 0; i -= 1) {
    if (session.turns[i]?.status === 'streaming') {
      streamingTurn = session.turns[i];
      streamingIdx = i;
      break;
    }
  }

  const isSessionBusy =
    session.status === 'running' ||
    session.status === 'compacting' ||
    session.status === 'waiting_permission';

  if (!isSessionBusy && !streamingTurn) {
    return null;
  }

  const rawModelId = streamingTurn?.model || session.model;
  const { displayName, fullName, descriptor } = formatWorkingModelName(rawModelId, models);

  const rawStartedAt = streamingTurn?.createdAt ?? session.updatedAt ?? fallbackNow;
  const startedAt =
    Number.isFinite(rawStartedAt) && rawStartedAt > 0
      ? Math.min(rawStartedAt, fallbackNow)
      : fallbackNow;

  const isOptimistic = Boolean(streamingTurn?.id?.startsWith('opt-'));
  const activeSubagentCount = streamingTurn
    ? streamingTurn.subagents.filter((s) => s.status === 'running').length
    : 0;

  const hasPendingSecret = pendingSecretCount > 0;
  const hasPendingElicitation = (session.pendingElicitations ?? []).some((e) => !e.resolved);
  const hasPendingPermission = session.pendingPermissions.some((p) => !p.resolved);

  if (
    session.status === 'waiting_permission' ||
    hasPendingSecret ||
    hasPendingElicitation ||
    hasPendingPermission
  ) {
    return {
      phase: 'waiting_permission',
      phaseLabel: hasPendingSecret
        ? 'Secret needed'
        : hasPendingElicitation
          ? 'Input needed'
          : 'Needs approval',
      activeSubagentCount,
      modelDisplayName: displayName,
      modelFullName: fullName,
      modelId: rawModelId,
      modelMeta: descriptor,
      startedAt,
      turnId: streamingTurn?.id,
      isOptimistic,
    };
  }

  const prevTurn = streamingIdx > 0 ? session.turns[streamingIdx - 1] : undefined;
  const isCompactCommand =
    streamingTurn?.role === 'system' && Boolean(streamingTurn.compaction)
      ? true
      : streamingTurn?.role === 'assistant' &&
        prevTurn?.role === 'user' &&
        COMPACT_CMD_RE.test(prevTurn.content.trim());

  if (session.status === 'compacting' || isCompactCommand) {
    return {
      phase: 'compacting',
      phaseLabel: 'Compacting',
      activeSubagentCount,
      modelDisplayName: displayName,
      modelFullName: fullName,
      modelId: rawModelId,
      modelMeta: descriptor,
      startedAt,
      turnId: streamingTurn?.id,
      isOptimistic,
    };
  }

  const runningTool = findLatestRunningTool(streamingTurn);
  if (runningTool) {
    const mapped = phaseForTool(runningTool, activeSubagentCount);
    return {
      phase: mapped.phase,
      phaseLabel: mapped.label,
      toolKind: runningTool.kind,
      activeSubagentCount,
      modelDisplayName: displayName,
      modelFullName: fullName,
      modelId: rawModelId,
      modelMeta: descriptor,
      startedAt,
      turnId: streamingTurn?.id,
      isOptimistic,
    };
  }

  if (activeSubagentCount > 0) {
    return {
      phase: 'subagent',
      phaseLabel: activeSubagentCount === 1 ? 'Subagent' : `${activeSubagentCount} agents`,
      toolKind: 'subagent',
      activeSubagentCount,
      modelDisplayName: displayName,
      modelFullName: fullName,
      modelId: rawModelId,
      modelMeta: descriptor,
      startedAt,
      turnId: streamingTurn?.id,
      isOptimistic,
    };
  }

  if (streamingTurn?.content && streamingTurn.content.trim().length > 0) {
    return {
      phase: 'writing',
      phaseLabel: 'Writing',
      activeSubagentCount: 0,
      modelDisplayName: displayName,
      modelFullName: fullName,
      modelId: rawModelId,
      modelMeta: descriptor,
      startedAt,
      turnId: streamingTurn?.id,
      isOptimistic,
    };
  }

  const hasReasoning = Boolean(
    streamingTurn?.thinkingBlocks?.some((b) => b.content.trim().length > 0) ||
      streamingTurn?.thinking?.trim(),
  );

  return {
    phase: 'thinking',
    phaseLabel: hasReasoning ? 'Reasoning' : 'Thinking',
    activeSubagentCount: 0,
    modelDisplayName: displayName,
    modelFullName: fullName,
    modelId: rawModelId,
    modelMeta: descriptor,
    startedAt,
    turnId: streamingTurn?.id,
    isOptimistic,
  };
}

/**
 * Derives a compact working snapshot for an active Swarm worker inspector.
 * Returns `null` when the worker is not currently running.
 */
export function deriveWorkerWorkingSnapshot(
  worker: SwarmWorker | null | undefined,
  models?: ModelDescriptor[],
  fallbackNow: number = Date.now(),
): WorkingSnapshot | null {
  if (!worker || worker.status !== 'running') return null;

  const { displayName, fullName, descriptor } = formatWorkingModelName(worker.model, models);
  const labelName = worker.model ? displayName : worker.name || 'Worker';
  const step = (worker.currentStep || '').toLowerCase();

  let phase: WorkingPhase = 'thinking';
  let phaseLabel = 'Working';
  let toolKind: ToolCallItem['kind'] | undefined;

  if (/\b(?:bash|run|exec|test|npm|command|shell|terminal)\b/.test(step)) {
    phase = 'command';
    phaseLabel = 'Bash';
    toolKind = 'command';
  } else if (/\b(?:edit|write|patch|modify|update|refactor)\b/.test(step)) {
    phase = 'editing';
    phaseLabel = 'Editing';
    toolKind = 'edit';
  } else if (/\b(?:read|search|grep|rg|find|inspect|list|scan)\b/.test(step)) {
    phase = 'exploring';
    phaseLabel = 'Exploring';
    toolKind = 'search';
  } else if (/\bcompact/.test(step)) {
    phase = 'compacting';
    phaseLabel = 'Compacting';
  }

  const rawStarted = worker.startedAt ?? fallbackNow;
  const startedAt =
    Number.isFinite(rawStarted) && rawStarted > 0 ? Math.min(rawStarted, fallbackNow) : fallbackNow;

  return {
    phase,
    phaseLabel,
    toolKind,
    activeSubagentCount: 0,
    modelDisplayName: labelName,
    modelFullName: worker.model ? fullName : worker.name || 'Worker',
    modelId: worker.model,
    modelMeta: descriptor,
    startedAt,
    turnId: `worker:${worker.id}:${worker.turnCount ?? 0}`,
  };
}

function shuffleCopy<T>(items: readonly T[], rng: () => number): T[] {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

export const MARATHON_THRESHOLD_MS = 45_000;

/**
 * Stateful Fisher-Yates shuffle-bag phrase selector that guarantees zero immediate repeats,
 * blends in marathon quips for long-running turns, and falls back to crisp factual phrases
 * when playful mode is disabled.
 */
export class WorkingPhraseDeck {
  private readonly rng: () => number;
  private readonly queues = new Map<WorkingPhase, string[]>();
  private marathonQueue: string[] = [];
  private lastPhrase = '';
  private marathonDrawCounter = 0;

  constructor(rng: () => number = Math.random) {
    this.rng = rng;
  }

  reset(): void {
    this.queues.clear();
    this.marathonQueue = [];
    this.lastPhrase = '';
    this.marathonDrawCounter = 0;
  }

  next(phase: WorkingPhase, elapsedMs = 0, playful = true): string {
    if (!playful) {
      const serious = SERIOUS_WORKING_PHRASES[phase];
      this.lastPhrase = serious;
      return serious;
    }

    const canBlendMarathon =
      elapsedMs >= MARATHON_THRESHOLD_MS &&
      phase !== 'waiting_permission' &&
      phase !== 'compacting';

    if (canBlendMarathon) {
      this.marathonDrawCounter += 1;
      if (this.marathonDrawCounter % 3 === 0) {
        return this.drawFromMarathon();
      }
    }

    return this.drawFromPhase(phase);
  }

  private drawFromPhase(phase: WorkingPhase): string {
    const pool = WORKING_PHRASES[phase];
    if (pool.length === 0) return SERIOUS_WORKING_PHRASES[phase];
    if (pool.length === 1) {
      this.lastPhrase = pool[0]!;
      return pool[0]!;
    }

    let queue = this.queues.get(phase);
    if (!queue || queue.length === 0) {
      queue = shuffleCopy(pool, this.rng);
      // Avoid immediate back-to-back repeat across bag refills
      if (queue[queue.length - 1] === this.lastPhrase) {
        const swapIdx = Math.floor(this.rng() * (queue.length - 1));
        const lastIdx = queue.length - 1;
        const tmp = queue[lastIdx]!;
        queue[lastIdx] = queue[swapIdx]!;
        queue[swapIdx] = tmp;
      }
      this.queues.set(phase, queue);
    }

    let picked = queue.pop()!;
    if (picked === this.lastPhrase && queue.length > 0) {
      const alt = queue.pop()!;
      queue.unshift(picked);
      picked = alt;
    }
    this.lastPhrase = picked;
    return picked;
  }

  private drawFromMarathon(): string {
    if (this.marathonQueue.length === 0) {
      this.marathonQueue = shuffleCopy(MARATHON_WORKING_PHRASES, this.rng);
      if (
        this.marathonQueue.length > 1 &&
        this.marathonQueue[this.marathonQueue.length - 1] === this.lastPhrase
      ) {
        const lastIdx = this.marathonQueue.length - 1;
        const tmp = this.marathonQueue[lastIdx]!;
        this.marathonQueue[lastIdx] = this.marathonQueue[0]!;
        this.marathonQueue[0] = tmp;
      }
    }
    const picked = this.marathonQueue.pop() ?? MARATHON_WORKING_PHRASES[0]!;
    this.lastPhrase = picked;
    return picked;
  }
}

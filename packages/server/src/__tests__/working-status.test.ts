import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODELS,
  MARATHON_THRESHOLD_MS,
  MARATHON_WORKING_PHRASES,
  SERIOUS_WORKING_PHRASES,
  WORKING_PHRASES,
  WorkingPhraseDeck,
  deriveWorkingSnapshot,
  deriveWorkerWorkingSnapshot,
  emptyTokenUsage,
  formatElapsedClock,
  formatWorkingLine,
  formatWorkingModelName,
  type MessageTurn,
  type Session,
  type SwarmWorker,
  type WorkingPhase,
} from '@graviton/shared';

function makeSession(overrides: Partial<Session> = {}): Session {
  const now = 1_700_000_000_000;
  return {
    id: 'sess-1',
    workspaceId: 'ws-1',
    cwd: '/tmp/repo',
    title: 'Test session',
    pinned: false,
    archived: false,
    model: 'gemini-4-neon-xhigh',
    effort: 'xhigh',
    mode: 'default',
    status: 'idle',
    turns: [],
    pendingPermissions: [],
    cumulativeUsage: emptyTokenUsage(),
    numTurns: 0,
    createdAt: now - 10_000,
    updatedAt: now - 5_000,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<MessageTurn> = {}): MessageTurn {
  return {
    id: 'turn-1',
    role: 'assistant',
    content: '',
    toolCalls: [],
    subagents: [],
    model: 'gemini-4-neon-xhigh',
    status: 'streaming',
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSeededRng(seed = 42): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('working-status engine', () => {
  it('formats elapsed clocks smoothly without negative or NaN values', () => {
    assert.equal(formatElapsedClock(-500), '0.0s');
    assert.equal(formatElapsedClock(Number.NaN), '0.0s');
    assert.equal(formatElapsedClock(0), '0.0s');
    assert.equal(formatElapsedClock(4_240), '4.2s');
    assert.equal(formatElapsedClock(4_240, { tenths: false }), '4s');
    assert.equal(formatElapsedClock(59_940), '59.9s');
    assert.equal(formatElapsedClock(60_000), '1m 00s');
    assert.equal(formatElapsedClock(64_500), '1m 04s');
    assert.equal(formatElapsedClock(3_665_000), '1h 01m 05s');
  });

  it('formats natural conversational model display names', () => {
    const neon = formatWorkingModelName('gemini-4-neon-xhigh', DEFAULT_MODELS);
    assert.equal(neon.displayName, 'Gemini 4 Neon');
    assert.equal(neon.fullName, 'Gemini 4 Neon (XHigh)');

    const orch = formatWorkingModelName('gemini-pro-orchestrator-neon', DEFAULT_MODELS);
    assert.equal(orch.displayName, 'Orchestrator (Neon + Hydrogen)');

    const custom = formatWorkingModelName('openai:deepseek/deepseek-r1', DEFAULT_MODELS);
    assert.equal(custom.displayName, 'deepseek-r1');
    assert.equal(custom.fullName, 'deepseek/deepseek-r1');

    const fallback = formatWorkingModelName(undefined, DEFAULT_MODELS);
    assert.equal(fallback.displayName, 'Agent');

    assert.equal(
      formatWorkingLine(neon.displayName, 'is scratching its head'),
      'Gemini 4 Neon is scratching its head',
    );
  });

  it('returns null for idle sessions with no streaming turn', () => {
    const idle = makeSession({
      status: 'idle',
      turns: [makeTurn({ status: 'done', content: 'All set.' })],
    });
    assert.equal(deriveWorkingSnapshot(idle, DEFAULT_MODELS), null);
    assert.equal(deriveWorkingSnapshot(null, DEFAULT_MODELS), null);
  });

  it('derives accurate phases across thinking, tools, subagents, writing, compaction, and permissions', () => {
    const now = 1_700_000_010_000;

    // Thinking (cold start)
    const thinkingSession = makeSession({
      status: 'running',
      turns: [makeTurn({ createdAt: now - 3_000 })],
    });
    const sThink = deriveWorkingSnapshot(thinkingSession, DEFAULT_MODELS, 0, now);
    assert.ok(sThink);
    assert.equal(sThink.phase, 'thinking');
    assert.equal(sThink.phaseLabel, 'Thinking');
    assert.equal(sThink.modelDisplayName, 'Gemini 4 Neon');
    assert.equal(sThink.startedAt, now - 3_000);

    // Reasoning (thinking text streaming)
    const reasoningSession = makeSession({
      status: 'running',
      turns: [makeTurn({ thinking: 'Let me trace the types…', createdAt: now - 4_000 })],
    });
    assert.equal(
      deriveWorkingSnapshot(reasoningSession, DEFAULT_MODELS, 0, now)?.phaseLabel,
      'Reasoning',
    );

    // Running Bash command tool
    const cmdSession = makeSession({
      status: 'running',
      turns: [
        makeTurn({
          toolCalls: [
            {
              id: 'tc-1',
              name: 'run_command',
              kind: 'command',
              status: 'running',
              title: 'npm test',
              startedAt: now - 1_000,
            },
          ],
        }),
      ],
    });
    const sCmd = deriveWorkingSnapshot(cmdSession, DEFAULT_MODELS, 0, now);
    assert.equal(sCmd?.phase, 'command');
    assert.equal(sCmd?.phaseLabel, 'Bash');
    assert.equal(sCmd?.toolKind, 'command');

    // Editing file
    const editSession = makeSession({
      status: 'running',
      turns: [
        makeTurn({
          toolCalls: [
            {
              id: 'tc-2',
              name: 'edit_file',
              kind: 'edit',
              status: 'running',
              title: 'Edit App.tsx',
              startedAt: now - 500,
            },
          ],
        }),
      ],
    });
    const sEdit = deriveWorkingSnapshot(editSession, DEFAULT_MODELS, 0, now);
    assert.equal(sEdit?.phase, 'editing');
    assert.equal(sEdit?.phaseLabel, 'Editing');

    // Active subagents
    const subSession = makeSession({
      status: 'running',
      turns: [
        makeTurn({
          subagents: [
            { id: 'sa-1', typeName: 'self', role: 'coder', status: 'running', startedAt: now - 2_000 },
            { id: 'sa-2', typeName: 'research', role: 'scout', status: 'running', startedAt: now - 1_000 },
          ],
        }),
      ],
    });
    const sSub = deriveWorkingSnapshot(subSession, DEFAULT_MODELS, 0, now);
    assert.equal(sSub?.phase, 'subagent');
    assert.equal(sSub?.phaseLabel, '2 agents');
    assert.equal(sSub?.activeSubagentCount, 2);

    // Streaming final prose
    const writeSession = makeSession({
      status: 'running',
      turns: [makeTurn({ content: 'Here is what I found…' })],
    });
    assert.equal(deriveWorkingSnapshot(writeSession, DEFAULT_MODELS, 0, now)?.phase, 'writing');

    // Manual /compact turn
    const compactSession = makeSession({
      status: 'running',
      turns: [
        makeTurn({ id: 'u-1', role: 'user', content: '/compact', status: 'done' }),
        makeTurn({ id: 'a-1', role: 'assistant', content: '', status: 'streaming' }),
      ],
    });
    assert.equal(deriveWorkingSnapshot(compactSession, DEFAULT_MODELS, 0, now)?.phase, 'compacting');

    // Pending secret overrides active tools to waiting_permission
    const secretSession = deriveWorkingSnapshot(cmdSession, DEFAULT_MODELS, 1, now);
    assert.equal(secretSession?.phase, 'waiting_permission');
    assert.equal(secretSession?.phaseLabel, 'Secret needed');
  });

  it('clamps future server clock skew so elapsed never starts negative', () => {
    const clientNow = 1_700_000_000_000;
    const skewed = makeSession({
      status: 'running',
      turns: [makeTurn({ createdAt: clientNow + 5_000 })],
    });
    const snap = deriveWorkingSnapshot(skewed, DEFAULT_MODELS, 0, clientNow);
    assert.ok(snap);
    assert.equal(snap.startedAt, clientNow);
  });

  it('derives compact snapshots for active swarm workers', () => {
    const now = 1_700_000_020_000;
    const worker: SwarmWorker = {
      id: 'w-1',
      source: 'cswarm',
      name: 'coder-1',
      role: 'Implementer',
      status: 'running',
      model: 'gemini-4-hydrogen-medium',
      currentStep: 'Running npm test',
      startedAt: now - 8_000,
      canMessage: true,
      canKill: true,
      canRespawn: true,
      canInspectTranscript: true,
      canInspectDiff: true,
      hasWorktree: true,
    };
    const snap = deriveWorkerWorkingSnapshot(worker, DEFAULT_MODELS, now);
    assert.ok(snap);
    assert.equal(snap.phase, 'command');
    assert.equal(snap.modelDisplayName, 'Gemini 4 Hydrogen');
    assert.equal(snap.startedAt, now - 8_000);

    const idleSnap = deriveWorkerWorkingSnapshot({ ...worker, status: 'done' }, DEFAULT_MODELS, now);
    assert.equal(idleSnap, null);
  });

  it('cycles phrases without immediate repeats, includes signature quips, and blends marathon phrases', () => {
    const thinkingPool = WORKING_PHRASES.thinking;
    assert.ok(thinkingPool.includes('is scratching its head'));
    assert.ok(thinkingPool.includes('is discovering your secret stash'));
    assert.ok(thinkingPool.includes('is gaining new experience'));

    const deck = new WorkingPhraseDeck(makeSeededRng(1337));
    const phases: WorkingPhase[] = [
      'thinking',
      'exploring',
      'editing',
      'command',
      'subagent',
      'writing',
      'compacting',
      'waiting_permission',
    ];

    for (const phase of phases) {
      let prev = '';
      for (let i = 0; i < WORKING_PHRASES[phase].length * 2; i += 1) {
        const next = deck.next(phase, 5_000, true);
        assert.ok(next.length > 0);
        assert.notEqual(next, prev, `repeated phrase in phase "${phase}": ${next}`);
        prev = next;
      }
    }

    // Long-running turns (>= 45s) blend in marathon phrases
    const marathonDeck = new WorkingPhraseDeck(makeSeededRng(99));
    const longDraws = Array.from({ length: 12 }, () =>
      marathonDeck.next('thinking', MARATHON_THRESHOLD_MS + 10_000, true),
    );
    assert.ok(longDraws.some((p) => MARATHON_WORKING_PHRASES.includes(p)));

    // Serious mode returns crisp factual strings
    assert.equal(deck.next('command', 90_000, false), SERIOUS_WORKING_PHRASES.command);
    assert.equal(
      deck.next('waiting_permission', 90_000, false),
      SERIOUS_WORKING_PHRASES.waiting_permission,
    );
  });
});

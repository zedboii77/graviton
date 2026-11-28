import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  NativeSwarmService,
  extractSwarmMentions,
  parseNativeSwarmTimestamp,
} from '../services/native-swarm-service.js';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];
const services: NativeSwarmService[] = [];

async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'graviton-native-swarm-'));
  tempDirs.push(dir);
  return dir;
}

async function writeFile(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, content, 'utf8');
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function jsonl(rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

function swarmPaths(profileDir: string, conversationId: string) {
  const brainDir = path.join(profileDir, 'brain', conversationId);
  const swarmDir = path.join(brainDir, '.system_generated', 'swarm');
  return {
    brainDir,
    swarmDir,
    swarm: path.join(swarmDir, 'swarm.json'),
    members: path.join(swarmDir, 'members.json'),
    board: path.join(swarmDir, 'board.jsonl'),
    plan: path.join(swarmDir, 'plan.json'),
    transcript: (memberConversationId: string) =>
      path.join(profileDir, 'brain', memberConversationId, '.system_generated', 'logs', 'transcript.jsonl'),
  };
}

function makeService(
  profileDirs: string[] | (() => string[]),
  options: { onSwarmChange?: (sessionId: string, cliConversationId: string) => void; watchIdleMs?: number } = {},
): NativeSwarmService {
  const service = new NativeSwarmService({
    getProfileDirs: typeof profileDirs === 'function' ? profileDirs : () => profileDirs,
    ...options,
  });
  services.push(service);
  return service;
}

/** `expect(x).toMatchObject(y)` equivalent: every listed key must deep-match. */
function assertMatchObject(actual: unknown, expected: Record<string, unknown>): void {
  assert.ok(actual !== null && typeof actual === 'object', `expected an object, got ${String(actual)}`);
  const record = actual as Record<string, unknown>;
  for (const [key, value] of Object.entries(expected)) {
    const received: unknown = record[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      assertMatchObject(received, value as Record<string, unknown>);
    } else {
      assert.deepEqual(received, value, `mismatched key "${key}"`);
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(async () => {
  for (const service of services.splice(0)) {
    service.dispose();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COORDINATOR_CONV = 'coordinator-conv-0001';

const TRANSCRIPT_STEPS = [
  {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-01-02T03:00:00Z',
    content:
      '<USER_REQUEST>\nImplement parser\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-01-02T03:00:00Z.\n</ADDITIONAL_METADATA>',
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-01-02T03:00:05Z',
    model: 'gemini-3.1-pro-low',
    input_tokens: 1000,
    cache_read_tokens: 500,
    output_tokens: 200,
    thinking_tokens: 50,
    thinking: '**Planning**\nI should read the parser first.',
    content: 'Let me look at the parser.',
    tool_calls: [{ name: 'read_file', args: { Path: '"src/parser.ts"' } }],
  },
  {
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-01-02T03:00:06Z',
    content: 'export const parse = () => {};',
  },
  {
    step_index: 3,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-01-02T03:00:08Z',
    content: '<USER_REQUEST>\nrun tests\n</USER_REQUEST>',
  },
  {
    step_index: 4,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'RUNNING',
    created_at: '2026-01-02T03:00:09Z',
    model: 'gemini-3.1-pro-low',
    input_tokens: 1200,
    cache_read_tokens: 600,
    output_tokens: 300,
    thinking_tokens: 25,
    content: 'Running the suite.',
    tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Unit test execution"' } }],
  },
];

interface FixtureOptions {
  swarmJson?: unknown | null;
  membersJson?: unknown | null;
  boardRows?: unknown[] | null;
  planJson?: unknown | null;
  transcripts?: Record<string, unknown[]>;
}

async function setupSwarm(options: FixtureOptions = {}): Promise<{
  profileDir: string;
  paths: ReturnType<typeof swarmPaths>;
}> {
  const profileDir = await tempDir();
  const paths = swarmPaths(profileDir, COORDINATOR_CONV);
  await fsp.mkdir(paths.swarmDir, { recursive: true });

  const swarmJson =
    options.swarmJson === null
      ? null
      : (options.swarmJson ?? {
          version: 1,
          backend: 'local',
          swarm_id: 'swarm-abc123',
          created_at: '2026-01-02 03:00:00',
          title: 'Swarm Title',
        });
  if (swarmJson !== null) await writeJson(paths.swarm, swarmJson);

  const membersJson =
    options.membersJson === null
      ? null
      : (options.membersJson ?? {
          title: 'Members Title',
          channels: [{ name: 'ops', topic: 'Operations', archived: true }],
          members: {
            coordinator: {
              conversation_id: 'coordinator-conv-0001',
              role: 'coordinator',
              phase: 'RUNNING',
              wake_mode: 'working',
              last_read_seq: 5,
            },
            'coder-1': {
              conversation_id: 'coder-conv-0000001',
              role: 'coder',
              wake_mode: 'mentions',
              phase: 'WORKING',
              desired_model: 'gemini-3.1-pro',
              applied_model: 'gemini-3.1-pro-low',
              workspace_mode: 'branch',
              worktree_path: '/tmp/worktrees/coder-1',
              last_read_seq: 4,
              channels: ['main'],
            },
            'coder-2': {
              conversation_id: 'coder-conv-0000002',
              role: 'coder',
              wake_mode: 'mentions',
            },
            reviewer: {
              conversation_id: 'reviewer-conv-001',
              role: 'reviewer',
              phase: 'STOPPED',
            },
            ghost: { conversation_id: 'ghost-conv-00001', role: 'worker', killed: true },
            victim: { conversation_id: 'victim-conv-0001', role: 'worker', desired_state: 'KILLED' },
          },
        });
  if (membersJson !== null) await writeJson(paths.members, membersJson);

  const boardRows =
    options.boardRows === null
      ? null
      : (options.boardRows ?? [
          {
            seq: 1,
            agent: 'coordinator',
            text: '@coder-1 build the parser',
            time: '2026-01-02 03:04:05',
            kind: 'brief',
          },
          { seq: 2, agent: 'coordinator', text: '@coder @all please sync', time: '2026-01-02 03:05:00' },
          { seq: 3, agent: 'coordinator', text: '', control: { op: 'create', channel: 'parser', topic: 'Parser work' } },
          {
            seq: 4,
            agent: 'coder-1',
            text: 'Working on the parser',
            channel: 'parser',
            time: '2026-01-02 03:06:00',
          },
          { seq: 5, agent: 'coordinator', text: '', control: { op: 'archive', channel: 'parser' } },
        ]);
  if (boardRows !== null) await writeFile(paths.board, jsonl(boardRows));

  const planJson =
    options.planJson === null
      ? null
      : (options.planJson ?? {
          goal: { title: 'Ship the parser', line: 'Make it robust' },
          tasks: { 'coder-1': 'Build the parser', 'coder-2': 'Write parser tests' },
          threads: [{ id: 't1', title: 'Parser', goal: 'Robust parsing', tasks: ['Build', 'Test'] }],
        });
  if (planJson !== null) await writeJson(paths.plan, planJson);

  const transcripts = options.transcripts ?? { 'coder-conv-0000001': TRANSCRIPT_STEPS };
  for (const [conversationId, steps] of Object.entries(transcripts)) {
    await writeFile(paths.transcript(conversationId), jsonl(steps));
  }

  return { profileDir, paths };
}

// ---------------------------------------------------------------------------
// Mentions
// ---------------------------------------------------------------------------

describe('extractSwarmMentions', () => {
  const members = ['coordinator', 'coder-1', 'coder-2', 'reviewer'];

  it('matches exact names, copy prefixes and @all', () => {
    assert.deepEqual(extractSwarmMentions('@coder-1 please build', members), ['coder-1']);
    assert.deepEqual(extractSwarmMentions('@coder take this', members), ['coder-1', 'coder-2']);
    assert.deepEqual(extractSwarmMentions('@all stand up', members), ['all']);
    assert.deepEqual(extractSwarmMentions('@Coder-2 @ALL', members), ['coder-2', 'all']);
  });

  it('is word-boundary safe and ignores e-mail-like text', () => {
    assert.deepEqual(extractSwarmMentions('foo@coder', members), []);
    assert.deepEqual(extractSwarmMentions('ping me@coder-1', members), []);
    assert.deepEqual(extractSwarmMentions('@coder-10 is a different worker', members), []);
    assert.deepEqual(extractSwarmMentions('(@coder-1), go', members), ['coder-1']);
    assert.deepEqual(extractSwarmMentions('@coder-1: go', members), ['coder-1']);
  });

  it('handles empty input and empty rosters', () => {
    assert.deepEqual(extractSwarmMentions('', members), []);
    assert.deepEqual(extractSwarmMentions('@coder-1', []), []);
    assert.deepEqual(extractSwarmMentions('@all', ['all']), ['all']);
  });
});

// ---------------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------------

describe('parseNativeSwarmTimestamp', () => {
  it('parses epoch milliseconds, epoch seconds, ISO and board-local stamps', () => {
    assert.equal(parseNativeSwarmTimestamp(1_700_000_000_000), 1_700_000_000_000);
    assert.equal(parseNativeSwarmTimestamp(1_700_000_000), 1_700_000_000_000);
    assert.equal(parseNativeSwarmTimestamp('1700000000000'), 1_700_000_000_000);
    assert.equal(parseNativeSwarmTimestamp('2026-01-02T03:04:05Z'), Date.parse('2026-01-02T03:04:05Z'));
    assert.equal(parseNativeSwarmTimestamp('2026-01-02 03:04:05'), new Date(2026, 0, 2, 3, 4, 5).getTime());
    assert.equal(parseNativeSwarmTimestamp('2026-01-02 03:04:05.250'), new Date(2026, 0, 2, 3, 4, 5, 250).getTime());
  });

  it('falls back to now for garbage input', () => {
    const before = Date.now();
    assert.ok(parseNativeSwarmTimestamp('not-a-time') >= before);
    assert.ok(parseNativeSwarmTimestamp(undefined) >= before);
    assert.ok(parseNativeSwarmTimestamp(null) >= before);
    assert.ok(parseNativeSwarmTimestamp('') >= before);
  });
});

// ---------------------------------------------------------------------------
// Discovery + path safety
// ---------------------------------------------------------------------------

describe('findSwarmDir', () => {
  it('finds the swarm dir across deduplicated profile dirs', async () => {
    const { profileDir } = await setupSwarm();
    const otherProfile = await tempDir();
    const service = makeService([otherProfile, profileDir, profileDir, '']);

    const found = service.findSwarmDir(COORDINATOR_CONV);
    assert.notEqual(found, null);
    assert.equal(found?.profileDir, path.resolve(profileDir));
    assert.equal(
      found?.swarmDir,
      path.join(path.resolve(profileDir), 'brain', COORDINATOR_CONV, '.system_generated', 'swarm'),
    );
    assert.equal(service.findSwarmDir('missing-conv-0001'), null);
  });

  it('rejects traversal and malformed conversation ids', async () => {
    const { profileDir } = await setupSwarm();
    const service = makeService([profileDir]);
    for (const bad of ['../outside', 'a/b', '..', 'ab', 'x'.repeat(129), 'has space', 'nul\u0000l', '']) {
      assert.equal(service.findSwarmDir(bad), null, `findSwarmDir(${JSON.stringify(bad)})`);
      assert.equal(service.getSwarmData(bad), null, `getSwarmData(${JSON.stringify(bad)})`);
      assert.equal(service.getWorkerDetail(bad, 'coder-1'), null, `getWorkerDetail(${JSON.stringify(bad)})`);
    }
  });

  it('ignores member conversation ids that escape the brain dir', async () => {
    const { profileDir, paths } = await setupSwarm({
      membersJson: {
        members: {
          coordinator: { conversation_id: 'coordinator-conv-0001', role: 'coordinator' },
          sneaky: { conversation_id: '../../../etc', role: 'coder' },
        },
      },
      boardRows: [],
      transcripts: {},
    });
    const service = makeService([profileDir]);
    const data = service.getSwarmData(COORDINATOR_CONV);
    const sneaky = data?.workers.find((worker) => worker.name === 'sneaky');
    assert.notEqual(sneaky, undefined);
    assert.equal(sneaky?.conversationId, undefined);
    assert.equal(sneaky?.canInspectTranscript, false);
    assert.deepEqual(service.getWorkerDetail(COORDINATOR_CONV, 'sneaky')?.recentSteps, []);
    assert.ok(paths.swarmDir.includes('swarm'));
  });
});

// ---------------------------------------------------------------------------
// Full snapshot
// ---------------------------------------------------------------------------

describe('getSwarmData', () => {
  it('reads swarm.json, members.json, board.jsonl, plan.json and worker transcripts', async () => {
    const { profileDir } = await setupSwarm();
    const service = makeService([profileDir]);
    const data = service.getSwarmData(COORDINATOR_CONV);

    assert.notEqual(data, null);
    assert.equal(data?.swarmId, 'swarm-abc123');
    assert.equal(data?.title, 'Swarm Title');
    assert.ok((data?.updatedAt ?? 0) > 0);
    assert.deepEqual(data?.plan?.goal, { title: 'Ship the parser', line: 'Make it robust' });
    assert.deepEqual(data?.plan?.tasks, { 'coder-1': 'Build the parser', 'coder-2': 'Write parser tests' });
    assert.deepEqual(data?.plan?.threads, [
      { id: 't1', title: 'Parser', goal: 'Robust parsing', tasks: ['Build', 'Test'] },
    ]);

    // --- messages ---
    assert.equal(data?.messages.length, 5);
    const [brief, sync, create, parserPost, archive] = data!.messages;
    assertMatchObject(brief, {
      id: 'native-1',
      source: 'swarm',
      seq: 1,
      author: 'coordinator',
      kind: 'brief',
      channel: 'main',
      mentions: ['coder-1'],
    });
    assert.equal(brief.createdAt, new Date(2026, 0, 2, 3, 4, 5).getTime());
    assert.deepEqual(sync.mentions, ['coder-1', 'coder-2', 'all']);
    assert.equal(create.kind, 'control');
    assert.deepEqual(create.control, { op: 'create', channel: 'parser', topic: 'Parser work' });
    assertMatchObject(parserPost, { channel: 'parser', mentions: [] });
    assert.equal(archive.kind, 'control');
    assert.equal(archive.control?.op, 'archive');

    // --- channels (members.json + control ops + observed messages) ---
    assert.deepEqual(data?.channels, [
      { name: 'main', messageCount: 4 },
      { name: 'ops', topic: 'Operations', messageCount: 0, archived: true },
      { name: 'parser', topic: 'Parser work', messageCount: 1, archived: true },
    ]);

    // --- workers ---
    const workers = data!.workers;
    assert.deepEqual(
      workers.map((worker) => worker.name),
      ['coordinator', 'coder-1', 'coder-2', 'ghost', 'reviewer', 'victim'],
    );
    const coder = workers.find((worker) => worker.name === 'coder-1')!;
    assertMatchObject(coder, {
      id: 'coder-1',
      source: 'swarm',
      role: 'coder',
      status: 'running',
      model: 'gemini-3.1-pro-low',
      task: 'Build the parser',
      phase: 'WORKING',
      wakeMode: 'mentions',
      lastReadSeq: 4,
      channels: ['main'],
      workspaceMode: 'branch',
      worktreePath: '/tmp/worktrees/coder-1',
      conversationId: 'coder-conv-0000001',
      postCount: 1,
      currentStep: 'Unit test execution',
      canMessage: true,
      canKill: true,
      canRespawn: false,
      canInspectTranscript: true,
      canInspectDiff: false,
      hasWorktree: true,
    });
    assert.equal(coder.turnCount, 2);
    assert.equal(coder.toolCallCount, 2);
    assert.deepEqual(coder.usage, {
      inputTokens: 2200,
      outputTokens: 500,
      thinkingTokens: 75,
      cacheReadTokens: 1100,
      totalTokens: 2775,
    });
    assert.equal(coder.summary, 'Running the suite.');
    assert.equal(data?.totalTokens, 2775);

    const coordinator = workers[0];
    assertMatchObject(coordinator, {
      role: 'coordinator',
      status: 'running',
      canMessage: false,
      canKill: false,
      hasWorktree: false,
    });

    const coder2 = workers.find((worker) => worker.name === 'coder-2')!;
    assertMatchObject(coder2, {
      status: 'waiting',
      task: 'Write parser tests',
      currentStep: 'Waiting for mentions',
    });
    assert.equal(coder2.usage, undefined);
    assert.equal(coder2.canInspectTranscript, true);

    const ghost = workers.find((worker) => worker.name === 'ghost')!;
    assertMatchObject(ghost, { status: 'killed', canMessage: false, canKill: false });
  });

  it('degrades cleanly when optional files are missing', async () => {
    const profileDir = await tempDir();
    const paths = swarmPaths(profileDir, COORDINATOR_CONV);
    await fsp.mkdir(paths.swarmDir, { recursive: true });
    await writeJson(paths.swarm, { version: 1, backend: 'local', swarm_id: 'solo-swarm' });
    await writeJson(paths.members, {
      title: 'Members Title',
      members: { coordinator: { conversation_id: 'coordinator-conv-0001', role: 'coordinator' } },
    });

    const service = makeService([profileDir]);
    const data = service.getSwarmData(COORDINATOR_CONV);
    assertMatchObject(data, { swarmId: 'solo-swarm', title: 'Members Title', messages: [], channels: [] });
    assert.equal(data?.plan, undefined);
    assert.equal(data?.workers.length, 1);
    assert.equal(data?.workers[0].currentStep, undefined);
    assert.equal(data?.totalTokens, 0);

    // A worker without a transcript still resolves, with empty detail.
    const detail = service.getWorkerDetail(COORDINATOR_CONV, 'coordinator');
    assert.deepEqual(detail?.turns, []);
    assert.deepEqual(detail?.recentSteps, []);
  });

  it('returns null when the swarm dir does not exist', async () => {
    const profileDir = await tempDir();
    const service = makeService([profileDir]);
    assert.equal(service.getSwarmData('no-such-conv-1'), null);
  });
});

// ---------------------------------------------------------------------------
// Status derivation
// ---------------------------------------------------------------------------

describe('status derivation', () => {
  it('maps killed, stopped, running and waiting states', async () => {
    const { profileDir } = await setupSwarm();
    const service = makeService([profileDir]);
    const data = service.getSwarmData(COORDINATOR_CONV)!;
    const byName = new Map(data.workers.map((worker) => [worker.name, worker.status]));

    assert.equal(byName.get('ghost'), 'killed'); // killed: true
    assert.equal(byName.get('victim'), 'killed'); // desired_state: KILLED
    assert.equal(byName.get('reviewer'), 'stopped'); // phase: STOPPED
    assert.equal(byName.get('coder-1'), 'running'); // latest transcript step RUNNING
    assert.equal(byName.get('coder-2'), 'waiting'); // idle, wake_mode mentions
    assert.equal(byName.get('coordinator'), 'running'); // wake_mode working
  });

  it('downgrades a working-but-idle member when the session is not running', async () => {
    const { profileDir } = await setupSwarm({ transcripts: {} });
    const service = makeService([profileDir]);
    const active = service.getSwarmData(COORDINATOR_CONV, { sessionRunning: true })!;
    assert.equal(active.workers.find((worker) => worker.name === 'coordinator')?.status, 'running');

    const idle = service.getSwarmData(COORDINATOR_CONV, { sessionRunning: false })!;
    assert.equal(idle.workers.find((worker) => worker.name === 'coordinator')?.status, 'waiting');
  });

  it('treats PENDING and IN_PROGRESS transcript tails as running', async () => {
    const profileDir = await tempDir();
    const paths = swarmPaths(profileDir, COORDINATOR_CONV);
    await fsp.mkdir(paths.swarmDir, { recursive: true });
    await writeJson(paths.members, {
      members: {
        coordinator: { conversation_id: 'coordinator-conv-0001', role: 'coordinator' },
        pending: { conversation_id: 'pending-conv-0001', role: 'coder', wake_mode: 'mentions' },
        inprogress: { conversation_id: 'inprog-conv-00001', role: 'coder', wake_mode: 'mentions' },
      },
    });
    await writeFile(
      paths.transcript('pending-conv-0001'),
      jsonl([{ step_index: 0, type: 'PLANNER_RESPONSE', status: 'PENDING', content: 'queued' }]),
    );
    await writeFile(
      paths.transcript('inprog-conv-00001'),
      jsonl([{ step_index: 0, type: 'PLANNER_RESPONSE', status: 'IN_PROGRESS', content: 'working' }]),
    );

    const service = makeService([profileDir]);
    const data = service.getSwarmData(COORDINATOR_CONV, { sessionRunning: false })!;
    const byName = new Map(data.workers.map((worker) => [worker.name, worker.status]));
    assert.equal(byName.get('pending'), 'running');
    assert.equal(byName.get('inprogress'), 'running');
    assert.equal(byName.get('coordinator'), 'waiting');
  });
});

// ---------------------------------------------------------------------------
// Incremental board tailing
// ---------------------------------------------------------------------------

describe('board.jsonl incremental tailing', () => {
  it('appends only new bytes, tolerates torn/malformed lines and resets on truncation', async () => {
    const { profileDir, paths } = await setupSwarm({ boardRows: [], transcripts: {} });
    const service = makeService([profileDir]);

    const firstLine = JSON.stringify({ seq: 1, agent: 'coordinator', text: 'first' });
    const secondLine = JSON.stringify({ seq: 2, agent: 'coder-1', text: 'second' });
    await writeFile(paths.board, `${firstLine}\n`);
    assert.deepEqual(
      service.getSwarmData(COORDINATOR_CONV)?.messages.map((message) => message.text),
      ['first'],
    );

    // Rewrite the first line in place (same length) AND append: the incremental
    // reader must only consume bytes past readOffset, so message 1 stays intact.
    const mutatedFirst = firstLine.replace('"first"', '"FIRST"');
    assert.equal(mutatedFirst.length, firstLine.length);
    await writeFile(paths.board, `${mutatedFirst}\n${secondLine}\n`);
    const appended = service.getSwarmData(COORDINATOR_CONV)!;
    assert.deepEqual(
      appended.messages.map((message) => message.text),
      ['first', 'second'],
    );

    // Torn final line (no newline yet) is ignored until it is completed.
    await fsp.appendFile(paths.board, '{"seq":3,"agent":"coder-2","text":"tor');
    assert.equal(service.getSwarmData(COORDINATOR_CONV)?.messages.length, 2);
    await fsp.appendFile(paths.board, 'n"}\n');
    const completed = service.getSwarmData(COORDINATOR_CONV)!;
    assert.equal(completed.messages.length, 3);
    assert.equal(completed.messages[2].text, 'torn');

    // Malformed complete lines are skipped silently.
    await fsp.appendFile(paths.board, 'this is not json\n\n{"seq":4,"agent":"coordinator","text":"fourth"}\n');
    const withGarbage = service.getSwarmData(COORDINATOR_CONV)!;
    assert.deepEqual(
      withGarbage.messages.map((message) => message.text),
      ['first', 'second', 'torn', 'fourth'],
    );

    // Truncation/rewrite resets the cache and re-reads from the start.
    await writeFile(paths.board, `${JSON.stringify({ seq: 9, agent: 'coordinator', text: 'rewritten' })}\n`);
    const rewritten = service.getSwarmData(COORDINATOR_CONV)!;
    assert.deepEqual(
      rewritten.messages.map((message) => message.text),
      ['rewritten'],
    );
    assert.equal(rewritten.messages[0].seq, 9);
  });

  it('keeps the cache warm when only mtime changes', async () => {
    const { profileDir, paths } = await setupSwarm({
      boardRows: [{ seq: 1, agent: 'coordinator', text: 'one' }],
      transcripts: {},
    });
    const service = makeService([profileDir]);
    assert.equal(service.getSwarmData(COORDINATOR_CONV)?.messages.length, 1);

    const future = new Date(Date.now() + 5_000);
    await fsp.utimes(paths.board, future, future);
    assert.equal(service.getSwarmData(COORDINATOR_CONV)?.messages.length, 1);
  });

  it('handles a board rewritten under a new inode', async () => {
    const { profileDir, paths } = await setupSwarm({
      boardRows: [{ seq: 1, agent: 'coordinator', text: 'old' }],
      transcripts: {},
    });
    const service = makeService([profileDir]);
    assert.equal(service.getSwarmData(COORDINATOR_CONV)?.messages[0].text, 'old');

    const replacement = `${paths.board}.new`;
    await writeFile(replacement, jsonl([{ seq: 2, agent: 'coordinator', text: 'new' }]));
    await fsp.rename(replacement, paths.board);
    assert.deepEqual(
      service.getSwarmData(COORDINATOR_CONV)?.messages.map((message) => message.text),
      ['new'],
    );
  });
});

// ---------------------------------------------------------------------------
// Worker detail
// ---------------------------------------------------------------------------

describe('getWorkerDetail', () => {
  it('parses transcript steps into recentSteps and coordinator-friendly turns', async () => {
    const { profileDir } = await setupSwarm();
    const service = makeService([profileDir]);

    const detail = service.getWorkerDetail(COORDINATOR_CONV, 'coder-1');
    assert.notEqual(detail, null);
    assert.equal(detail?.worker.name, 'coder-1');
    assert.equal(detail?.recentSteps?.length, 5);

    const [userInput, planner, generic, secondInput, runningPlanner] = detail!.recentSteps!;
    assertMatchObject(userInput, { index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE' });
    assertMatchObject(planner, {
      index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      model: 'gemini-3.1-pro-low',
      content: 'Let me look at the parser.',
    });
    assert.ok(planner.thinking?.includes('**Planning**'));
    assert.deepEqual(planner.usage, {
      inputTokens: 1000,
      outputTokens: 200,
      thinkingTokens: 50,
      cacheReadTokens: 500,
      totalTokens: 1250,
    });
    assert.deepEqual(planner.toolCalls, [
      {
        name: 'read_file',
        title: 'Read parser.ts',
        args: JSON.stringify({ Path: '"src/parser.ts"' }),
        status: 'DONE',
      },
    ]);
    assert.equal(generic.type, 'GENERIC');
    assert.equal(secondInput.type, 'USER_INPUT');
    assertMatchObject(runningPlanner, { index: 4, status: 'RUNNING' });
    assertMatchObject(runningPlanner.toolCalls?.[0], {
      name: 'run_command',
      title: 'Unit test execution',
      status: 'RUNNING',
    });

    // --- synthesized turns ---
    assert.equal(detail?.turns.length, 2);
    const [turn1, turn2] = detail!.turns;
    assert.equal(turn1.prompt, 'Implement parser');
    assert.equal(turn1.response, 'Let me look at the parser.');
    assert.ok(turn1.thinking?.includes('I should read the parser first.'));
    assert.equal(turn1.toolCalls.length, 1);
    assertMatchObject(turn1.toolCalls[0], {
      name: 'read_file',
      kind: 'read',
      title: 'Read parser.ts',
      status: 'done',
      hasParameters: true,
    });
    assert.deepEqual(turn1.toolCalls[0].parameters, { Path: '"src/parser.ts"' });
    assert.equal(turn1.status, 'done');
    assert.equal(turn1.usage?.totalTokens, 1250);
    assert.equal(turn1.startedAt, Date.parse('2026-01-02T03:00:00Z'));

    assert.equal(turn2.prompt, 'run tests');
    assert.equal(turn2.response, 'Running the suite.');
    assert.equal(turn2.status, 'running');
    assertMatchObject(turn2.toolCalls[0], { name: 'run_command', kind: 'command', title: 'Unit test execution' });
    assert.equal(turn2.usage?.totalTokens, 1525);
  });

  it('matches workers by conversation id and rejects unknown workers', async () => {
    const { profileDir } = await setupSwarm();
    const service = makeService([profileDir]);
    assert.equal(service.getWorkerDetail(COORDINATOR_CONV, 'coder-conv-0000001')?.worker.name, 'coder-1');
    assert.equal(service.getWorkerDetail(COORDINATOR_CONV, 'CODER-1')?.worker.name, 'coder-1');
    assert.equal(service.getWorkerDetail(COORDINATOR_CONV, 'nobody'), null);
    assert.equal(service.getWorkerDetail(COORDINATOR_CONV, ''), null);
  });

  it('caps large transcripts to a bounded EOF tail and the last 150 steps', async () => {
    const profileDir = await tempDir();
    const paths = swarmPaths(profileDir, COORDINATOR_CONV);
    await fsp.mkdir(paths.swarmDir, { recursive: true });
    await writeJson(paths.members, {
      members: {
        coordinator: { conversation_id: 'coordinator-conv-0001', role: 'coordinator' },
        bulk: { conversation_id: 'bulk-conv-0000001', role: 'coder', wake_mode: 'mentions' },
      },
    });

    const filler = 'x'.repeat(3000);
    const steps = Array.from({ length: 400 }, (_, index) => ({
      step_index: index,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(Date.UTC(2026, 0, 2, 3, 0, 0) + index * 1000).toISOString(),
      content: `step-${index} ${filler}`,
    }));
    await writeFile(paths.transcript('bulk-conv-0000001'), jsonl(steps));

    const service = makeService([profileDir]);
    const detail = service.getWorkerDetail(COORDINATOR_CONV, 'bulk')!;
    assert.equal(detail.recentSteps?.length, 150);
    const indices = detail.recentSteps!.map((step) => step.index);
    assert.equal(indices[indices.length - 1], 399);
    assert.ok(indices[0] > 100);
    assert.ok(indices[0] < indices[1]);
    assert.ok(detail.turns.length > 0);
    assert.ok(detail.turns[detail.turns.length - 1].response.includes('step-399'));
  });
});

// ---------------------------------------------------------------------------
// Watching
// ---------------------------------------------------------------------------

describe('watchSession', () => {
  it('emits debounced changes on board.jsonl updates and stops after dispose', async () => {
    const { profileDir, paths } = await setupSwarm({ transcripts: {} });
    const changes: Array<{ sessionId: string; cliConversationId: string }> = [];
    const service = makeService([profileDir], {
      onSwarmChange: (sessionId, cliConversationId) => changes.push({ sessionId, cliConversationId }),
      watchIdleMs: 60_000,
    });

    service.watchSession('session-1', COORDINATOR_CONV);
    await fsp.appendFile(paths.board, jsonl([{ seq: 6, agent: 'coordinator', text: '@coder-1 wake up' }]));
    await waitFor(() => changes.length > 0, 4000, 'initial swarm change');
    assert.deepEqual(changes[0], { sessionId: 'session-1', cliConversationId: COORDINATOR_CONV });

    const seen = changes.length;
    service.dispose();
    await fsp.appendFile(paths.board, jsonl([{ seq: 7, agent: 'coordinator', text: 'after dispose' }]));
    await sleep(600);
    assert.equal(changes.length, seen);

    // dispose() is idempotent.
    assert.doesNotThrow(() => service.dispose());
  });

  it('stops emitting for unwatched sessions only', async () => {
    const { profileDir, paths } = await setupSwarm({ transcripts: {} });
    const changes: string[] = [];
    const service = makeService([profileDir], {
      onSwarmChange: (sessionId) => changes.push(sessionId),
      watchIdleMs: 60_000,
    });

    service.watchSession('session-a', COORDINATOR_CONV);
    service.watchSession('session-b', COORDINATOR_CONV);
    service.unwatchSession('session-a');

    await fsp.appendFile(paths.board, jsonl([{ seq: 6, agent: 'coordinator', text: 'ping' }]));
    await waitFor(() => changes.includes('session-b'), 4000, 'session-b change');
    assert.ok(!changes.includes('session-a'));
  });

  it('polls until the swarm dir appears, then upgrades to fs.watch', async () => {
    const profileDir = await tempDir();
    const paths = swarmPaths(profileDir, COORDINATOR_CONV);
    const changes: string[] = [];
    const service = makeService([profileDir], {
      onSwarmChange: (sessionId) => changes.push(sessionId),
      watchIdleMs: 60_000,
    });

    service.watchSession('late-session', COORDINATOR_CONV);
    await sleep(100);
    assert.equal(changes.length, 0);

    await fsp.mkdir(paths.swarmDir, { recursive: true });
    await writeJson(paths.members, {
      members: { coordinator: { conversation_id: 'coordinator-conv-0001', role: 'coordinator' } },
    });
    await writeFile(paths.board, jsonl([{ seq: 1, agent: 'coordinator', text: 'hello' }]));
    await waitFor(() => changes.includes('late-session'), 6000, 'polling upgrade');

    // The upgraded watcher keeps reporting later updates.
    const seen = changes.length;
    await fsp.appendFile(paths.board, jsonl([{ seq: 2, agent: 'coordinator', text: 'again' }]));
    await waitFor(() => changes.length > seen, 4000, 'watcher after upgrade');
    service.unwatchSession('late-session');
  });

  it('ignores invalid session ids and cleans idle watchers', async () => {
    const { profileDir, paths } = await setupSwarm({ transcripts: {} });
    const changes: string[] = [];
    const service = makeService([profileDir], {
      onSwarmChange: (sessionId) => changes.push(sessionId),
      watchIdleMs: 120,
    });

    service.watchSession('', COORDINATOR_CONV);
    service.watchSession('session-x', '../escape');
    assert.equal(changes.length, 0);

    service.watchSession('idle-session', COORDINATOR_CONV);
    await sleep(400); // idle watcher closes itself
    await fsp.appendFile(paths.board, jsonl([{ seq: 6, agent: 'coordinator', text: 'too late' }]));
    await sleep(600);
    assert.equal(changes.length, 0);
  });
});

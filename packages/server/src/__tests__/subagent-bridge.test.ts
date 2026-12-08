import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  ExecutionMode,
  PermissionOption,
  PermissionRequest,
  ReasoningEffort,
  SubagentActivity,
  SubagentBoardEntry,
  SubagentBridgeConfig,
  SubagentUsageRecord,
} from '@graviton/shared';
import type { CliDriver, DriverCallbacks, DriverSessionConfig } from '../drivers/types.js';
import { startServer } from '../index.js';
import {
  prepareAgyProfile,
  resolveAgyProfile,
  writeProfileSettings,
  type AgyAuthConfig,
} from '../services/agy-profile.js';
import type { OpenAiProviderConfig } from '../services/openai-bridge.js';
import {
  SUBAGENT_MCP_SAFE_WAIT_MS,
  SubagentBridgeError,
  SubagentBridgeService,
  SubagentMcpBridge,
  WorktreeManager,
  isSubagentSlotId,
  summarizeFinalResponse,
  validateSubagentBridgeConfig,
  type PrimaryModelsInfo,
} from '../services/subagent-bridge.js';
import { SessionManager } from '../services/session-manager.js';
import { writeFakeAgy } from './fake-agy.js';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHIM_PATH = path.resolve(HERE, '../../subagent-mcp-shim.mjs');

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'README.md'), '# Test Repo\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: dir });
}

interface MockPromptCall {
  config: DriverSessionConfig;
  prompt: string;
  callbacks: DriverCallbacks;
  canceled: boolean;
  resolveTurn?: () => void;
}

class MockSubagentDriver implements CliDriver {
  readonly calls: MockPromptCall[] = [];
  readonly closedSessions: string[] = [];
  readonly canceledSessions: string[] = [];
  steerPrompt?: CliDriver['steerPrompt'];
  readonly updatedConfigs: Array<{
    sessionId: string;
    patch: { model?: string; effort?: ReasoningEffort; mode?: ExecutionMode };
  }> = [];

  constructor(
    private readonly handler: (call: MockPromptCall) => Promise<void>,
  ) {}

  async sendPrompt(
    config: DriverSessionConfig,
    prompt: string,
    _attachments: string[] | undefined,
    callbacks: DriverCallbacks,
  ): Promise<void> {
    const call: MockPromptCall = { config, prompt, callbacks, canceled: false };
    this.calls.push(call);
    await this.handler(call);
  }

  async cancelTurn(sessionId: string): Promise<void> {
    this.canceledSessions.push(sessionId);
    for (const c of this.calls) {
      if (c.config.sessionId === sessionId) {
        c.canceled = true;
        c.resolveTurn?.();
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }

  async updateSessionConfig(
    sessionId: string,
    patch: { model?: string; effort?: ReasoningEffort; mode?: ExecutionMode },
  ): Promise<void> {
    this.updatedConfigs.push({ sessionId, patch });
  }

  async dispose(): Promise<void> {
    // noop
  }
}

function makeOpenAiConfig(): OpenAiProviderConfig {
  return {
    enabled: true,
    name: 'ZCoding',
    baseUrl: 'https://api.example.com/v1',
    model: 'deepseek-v4.1-flash-sg',
    models: ['deepseek-v4.1-flash-sg', 'glm-5.3-flash', 'hy4flash-free'],
    modelCatalog: [
      {
        id: 'deepseek-v4.1-flash-sg',
        label: 'DeepSeek V4.1 Flash',
        visible: true,
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
      },
      {
        id: 'glm-5.3-flash',
        label: 'GLM 5.3 Flash',
        visible: true,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
      {
        id: 'hy4flash-free',
        label: 'HY4 Flash',
        visible: true,
        efforts: ['medium', 'high'],
        defaultEffort: 'high',
      },
    ],
    apiKey: 'sk-test-secret-never-leaks',
  };
}

function makeBridgeConfig(overrides?: Partial<SubagentBridgeConfig>): SubagentBridgeConfig {
  return {
    enabled: true,
    defaultModel: 'deepseek-v4.1-flash-sg',
    defaultEffort: 'high',
    defaultWorkspace: 'worktree',
    presets: [
      {
        id: 'coder',
        label: 'Coder',
        model: 'deepseek-v4.1-flash-sg',
        effort: 'max',
        workspace: 'worktree',
        systemPrompt: 'Implement cleanly and run tests.',
      },
      {
        id: 'researcher',
        label: 'Researcher',
        model: 'glm-5.3-flash',
        effort: 'medium',
        workspace: 'inherit',
        systemPrompt: 'Explore read-only.',
      },
    ],
    maxConcurrent: 4,
    defaultTimeoutMs: 60_000,
    autoCleanup: true,
    ...overrides,
  };
}

async function postBridge(
  url: string,
  token: string | undefined,
  route: string,
  body: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${url}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

test('SubagentMcpBridge enforces Bearer auth, method checks, and recursion guard', async () => {
  const tmp = await makeTempDir('graviton-sub-auth-');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTextDelta('done');
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const cfg = makeBridgeConfig();
  const oai = makeOpenAiConfig();
  const service = new SubagentBridgeService({
    dataDir: tmp,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'auto', activeTurnId: 'turn-1' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: () => {},
    requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
  });
  const bridge = new SubagentMcpBridge(service);
  await bridge.start();
  try {
    // Missing token -> 401
    const noAuth = await postBridge(bridge.getUrl(), undefined, '/mcp/subagent/board', {
      sessionId: 'parent-1',
      input: { action: 'status' },
    });
    assert.equal(noAuth.status, 401);

    // Wrong token -> 401
    const badAuth = await postBridge(bridge.getUrl(), 'wrong-token', '/mcp/subagent/board', {
      sessionId: 'parent-1',
      input: { action: 'status' },
    });
    assert.equal(badAuth.status, 401);

    // GET -> 405
    const getRes = await fetch(`${bridge.getUrl()}/mcp/subagent/board`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(getRes.status, 405);

    // Recursion guard: sub: session rejected with 403 and isAvailableForSession is false
    assert.equal(isSubagentSlotId('sub:parent-1:coder:abcd'), true);
    assert.equal(service.isAvailableForSession('sub:parent-1:coder:abcd'), false);
    assert.equal(service.getCoordinatorGuidance('sub:parent-1:coder:abcd'), undefined);
    assert.equal(service.isAvailableForSession('parent-1'), true);
    assert.ok(service.getCoordinatorGuidance('parent-1')?.includes('graviton-subagents'));

    const nested = await postBridge(bridge.getUrl(), bridge.token, '/mcp/subagent/spawn', {
      sessionId: 'sub:parent-1:coder:abcd',
      cwd: tmp,
      input: { workers: [{ name: 'child', brief: 'nope' }] },
    });
    assert.equal(nested.status, 403);
  } finally {
    await service.dispose();
    await bridge.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Strict Presets + Default only policy rejects unknown presets and raw model overrides', async () => {
  const tmp = await makeTempDir('graviton-sub-policy-');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTextDelta('ok');
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const cfg = makeBridgeConfig({ defaultWorkspace: 'inherit' });
  const oai = makeOpenAiConfig();
  const targets = new Map<string, { model: string; effort?: ReasoningEffort }>();
  const service = new SubagentBridgeService({
    dataDir: tmp,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: (sid, t) => targets.set(sid, t),
    clearSessionTarget: (sid) => targets.delete(sid),
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'auto', activeTurnId: 'turn-1' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: () => {},
    requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
  });

  try {
    // Raw `model` property rejected
    await assert.rejects(
      () =>
        service.handleSpawn('p1', tmp, {
          workers: [{ name: 'w1', model: 'arbitrary-model', brief: 'do work' }],
        }),
      /Presets \+ Default only/i,
    );

    // Unknown preset ID rejected with list of valid presets
    await assert.rejects(
      () =>
        service.handleSpawn('p1', tmp, {
          workers: [{ name: 'w1', preset: 'nonexistent', brief: 'do work' }],
        }),
      /Valid presets: coder, researcher/i,
    );

    // Omitting preset uses defaultModel
    const defRes = await service.handleSpawn('p1', tmp, {
      workers: [{ name: 'default-w', brief: 'use default' }],
      wait: true,
    });
    const workers = defRes.workers as Array<{ model: string; preset: string }>;
    assert.equal(workers[0]?.preset, 'default');
    assert.equal(workers[0]?.model, 'deepseek-v4.1-flash-sg');

    // Valid preset uses preset model + effort
    const presetRes = await service.handleSpawn('p1', tmp, {
      workers: [{ name: 'res-1', preset: 'researcher', brief: 'explore' }],
      wait: true,
    });
    const pWorkers = presetRes.workers as Array<{ model: string; preset: string; effort: string }>;
    assert.equal(pWorkers[0]?.preset, 'researcher');
    assert.equal(pWorkers[0]?.model, 'glm-5.3-flash');
    assert.equal(pWorkers[0]?.effort, 'medium');
    assert.equal(driver.calls[1]?.config.model, 'openai:glm-5.3-flash');
    assert.ok(!driver.calls[1]?.config.systemPromptAppend?.includes('openui-lang'));
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Parallel spawn (with sharding), wait(any/all), multi-turn message continuity, and board', async () => {
  const tmp = await makeTempDir('graviton-sub-parallel-');
  const gates = new Map<string, () => void>();
  const driver = new MockSubagentDriver(async (call) => {
    const slot = call.config.sessionId;
    if (call.prompt.includes('SLOW')) {
      await new Promise<void>((resolve) => {
        gates.set(slot, resolve);
        call.resolveTurn = resolve;
      });
    }
    const reply = `Reply for ${slot}: ${call.prompt}`;
    call.callbacks.onTextDelta(reply);
    call.callbacks.onTurnComplete({
      status: call.canceled ? 'canceled' : 'done',
      usage: { inputTokens: 100, outputTokens: 50, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 150 },
    });
  });

  const cfg = makeBridgeConfig({ defaultWorkspace: 'inherit' });
  const oai = makeOpenAiConfig();
  const boardEvents: Array<{ title?: string; entries: SubagentBoardEntry[] }> = [];
  const usageRecords: SubagentUsageRecord[] = [];
  const service = new SubagentBridgeService({
    dataDir: tmp,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'auto', activeTurnId: 'turn-1' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: (_sid, title, entries) => boardEvents.push({ title, entries: [...entries] }),
    requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
    onWorkerUsage: (_sid, rec) => usageRecords.push(rec),
  });

  try {
    // Board title + post
    service.handleBoard('p1', { action: 'title', title: 'Parallel Refactor' });
    service.handleBoard('p1', { action: 'post', message: 'Use TypeScript strict mode.' });
    assert.equal(boardEvents.length, 2);
    const readRes = service.handleBoard('p1', { action: 'read' });
    assert.equal(readRes.title, 'Parallel Refactor');
    assert.equal((readRes.entries as SubagentBoardEntry[]).length, 1);

    // Parallel spawn: 1 fast + 1 slow + 2 sharded tasks
    const spawnRes = await service.handleSpawn('p1', tmp, {
      workers: [
        { name: 'fast', preset: 'researcher', brief: 'FAST task' },
        { name: 'slow', preset: 'researcher', brief: 'SLOW task' },
        { name: 'shard', preset: 'researcher', brief: 'Audit file', tasks: ['a.ts', 'b.ts'] },
      ],
    });
    const spawned = spawnRes.workers as Array<{ name: string; id: string }>;
    assert.deepEqual(
      spawned.map((w) => w.name),
      ['fast', 'slow', 'shard-1', 'shard-2'],
    );

    // Board note was injected into workers' initial systemPromptAppend
    assert.ok(driver.calls[0]?.config.systemPromptAppend?.includes('Use TypeScript strict mode.'));

    // wait(mode: "any") returns once fast/shards finish while slow is still running
    const anyRes = await service.handleWait('p1', { names: ['fast', 'slow'], mode: 'any' });
    assert.equal(anyRes.timedOut, false);
    const anyResults = anyRes.results as Array<{ name: string; status: string }>;
    assert.ok(anyResults.some((r) => r.name === 'fast' && r.status === 'waiting'));
    assert.deepEqual(anyRes.stillRunning, ['slow']);

    // Release slow worker and wait(mode: "all")
    const slowId = spawned.find((w) => w.name === 'slow')!.id;
    gates.get(slowId)?.();
    const allRes = await service.handleWait('p1', { mode: 'all' });
    assert.deepEqual(allRes.stillRunning, []);

    // Multi-turn continuity via subagent_message reuses exact same slotId
    const fastId = spawned.find((w) => w.name === 'fast')!.id;
    const msgRes = await service.handleMessage('p1', {
      name: 'fast',
      message: 'Follow-up turn 2',
      wait: true,
    });
    assert.equal(msgRes.status, 'waiting');
    assert.equal(msgRes.turnCount, 2);
    assert.ok(String(msgRes.response).includes('Follow-up turn 2'));
    const fastCalls = driver.calls.filter((c) => c.config.sessionId === fastId);
    assert.equal(fastCalls.length, 2);
    assert.equal(fastCalls[1]?.config.systemPromptAppend, undefined);

    // Worker usage attributed cleanly
    assert.equal(usageRecords.length, 5);
    assert.equal(usageRecords[0]?.model, 'glm-5.3-flash');
    assert.equal(usageRecords[0]?.totalTokens, 150);

    // Worker detail transcript contains both turns
    const detail = await service.getWorkerDetail('p1', fastId);
    assert.equal(detail?.turns.length, 2);
    assert.equal(detail?.turns[1]?.prompt, 'Follow-up turn 2');
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Concurrent prepareAgyProfile and writeProfileSettings mutex prevents settings.json corruption', async () => {
  const tmp = await makeTempDir('graviton-profile-mutex-');
  const profileDir = path.join(tmp, 'agy-openai-profile');
  const profile = resolveAgyProfile(profileDir);
  const auth: AgyAuthConfig = {
    authMethod: 'openai-compatible',
    apiKey: '',
    gcpProject: '',
    gcpLocation: '',
    openai: makeOpenAiConfig(),
  };

  try {
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        prepareAgyProfile({ profile, auth, userHome: tmp }).then(() =>
          writeProfileSettings(profile.settingsPath, auth, { customMarker: idx }),
        ),
      ),
    );

    const raw = await fs.readFile(profile.settingsPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.deepEqual(parsed.auth, { type: 'gemini-api-key' });
    assert.equal(typeof parsed.customMarker, 'number');

    // No leftover temp files
    const files = await fs.readdir(path.dirname(profile.settingsPath));
    assert.deepEqual(files.filter((f) => f.includes('.tmp.')), []);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Git worktrees isolate edits, detect dirty base, capture diffStat, clean up, and reject non-git dirs', async () => {
  const tmp = await makeTempDir('graviton-worktree-');
  const repoDir = path.join(tmp, 'repo');
  const nonGitDir = path.join(tmp, 'plain');
  const dataDir = path.join(tmp, 'data');
  await fs.mkdir(repoDir, { recursive: true });
  await fs.mkdir(nonGitDir, { recursive: true });
  await initGitRepo(repoDir);

  // Dirty parent working tree to verify baseDirty warning
  await fs.writeFile(path.join(repoDir, 'uncommitted.txt'), 'dirty\n', 'utf8');

  const driver = new MockSubagentDriver(async (call) => {
    // Worker modifies a file inside its isolated worktree cwd
    await fs.writeFile(path.join(call.config.cwd, 'README.md'), '# Test Repo\nEdited by worker\n', 'utf8');
    await fs.writeFile(path.join(call.config.cwd, 'worker-new.txt'), 'hello\n', 'utf8');
    call.callbacks.onTextDelta('Edited files in worktree.');
    call.callbacks.onTurnComplete({ status: 'done' });
  });

  const cfg = makeBridgeConfig();
  const oai = makeOpenAiConfig();
  const service = new SubagentBridgeService({
    dataDir,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({
      id,
      cwd: id === 'non-git' ? nonGitDir : repoDir,
      mode: 'auto',
      activeTurnId: 't1',
    }),
    onSubagentUpdate: () => {},
    onBoardUpdate: () => {},
    requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
  });

  try {
    // Non-git directory rejects workspace: 'worktree' with actionable hint
    await assert.rejects(
      () =>
        service.handleSpawn('non-git', nonGitDir, {
          workers: [{ name: 'w1', preset: 'coder', brief: 'edit' }],
        }),
      /not a git repository.*inherit/i,
    );

    // Git repo creates isolated worktree + branch
    const spawnRes = await service.handleSpawn('git-sess', repoDir, {
      workers: [{ name: 'coder-1', preset: 'coder', brief: 'update readme' }],
      wait: true,
    });
    const spawned = (spawnRes.workers as Array<Record<string, unknown>>)[0]!;
    assert.equal(spawned.baseDirty, true);
    const branch = String(spawned.worktreeBranch);
    const wtPath = String(spawned.worktreePath);
    assert.match(branch, /^graviton\/sub-coder-1-[a-f0-9]{6}$/);

    // Main repo README was NOT modified
    const mainReadme = await fs.readFile(path.join(repoDir, 'README.md'), 'utf8');
    assert.equal(mainReadme, '# Test Repo\n');

    // Wait results contain changedFiles & diffStat
    const result = (spawnRes.results as Array<Record<string, unknown>>)[0]!;
    const changed = result.changedFiles as string[];
    assert.ok(changed.includes('README.md'));
    assert.ok(changed.includes('worker-new.txt'));
    assert.ok(String(result.diffStat).includes('README.md'));

    // Kill with removeWorktree + deleteBranch cleans both
    const killRes = await service.handleKill('git-sess', {
      name: 'coder-1',
      removeWorktree: true,
      deleteBranch: true,
    });
    const killed = (killRes.killed as Array<Record<string, unknown>>)[0]!;
    assert.equal(killed.removedWorktree, true);
    assert.equal(killed.deletedBranch, true);
    await assert.rejects(() => fs.access(wtPath));

    const branches = await execFileAsync('git', ['branch', '--list', branch], { cwd: repoDir });
    assert.equal(branches.stdout.trim(), '');

    // Orphan pruning removes leftover worktree directory on startup
    const wtMgr = new WorktreeManager(dataDir);
    const orphan = await wtMgr.createWorktree('stale-sess', repoDir, 'orphan-1');
    const pruned = await wtMgr.pruneOrphans();
    assert.equal(pruned, 1);
    await assert.rejects(() => fs.access(orphan.worktreePath));
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Worker permissions forward to parent queue with [worker · model] tag and parent cancel unblocks wait', async () => {
  const tmp = await makeTempDir('graviton-sub-perm-');
  const activities: SubagentActivity[] = [];
  const forwardedPerms: PermissionRequest[] = [];
  let resolvePerm!: (d: { optionId: string; kind: PermissionOption['kind'] }) => void;

  const driver = new MockSubagentDriver(async (call) => {
    if (call.prompt.includes('NEED_PERM')) {
      const decision = await call.callbacks.onPermissionRequest({
        id: 'perm-worker-1',
        sessionId: call.config.sessionId,
        toolName: 'bash',
        title: 'Run tests',
        description: 'Antigravity CLI wants to run a command',
        command: 'npm test',
        options: [
          { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' },
        ],
        createdAt: Date.now(),
      });
      call.callbacks.onTextDelta(`Decision: ${decision.optionId}`);
      call.callbacks.onTurnComplete({ status: 'done' });
      return;
    }

    // Hang until canceled
    await new Promise<void>((resolve) => {
      call.resolveTurn = resolve;
    });
    call.callbacks.onTurnComplete({ status: 'canceled' });
  });

  const cfg = makeBridgeConfig({ defaultWorkspace: 'inherit' });
  const oai = makeOpenAiConfig();
  const service = new SubagentBridgeService({
    dataDir: tmp,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'default', activeTurnId: 't1' }),
    onSubagentUpdate: (_sid, _tid, act) => activities.push(act),
    onBoardUpdate: () => {},
    requestParentPermission: async (_parentId, req) => {
      forwardedPerms.push(req);
      return new Promise((resolve) => {
        resolvePerm = resolve;
      });
    },
  });

  try {
    // 1. Permission forwarding
    const spawnPerm = service.handleSpawn('parent-p', tmp, {
      workers: [{ name: 'tester', preset: 'researcher', brief: 'NEED_PERM' }],
      wait: true,
    });

    // Wait for permission card to arrive
    for (let i = 0; i < 40 && forwardedPerms.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(forwardedPerms.length, 1);
    assert.equal(forwardedPerms[0]?.sessionId, 'parent-p');
    assert.equal(forwardedPerms[0]?.title, '[tester · glm-5.3-flash] Run tests');
    assert.ok(activities.some((a) => a.status === 'waiting' && a.currentStep?.includes('permission')));

    // Approve permission -> worker completes
    resolvePerm({ optionId: 'allow_once', kind: 'allow_once' });
    const permOutcome = await spawnPerm;
    const permRes = (permOutcome.results as Array<Record<string, unknown>>)[0]!;
    assert.equal(permRes.response, 'Decision: allow_once');

    // 2. Parent cancellation immediately unblocks subagent_wait
    await service.handleSpawn('parent-p', tmp, {
      workers: [{ name: 'longrun', preset: 'researcher', brief: 'HANG' }],
    });
    const waitPromise = service.handleWait('parent-p', { names: ['longrun'], timeoutMs: 30_000 });
    await new Promise((r) => setTimeout(r, 30));
    await service.cancelActiveForParent('parent-p');

    const canceledRes = await waitPromise;
    assert.equal(canceledRes.canceled, true);
    assert.deepEqual(canceledRes.stillRunning, []);
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Stdio subagent-mcp-shim exposes tools without raw model arg and forwards tool calls', async () => {
  const tmp = await makeTempDir('graviton-sub-shim-');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const cfg = makeBridgeConfig({ defaultWorkspace: 'inherit' });
  const oai = makeOpenAiConfig();
  const service = new SubagentBridgeService({
    dataDir: tmp,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'auto' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: () => {},
    requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
  });
  const bridge = new SubagentMcpBridge(service);
  await bridge.start();

  const child = spawn(process.execPath, [SHIM_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GRAVITON_SUBAGENT_BRIDGE_URL: bridge.getUrl(),
      GRAVITON_SUBAGENT_BRIDGE_TOKEN: bridge.token,
      GRAVITON_SESSION_ID: 'shim-sess',
      GRAVITON_SESSION_CWD: tmp,
    },
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  rl.on('line', (line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const id = parsed.id as number | undefined;
    if (id !== undefined && pending.has(id)) {
      pending.get(id)!(parsed);
      pending.delete(id);
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25' });
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, 'graviton-subagents');

    const listed = await rpc(2, 'tools/list');
    const tools = (
      listed.result as {
        tools: Array<{
          name: string;
          _meta?: Record<string, unknown>;
          inputSchema: { properties: Record<string, unknown> };
        }>;
      }
    ).tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        'subagent_spawn',
        'subagent_wait',
        'subagent_inspect',
        'subagent_message',
        'subagent_board',
        'subagent_kill',
      ],
    );
    for (const tool of tools) {
      assert.equal(tool._meta?.['antigravity/alwaysLoad'], true);
    }
    const spawnSchema = tools[0]!.inputSchema as {
      properties: { workers: { items: { properties: Record<string, unknown> } } };
    };
    assert.equal('model' in spawnSchema.properties.workers.items.properties, false);

    const statusCall = await rpc(3, 'tools/call', {
      name: 'subagent_board',
      arguments: { action: 'status' },
    });
    const result = statusCall.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(result.isError, false);
    const parsedPayload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    assert.equal(parsedPayload.defaultModel, 'deepseek-v4.1-flash-sg');
    assert.equal(parsedPayload.defaultEffort, 'high');
    assert.equal(parsedPayload.defaultWorkspace, 'inherit');
    assert.equal(parsedPayload.maxConcurrent, 4);
  } finally {
    child.kill('SIGTERM');
    await service.dispose();
    await bridge.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('REST /api/runtime/subagents persists across server restart with zero secrets in runtime.json', async () => {
  const tmp = await makeTempDir('graviton-sub-rest-');
  const fakeAgy = await writeFakeAgy(tmp);
  const dataDir = path.join(tmp, 'data');

  let srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    defaultCwd: tmp,
    agyBin: fakeAgy,
    dataDir,
    userHome: tmp,
  });

  const base = () => `http://127.0.0.1:${srv.port}`;

  try {
    // Configure Custom Provider first
    const oaiRes = await fetch(`${base()}/api/runtime/openai`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        name: 'ZCoding',
        baseUrl: 'https://api.example.com/v1',
        model: 'deepseek-v4.1-flash-sg',
        models: ['deepseek-v4.1-flash-sg', 'glm-5.3-flash'],
        apiKey: 'sk-super-secret-key',
      }),
    });
    assert.equal(oaiRes.status, 200);

    // Reject invalid config (duplicate preset ID)
    const badPut = await fetch(`${base()}/api/runtime/subagents`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        defaultModel: 'deepseek-v4.1-flash-sg',
        presets: [
          { id: 'coder', label: 'Coder 1', model: 'deepseek-v4.1-flash-sg', workspace: 'worktree' },
          { id: 'coder', label: 'Coder 2', model: 'glm-5.3-flash', workspace: 'inherit' },
        ],
      }),
    });
    assert.equal(badPut.status, 400);

    // Save valid config
    const putRes = await fetch(`${base()}/api/runtime/subagents`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        defaultModel: 'deepseek-v4.1-flash-sg',
        defaultEffort: 'high',
        defaultWorkspace: 'worktree',
        presets: [
          {
            id: 'coder',
            label: 'Coder',
            model: 'deepseek-v4.1-flash-sg',
            effort: 'max',
            workspace: 'worktree',
            systemPrompt: 'Write clean code.',
          },
          {
            id: 'researcher',
            label: 'Researcher',
            model: 'glm-5.3-flash',
            effort: 'medium',
            workspace: 'inherit',
          },
        ],
        maxConcurrent: 6,
        defaultTimeoutMs: 180_000,
        autoCleanup: true,
      }),
    });
    assert.equal(putRes.status, 200);
    const saved = (await putRes.json()) as {
      config: SubagentBridgeConfig;
      providerReady: boolean;
      providerName: string;
    };
    assert.equal(saved.providerReady, true);
    assert.equal(saved.providerName, 'ZCoding');
    assert.equal(saved.config.maxConcurrent, 6);
    assert.equal(saved.config.presets.length, 2);

    // Verify runtime.json has subagentBridge and ZERO secrets
    const runtimeJson = await fs.readFile(path.join(dataDir, 'runtime.json'), 'utf8');
    assert.ok(runtimeJson.includes('deepseek-v4.1-flash-sg'));
    assert.equal(runtimeJson.includes('sk-super-secret-key'), false);

    // Restart server and verify persistence round-trip
    await srv.close();
    srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmp,
      agyBin: fakeAgy,
      dataDir,
      userHome: tmp,
    });

    const getRes = await fetch(`${base()}/api/runtime/subagents`);
    assert.equal(getRes.status, 200);
    const loaded = (await getRes.json()) as { config: SubagentBridgeConfig; providerReady: boolean };
    assert.equal(loaded.providerReady, true);
    assert.equal(loaded.config.enabled, true);
    assert.equal(loaded.config.defaultModel, 'deepseek-v4.1-flash-sg');
    assert.equal(loaded.config.maxConcurrent, 6);
    assert.equal(loaded.config.presets.length, 2);

    // Session subagents REST routes return empty list for new session and 404 for unknown worker
    const sessRes = await fetch(`${base()}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Swarm Test' }),
    });
    const session = (await sessRes.json()) as { id: string };
    const listRes = await fetch(`${base()}/api/sessions/${session.id}/subagents`);
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as { workers: unknown[]; entries: unknown[] };
    assert.deepEqual(listData.workers, []);

    const missingDetail = await fetch(`${base()}/api/sessions/${session.id}/subagents/nope`);
    assert.equal(missingDetail.status, 404);
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('validateSubagentBridgeConfig rejects models outside configured Custom Provider catalog when enabled', () => {
  const oai = makeOpenAiConfig();
  assert.throws(
    () =>
      validateSubagentBridgeConfig(
        {
          enabled: true,
          defaultModel: 'unlisted-model-xyz',
          presets: [],
        },
        oai,
      ),
    /not in the configured Custom Provider catalog/i,
  );
});

test('SessionManager attributes subagent worker tokens by worker model ID before and after session deletion', async () => {
  const tmp = await makeTempDir('graviton-sub-stats-');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const sm = new SessionManager(tmp, () => driver, () => {});
  await sm.init();
  try {
    const sess = await sm.create({
      workspaceId: 'ws-1',
      cwd: tmp,
      model: 'gemini-4-neon-xhigh',
    });
    sm.recordSubagentUsage(sess.id, {
      model: 'deepseek-v4.1-flash-sg',
      inputTokens: 800,
      outputTokens: 400,
      thinkingTokens: 100,
      cacheReadTokens: 200,
      totalTokens: 1500,
      toolCalls: 3,
      timestamp: Date.now(),
    });

    const statsBefore = sm.getStats('ws-1');
    assert.equal(statsBefore.totalTokens, 1500);
    assert.equal(statsBefore.totalToolCalls, 3);
    const workerEntry = statsBefore.byModel.find((m) => m.model === 'deepseek-v4.1-flash-sg');
    assert.ok(workerEntry);
    assert.equal(workerEntry.tokens, 1500);
    assert.equal(workerEntry.turns, 1);

    await sm.delete(sess.id);
    const statsAfter = sm.getStats('ws-1');
    assert.equal(statsAfter.totalTokens, 1500);
    assert.equal(statsAfter.totalToolCalls, 3);
    const archivedEntry = statsAfter.byModel.find((m) => m.model === 'deepseek-v4.1-flash-sg');
    assert.ok(archivedEntry);
    assert.equal(archivedEntry.tokens, 1500);
  } finally {
    await sm.flush();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('subagent_wait(mode: "any") without names drains already-settled uncollected workers once, and re-drains on follow-up turns', async () => {
  const tmp = await makeTempDir('graviton-sub-wait-any-');
  const gates = new Map<string, () => void>();
  const driver = new MockSubagentDriver(async (call) => {
    const slot = call.config.sessionId;
    if (call.prompt.includes('SLOW')) {
      await new Promise<void>((resolve) => {
        gates.set(slot, resolve);
        call.resolveTurn = resolve;
      });
    }
    call.callbacks.onTextDelta(`Done: ${call.prompt}`);
    call.callbacks.onTurnComplete({ status: 'done' });
  });

  const cfg = makeBridgeConfig({ defaultWorkspace: 'inherit' });
  const oai = makeOpenAiConfig();
  const service = new SubagentBridgeService({
    dataDir: tmp,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'auto', activeTurnId: 'turn-1' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: () => {},
    requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
  });

  try {
    const spawnRes = await service.handleSpawn('p-any', tmp, {
      workers: [
        { name: 'fast', preset: 'researcher', brief: 'FAST 1' },
        { name: 'slow', preset: 'researcher', brief: 'SLOW 1' },
      ],
    });
    const spawned = spawnRes.workers as Array<{ name: string; id: string }>;
    const slowId = spawned.find((w) => w.name === 'slow')!.id;

    // Wait a tick so `fast` settles BEFORE the coordinator invokes subagent_wait(mode: 'any')
    await new Promise((r) => setTimeout(r, 30));

    // 1. First wait(mode: 'any') without names immediately drains `fast` while `slow` keeps running
    const first = await service.handleWait('p-any', { mode: 'any' });
    assert.equal(first.timedOut, false);
    const firstResults = first.results as Array<{ name: string; response: string }>;
    assert.deepEqual(
      firstResults.map((r) => r.name),
      ['fast'],
    );
    assert.equal(firstResults[0]?.response, 'Done: FAST 1');
    assert.deepEqual(first.stillRunning, ['slow']);

    // 2. Second wait(mode: 'any') without names does NOT re-return `fast`; it waits for `slow`
    let secondResolved = false;
    const secondPromise = service.handleWait('p-any', { mode: 'any' }).then((res) => {
      secondResolved = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(secondResolved, false);

    gates.get(slowId)?.();
    const second = await secondPromise;
    assert.equal(second.timedOut, false);
    const secondResults = second.results as Array<{ name: string; response: string }>;
    assert.deepEqual(
      secondResults.map((r) => r.name),
      ['slow'],
    );
    assert.equal(secondResults[0]?.response, 'Done: SLOW 1');
    assert.deepEqual(second.stillRunning, []);

    // 3. A follow-up turn via subagent_message(wait: false) that settles early is drained again
    await service.handleMessage('p-any', {
      name: 'fast',
      message: 'FAST 2',
      wait: false,
    });
    await new Promise((r) => setTimeout(r, 30));

    const third = await service.handleWait('p-any', { mode: 'any' });
    const thirdResults = third.results as Array<{ name: string; response: string; turnCount: number }>;
    assert.deepEqual(
      thirdResults.map((r) => r.name),
      ['fast'],
    );
    assert.equal(thirdResults[0]?.response, 'Done: FAST 2');
    assert.equal(thirdResults[0]?.turnCount, 2);
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('subagent_board(status) exposes defaultWorkspace/defaultEffort and presets without workspace inherit defaultWorkspace dynamically', async () => {
  const tmp = await makeTempDir('graviton-sub-board-defaults-');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const oai = makeOpenAiConfig();
  let cfg = validateSubagentBridgeConfig(
    {
      enabled: true,
      defaultModel: 'deepseek-v4.1-flash-sg',
      defaultEffort: 'xhigh',
      defaultWorkspace: 'worktree',
      presets: [
        {
          id: 'dynamic',
          label: 'Dynamic Worker',
          model: 'deepseek-v4.1-flash-sg',
        },
        {
          id: 'pinned',
          label: 'Pinned Reader',
          model: 'glm-5.3-flash',
          workspace: 'inherit',
        },
      ],
    },
    oai,
  );

  // Dynamic preset stores workspace as undefined so changing defaultWorkspace updates it live
  assert.equal(cfg.presets[0]?.workspace, undefined);
  assert.equal(cfg.presets[1]?.workspace, 'inherit');

  const service = new SubagentBridgeService({
    dataDir: tmp,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'auto', activeTurnId: 't1' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: () => {},
    requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
  });

  try {
    const statusWorktree = service.handleBoard('p-def', { action: 'status' });
    assert.equal(statusWorktree.defaultWorkspace, 'worktree');
    assert.equal(statusWorktree.defaultEffort, 'xhigh');
    const presetsBefore = statusWorktree.presets as Array<{
      id: string;
      workspace: string;
      usesDefaultWorkspace?: boolean;
    }>;
    assert.equal(presetsBefore[0]?.workspace, 'worktree');
    assert.equal(presetsBefore[0]?.usesDefaultWorkspace, true);
    assert.equal(presetsBefore[1]?.workspace, 'inherit');
    assert.equal(presetsBefore[1]?.usesDefaultWorkspace, undefined);

    // Switching global defaultWorkspace dynamically updates the `dynamic` preset without touching `pinned`
    cfg = { ...cfg, defaultWorkspace: 'inherit' };
    const statusInherit = service.handleBoard('p-def', { action: 'status' });
    assert.equal(statusInherit.defaultWorkspace, 'inherit');
    const presetsAfter = statusInherit.presets as Array<{
      id: string;
      workspace: string;
      usesDefaultWorkspace?: boolean;
    }>;
    assert.equal(presetsAfter[0]?.workspace, 'inherit');
    assert.equal(presetsAfter[0]?.usesDefaultWorkspace, true);
    assert.equal(presetsAfter[1]?.workspace, 'inherit');

    // Spawning `dynamic` in a non-git temp dir now succeeds because it inherited `inherit`
    const spawned = await service.handleSpawn('p-def', tmp, {
      workers: [{ name: 'dyn-1', preset: 'dynamic', brief: 'run' }],
      wait: true,
    });
    const workers = spawned.workers as Array<{ workspaceMode: string }>;
    assert.equal(workers[0]?.workspaceMode, 'inherit');
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Unified Interactive Swarm Board (cswarm side)
// ---------------------------------------------------------------------------

function makeSwarmService(opts: {
  dataDir: string;
  driver: CliDriver;
  cwd?: string;
  cfg?: SubagentBridgeConfig;
  oai?: OpenAiProviderConfig;
  boardEvents?: Array<{ title?: string; entries: SubagentBoardEntry[] }>;
}): SubagentBridgeService {
  const cfg = opts.cfg ?? makeBridgeConfig({ defaultWorkspace: 'inherit' });
  const oai = opts.oai ?? makeOpenAiConfig();
  return new SubagentBridgeService({
    dataDir: opts.dataDir,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => opts.driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: opts.cwd ?? opts.dataDir, mode: 'auto', activeTurnId: 't1' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: (_sid, title, entries) =>
      opts.boardEvents?.push({ ...(title ? { title } : {}), entries: [...entries] }),
    requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
  });
}

test('postBoardFromUi and setBoardTitleFromUi append sequenced posts, emit board updates, and validate input', async () => {
  const tmp = await makeTempDir('graviton-swarm-board-');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const boardEvents: Array<{ title?: string; entries: SubagentBoardEntry[] }> = [];
  const service = makeSwarmService({ dataDir: tmp, driver, boardEvents });

  try {
    const first = service.postBoardFromUi('p-board', 'Please review the auth module.');
    assert.equal(first.entry.author, 'user');
    assert.equal(first.entry.kind, 'post');
    assert.equal(first.entry.seq, 1);
    assert.equal(first.entries.length, 1);
    assert.equal(boardEvents.length, 1);
    assert.equal(boardEvents[0]?.entries[0]?.seq, 1);

    const second = service.postBoardFromUi('p-board', '@researcher please double-check.', 'coordinator');
    assert.equal(second.entry.seq, 2);
    assert.equal(second.entry.author, 'coordinator');
    assert.equal(second.entries.length, 2);
    assert.equal(boardEvents.length, 2);

    // Title is trimmed & capped at 160 chars
    const longTitle = `  ${'T'.repeat(400)}  `;
    const titled = service.setBoardTitleFromUi('p-board', longTitle);
    assert.equal(titled.title.length, 160);
    assert.equal(titled.entries.length, 2);
    assert.equal(boardEvents.length, 3);
    assert.equal(boardEvents[2]?.title?.length, 160);

    // Validation
    assert.throws(() => service.postBoardFromUi('p-board', '   '), /must not be empty/i);
    assert.throws(() => service.postBoardFromUi('p-board', 'x'.repeat(4_001)), /at most 4000/i);
    assert.throws(() => service.setBoardTitleFromUi('p-board', '  '), /must not be empty/i);

    // Unified view extracts @mentions and totals tokens
    const data = service.getSwarmData('p-board');
    assert.equal(data.title?.length, 160);
    assert.equal(data.messages.length, 2);
    assert.deepEqual(data.messages[1]?.mentions, ['researcher']);
    assert.equal(data.cswarmAvailable, true);
    assert.equal(data.cswarmProviderName, 'ZCoding');
    assert.equal(data.cswarmDefaultModel, 'deepseek-v4.1-flash-sg');
    assert.equal(data.cswarmDefaultWorkspace, 'inherit');
    assert.deepEqual(
      data.cswarmPresets.map((p) => p.id),
      ['coder', 'researcher'],
    );
    assert.equal(data.totalTokens, 0);
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('spawnWorkerFromUi enforces Presets + Default only and records a compact brief board entry', async () => {
  const tmp = await makeTempDir('graviton-swarm-spawn-');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTextDelta('ok');
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const boardEvents: Array<{ title?: string; entries: SubagentBoardEntry[] }> = [];
  const service = makeSwarmService({ dataDir: tmp, driver, boardEvents });

  try {
    // Unknown preset rejected
    await assert.rejects(
      () =>
        service.spawnWorkerFromUi('p-spawn', {
          name: 'w1',
          preset: 'ghost',
          brief: 'do work',
        }),
      /Unknown preset 'ghost'/i,
    );

    // Arbitrary workspace modes rejected
    await assert.rejects(
      () =>
        service.spawnWorkerFromUi('p-spawn', {
          name: 'w1',
          brief: 'do work',
          workspace: 'share' as unknown as 'inherit',
        }),
      /workspace must be 'inherit' or 'worktree'/i,
    );

    // Missing name/brief rejected
    await assert.rejects(
      () => service.spawnWorkerFromUi('p-spawn', { name: '', brief: 'x' }),
      /name is required/i,
    );
    await assert.rejects(
      () => service.spawnWorkerFromUi('p-spawn', { name: 'w1', brief: '  ' }),
      /brief is required/i,
    );

    // 404 for unknown parent session
    const orphanService = new SubagentBridgeService({
      dataDir: tmp,
      getConfig: () => makeBridgeConfig({ defaultWorkspace: 'inherit' }),
      getOpenAiConfig: () => makeOpenAiConfig(),
      getDriver: () => driver,
      setSessionTarget: () => {},
      clearSessionTarget: () => {},
      getParentSession: () => undefined,
      onSubagentUpdate: () => {},
      onBoardUpdate: () => {},
      requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
    });
    await assert.rejects(
      () => orphanService.spawnWorkerFromUi('ghost-session', { name: 'w1', brief: 'x' }),
      /Unknown session 'ghost-session'/i,
    );
    await orphanService.dispose();

    const MARKER = 'SECRET_BRIEF_MARKER_XYZ';
    const worker = await service.spawnWorkerFromUi('p-spawn', {
      name: 'Researcher-One',
      preset: 'researcher',
      brief: `${MARKER} investigate caching`,
      role: 'Cache Auditor',
    });
    assert.equal(worker.name, 'researcher-one');
    assert.equal(worker.source, 'cswarm');
    assert.equal(worker.presetId, 'researcher');
    assert.equal(worker.role, 'Cache Auditor');
    assert.equal(worker.workspaceMode, 'inherit');
    assert.equal(worker.model, 'glm-5.3-flash');
    assert.equal(worker.canKill, true);
    // Running cswarm workers support direct steering via messageWorkerFromUi(..., { steer: true })
    assert.equal(worker.canMessage, true);
    assert.equal(worker.canInspectDiff, false);
    assert.ok(worker.brief?.includes(MARKER));

    // Brief board entry recorded as kind 'brief' and broadcast
    const data = service.getSwarmData('p-spawn');
    const briefEntries = data.messages.filter((m) => m.kind === 'brief');
    assert.equal(briefEntries.length, 1);
    assert.equal(briefEntries[0]?.author, 'coordinator');
    assert.equal(briefEntries[0]?.seq, 1);
    assert.ok(briefEntries[0]?.text.startsWith('@researcher-one '));
    assert.ok(briefEntries[0]?.text.includes(MARKER));
    assert.deepEqual(briefEntries[0]?.mentions, ['researcher-one']);
    assert.ok(boardEvents.some((e) => e.entries.some((entry) => entry.kind === 'brief')));

    // Worker system prompt must NOT include the brief board entry (prompt stays compact)
    await service.handleWait('p-spawn', { names: ['researcher-one'], mode: 'all' });
    const systemPrompt = driver.calls[0]?.config.systemPromptAppend ?? '';
    assert.ok(systemPrompt.includes('Cache Auditor'));
    assert.equal(systemPrompt.includes(MARKER), false);
    assert.equal(systemPrompt.includes('Shared swarm board'), false);

    // A deliberate post IS still injected into subsequent worker prompts
    service.postBoardFromUi('p-spawn', 'Prefer small commits.');
    await service.spawnWorkerFromUi('p-spawn', {
      name: 'researcher-two',
      preset: 'researcher',
      brief: 'second task',
    });
    const secondPrompt = driver.calls[1]?.config.systemPromptAppend ?? '';
    assert.ok(secondPrompt.includes('Prefer small commits.'));
    assert.equal(secondPrompt.includes(MARKER), false);
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('messageWorkerFromUi steers waiting workers, rejects running workers with 409, and 400/404 for killed or unknown', async () => {
  const tmp = await makeTempDir('graviton-swarm-message-');
  const gates = new Map<string, () => void>();
  const driver = new MockSubagentDriver(async (call) => {
    const slot = call.config.sessionId;
    if (call.prompt.includes('SLOW')) {
      await new Promise<void>((resolve) => {
        gates.set(slot, resolve);
        call.resolveTurn = resolve;
      });
    }
    call.callbacks.onTextDelta(`Reply: ${call.prompt}`);
    call.callbacks.onTurnComplete({ status: call.canceled ? 'canceled' : 'done' });
  });
  const service = makeSwarmService({ dataDir: tmp, driver });

  try {
    const spawned = await service.spawnWorkerFromUi('p-msg', {
      name: 'fast',
      preset: 'researcher',
      brief: 'FAST task',
    });
    await service.handleWait('p-msg', { names: ['fast'], mode: 'all' });

    const waiting = service.getSwarmData('p-msg').workers.find((w) => w.name === 'fast');
    assert.equal(waiting?.status, 'waiting');
    assert.equal(waiting?.canMessage, true);

    const steered = await service.messageWorkerFromUi('p-msg', spawned.id, 'Follow-up please');
    assert.equal(steered.name, 'fast');
    await service.handleWait('p-msg', { names: ['fast'], mode: 'all' });
    const fastCalls = driver.calls.filter((c) => c.config.sessionId === spawned.id);
    assert.equal(fastCalls.length, 2);
    assert.equal(fastCalls[1]?.prompt, 'Follow-up please');
    assert.equal(fastCalls[1]?.config.systemPromptAppend, undefined);

    // 409 while running
    const slow = await service.spawnWorkerFromUi('p-msg', {
      name: 'slow',
      preset: 'researcher',
      brief: 'SLOW task',
    });
    await assert.rejects(
      () => service.messageWorkerFromUi('p-msg', 'slow', 'too early'),
      (err: unknown) =>
        err instanceof SubagentBridgeError && err.statusCode === 409 && /still running/i.test(err.message),
    );
    gates.get(slow.id)?.();
    await service.handleWait('p-msg', { names: ['slow'], mode: 'all' });

    // Empty message -> 400
    await assert.rejects(
      () => service.messageWorkerFromUi('p-msg', 'fast', '   '),
      (err: unknown) => err instanceof SubagentBridgeError && err.statusCode === 400,
    );

    // Killed worker -> 400 (respawn required)
    await service.killWorkerFromUi('p-msg', 'fast');
    await assert.rejects(
      () => service.messageWorkerFromUi('p-msg', 'fast', 'ping'),
      (err: unknown) => err instanceof SubagentBridgeError && err.statusCode === 400,
    );

    // Unknown worker -> 404
    await assert.rejects(
      () => service.messageWorkerFromUi('p-msg', 'nope', 'ping'),
      (err: unknown) => err instanceof SubagentBridgeError && err.statusCode === 404,
    );
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('respawnWorkerFromUi reuses the saved brief, supports preset switching, and 409s while running', async () => {
  const tmp = await makeTempDir('graviton-swarm-respawn-');
  const gates = new Map<string, () => void>();
  const driver = new MockSubagentDriver(async (call) => {
    if (call.prompt.includes('HANG')) {
      await new Promise<void>((resolve) => {
        gates.set(call.config.sessionId, resolve);
        call.resolveTurn = resolve;
      });
    }
    call.callbacks.onTextDelta('done');
    call.callbacks.onTurnComplete({ status: call.canceled ? 'canceled' : 'done' });
  });
  const cfg = makeBridgeConfig({
    defaultWorkspace: 'inherit',
    presets: [
      {
        id: 'researcher',
        label: 'Researcher',
        model: 'glm-5.3-flash',
        effort: 'medium',
        workspace: 'inherit',
        systemPrompt: 'Explore read-only.',
      },
      {
        id: 'writer',
        label: 'Writer',
        model: 'deepseek-v4.1-flash-sg',
        effort: 'high',
        workspace: 'inherit',
        systemPrompt: 'Write docs.',
      },
    ],
  });
  const service = makeSwarmService({ dataDir: tmp, driver, cfg });

  try {
    const original = await service.spawnWorkerFromUi('p-rs', {
      name: 'scribe',
      preset: 'researcher',
      brief: 'ORIGINAL BRIEF 42',
    });
    await service.handleWait('p-rs', { names: ['scribe'], mode: 'all' });

    // Respawn with saved brief & preset
    const respawned = await service.respawnWorkerFromUi('p-rs', 'scribe');
    assert.notEqual(respawned.id, original.id);
    assert.equal(respawned.name, 'scribe');
    assert.equal(respawned.presetId, 'researcher');
    assert.equal(respawned.brief, 'ORIGINAL BRIEF 42');
    assert.equal(respawned.status, 'running');
    const callsAfterFirst = driver.calls.filter((c) => c.prompt === 'ORIGINAL BRIEF 42');
    assert.equal(callsAfterFirst.length, 2);
    await service.handleWait('p-rs', { names: ['scribe'], mode: 'all' });

    // Preset switching on respawn
    const switched = await service.respawnWorkerFromUi('p-rs', 'scribe', { preset: 'writer' });
    assert.equal(switched.presetId, 'writer');
    assert.equal(switched.model, 'deepseek-v4.1-flash-sg');
    assert.equal(switched.brief, 'ORIGINAL BRIEF 42');
    await service.handleWait('p-rs', { names: ['scribe'], mode: 'all' });

    // Brief override on respawn
    const overridden = await service.respawnWorkerFromUi('p-rs', 'scribe', {
      brief: 'NEW BRIEF 99',
    });
    assert.equal(overridden.brief, 'NEW BRIEF 99');
    assert.ok(driver.calls.some((c) => c.prompt === 'NEW BRIEF 99'));
    await service.handleWait('p-rs', { names: ['scribe'], mode: 'all' });

    // Unknown preset on respawn rejected
    await assert.rejects(
      () => service.respawnWorkerFromUi('p-rs', 'scribe', { preset: 'ghost' }),
      /Unknown preset 'ghost'/i,
    );

    // 409 while the worker is running
    const running = await service.spawnWorkerFromUi('p-rs', {
      name: 'hanger',
      preset: 'researcher',
      brief: 'HANG task',
    });
    await assert.rejects(
      () => service.respawnWorkerFromUi('p-rs', running.id),
      (err: unknown) => err instanceof SubagentBridgeError && err.statusCode === 409,
    );
    gates.get(running.id)?.();
    await service.handleWait('p-rs', { names: ['hanger'], mode: 'all' });

    // Unknown worker -> 404
    await assert.rejects(
      () => service.respawnWorkerFromUi('p-rs', 'ghost-worker'),
      (err: unknown) => err instanceof SubagentBridgeError && err.statusCode === 404,
    );
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('killAllFromUi stops every active worker and returns updated SwarmWorker entries', async () => {
  const tmp = await makeTempDir('graviton-swarm-killall-');
  const gates = new Map<string, () => void>();
  const driver = new MockSubagentDriver(async (call) => {
    await new Promise<void>((resolve) => {
      gates.set(call.config.sessionId, resolve);
      call.resolveTurn = resolve;
    });
    call.callbacks.onTurnComplete({ status: call.canceled ? 'canceled' : 'done' });
  });
  const service = makeSwarmService({ dataDir: tmp, driver });

  try {
    await service.spawnWorkerFromUi('p-kill', { name: 'a1', preset: 'researcher', brief: 'HANG a' });
    await service.spawnWorkerFromUi('p-kill', { name: 'a2', preset: 'researcher', brief: 'HANG b' });

    const before = service.getSwarmData('p-kill').workers;
    assert.equal(before.filter((w) => w.status === 'running').length, 2);

    const killed = await service.killAllFromUi('p-kill');
    assert.equal(killed.length, 2);
    assert.deepEqual(
      killed.map((w) => w.name).sort(),
      ['a1', 'a2'],
    );
    assert.equal(killed.every((w) => w.canKill === false), true);
    assert.equal(killed.every((w) => w.status !== 'running'), true);

    // Idempotent: a second call is a no-op
    const again = await service.killAllFromUi('p-kill');
    assert.equal(again.length, 2);

    // Unknown session -> empty list
    assert.deepEqual(await service.killAllFromUi('p-none'), []);

    for (const gate of gates.values()) gate();
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('getSwarmWorkerDetail captures a real unified git diff for worktree workers', async () => {
  const tmp = await makeTempDir('graviton-swarm-diff-');
  const repoDir = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  await fs.mkdir(repoDir, { recursive: true });
  await initGitRepo(repoDir);

  const driver = new MockSubagentDriver(async (call) => {
    await fs.writeFile(path.join(call.config.cwd, 'README.md'), '# Test Repo\nEdited by worker\n', 'utf8');
    await fs.writeFile(path.join(call.config.cwd, 'worker-new.txt'), 'hello\n', 'utf8');
    call.callbacks.onTextDelta('Edited files.');
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const service = makeSwarmService({ dataDir, driver, cwd: repoDir });

  try {
    const spawned = await service.spawnWorkerFromUi('p-diff', {
      name: 'coder-1',
      preset: 'coder',
      brief: 'update readme',
    });
    assert.equal(spawned.workspaceMode, 'worktree');
    assert.equal(spawned.hasWorktree, true);
    assert.equal(spawned.canInspectDiff, true);
    await service.handleWait('p-diff', { names: ['coder-1'], mode: 'all' });

    const detail = await service.getSwarmWorkerDetail('p-diff', spawned.id);
    assert.ok(detail);
    assert.equal(detail.worker.id, spawned.id);
    assert.equal(detail.turns.length, 1);
    assert.ok(detail.gitSummary);
    assert.ok(detail.gitSummary?.changedFiles.includes('README.md'));
    assert.ok(detail.gitSummary?.changedFiles.includes('worker-new.txt'));

    const diff = detail.gitSummary?.diff ?? '';
    assert.ok(diff.includes('diff --git a/README.md b/README.md'));
    assert.ok(diff.includes('+Edited by worker'));
    assert.ok(diff.includes('Untracked files:'));
    assert.ok(diff.includes('- worker-new.txt'));

    // By name also resolves
    const byName = await service.getSwarmWorkerDetail('p-diff', 'coder-1');
    assert.equal(byName?.worker.name, 'coder-1');

    // Unknown worker -> undefined
    assert.equal(await service.getSwarmWorkerDetail('p-diff', 'ghost'), undefined);

    // includeDiff=false (legacy path) never returns a diff
    const summaryOnly = await service.worktrees.inspectGitSummary(
      String(spawned.worktreePath),
      spawned.worktreeBranch,
      undefined,
      false,
    );
    assert.equal(summaryOnly.diff, undefined);

    // Direct WorktreeManager unified diff + clean truncation
    const direct = await service.worktrees.inspectGitSummary(
      String(spawned.worktreePath),
      spawned.worktreeBranch,
      undefined,
      true,
    );
    assert.ok(direct.diff?.includes('+Edited by worker'));
    assert.equal(direct.diff?.includes('... (diff truncated)'), false);

    const huge = await service.worktrees.inspectGitSummary(
      String(spawned.worktreePath),
      spawned.worktreeBranch,
      'HEAD',
      true,
    );
    assert.ok((huge.diff?.length ?? 0) <= 64_000 + '\n... (diff truncated)'.length);

    // Oversized tracked diffs are capped cleanly with a truncation marker
    const wtPath = String(spawned.worktreePath);
    const bigBody = Array.from({ length: 4_000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
    await fs.writeFile(path.join(wtPath, 'README.md'), `# Test Repo\n${bigBody}\n`, 'utf8');
    const truncated = await service.worktrees.inspectGitSummary(wtPath, spawned.worktreeBranch, 'HEAD', true);
    assert.ok((truncated.diff?.length ?? 0) > 64_000);
    assert.ok(truncated.diff?.endsWith('\n... (diff truncated)'));
    assert.equal(truncated.diff?.slice(0, 64_000), (truncated.diff ?? '').slice(0, 64_000));
    assert.equal((truncated.diff ?? '').length, 64_000 + '\n... (diff truncated)'.length);
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('swarm board state persists atomically to disk and rehydrates into a fresh service instance', async () => {
  const tmp = await makeTempDir('graviton-swarm-persist-');
  const dataDir = path.join(tmp, 'data');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTextDelta('persisted reply');
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const service = makeSwarmService({ dataDir, driver });

  try {
    service.setBoardTitleFromUi('session-persist', 'Persistent Swarm');
    service.postBoardFromUi('session-persist', 'Remember this note.');
    await service.spawnWorkerFromUi('session-persist', {
      name: 'keeper',
      preset: 'researcher',
      brief: 'KEEP BRIEF 7',
    });
    await service.handleWait('session-persist', { names: ['keeper'], mode: 'all' });
    const before = service.getSwarmData('session-persist');
    assert.equal(before.workers.length, 1);
    assert.equal(before.messages.length, 2);

    await service.flushPersists();

    // State file lives under <dataDir>/swarm and is valid JSON
    const stateFile = path.join(dataDir, 'swarm', 'session-persist.json');
    const raw = JSON.parse(await fs.readFile(stateFile, 'utf8')) as {
      version: number;
      title?: string;
      boardSeq: number;
      board: SubagentBoardEntry[];
      workers: Array<{ name: string; brief: string; status: string; turns: unknown[] }>;
    };
    assert.equal(raw.version, 1);
    assert.equal(raw.title, 'Persistent Swarm');
    assert.equal(raw.boardSeq, 2);
    assert.equal(raw.board.length, 2);
    assert.equal(raw.workers[0]?.name, 'keeper');
    assert.equal(raw.workers[0]?.brief, 'KEEP BRIEF 7');
    assert.equal(raw.workers[0]?.turns.length, 1);
    assert.equal(raw.workers[0]?.status, 'waiting');

    // No stray tmp files
    const files = await fs.readdir(path.join(dataDir, 'swarm'));
    assert.deepEqual(
      files.filter((f) => f.includes('.tmp.')),
      [],
    );

    // disposeParent keeps persisted history (only deletePersistedState removes it)
    await service.disposeParent('session-persist');
    await assert.doesNotReject(() => fs.access(stateFile));

    // Fresh service instance rehydrates title, board, and worker metadata
    const driver2 = new MockSubagentDriver(async (call) => {
      call.callbacks.onTurnComplete({ status: 'done' });
    });
    const revived = makeSwarmService({ dataDir, driver: driver2 });
    try {
      const data = revived.getSwarmData('session-persist');
      assert.equal(data.title, 'Persistent Swarm');
      assert.equal(data.messages.length, 2);
      const restoredPost = data.messages.find((m) => m.kind === 'post');
      assert.equal(restoredPost?.text, 'Remember this note.');
      assert.equal(restoredPost?.seq, 1);
      const restoredBrief = data.messages.find((m) => m.kind === 'brief');
      assert.equal(restoredBrief?.text, '@keeper KEEP BRIEF 7');
      assert.equal(restoredBrief?.seq, 2);
      assert.equal(data.workers.length, 1);
      const restored = data.workers[0]!;
      assert.equal(restored.name, 'keeper');
      assert.equal(restored.brief, 'KEEP BRIEF 7');
      assert.equal(restored.status, 'stopped');
      assert.equal(restored.canRespawn, true);
      assert.equal(restored.canKill, false);
      assert.equal(restored.canMessage, false);
      assert.equal(restored.summary, 'persisted reply');

      // Transcript survived rehydration
      const detail = await revived.getSwarmWorkerDetail('session-persist', 'keeper');
      assert.equal(detail?.turns.length, 1);
      assert.equal(detail?.turns[0]?.prompt, 'KEEP BRIEF 7');

      // Board seq continues monotonically after hydration
      const nextPost = revived.postBoardFromUi('session-persist', 'After restart.');
      assert.equal(nextPost.entry.seq, 3);

      // Hydrated historical workers can be respawned
      const respawned = await revived.respawnWorkerFromUi('session-persist', 'keeper');
      assert.equal(respawned.name, 'keeper');
      assert.equal(respawned.brief, 'KEEP BRIEF 7');
      assert.equal(respawned.status, 'running');
      await revived.handleWait('session-persist', { names: ['keeper'], mode: 'all' });

      // deletePersistedState removes the file
      await revived.deletePersistedState('session-persist');
      await assert.rejects(() => fs.access(stateFile));
    } finally {
      await revived.dispose();
    }
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('swarm state filenames are sanitized against path traversal', async () => {
  const tmp = await makeTempDir('graviton-swarm-traversal-');
  const dataDir = path.join(tmp, 'data');
  const driver = new MockSubagentDriver(async (call) => {
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  const service = makeSwarmService({ dataDir, driver });

  try {
    service.postBoardFromUi('../../etc/evil', 'traversal attempt');
    await service.flushPersists();

    const swarmDir = path.resolve(dataDir, 'swarm');
    const files = await fs.readdir(swarmDir);
    assert.equal(files.length, 1);
    const statePath = path.resolve(swarmDir, files[0]!);
    assert.ok(statePath.startsWith(`${swarmDir}${path.sep}`));
    assert.equal(statePath.includes('..'), false);

    // Hydration from the sanitized file works for the same (unsafe) session id
    const revived = makeSwarmService({ dataDir, driver });
    try {
      assert.equal(revived.getSwarmData('../../etc/evil').messages.length, 1);
    } finally {
      await revived.dispose();
    }
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('summarizeFinalResponse prefers the final conclusion over opening preambles', () => {
  const verbose = [
    "I'll start by reading the key files to understand the existing structure.",
    '',
    '```ts',
    'const ignored = true;',
    '```',
    '',
    '---',
    '',
    '| File | Lines |',
    '|---|---|',
    '| foo.ts | +12 |',
    '',
    'All 24 tests pass and typecheck is green with 0 errors.',
  ].join('\n');
  assert.equal(
    summarizeFinalResponse(verbose),
    'All 24 tests pass and typecheck is green with 0 errors.',
  );
  assert.equal(summarizeFinalResponse('Single line result.'), 'Single line result.');
});

test('subagent_inspect, live token streaming, runningDetails on wait, and steer on running worker', async () => {
  const tmp = await makeTempDir('graviton-swarm-steer-');
  const dataDir = path.join(tmp, 'data');

  let turnCount = 0;
  let releaseFirstTurn: (() => void) | undefined;
  const driver = new MockSubagentDriver(async (call) => {
    turnCount += 1;
    if (turnCount === 1) {
      call.callbacks.onThinkingDelta?.('Analyzing codebase carefully…');
      call.callbacks.onToolUpdate({
        id: 'tc-1',
        name: 'read_file',
        title: 'Read index.ts',
        kind: 'read',
        status: 'done',
        filePath: 'packages/server/src/index.ts',
        startedAt: Date.now(),
      });
      call.callbacks.onTextDelta("I'll start by reading files.");
      await new Promise<void>((resolve) => {
        releaseFirstTurn = resolve;
      });
      call.callbacks.onTurnComplete({ status: 'canceled' });
      return;
    }
    call.callbacks.onTextDelta("Let me apply the steered fix.\n\nSteered fix complete and verified.");
    call.callbacks.onTurnComplete({
      status: 'done',
      usage: { inputTokens: 100, outputTokens: 40, thinkingTokens: 10, cacheReadTokens: 0, totalTokens: 150 },
    });
  });
  const origCancel = driver.cancelTurn.bind(driver);
  driver.cancelTurn = async (slotId: string) => {
    await origCancel(slotId);
    releaseFirstTurn?.();
  };

  const service = makeSwarmService({ dataDir, driver });
  const mcpBridge = new SubagentMcpBridge(service);
  await mcpBridge.start();

  try {
    assert.ok(SUBAGENT_MCP_SAFE_WAIT_MS <= 120_000, 'MCP safe wait cap stays well under 3m deadline');

    const spawned = (await service.handleSpawn('parent-steer', tmp, {
      workers: [{ name: 'w1', preset: 'researcher', brief: 'Inspect repo', workspace: 'inherit' }],
      wait: false,
    })) as { workers: Array<{ id: string }> };
    const slotId = spawned.workers[0]!.id;

    // Wait briefly for turn 1 to emit tool call
    await new Promise((r) => setTimeout(r, 30));

    // Stream live usage delta while running
    service.recordLiveUsageDelta(slotId, {
      inputTokens: 500,
      outputTokens: 60,
      thinkingTokens: 20,
      cacheReadTokens: 0,
      totalTokens: 580,
    });

    // 1. Inspect via MCP loopback route while running
    const inspectRes = await fetch(`${mcpBridge.getUrl()}/mcp/subagent/inspect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mcpBridge.token}`,
      },
      body: JSON.stringify({ sessionId: 'parent-steer', cwd: tmp, input: { name: 'w1', maxTools: 5 } }),
    });
    assert.equal(inspectRes.status, 200);
    const inspected = (await inspectRes.json()) as {
      status: string;
      tokens: number;
      recentTools: Array<{ name: string; target?: string }>;
      thinkingTail?: string;
    };
    assert.equal(inspected.status, 'running');
    assert.equal(inspected.tokens, 580);
    assert.equal(inspected.recentTools.length, 1);
    assert.equal(inspected.recentTools[0]?.name, 'read_file');
    assert.match(inspected.thinkingTail ?? '', /Analyzing codebase/);

    // 2. Board status includes live tokens & recentTools while running
    const boardStatus = service.handleBoard('parent-steer', { action: 'status' }) as {
      workers: Array<{ name: string; tokens: number; recentTools?: unknown[] }>;
    };
    assert.equal(boardStatus.workers[0]?.tokens, 580);
    assert.equal(boardStatus.workers[0]?.recentTools?.length, 1);

    // 3. Steer running worker without killing it
    const steered = (await service.handleMessage('parent-steer', {
      name: 'w1',
      message: 'Skip reading and ship the fix',
      steer: true,
      wait: true,
    })) as { steered?: boolean; status: string; response: string };
    assert.equal(steered.steered, true);
    assert.equal(steered.status, 'waiting');
    assert.match(steered.response, /Steered fix complete/);

    // Final summary picks conclusion rather than opening preamble
    const afterStatus = service.handleBoard('parent-steer', { action: 'status' }) as {
      workers: Array<{ summary?: string; tokens: number }>;
    };
    assert.equal(afterStatus.workers[0]?.summary, 'Steered fix complete and verified.');
    // Turn 1's 580 committed on cancel + Turn 2's 150 = 730 (no double-counting)
    assert.equal(afterStatus.workers[0]?.tokens, 730);
  } finally {
    await mcpBridge.close();
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('worktrees auto-symlink gitignored node_modules without polluting changedFiles and clean up cleanly after killing a running worker', async () => {
  const tmp = await makeTempDir('graviton-wt-nm-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  await fs.mkdir(path.join(repo, 'node_modules', 'dummy-pkg'), { recursive: true });
  await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n', 'utf8');
  await fs.writeFile(path.join(repo, 'index.ts'), 'export const x = 1;\n', 'utf8');
  await fs.writeFile(path.join(repo, 'node_modules', 'dummy-pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  await execFileAsync('git', ['add', '.gitignore', 'index.ts'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

  let releaseTurn: (() => void) | undefined;
  const driver = new MockSubagentDriver(async (call) => {
    await new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    call.callbacks.onTurnComplete({ status: 'canceled' });
  });
  const origCancel = driver.cancelTurn.bind(driver);
  driver.cancelTurn = async (slotId: string) => {
    await origCancel(slotId);
    setTimeout(() => releaseTurn?.(), 30);
  };

  const service = makeSwarmService({ dataDir, driver, cwd: repo });
  try {
    const spawned = (await service.handleSpawn('parent-wt', repo, {
      workers: [{ name: 'wt-coder', preset: 'coder', brief: 'Edit index.ts', workspace: 'worktree' }],
      wait: false,
    })) as { workers: Array<{ worktreePath?: string; worktreeBranch?: string }> };
    const wtPath = spawned.workers[0]!.worktreePath!;
    const branch = spawned.workers[0]!.worktreeBranch!;

    // node_modules was auto-symlinked into the worktree
    const nmStat = await fs.lstat(path.join(wtPath, 'node_modules'));
    assert.equal(nmStat.isSymbolicLink(), true);

    // changedFiles does NOT list the symlinked node_modules even though .gitignore had trailing slash
    const summary = await service.worktrees.inspectGitSummary(wtPath, branch, 'HEAD', true);
    assert.deepEqual(summary.changedFiles, []);

    // Killing the still-running worker cleanly removes worktree AND branch
    const killRes = (await service.handleKill('parent-wt', {
      name: 'wt-coder',
      removeWorktree: true,
      deleteBranch: true,
    })) as { killed: Array<{ removedWorktree: boolean; deletedBranch: boolean }> };
    assert.equal(killRes.killed[0]?.removedWorktree, true);
    assert.equal(killRes.killed[0]?.deletedBranch, true);
    await assert.rejects(() => fs.lstat(wtPath));
    const branchList = await execFileAsync('git', ['branch', '--list', branch], { cwd: repo });
    assert.equal(branchList.stdout.trim(), '');
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('primary Google models are available in /cswarm, clearly marked as Google, and route directly to primary profile', async () => {
  const tmp = await makeTempDir('graviton-google-subagent-');
  const dataDir = path.join(tmp, 'data');

  const primaryModels: PrimaryModelsInfo = {
    ready: true,
    label: 'Google',
    models: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        family: 'Gemini 4',
        description: 'Primary Google model',
        provider: 'antigravity',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        contextWindow: 1_000_000,
      },
      {
        id: 'gemini-3-flash',
        label: 'Gemini 3 Flash',
        family: 'Gemini 3',
        description: 'Primary Google flash model',
        provider: 'antigravity',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        contextWindow: 1_000_000,
      },
    ],
  };

  // Validate config works with ONLY Google models (Custom Provider disabled!)
  const disabledOpenAi: OpenAiProviderConfig = {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: '',
    models: [],
  };
  const validated = validateSubagentBridgeConfig(
    {
      enabled: true,
      defaultModel: 'gemini-3-flash',
      defaultProvider: 'google',
      defaultWorkspace: 'inherit',
      presets: [
        {
          id: 'architect',
          label: 'Architect',
          model: 'gemini-4-neon',
          provider: 'google',
          effort: 'xhigh',
          workspace: 'inherit',
        },
      ],
    },
    disabledOpenAi,
    primaryModels,
  );
  assert.equal(validated.defaultProvider, 'google');
  assert.equal(validated.presets[0]?.provider, 'google');

  // Rejects unlisted Google model
  assert.throws(
    () =>
      validateSubagentBridgeConfig(
        {
          enabled: true,
          defaultModel: 'gemini-does-not-exist',
          defaultProvider: 'google',
        },
        disabledOpenAi,
        primaryModels,
      ),
    (err: unknown) => err instanceof SubagentBridgeError && err.statusCode === 400,
  );

  const openAiTargetsSet: string[] = [];
  const driverModelsSeen: string[] = [];
  const driver = new MockSubagentDriver(async (call) => {
    driverModelsSeen.push(call.config.model);
    call.callbacks.onContextUsage?.({ used: 4200, size: 1_000_000 });
    call.callbacks.onTextDelta('Google primary worker finished cleanly.');
    call.callbacks.onTurnComplete({ status: 'done' });
  });

  const service = new SubagentBridgeService({
    dataDir,
    getConfig: () => validated,
    getOpenAiConfig: () => disabledOpenAi,
    getPrimaryModels: () => primaryModels,
    getDriver: () => driver,
    setSessionTarget: (sid) => openAiTargetsSet.push(sid),
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'auto' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: () => {},
    requestParentPermission: async () => ({ optionId: 'allow', kind: 'allow_once' }),
  });

  try {
    assert.equal(service.isAvailableForSession('parent-g'), true);
    const status = service.getStatus();
    assert.equal(status.providerReady, true);
    assert.equal(status.googleReady, true);
    assert.equal(status.customProviderReady, false);
    assert.ok(
      status.availableModels.some((m) => m.id === 'gemini-4-neon' && m.provider === 'google' && m.providerLabel === 'Google'),
    );

    const guidance = service.getCoordinatorGuidance('parent-g') ?? '';
    assert.match(guidance, /\[Google\]/);
    assert.match(guidance, /subagent_inspect/);

    const spawned = (await service.handleSpawn('parent-g', tmp, {
      workers: [{ name: 'arch', preset: 'architect', brief: 'Design API' }],
      wait: true,
    })) as { workers: Array<{ provider: string; model: string }>; results: Array<{ status: string; usage: { totalTokens: number } }> };

    // Routed directly to primary Google model (no `openai:` prefix, no OpenAI bridge target set!)
    assert.deepEqual(driverModelsSeen, ['gemini-4-neon']);
    assert.deepEqual(openAiTargetsSet, []);
    assert.equal(spawned.workers[0]?.provider, 'Google');
    assert.equal(spawned.results[0]?.status, 'waiting');
    // Live onContextUsage floor persisted when onTurnComplete omitted explicit usage
    assert.equal(spawned.results[0]?.usage.totalTokens, 4200);

    const swarmData = service.getSwarmData('parent-g');
    assert.equal(swarmData.cswarmDefaultProvider, 'google');
    assert.equal(swarmData.cswarmPresets[0]?.provider, 'google');
    assert.equal(swarmData.workers[0]?.modelProvider, 'google');
    assert.equal(swarmData.workers[0]?.providerName, 'Google');
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('cswarm subagent_message(steer: true) soft-steers running worker without canceling, supports permission staging, and honors interrupt: true', async () => {
  const tmp = await makeTempDir('graviton-swarm-soft-steer-');
  const dataDir = path.join(tmp, 'data');

  const steersReceived: string[] = [];
  let cancelCount = 0;
  let turnNum = 0;
  let releaseTurn1!: () => void;
  let releaseTurn2!: () => void;
  let resolvePerm!: (d: { optionId: string; kind: 'allow_once' }) => void;
  let permRequested!: () => void;
  const permReady = new Promise<void>((r) => { permRequested = r; });

  const driver = new MockSubagentDriver(async (call) => {
    turnNum += 1;
    const n = turnNum;
    if (n === 1) {
      call.callbacks.onToolUpdate({
        id: 'w-tc-1',
        name: 'run_command',
        title: 'npm test',
        kind: 'command',
        status: 'running',
        startedAt: Date.now(),
      });
      await new Promise<void>((r) => { releaseTurn1 = r; });
      call.callbacks.onToolUpdate({
        id: 'w-tc-1',
        name: 'run_command',
        title: 'npm test',
        kind: 'command',
        status: 'done',
        output: 'all tests passed',
        startedAt: Date.now(),
      });
      call.callbacks.onTextDelta(`Completed with steers: ${steersReceived.join(' | ')}`);
      call.callbacks.onTurnComplete({
        status: 'done',
        usage: { inputTokens: 120, outputTokens: 30, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 150 },
      });
      return;
    }
    if (n === 2) {
      await call.callbacks.onPermissionRequest({
        id: 'w-perm-1',
        sessionId: call.config.sessionId,
        toolName: 'run_command',
        title: 'Run deploy script',
        description: 'Needs approval',
        options: [{ optionId: 'allow_once', label: 'Allow', kind: 'allow_once' }],
        createdAt: Date.now(),
      });
      await new Promise<void>((r) => { releaseTurn2 = r; });
      call.callbacks.onTextDelta('Turn 2 done');
      call.callbacks.onTurnComplete({ status: 'done' });
      return;
    }
    call.callbacks.onTextDelta('Hard-interrupted turn 3 done');
    call.callbacks.onTurnComplete({ status: 'done' });
  });
  driver.steerPrompt = async (_cfg, prompt) => {
    steersReceived.push(prompt);
    return { outcome: 'delivered' };
  };
  const origCancel = driver.cancelTurn.bind(driver);
  driver.cancelTurn = async (slotId: string) => {
    cancelCount += 1;
    await origCancel(slotId);
    releaseTurn2?.();
  };

  const cfg = makeBridgeConfig();
  const oai = makeOpenAiConfig();
  const service = new SubagentBridgeService({
    dataDir,
    getConfig: () => cfg,
    getOpenAiConfig: () => oai,
    getDriver: () => driver,
    setSessionTarget: () => {},
    clearSessionTarget: () => {},
    getParentSession: (id) => ({ id, cwd: tmp, mode: 'auto', activeTurnId: 'turn-1' }),
    onSubagentUpdate: () => {},
    onBoardUpdate: () => {},
    requestParentPermission: () => {
      permRequested();
      return new Promise((resolve) => { resolvePerm = resolve; });
    },
  });

  try {
    // 1. Spawn worker and soft-steer while tool is running
    await service.handleSpawn('parent-soft', tmp, {
      workers: [{ name: 'coder', preset: 'coder', brief: 'Run test suite', workspace: 'inherit' }],
      wait: false,
    });
    await new Promise((r) => setTimeout(r, 25));

    const softRes = (await service.handleMessage('parent-soft', {
      name: 'coder',
      message: 'also check lint warnings',
      steer: true,
      wait: false,
    })) as { steered?: boolean; status: string };
    assert.equal(softRes.steered, true);
    assert.equal(softRes.status, 'running');
    assert.equal(cancelCount, 0, 'soft steer must NOT call driver.cancelTurn');
    assert.deepEqual(steersReceived, ['also check lint warnings']);

    // Inspect exposes inline steeredMessages on the single running turn
    const inspected = (await service.handleInspect('parent-soft', { name: 'coder' })) as {
      turnCount: number;
      steeredMessages?: Array<{ content: string; status: string }>;
    };
    assert.equal(inspected.turnCount, 1);
    assert.equal(inspected.steeredMessages?.length, 1);
    assert.equal(inspected.steeredMessages?.[0]?.content, 'also check lint warnings');
    assert.equal(inspected.steeredMessages?.[0]?.status, 'delivered');

    // Finish turn 1 while waiting
    const waitPromise = service.handleWait('parent-soft', { names: ['coder'], mode: 'all' });
    releaseTurn1();
    const waited = (await waitPromise) as { results: Array<{ status: string; response: string }> };
    assert.equal(waited.results[0]?.status, 'waiting');
    assert.match(waited.results[0]?.response ?? '', /also check lint warnings/);

    // 2. Follow-up turn enters permission wait -> soft steer stages as pending_permission, flushes on approval
    await service.handleMessage('parent-soft', { name: 'coder', message: 'run deploy', wait: false });
    await permReady;

    const staged = (await service.handleMessage('parent-soft', {
      name: 'coder',
      message: 'dry-run only',
      steer: true,
      wait: false,
    })) as { steered?: boolean; pendingPermission?: boolean };
    assert.equal(staged.steered, true);
    assert.equal(staged.pendingPermission, true);
    assert.equal(cancelCount, 0);
    assert.deepEqual(steersReceived, ['also check lint warnings']);

    resolvePerm({ optionId: 'allow_once', kind: 'allow_once' });
    for (let i = 0; i < 30 && steersReceived.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(steersReceived, ['also check lint warnings', 'dry-run only']);

    // 3. Explicit interrupt: true still performs hard-cancel + new turn
    const hardRes = (await service.handleMessage('parent-soft', {
      name: 'coder',
      message: 'abort and redo',
      steer: true,
      interrupt: true,
      wait: true,
    })) as { steered?: boolean; response: string };
    assert.equal(hardRes.steered, true);
    assert.equal(cancelCount, 1);
    assert.match(hardRes.response, /Hard-interrupted turn 3 done/);
  } finally {
    await service.dispose();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

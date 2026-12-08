import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  computeCacheHitRate,
  estimateSessionContextUsage,
  type ContextUsage,
  type PermissionRequest,
  type ServerEvent,
  type Session,
  type SubagentActivity,
  type ToolCallItem,
} from '@graviton/shared';
import {
  AcpCliDriver,
  extractAutoReviewMeta,
  extractDiffFromAcpContent,
  formatAcpRpcError,
  mapAntigravitySessionMode,
  parseAcpContextUsage,
  parseAcpTurnUsage,
  parseElicitationFields,
} from '../drivers/acp-driver.js';
import { PERSONAL_AUTH } from '../services/agy-profile.js';
import {
  SessionManager,
  WORKSPACE_NOTES_MAX_CHARS,
  formatWorkspaceNotesForSystemPrompt,
} from '../services/session-manager.js';
import { buildConversationHandoff } from '../services/session-handoff.js';
import type { CliDriver, DriverCallbacks, DriverSessionConfig } from '../drivers/types.js';

async function createFakeAgyBinary(dir: string): Promise<string> {
  const binPath = path.join(dir, 'fake-agy.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

const args = process.argv.slice(2);

if (args[0] === '--version') {
  console.log('agy 1.5.14-test');
  process.exit(0);
}

if (args[0] === 'acp') {
  const rl = readline.createInterface({ input: process.stdin });
  let pendingPermResolve = null;

  rl.on('line', async (line) => {
    const msg = JSON.parse(line);
    if (msg.id && !msg.method && pendingPermResolve) {
      pendingPermResolve(msg.result);
      pendingPermResolve = null;
      return;
    }

    if (msg.method === 'initialize') {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
          agentCapabilities: { loadSession: true },
        },
      }));
      return;
    }

    if (msg.method === 'authenticate') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      return;
    }

    if (msg.method === 'session/new') {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: 'acp-sess-42',
          configOptions: [{ id: 'model', name: 'Model', currentValue: 'gemini-4-neon-medium' }],
        },
      }));
      return;
    }

    if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      return;
    }

    if (msg.method === 'session/prompt') {
      // 1. Emit thought + tool call + subagent update
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-sess-42',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning edit...' } },
        },
      }));

      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-sess-42',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-hydro-1',
            typeName: 'hydrogen-worker',
            role: 'Hydrogen Verifier',
            model: 'gemini-4-hydrogen-medium',
            status: 'done',
            summary: 'Checked 3 files',
          },
        },
      }));

      // 2. Request permission from client
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'session/request_permission',
        params: {
          sessionId: 'acp-sess-42',
          toolCall: {
            toolCallId: 'tc-1',
            kind: 'run_command',
            title: 'Run tests',
            rawInput: { CommandLine: 'npm test' },
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
      }));

      const permRes = await new Promise((resolve) => {
        pendingPermResolve = resolve;
      });

      const decision = permRes?.outcome?.optionId ?? 'unknown';
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-sess-42',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-1',
            kind: 'run_command',
            title: 'Run tests',
            status: 'completed',
            content: [{ type: 'text', text: 'decision=' + decision }],
          },
        },
      }));

      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-sess-42',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ACP response approved=' + decision },
          },
        },
      }));

      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-sess-42',
          update: { sessionUpdate: 'usage_update', used: 8785, size: 1048576 },
        },
      }));

      console.log(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 35, thoughtTokens: 12, cachedReadTokens: 80, totalTokens: 247 },
        },
      }));
    }
  });
}
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

describe('Antigravity CLI Drivers', () => {
  it('AcpCliDriver handles initialize, session/new, streaming chunks, subagents, and bidirectional permission approval', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gc-acp-test-'));
    try {
      const fakeBin = await createFakeAgyBinary(tmpDir);
      const driver = new AcpCliDriver(fakeBin, { profileDir: path.join(tmpDir, 'profile'), userHome: tmpDir });

      let text = '';
      let thinking = '';
      const tools: ToolCallItem[] = [];
      const subagents: SubagentActivity[] = [];
      let seenPerm: PermissionRequest | undefined;
      let seenContextUsage: ContextUsage | undefined;
      let completedStatus = '';
      let totalTokens = 0;
      let thinkingTokens = 0;
      let cacheReadTokens = 0;

      await driver.sendPrompt(
        {
          sessionId: 's-acp-1',
          cwd: tmpDir,
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          mode: 'default',
        },
        'Run test suite',
        undefined,
        {
          onTextDelta: (d) => {
            text += d;
          },
          onThinkingDelta: (d) => {
            thinking += d;
          },
          onToolUpdate: (tc) => tools.push(tc),
          onSubagentUpdate: (sa) => subagents.push(sa),
          onContextUsage: (u) => {
            seenContextUsage = u;
          },
          onPermissionRequest: async (req) => {
            seenPerm = req;
            return { optionId: 'allow_once', kind: 'allow_once' };
          },
          onTurnComplete: (res) => {
            completedStatus = res.status;
            totalTokens = res.usage?.totalTokens ?? 0;
            thinkingTokens = res.usage?.thinkingTokens ?? 0;
            cacheReadTokens = res.usage?.cacheReadTokens ?? 0;
          },
        },
      );

      assert.equal(completedStatus, 'done');
      assert.equal(text, 'ACP response approved=allow_once');
      assert.equal(thinking, 'Planning edit...');
      assert.equal(seenPerm?.command, 'npm test');
      assert.equal(tools.length, 1);
      assert.equal(tools[0].status, 'done');
      assert.equal(subagents.length, 1);
      assert.equal(subagents[0].role, 'Hydrogen Verifier');
      assert.equal(totalTokens, 247);
      assert.equal(thinkingTokens, 12);
      assert.equal(cacheReadTokens, 80);
      assert.deepEqual(seenContextUsage, { used: 8785, size: 1048576 });

      assert.equal(computeCacheHitRate(2000, 6000), 0.75);
      const legacySession = {
        turns: [{ role: 'user', content: 'hi', toolCalls: [], subagents: [] }],
        cumulativeUsage: { inputTokens: 400_000, outputTokens: 100_000, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 14_000_000 },
      } as unknown as Session;
      assert.ok(estimateSessionContextUsage(legacySession, 1_000_000).used < 10_000);
      assert.deepEqual(
        estimateSessionContextUsage({ ...legacySession, contextUsage: { used: 12_345, size: 1_048_576 } }, 1_000_000),
        { used: 12_345, size: 1_048_576 },
      );

      await driver.dispose();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('mapAntigravitySessionMode never emits yolo, auto_edit, or turbo and gates accept-edits/auto/plan on advertised modes', () => {
    const neverModes = ['yolo', 'auto_edit', 'turbo'];
    const inputs = ['default', 'accept-edits', 'auto', 'plan', 'turbo', 'yolo', 'auto_edit'];

    for (const input of inputs) {
      const mappedEmpty = mapAntigravitySessionMode(input, []);
      assert.ok(!neverModes.includes(mappedEmpty));
      assert.equal(mappedEmpty, 'default');

      const mappedFull = mapAntigravitySessionMode(input, ['default', 'accept-edits', 'auto', 'plan']);
      assert.ok(!neverModes.includes(mappedFull));
    }

    assert.equal(mapAntigravitySessionMode('auto', ['default', 'auto']), 'auto');
    assert.equal(mapAntigravitySessionMode('auto', ['default', 'plan']), 'default');
    assert.equal(mapAntigravitySessionMode('plan', ['default', 'plan']), 'plan');
    assert.equal(
      mapAntigravitySessionMode('accept-edits', ['default', 'accept-edits', 'plan']),
      'accept-edits',
    );
    assert.equal(mapAntigravitySessionMode('accept-edits', ['default', 'auto', 'plan']), 'default');
    assert.equal(mapAntigravitySessionMode('turbo', ['default', 'accept-edits', 'auto', 'plan']), 'default');
  });

  it('extractDiffFromAcpContent groups multi-hunk diffs per file without duplicating headers', () => {
    const diff = extractDiffFromAcpContent([
      { type: 'diff', path: 'src/app.ts', oldText: 'const a = 1;', newText: 'const a = 2;' },
      { type: 'diff', path: 'src/app.ts', oldText: 'const b = 3;', newText: 'const b = 4;' },
      { type: 'diff', path: 'src/other.ts', oldText: 'old', newText: 'new' },
    ]);
    assert.ok(diff);
    assert.equal(diff.match(/--- a\/src\/app\.ts/g)?.length, 1);
    assert.equal(diff.match(/\+\+\+ b\/src\/app\.ts/g)?.length, 1);
    assert.equal(diff.match(/@@ -1 \+1 @@/g)?.length, 3);
    assert.ok(diff.includes('-const a = 1;\n+const a = 2;'));
    assert.ok(diff.includes('-const b = 3;\n+const b = 4;'));
    assert.ok(diff.includes('--- a/src/other.ts\n+++ b/src/other.ts\n@@ -1 +1 @@\n-old\n+new'));
  });

  it('extractAutoReviewMeta parses _meta.antigravity.autoReview and _meta.autoReview', () => {
    const approved = extractAutoReviewMeta({
      antigravity: {
        autoReview: {
          decision: 'approved',
          reason: 'Safe read-only command',
          trigger: 'shell',
          mode: 'auto',
          model: 'gemini-3.8-flash',
        },
      },
    });
    assert.deepEqual(approved, {
      decision: 'auto_approved',
      reason: 'Safe read-only command',
      trigger: 'shell',
      mode: 'auto',
      model: 'gemini-3.8-flash',
    });

    const escalated = extractAutoReviewMeta({
      autoReview: { verdict: 'escalate', explanation: 'Modifies system file' },
    });
    assert.deepEqual(escalated, {
      decision: 'escalated',
      reason: 'Modifies system file',
    });

    const denied = extractAutoReviewMeta({ autoReview: { decision: 'blocked', message: 'Disallowed' } });
    assert.deepEqual(denied, { decision: 'denied', reason: 'Disallowed' });
    assert.equal(extractAutoReviewMeta({}), undefined);
  });

  it('parseElicitationFields converts JSON Schema properties into flat UI fields', () => {
    const fields = parseElicitationFields({
      type: 'object',
      required: ['env', 'tags'],
      properties: {
        env: {
          type: 'string',
          title: 'Target environment',
          enum: ['staging', 'prod'],
          enumNames: ['Staging', 'Production'],
        },
        retries: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
        dryRun: { type: 'boolean', title: 'Dry run', default: true },
        tags: {
          type: 'array',
          items: { oneOf: [{ const: 'smoke', title: 'Smoke' }, { const: 'e2e', title: 'E2E' }] },
        },
      },
    });
    assert.equal(fields.length, 4);
    assert.equal(fields[0]?.name, 'env');
    assert.equal(fields[0]?.required, true);
    assert.deepEqual(fields[0]?.options, [
      { value: 'staging', label: 'Staging' },
      { value: 'prod', label: 'Production' },
    ]);
    assert.equal(fields[1]?.type, 'integer');
    assert.equal(fields[1]?.minimum, 1);
    assert.equal(fields[1]?.maximum, 5);
    assert.equal(fields[1]?.defaultValue, 3);
    assert.equal(fields[2]?.type, 'boolean');
    assert.equal(fields[2]?.defaultValue, true);
    assert.equal(fields[3]?.type, 'array');
    assert.equal(fields[3]?.multiSelect, true);
    assert.equal(fields[3]?.required, true);
    assert.deepEqual(fields[3]?.options, [
      { value: 'smoke', label: 'Smoke' },
      { value: 'e2e', label: 'E2E' },
    ]);
  });

  it('formatAcpRpcError attaches rpc code and formats -32002, 5h limits, credits, and HTTP 403', () => {
    const notFound = formatAcpRpcError(-32002, 'Session not found');
    assert.equal(notFound.code, -32002);
    assert.match(notFound.message, /no longer active/i);

    const rolling = formatAcpRpcError(-32000, '5-hour rolling quota limit exceeded', 'oauth-personal');
    assert.match(rolling.message, /5-hour rolling quota/i);

    const credits = formatAcpRpcError(-32000, 'INSUFFICIENT_CREDITS: org prepaid wallet empty', 'oauth-business');
    assert.match(credits.message, /prepaid|credits/i);

    const forbidden = formatAcpRpcError(-32000, 'HTTP 403 Forbidden: billing disabled', 'gemini-api-key');
    assert.match(forbidden.message, /403 Forbidden/i);
  });

  it('AcpCliDriver auto-approves tool permissions in turbo mode without auto-answering interaction_* prompts', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gc-acp-turbo-'));
    try {
      const fakeBin = await createFakeAgyBinary(tmpDir);
      const driver = new AcpCliDriver(fakeBin, { profileDir: path.join(tmpDir, 'profile'), userHome: tmpDir });

      let text = '';
      let permissionCallbackCalls = 0;
      let completedStatus = '';

      await driver.sendPrompt(
        {
          sessionId: 's-turbo-1',
          cwd: tmpDir,
          model: 'gemini-4-neon',
          effort: 'medium',
          mode: 'turbo',
        },
        'Run tests in turbo mode',
        undefined,
        {
          onTextDelta: (d) => {
            text += d;
          },
          onToolUpdate: () => {},
          onPermissionRequest: async () => {
            permissionCallbackCalls += 1;
            return { optionId: 'reject_once', kind: 'reject_once' };
          },
          onTurnComplete: (res) => {
            completedStatus = res.status;
          },
        },
      );

      assert.equal(completedStatus, 'done');
      assert.equal(permissionCallbackCalls, 0);
      assert.equal(text, 'ACP response approved=allow_once');

      await driver.dispose();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('AcpCliDriver sends honest clientInfo, strips ambient GEMINI_API_KEY in oauth-personal mode, and surfaces interaction_* isUserInput and agy.security.warning', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gc-acp-compliance-'));
    const prevAmbientKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'ambient-leak-should-be-stripped';
    try {
      const binPath = path.join(tmpDir, 'fake-agy-compliance.mjs');
      const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const observe = (text) => fs.appendFileSync(process.argv[1] + '.observed', text + '\\n');
const rl = readline.createInterface({ input: process.stdin });
let pendingPermResolve = null;

rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingPermResolve) {
    pendingPermResolve(msg.result);
    pendingPermResolve = null;
    return;
  }

  if (msg.method === 'initialize') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
        authMethods: [{ id: 'oauth-personal', name: 'OAuth Personal' }],
        agentCapabilities: {},
      },
    }));
    // Record observed values to a side file for verification
    observe('CLIENT_INFO:' + JSON.stringify(msg.params.clientInfo));
    observe('ENV_GEMINI_API_KEY:' + String(process.env.GEMINI_API_KEY ?? ''));
    return;
  }

  if (msg.method === 'authenticate') {
    observe('AUTH_METHOD:' + String(msg.params?.methodId ?? ''));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    return;
  }

  if (msg.method === 'session/new') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp-comp-1',
        modes: { availableModes: [{ id: 'default', name: 'Default' }] },
      },
    }));
    return;
  }

  if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    return;
  }

  if (msg.method === 'session/prompt') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: 88,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-comp-1',
        toolCall: {
          toolCallId: 'interaction_ask_1',
          kind: 'ask_user',
          title: 'Choose deployment target',
        },
        options: [
          {
            optionId: 'allow_once',
            name: 'Staging',
            kind: 'allow_once',
            _meta: {
              'agy.security.warning': {
                title: 'Caution',
                message: 'Deploys to shared staging cluster',
              },
            },
          },
        ],
      },
    }));

    await new Promise((resolve) => {
      pendingPermResolve = resolve;
    });

    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    }));
  }
});
`;
      await writeFile(binPath, script, 'utf8');
      await chmod(binPath, 0o755);

      const driver = new AcpCliDriver(binPath, {
        profileDir: path.join(tmpDir, 'profile'),
        userHome: tmpDir,
        getAuth: () => ({ ...PERSONAL_AUTH, apiKey: 'extra-key-must-not-leak-in-oauth' }),
      });

      let seenPerm: PermissionRequest | undefined;

      await driver.sendPrompt(
        {
          sessionId: 's-comp-1',
          cwd: tmpDir,
          model: 'gemini-4-neon-medium',
          effort: 'medium',
          mode: 'auto',
        },
        'Ask me something',
        undefined,
        {
          onTextDelta: () => {},
          onToolUpdate: () => {},
          onPermissionRequest: async (req) => {
            seenPerm = req;
            return { optionId: 'allow_once', kind: 'allow_once' };
          },
          onTurnComplete: () => {},
        },
      );

      const stderrPayload = await readFile(`${binPath}.observed`, 'utf8');

      assert.match(stderrPayload, /"name":"graviton"/);
      assert.match(stderrPayload, /ENV_GEMINI_API_KEY:\n|ENV_GEMINI_API_KEY:$/m);
      assert.doesNotMatch(stderrPayload, /ambient-leak-should-be-stripped/);
      assert.doesNotMatch(stderrPayload, /extra-key-must-not-leak-in-oauth/);
      assert.match(stderrPayload, /AUTH_METHOD:oauth-personal/);

      assert.equal(seenPerm?.isUserInput, true);
      assert.equal(seenPerm?.options[0]?.warning, 'Deploys to shared staging cluster');

      await driver.dispose();
    } finally {
      if (prevAmbientKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevAmbientKey;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('SessionManager sends prompts exactly as typed and hands visual-report guidance to the driver separately', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-oauth-'));
    try {
      const captured: Array<{ prompt: string; systemPromptAppend?: string }> = [];
      const fakeAcpDriver: CliDriver = {
        async sendPrompt(
          config: DriverSessionConfig,
          prompt: string,
          _attachments: string[] | undefined,
          callbacks: DriverCallbacks,
        ) {
          captured.push({ prompt, systemPromptAppend: config.systemPromptAppend });
          callbacks.onTurnComplete({ status: 'done', response: 'ok' });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeAcpDriver, () => {});
      await sm.init();

      const on = await sm.create({ workspaceId: 'ws-1', cwd: tmpData });
      assert.equal(on.injectUiGuidance, true);
      await sm.sendPrompt(on.id, '   Build a clean REST API   ');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(captured[0].prompt, 'Build a clean REST API');
      assert.doesNotMatch(captured[0].prompt, /ui_reporting_guidance|UI blocks/);
      assert.match(captured[0].systemPromptAppend ?? '', /openui-lang/);

      const off = await sm.create({ workspaceId: 'ws-1', cwd: tmpData, injectUiGuidance: false });
      await sm.sendPrompt(off.id, 'Second');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(captured[1].prompt, 'Second');
      assert.equal(captured[1].systemPromptAppend, undefined);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('SessionManager automatically appends workspace project notes to systemPromptAppend for new sessions', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-notes-'));
    try {
      const captured: Array<{ prompt: string; systemPromptAppend?: string }> = [];
      const fakeDriver: CliDriver = {
        async sendPrompt(
          config: DriverSessionConfig,
          prompt: string,
          _attachments: string[] | undefined,
          callbacks: DriverCallbacks,
        ) {
          captured.push({ prompt, systemPromptAppend: config.systemPromptAppend });
          callbacks.onTurnComplete({ status: 'done', response: 'ok' });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const notesByWorkspace = new Map<string, string>([
        ['ws-with-notes', '# Project Notes\n- Always run `npm run typecheck`.'],
        ['ws-empty', '   \n\t  '],
      ]);
      const sm = new SessionManager(tmpData, () => fakeDriver, () => {}, {
        getWorkspaceNote: async (workspaceId) => {
          if (workspaceId === 'ws-throws') throw new Error('disk read failed');
          return notesByWorkspace.get(workspaceId);
        },
      });
      await sm.init();

      // 1. Combined with visual-report guidance
      const withUi = await sm.create({ workspaceId: 'ws-with-notes', cwd: tmpData });
      await sm.sendPrompt(withUi.id, 'Hello');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(captured[0].prompt, 'Hello');
      assert.match(captured[0].systemPromptAppend ?? '', /openui-lang/);
      assert.match(captured[0].systemPromptAppend ?? '', /<workspace_project_notes>/);
      assert.match(captured[0].systemPromptAppend ?? '', /Always run `npm run typecheck`\./);

      // 2. Still injected when visual-report guidance is disabled
      const withoutUi = await sm.create({
        workspaceId: 'ws-with-notes',
        cwd: tmpData,
        injectUiGuidance: false,
      });
      await sm.sendPrompt(withoutUi.id, 'No UI');
      await new Promise((r) => setTimeout(r, 30));
      assert.doesNotMatch(captured[1].systemPromptAppend ?? '', /openui-lang/);
      assert.match(captured[1].systemPromptAppend ?? '', /<workspace_project_notes>/);

      // 3. Whitespace-only notes add nothing
      const empty = await sm.create({
        workspaceId: 'ws-empty',
        cwd: tmpData,
        injectUiGuidance: false,
      });
      await sm.sendPrompt(empty.id, 'Empty');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(captured[2].systemPromptAppend, undefined);

      // 4. Note read failures are non-fatal
      const failing = await sm.create({
        workspaceId: 'ws-throws',
        cwd: tmpData,
        injectUiGuidance: false,
      });
      await sm.sendPrompt(failing.id, 'Resilient');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(captured[3].prompt, 'Resilient');
      assert.equal(captured[3].systemPromptAppend, undefined);

      // 5. Oversized notes truncate cleanly
      const oversized = formatWorkspaceNotesForSystemPrompt('x'.repeat(WORKSPACE_NOTES_MAX_CHARS + 500));
      assert.ok(oversized);
      assert.match(oversized, /truncated after 32,000 characters/);
      assert.equal(formatWorkspaceNotesForSystemPrompt('   '), undefined);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('SessionManager splits reasoning into chronological thinkingBlocks interleaved with tool calls', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-think-'));
    try {
      const events: Array<{ type: string; thinkingBlockId?: string; toolId?: string }> = [];
      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, _prompt, _attachments, callbacks) {
          const base = Date.now();
          callbacks.onThinkingDelta?.('Inspecting repo ');
          callbacks.onThinkingDelta?.('layout first.');
          callbacks.onToolUpdate({
            id: 'tc-1',
            name: 'run_command',
            kind: 'command',
            status: 'running',
            title: 'ls -la',
            startedAt: base,
          });
          callbacks.onToolUpdate({
            id: 'tc-1',
            name: 'run_command',
            kind: 'command',
            status: 'done',
            title: 'ls -la',
            startedAt: base + 5,
            finishedAt: base + 10,
            durationSeconds: 0.2,
          });
          callbacks.onThinkingDelta?.('\n\nNow reading the key files.');
          callbacks.onToolUpdate({
            id: 'tc-2',
            name: 'read_file',
            kind: 'read',
            status: 'done',
            title: 'README.md',
            startedAt: base,
          });
          callbacks.onToolUpdate({
            id: 'tc-3',
            name: 'read_file',
            kind: 'read',
            status: 'done',
            title: 'package.json',
            startedAt: base,
          });
          callbacks.onThinkingDelta?.('Ready to summarize.');
          callbacks.onTextDelta('All done!');
          callbacks.onTurnComplete({ status: 'done', response: 'All done!' });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, (evt) => {
        if (evt.type === 'turn:delta' && evt.thinkingDelta) {
          events.push({ type: 'think', thinkingBlockId: evt.thinkingBlockId });
        } else if (evt.type === 'tool:update') {
          events.push({ type: 'tool', toolId: evt.toolCall.id });
        }
      });
      await sm.init();

      const session = await sm.create({ workspaceId: 'ws-1', cwd: tmpData });
      await sm.sendPrompt(session.id, 'Inspect project');
      await new Promise((r) => setTimeout(r, 60));

      const updated = sm.get(session.id)!;
      const assistant = updated.turns.find((t) => t.role === 'assistant')!;
      const blocks = assistant.thinkingBlocks ?? [];
      assert.equal(blocks.length, 3);
      assert.equal(blocks[0].content, 'Inspecting repo layout first.');
      assert.equal(blocks[1].content, 'Now reading the key files.');
      assert.equal(blocks[2].content, 'Ready to summarize.');
      assert.notEqual(blocks[0].id, blocks[1].id);
      assert.notEqual(blocks[1].id, blocks[2].id);

      // Strict chronological ordering: think[0] < tc-1 < think[1] < tc-2 < tc-3 < think[2]
      const [tc1, tc2, tc3] = assistant.toolCalls;
      assert.ok(blocks[0].startedAt < tc1.startedAt);
      assert.ok(tc1.startedAt < blocks[1].startedAt);
      assert.ok(blocks[1].startedAt < tc2.startedAt);
      assert.ok(tc2.startedAt < tc3.startedAt);
      assert.ok(tc3.startedAt < blocks[2].startedAt);

      // Streaming WS events flushed think[0] before tc-1 and think[1] before tc-2
      const firstThinkIdx = events.findIndex((e) => e.type === 'think' && e.thinkingBlockId === blocks[0].id);
      const tc1Idx = events.findIndex((e) => e.type === 'tool' && e.toolId === 'tc-1');
      const secondThinkIdx = events.findIndex((e) => e.type === 'think' && e.thinkingBlockId === blocks[1].id);
      const tc2Idx = events.findIndex((e) => e.type === 'tool' && e.toolId === 'tc-2');
      assert.ok(firstThinkIdx >= 0 && firstThinkIdx < tc1Idx);
      assert.ok(tc1Idx < secondThinkIdx && secondThinkIdx < tc2Idx);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('SessionManager records compaction summary when /compact finishes without assistant text', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-compact-'));
    try {
      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, _prompt, _attachments, callbacks) {
          callbacks.onContextUsage?.({ used: 18_400, size: 1_048_576 });
          callbacks.onTurnComplete({
            status: 'done',
            durationSeconds: 12.3,
            usage: {
              inputTokens: 3_000,
              outputTokens: 2_400,
              thinkingTokens: 50,
              cacheReadTokens: 180_000,
              totalTokens: 185_450,
            },
          });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, () => {});
      await sm.init();

      const session = await sm.create({ workspaceId: 'ws-1', cwd: tmpData });
      await sm.sendPrompt(session.id, '/compact');
      await new Promise((r) => setTimeout(r, 40));

      const updated = sm.get(session.id)!;
      const assistant = updated.turns.find((t) => t.role === 'assistant')!;
      assert.equal(assistant.status, 'done');
      assert.equal(assistant.content, '');
      assert.deepEqual(assistant.compaction, {
        beforeTokens: 183_000,
        afterTokens: 18_400,
        contextSize: 1_048_576,
        summaryTokens: 2_400,
      });

      const exported = sm.exportSessionMarkdown(session.id);
      assert.match(exported, /Conversation compacted into a context checkpoint/);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('AcpCliDriver sends attached markdown/text quotes as separate ACP text blocks with safe fences', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-acp-quotes-'));
    const logFile = path.join(tmpDir, 'rpc.log');
    try {
      const binPath = path.join(tmpDir, 'fake-agy.mjs');
      const script = `#!/usr/bin/env node
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }));
  } else if (msg.method === 'authenticate') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-q-1' } }));
  } else if (msg.method === 'session/prompt') {
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(msg.params.prompt) + '\\n');
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
  } else if (msg.id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  }
});
`;
      await writeFile(binPath, script, 'utf8');
      await chmod(binPath, 0o755);

      const driver = new AcpCliDriver(binPath, {
        profileDir: path.join(tmpDir, 'profile'),
        userHome: tmpDir,
        getAuth: () => PERSONAL_AUTH,
      });

      const sm = new SessionManager(tmpDir, () => driver, () => {});
      await sm.init();
      const session = await sm.create({ workspaceId: 'ws-q', cwd: tmpDir });

      await sm.sendPrompt(session.id, 'Summarize the attached notes', undefined, undefined, [
        {
          id: 'note-1',
          source: 'notes.md',
          kind: 'file',
          mimeType: 'text/markdown',
          text: '# Title\n\n```ts\nconst x = 1;\n```',
        },
      ]);

      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 50));
        if (sm.get(session.id)?.status === 'idle') break;
      }

      const updated = sm.get(session.id)!;
      assert.equal(updated.turns[0].content, 'Summarize the attached notes');
      assert.equal(updated.turns[0].quotes?.length, 1);
      assert.equal(updated.turns[0].quotes?.[0].source, 'notes.md');

      const exported = sm.exportSessionMarkdown(session.id);
      assert.match(exported, /\*\*Attached files:\*\* `notes\.md`/);

      const sentBlocks = JSON.parse((await readFile(logFile, 'utf8')).trim()) as Array<{
        type: string;
        text?: string;
      }>;
      assert.equal(sentBlocks.length, 2);
      assert.equal(sentBlocks[0].type, 'text');
      assert.equal(sentBlocks[0].text, 'Summarize the attached notes');
      assert.equal(sentBlocks[1].type, 'text');
      assert.match(sentBlocks[1].text ?? '', /Context from `notes\.md`:/);
      assert.match(sentBlocks[1].text ?? '', /````\n# Title/);
      assert.match(sentBlocks[1].text ?? '', /const x = 1;/);

      await driver.dispose();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('SessionManager preserves token usage, model/project/day breakdowns across session deletion and restart', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'graviton-deleted-stats-'));
    try {
      const fakeDriver: CliDriver = {
        async sendPrompt(_config, _prompt, _attachments, callbacks) {
          callbacks.onToolUpdate({
            id: 'tc-1',
            name: 'read_file',
            kind: 'read',
            status: 'done',
            title: 'Read file',
            startedAt: Date.now(),
            finishedAt: Date.now(),
          });
          callbacks.onTextDelta('Done');
          callbacks.onTurnComplete({
            status: 'done',
            durationSeconds: 1.5,
            usage: {
              inputTokens: 1_200,
              outputTokens: 300,
              thinkingTokens: 150,
              cacheReadTokens: 800,
              totalTokens: 2_450,
            },
          });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, () => {});
      await sm.init();

      const usedSession = await sm.create({
        workspaceId: 'ws-alpha',
        cwd: tmpData,
        model: 'gemini-4-neon',
      });
      await sm.sendPrompt(usedSession.id, 'Analyze project');
      await new Promise((r) => setTimeout(r, 40));

      // Also create and delete an empty session (should not pollute deleted stats)
      const emptySession = await sm.create({
        workspaceId: 'ws-empty',
        cwd: tmpData,
        model: 'gemini-4-hydrogen',
      });

      const beforeDelete = sm.getStats();
      assert.equal(beforeDelete.totalTokens, 2_450);
      assert.equal(beforeDelete.inputTokens, 1_200);
      assert.equal(beforeDelete.outputTokens, 300);
      assert.equal(beforeDelete.thinkingTokens, 150);
      assert.equal(beforeDelete.cacheReadTokens, 800);
      assert.equal(beforeDelete.totalTurns, 1);
      assert.equal(beforeDelete.totalToolCalls, 1);

      await sm.delete(usedSession.id);
      await sm.delete(emptySession.id);

      const afterDelete = sm.getStats();
      assert.equal(afterDelete.totalTokens, 2_450);
      assert.equal(afterDelete.inputTokens, 1_200);
      assert.equal(afterDelete.outputTokens, 300);
      assert.equal(afterDelete.thinkingTokens, 150);
      assert.equal(afterDelete.cacheReadTokens, 800);
      assert.equal(afterDelete.totalTurns, 1);
      assert.equal(afterDelete.totalToolCalls, 1);
      assert.equal(afterDelete.activeSessions, 0);
      assert.equal(afterDelete.archivedSessions, 0);
      assert.equal(afterDelete.deletedSessions, 1);
      assert.equal(afterDelete.totalSessions, 1);
      assert.deepEqual(afterDelete.byModel, [
        { model: 'gemini-4-neon', sessions: 1, turns: 1, tokens: 2_450 },
      ]);
      assert.deepEqual(afterDelete.byWorkspace, [
        { workspaceId: 'ws-alpha', sessions: 1, turns: 1, tokens: 2_450 },
      ]);
      assert.equal(
        afterDelete.byDay.reduce((sum, d) => sum + d.tokens, 0),
        2_450,
      );

      // Verify workspace-filtered stats also keep deleted usage
      const wsStats = sm.getStats('ws-alpha');
      assert.equal(wsStats.totalTokens, 2_450);
      assert.equal(sm.getStats('ws-other').totalTokens, 0);

      // Verify stats survive a full SessionManager restart from disk
      const sm2 = new SessionManager(tmpData, () => fakeDriver, () => {});
      await sm2.init();
      const afterRestart = sm2.getStats();
      assert.equal(afterRestart.totalTokens, 2_450);
      assert.equal(afterRestart.totalTurns, 1);
      assert.equal(afterRestart.totalToolCalls, 1);
      assert.equal(afterRestart.deletedSessions, 1);
      assert.deepEqual(afterRestart.byModel, [
        { model: 'gemini-4-neon', sessions: 1, turns: 1, tokens: 2_450 },
      ]);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('parseAcpTurnUsage/parseAcpContextUsage normalize ACP and OpenAI-style mid-turn payloads', () => {
    assert.deepEqual(
      parseAcpTurnUsage({ inputTokens: 120, outputTokens: 35, thoughtTokens: 12, cachedReadTokens: 80, totalTokens: 247 }),
      { inputTokens: 120, outputTokens: 35, thinkingTokens: 12, cacheReadTokens: 80, totalTokens: 247 },
    );
    // OpenAI-style prompt tokens include the cached prefix
    assert.deepEqual(
      parseAcpTurnUsage({ prompt_tokens: 1_000, completion_tokens: 40, cached_tokens: 600 }),
      { inputTokens: 400, outputTokens: 40, thinkingTokens: 0, cacheReadTokens: 600, totalTokens: 1_040 },
    );
    // Totals are derived when the agent omits them
    assert.deepEqual(parseAcpTurnUsage({ input_tokens: 10, output_tokens: 5 }), {
      inputTokens: 10,
      outputTokens: 5,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 15,
    });
    assert.equal(parseAcpTurnUsage(undefined), undefined);
    assert.equal(parseAcpTurnUsage({ inputTokens: 0, outputTokens: 0 }), undefined);

    assert.deepEqual(parseAcpContextUsage({ used: 8_785, size: 1_048_576 }), {
      used: 8_785,
      size: 1_048_576,
    });
    assert.deepEqual(parseAcpContextUsage({ context_used: 500, context_size: 2_000 }), {
      used: 500,
      size: 2_000,
    });
    assert.equal(parseAcpContextUsage({ used: 500 }), undefined);
  });

  it('AcpCliDriver forwards mid-turn usage and context occupancy before the turn completes', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gc-acp-live-usage-'));
    try {
      const binPath = path.join(tmpDir, 'fake-agy.mjs');
      const script = `#!/usr/bin/env node
import readline from 'node:readline';
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const update = (u) => send({ method: 'session/update', params: { sessionId: 'live-1', update: u } });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'live-1' } });
  else if (msg.method === 'session/prompt') {
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'streaming…' },
      usage: { inputTokens: 900, outputTokens: 120, thoughtTokens: 30, cachedReadTokens: 400, totalTokens: 1_450 },
      context_usage: { used: 51_200, size: 200_000 },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;
      await writeFile(binPath, script, 'utf8');
      await chmod(binPath, 0o755);

      const driver = new AcpCliDriver(binPath, {
        profileDir: path.join(tmpDir, 'profile'),
        userHome: tmpDir,
        getAuth: () => PERSONAL_AUTH,
      });

      const order: string[] = [];
      let seenUsage: unknown;
      let seenContext: ContextUsage | undefined;
      await driver.sendPrompt(
        { sessionId: 's-live-usage', cwd: tmpDir, model: 'gemini-4-neon-medium', effort: 'medium', mode: 'default' },
        'ping',
        undefined,
        {
          onTextDelta: () => order.push('text'),
          onToolUpdate: () => {},
          onTurnUsage: (usage) => {
            order.push('usage');
            seenUsage = usage;
          },
          onContextUsage: (ctx) => {
            order.push('context');
            seenContext = ctx;
          },
          onPermissionRequest: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
          onTurnComplete: () => order.push('complete'),
        },
      );

      assert.deepEqual(seenUsage, {
        inputTokens: 900,
        outputTokens: 120,
        thinkingTokens: 30,
        cacheReadTokens: 400,
        totalTokens: 1_450,
      });
      assert.deepEqual(seenContext, { used: 51_200, size: 200_000 });
      assert.deepEqual(order, ['usage', 'context', 'text', 'complete']);

      await driver.dispose();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('SessionManager streams throttled live context ticks during a turn and reconciles on completion', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-live-usage-'));
    try {
      const events: ServerEvent[] = [];
      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, _prompt, _attachments, callbacks) {
          // No agent-reported usage at all: the server must fall back to a live estimate.
          for (let i = 0; i < 10; i += 1) {
            callbacks.onTextDelta('x'.repeat(400));
            await new Promise((r) => setTimeout(r, 40));
          }
          callbacks.onTurnComplete({
            status: 'done',
            usage: {
              inputTokens: 500,
              outputTokens: 1_000,
              thinkingTokens: 0,
              cacheReadTokens: 0,
              totalTokens: 1_500,
            },
          });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, (e) => events.push(e));
      await sm.init();
      const session = await sm.create({ workspaceId: 'ws-live', cwd: tmpData });
      await sm.sendPrompt(session.id, 'Stream a long answer');
      for (let i = 0; i < 100 && sm.get(session.id)!.status !== 'idle'; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }

      const ticks = events.filter(
        (e): e is Extract<ServerEvent, { type: 'session:usage' }> => e.type === 'session:usage',
      );
      assert.ok(ticks.length >= 2, `expected live usage ticks, got ${ticks.length}`);
      // Throttled to ≤ 4/s while ~400ms of streaming happened.
      assert.ok(ticks.length <= 5, `expected throttled ticks, got ${ticks.length}`);

      const finishedIdx = events.findIndex((e) => e.type === 'turn:finished');
      assert.ok(finishedIdx > 0);
      assert.ok(events.findIndex((e) => e.type === 'session:usage') < finishedIdx);

      // Fallback estimate grows with the streamed output and is flagged as estimated.
      const liveCtx = ticks
        .map((t) => t.liveContextUsage)
        .filter((c): c is ContextUsage => Boolean(c));
      assert.ok(liveCtx.length >= 1);
      assert.ok(liveCtx.every((c) => c.estimated === true));
      const firstUsed = liveCtx[0].used;
      const lastUsed = liveCtx[liveCtx.length - 1].used;
      assert.ok(lastUsed > firstUsed, `expected growing occupancy, got ${firstUsed} → ${lastUsed}`);
      const liveUsage = ticks.map((t) => t.liveUsage).filter((u) => Boolean(u));
      assert.ok(liveUsage.length >= 1);
      assert.ok(ticks.some((t) => t.liveUsageEstimated === true));

      // End-of-turn reconciliation: authoritative usage only, no live residue or double counting.
      const updated = sm.get(session.id)!;
      assert.deepEqual(updated.cumulativeUsage, {
        inputTokens: 500,
        outputTokens: 1_000,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 1_500,
      });
      assert.equal(updated.liveUsage, undefined);
      assert.equal(updated.liveContextUsage, undefined);
      assert.equal(updated.liveUsageEstimated, undefined);
      assert.equal(updated.turns.find((t) => t.role === 'assistant')!.usage?.totalTokens, 1_500);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('SessionManager prefers agent-reported mid-turn usage and context over the streamed estimate', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-live-reported-'));
    try {
      const events: ServerEvent[] = [];
      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, _prompt, _attachments, callbacks) {
          callbacks.onContextUsage?.({ used: 90_000, size: 200_000 });
          callbacks.onTurnUsage?.({
            inputTokens: 1_000,
            outputTokens: 250,
            thinkingTokens: 50,
            cacheReadTokens: 4_000,
            totalTokens: 5_300,
          });
          callbacks.onTextDelta('hello world');
          await new Promise((r) => setTimeout(r, 30));
          callbacks.onTurnComplete({
            status: 'done',
            usage: {
              inputTokens: 1_200,
              outputTokens: 300,
              thinkingTokens: 60,
              cacheReadTokens: 4_500,
              totalTokens: 6_060,
            },
          });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, (e) => events.push(e));
      await sm.init();
      const session = await sm.create({ workspaceId: 'ws-live', cwd: tmpData });
      await sm.sendPrompt(session.id, 'Report usage');
      for (let i = 0; i < 100 && sm.get(session.id)!.status !== 'idle'; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }

      const ticks = events.filter(
        (e): e is Extract<ServerEvent, { type: 'session:usage' }> => e.type === 'session:usage',
      );
      assert.ok(ticks.length >= 1);
      const reportedTick = ticks.find((t) => t.liveUsage?.totalTokens === 5_300);
      assert.ok(reportedTick, 'expected an agent-reported live usage tick');
      assert.equal(reportedTick?.liveUsageEstimated, undefined);
      assert.deepEqual(reportedTick?.contextUsage, { used: 90_000, size: 200_000 });

      const updated = sm.get(session.id)!;
      // Agent-reported context survives the turn; cumulative usage counts the final result once.
      assert.deepEqual(updated.contextUsage, { used: 90_000, size: 200_000 });
      assert.equal(updated.cumulativeUsage.totalTokens, 6_060);
      assert.equal(updated.cumulativeUsage.cacheReadTokens, 4_500);
      assert.equal(updated.liveUsage, undefined);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('SessionManager steerPrompt waits for canceled turn and guards against stale onTurnComplete clobbering', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-steer-race-'));
    try {
      const events: ServerEvent[] = [];
      let callNum = 0;
      let finishTurn1!: () => void;
      let finishTurn2!: () => void;
      const order: string[] = [];

      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, prompt, _attachments, callbacks) {
          callNum += 1;
          const n = callNum;
          order.push(`start-${n}:${prompt}`);
          if (n === 1) {
            await new Promise<void>((resolve) => {
              finishTurn1 = resolve;
            });
            callbacks.onTurnComplete({ status: 'canceled' });
            order.push('end-1');
          } else {
            await new Promise<void>((resolve) => {
              finishTurn2 = resolve;
            });
            callbacks.onTextDelta('steered ok');
            callbacks.onTurnComplete({ status: 'done' });
            order.push('end-2');
          }
        },
        async cancelTurn() {
          // Simulate slow ACP settlement after cancel notification
          setTimeout(() => finishTurn1(), 40);
        },
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, (e) => events.push(e));
      await sm.init();
      const session = await sm.create({ workspaceId: 'ws-steer', cwd: tmpData });

      await sm.sendPrompt(session.id, 'first prompt');
      await new Promise((r) => setTimeout(r, 15));
      await sm.enqueuePrompt(session.id, 'queued-after-steer');
      await sm.steerPrompt(session.id, 'steered prompt');

      // Turn 1 must have finished before Turn 2 started, and session must still be running Turn 2
      assert.equal(order[0], 'start-1:first prompt');
      assert.equal(order[1], 'end-1');
      assert.equal(order[2], 'start-2:steered prompt');
      assert.equal(sm.get(session.id)?.status, 'running');
      assert.equal(sm.get(session.id)?.queuedPrompts?.length, 1);

      // Finish Turn 2 and verify it completes cleanly
      finishTurn2();
      for (let i = 0; i < 40 && !order.includes('end-2'); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(order.includes('end-2'));
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('SessionManager soft-steers running turns inline without calling cancelTurn, and stages steers during waiting_permission', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-soft-steer-'));
    try {
      const events: ServerEvent[] = [];
      let cancelCount = 0;
      const deliveredSteers: string[] = [];
      let finishTurn!: () => void;
      let activeCallbacks!: DriverCallbacks;

      const softDriver: CliDriver = {
        async sendPrompt(_cfg, _prompt, _attachments, callbacks) {
          activeCallbacks = callbacks;
          callbacks.onTextDelta('working... ');
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
          });
          callbacks.onTextDelta('done with steers.');
          callbacks.onTurnComplete({ status: 'done' });
        },
        async steerPrompt(_cfg, prompt) {
          deliveredSteers.push(prompt);
          return { outcome: 'delivered' };
        },
        async cancelTurn() {
          cancelCount += 1;
        },
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => softDriver, (e) => events.push(e));
      await sm.init();
      const session = await sm.create({ workspaceId: 'ws-soft', cwd: tmpData });

      await sm.sendPrompt(session.id, 'initial task');
      await new Promise((r) => setTimeout(r, 15));

      // 1. Steer while running -> delivered inline without canceling
      const afterSteer = await sm.steerPrompt(session.id, 'check edge case alpha');
      assert.equal(cancelCount, 0);
      assert.deepEqual(deliveredSteers, ['check edge case alpha']);
      assert.equal(afterSteer.turns.length, 2, 'soft steer must keep the single active assistant turn');
      const activeAssistant = afterSteer.turns[1]!;
      assert.equal(activeAssistant.steeredMessages?.length, 1);
      assert.equal(activeAssistant.steeredMessages?.[0]?.status, 'delivered');
      assert.equal(activeAssistant.steeredMessages?.[0]?.content, 'check edge case alpha');

      const steerEvents1 = events.filter((e) => e.type === 'turn:steered');
      assert.equal(steerEvents1.length, 1);
      assert.equal(steerEvents1[0]?.type === 'turn:steered' && steerEvents1[0].steeredMessage.status, 'delivered');

      // 2. Steer while waiting_permission -> staged without canceling permission, then auto-flushed on approval
      const permPromise = activeCallbacks.onPermissionRequest({
        id: 'perm-soft-1',
        sessionId: session.id,
        toolName: 'run_command',
        title: 'Run tests',
        description: 'Allow test run?',
        options: [{ optionId: 'allow_once', label: 'Allow', kind: 'allow_once' }],
        createdAt: Date.now(),
      });
      assert.equal(sm.get(session.id)?.status, 'waiting_permission');

      const whileWaiting = await sm.steerPrompt(session.id, 'also verify beta');
      assert.equal(cancelCount, 0);
      assert.deepEqual(deliveredSteers, ['check edge case alpha'], 'must not dispatch while waiting_permission');
      assert.equal(whileWaiting.turns[1]?.steeredMessages?.length, 2);
      assert.equal(whileWaiting.turns[1]?.steeredMessages?.[1]?.status, 'pending_permission');

      // Resolving permission unblocks and auto-delivers the staged steer
      const resolved = sm.resolvePermission(session.id, 'perm-soft-1', 'allow_once');
      assert.equal(resolved, true);
      await permPromise;
      for (let i = 0; i < 30 && deliveredSteers.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepEqual(deliveredSteers, ['check edge case alpha', 'also verify beta']);
      assert.equal(sm.get(session.id)?.turns[1]?.steeredMessages?.[1]?.status, 'delivered');

      // Finish turn cleanly
      finishTurn();
      for (let i = 0; i < 40 && sm.get(session.id)?.status !== 'idle'; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const settled = sm.get(session.id)!;
      assert.equal(settled.status, 'idle');
      assert.equal(settled.turns[1]?.steeredMessages?.length, 2);

      // Steered messages are searchable and preserved in conversation handoffs
      const hits = sm.searchMessages('edge case alpha');
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.turnId, settled.turns[1]?.id);

      const handoff = buildConversationHandoff({
        session: settled,
        turns: settled.turns,
        targetModel: 'gemini-4-neon',
        targetContextWindow: 1_000_000,
        isTargetOpenAiModel: false,
        reason: 'provider_switch',
      });
      assert.ok(handoff?.text.includes('check edge case alpha'));
      assert.ok(handoff?.text.includes('also verify beta'));
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });
});

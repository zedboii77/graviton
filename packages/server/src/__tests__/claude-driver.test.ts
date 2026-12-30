import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ModelInfo, Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { PermissionRequest, ServerEvent, SubagentActivity, ToolCallItem } from '@graviton/shared';
import { ClaudeDriver, questionsToFields, type ClaudeDriverOptions } from '../drivers/claude-driver.js';
import { createRoutingDriver } from '../drivers/routing-driver.js';
import type { CliDriver, DriverCallbacks, DriverSessionConfig } from '../drivers/types.js';
import type { ClaudeSdk } from '../services/claude-provider.js';
import { SessionManager } from '../services/session-manager.js';

const MODEL: ModelInfo = {
  value: 'haiku',
  displayName: 'Haiku',
  description: '',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'medium', 'high'],
  supportsAdaptiveThinking: true,
  supportsAutoMode: true,
};
const SESSION = 'c0000000-0000-4000-8000-000000000001';

type Reply = (prompt: SDKUserMessage, cli: FakeCli) => void;

/** Stands in for one running CLI: answers prompts with scripted messages. */
class FakeCli {
  readonly calls: string[] = [];
  readonly prompts: SDKUserMessage[] = [];
  refuseMode?: string;
  stillQueued: string[] = [];
  onInterrupt?: () => void;
  private readonly queue: SDKMessage[] = [];
  private wake?: () => void;
  private failure?: Error;
  private ended = false;

  constructor(
    readonly options: Options,
    input: AsyncIterable<SDKUserMessage>,
    reply: Reply,
  ) {
    void (async () => {
      for await (const prompt of input) {
        this.prompts.push(prompt);
        reply(prompt, this);
      }
    })();
  }

  send(...messages: unknown[]): void {
    this.queue.push(...(messages as SDKMessage[]));
    this.wake?.();
  }

  crash(message: string): void {
    this.failure = new Error(message);
    this.wake?.();
  }

  result(prompt?: SDKUserMessage, extra: Record<string, unknown> = {}): void {
    this.send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '',
      usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7, output_tokens_details: { thinking_tokens: 2 } },
      modelUsage: { 'claude-haiku': { contextWindow: 200_000 } },
      ...(prompt ? { user_message_uuid: prompt.uuid } : {}),
      ...extra,
    });
  }

  text(text: string, id = 'm1'): void {
    this.send(
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id, model: 'claude-haiku', usage: { input_tokens: 10 } } } },
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', content_block: { type: 'text' } } },
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } },
    );
  }

  tool(id: string, name: string, input: unknown): void {
    this.send({ type: 'assistant', parent_tool_use_id: null, message: { id: `a-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
  }

  toolResult(id: string, content: string, extra: Record<string, unknown> = {}, isError = false): void {
    this.send({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] }, ...extra });
  }

  readonly query = Object.assign(this.stream(), {
    initializationResult: async () => ({ commands: [{ name: 'compact', description: 'Compact', argumentHint: '' }], models: [MODEL], account: {} }),
    setModel: async (m: string) => void this.calls.push(`model:${m}`),
    applyFlagSettings: async (s: { effortLevel?: string }) => void this.calls.push(`effort:${s.effortLevel}`),
    setPermissionMode: async (m: string) => {
      this.calls.push(`mode:${m}`);
      if (m === this.refuseMode) throw new Error('refused');
    },
    interrupt: async () => {
      this.calls.push('interrupt');
      this.onInterrupt?.();
      return { still_queued: this.stillQueued };
    },
    close: () => {
      this.calls.push('close');
      this.ended = true;
      this.wake?.();
    },
  });

  private async *stream(): AsyncGenerator<SDKMessage> {
    yield { type: 'system', subtype: 'init', session_id: SESSION, tools: [], model: 'claude-haiku', permissionMode: 'default' } as unknown as SDKMessage;
    for (;;) {
      const next = this.queue.shift();
      if (next) yield next;
      else if (this.failure) throw this.failure;
      else if (this.ended) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

function setup(reply: Reply, extra: Partial<ClaudeDriverOptions> = {}) {
  const clis: FakeCli[] = [];
  const sdk = {
    query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      const cli = new FakeCli(options, prompt, reply);
      clis.push(cli);
      return cli.query;
    },
    forkSession: async () => ({ sessionId: 'forked' }),
  } as unknown as ClaudeSdk;
  const driver = new ClaudeDriver({
    getSpawnConfig: async () => ({ executable: '/bin/claude', env: {}, key: 'k', usesDefaultConfigDir: true }),
    getModelInfo: (id) => (id === 'haiku' ? MODEL : undefined),
    isFastMode: () => false,
    loadSdk: async () => sdk,
    clientApp: 'graviton/test',
    ...extra,
  });
  return { driver, clis };
}

function config(patch: Partial<DriverSessionConfig> = {}): DriverSessionConfig {
  return { sessionId: 's1', cwd: path.resolve('/work'), model: 'claude:haiku', effort: 'low', mode: 'default', ...patch };
}

function recorder(extra: Partial<DriverCallbacks> = {}) {
  const seen = {
    text: '',
    thinking: '',
    tools: [] as ToolCallItem[],
    subagents: [] as SubagentActivity[],
    modes: [] as string[],
    context: undefined as { used: number; size: number } | undefined,
    results: [] as Array<Parameters<DriverCallbacks['onTurnComplete']>[0]>,
  };
  const callbacks: DriverCallbacks = {
    onTextDelta: (t) => void (seen.text += t),
    onThinkingDelta: (t) => void (seen.thinking += t),
    onToolUpdate: (t) => void seen.tools.push(t),
    onSubagentUpdate: (s) => void seen.subagents.push(s),
    onModeUpdate: (m) => void seen.modes.push(m),
    onContextUsage: (c) => void (seen.context = c),
    onPermissionRequest: async (r) => ({ optionId: r.options[0]!.optionId, kind: r.options[0]!.kind }),
    onTurnComplete: (r) => void seen.results.push(r),
    ...extra,
  };
  return { seen, callbacks };
}

const canUse = (cli: FakeCli, name: string, input: Record<string, unknown>, opts: Record<string, unknown> = {}) =>
  cli.options.canUseTool!(name, input, { signal: new AbortController().signal, toolUseID: 't1', requestId: 'r', ...opts } as never);

describe('Claude driver', () => {
  const drivers: ClaudeDriver[] = [];
  const make = (reply: Reply, extra?: Partial<ClaudeDriverOptions>) => {
    const made = setup(reply, extra);
    drivers.push(made.driver);
    return made;
  };
  afterEach(async () => {
    await Promise.all(drivers.splice(0).map((d) => d.dispose()));
  });

  it('streams text, tools with diffs, usage and context, and keeps the process for the next turn', async () => {
    const file = path.resolve('/work/src/a.ts');
    const { driver, clis } = make((prompt, cli) => {
      cli.text('Before.');
      cli.tool('t1', 'Edit', { file_path: file, old_string: 'a', new_string: 'b' });
      cli.toolResult('t1', 'ok', {
        tool_use_result: { structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ['-a', '+b'] }] },
      });
      cli.text('After.', 'm2');
      cli.result(prompt);
    });
    const { seen, callbacks } = recorder();
    await driver.sendPrompt(config(), 'hi', undefined, callbacks);
    assert.equal(seen.text, 'Before.\n\nAfter.');
    const last = seen.tools.at(-1)!;
    assert.equal(last.kind, 'edit');
    assert.equal(last.status, 'done');
    assert.equal(last.title, 'Edit src/a.ts');
    assert.match(last.diff!, /@@ -3,1 \+3,1 @@\n-a\n\+b/);
    assert.deepEqual(seen.context && { used: seen.context.used, size: seen.context.size }, { used: 10, size: 200_000 });
    const [result] = seen.results;
    assert.equal(result!.status, 'done');
    assert.equal(result!.cliConversationId, SESSION);
    assert.deepEqual(result!.usage, { inputTokens: 10, cacheReadTokens: 5, outputTokens: 5, thinkingTokens: 2, totalTokens: 22 });
    // A single prompt is sent exactly as typed.
    assert.equal(clis[0]!.prompts[0]!.message.content, 'hi');

    await driver.sendPrompt(config({ cliConversationId: SESSION, effort: 'high', mode: 'plan' }), 'again', undefined, recorder().callbacks);
    assert.equal(clis.length, 1);
    assert.deepEqual(clis[0]!.calls, ['effort:high', 'mode:plan']);
  });

  it('keeps MCP headers and settings off the command line and drops other providers’ options', async () => {
    const { driver, clis } = make((prompt, cli) => cli.result(prompt), {
      getMcpServers: () => [{ type: 'http', name: 'graviton-ssh', url: 'http://127.0.0.1:1/x', headers: [{ name: 'Authorization', value: 'Bearer s' }] }],
    });
    await driver.sendPrompt(config({ mode: 'turbo', systemPromptAppend: 'notes' }), 'hi', undefined, recorder().callbacks);
    const { options } = clis[0]!;
    assert.equal(options.mcpServersDelivery, 'initialize');
    assert.equal(options.settingsDelivery, 'initialize');
    assert.deepEqual(options.mcpServers, { 'graviton-ssh': { type: 'http', url: 'http://127.0.0.1:1/x', headers: { Authorization: 'Bearer s' } } });
    assert.equal(options.permissionMode, 'bypassPermissions');
    assert.deepEqual(options.systemPrompt, { type: 'preset', preset: 'claude_code', append: 'notes' });
  });

  it('asks for approval, limits “for this session” to the session, and reports a refusal', async () => {
    const asked: PermissionRequest[] = [];
    let pick = 1;
    let done!: () => void;
    const finished = new Promise<void>((r) => (done = r));
    const { driver, clis } = make((prompt, cli) => {
      void (async () => {
        cli.tool('t1', 'Bash', { command: 'npm test' });
        await new Promise((r) => setImmediate(r));
        const allowed = await canUse(cli, 'Bash', { command: 'npm test' }, {
          suggestions: [
            { type: 'setMode', mode: 'bypassPermissions', destination: 'userSettings' },
            { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'localSettings' },
          ],
        });
        assert.equal(allowed?.behavior, 'allow');
        assert.deepEqual((allowed as { updatedPermissions: unknown }).updatedPermissions, [
          { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'session' },
        ]);
        pick = 1;
        const once = await canUse(cli, 'Bash', { command: 'rm x' }, { suppressAlwaysAllowRule: true });
        assert.equal(once?.behavior, 'deny');
        cli.toolResult('t1', 'denied', {}, true);
        cli.result(prompt);
        done();
      })();
    });
    const { seen, callbacks } = recorder({
      onPermissionRequest: async (r) => {
        asked.push(r);
        const o = r.options[pick]!;
        return { optionId: o.optionId, kind: o.kind };
      },
    });
    await driver.sendPrompt(config(), 'go', undefined, callbacks);
    await finished;
    assert.equal(asked[0]!.command, 'npm test');
    assert.deepEqual(asked[0]!.options.map((o) => o.kind), ['allow_once', 'allow_always', 'reject_once']);
    assert.deepEqual(asked[1]!.options.map((o) => o.kind), ['allow_once', 'reject_once']);
    assert.deepEqual(seen.tools.map((t) => t.status), ['running', 'waiting_permission', 'running', 'waiting_permission', 'denied']);
    assert.equal(clis.length, 1);
  });

  it('approves for root in turbo mode, except calls a rule or safety check singled out', async () => {
    let asked = 0;
    const { driver, clis } = make(() => undefined, { isRoot: true });
    const { callbacks } = recorder({
      onPermissionRequest: async () => {
        asked += 1;
        return { optionId: 'reject_once', kind: 'reject_once' };
      },
    });
    const turn = driver.sendPrompt(config({ mode: 'turbo' }), 'go', undefined, callbacks);
    while (!clis[0]?.prompts.length) await new Promise((r) => setTimeout(r, 1));
    const cli = clis[0]!;
    assert.equal(cli.options.permissionMode, 'default');
    assert.equal(cli.options.allowDangerouslySkipPermissions, undefined);
    assert.equal((await canUse(cli, 'Bash', { command: 'ls' }))?.behavior, 'allow');
    assert.equal(asked, 0);
    assert.equal((await canUse(cli, 'Bash', { command: 'rm -rf /' }, { decisionReason: 'Dangerous rm operation' }))?.behavior, 'deny');
    assert.equal(asked, 1);
    cli.result(cli.prompts[0]);
    await turn;
  });

  it('falls back to asking, never to something looser, when a mode is refused', async () => {
    const { driver, clis } = make((prompt, cli) => cli.result(prompt));
    await driver.sendPrompt(config(), 'one', undefined, recorder().callbacks);
    clis[0]!.refuseMode = 'bypassPermissions';
    await driver.updateSessionConfig('s1', { mode: 'turbo' });
    assert.deepEqual(clis[0]!.calls, ['mode:bypassPermissions', 'mode:default']);
  });

  it('turns questions into a form and sends the answers back', async () => {
    const input = {
      questions: [
        { question: 'Which?', header: 'Pick', options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
        { question: 'Many?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
      ],
    };
    const { fields, toAnswers } = questionsToFields(input);
    assert.deepEqual(fields.map((f) => f.name), ['q0', 'q0_other', 'q1', 'q1_other']);
    assert.deepEqual(toAnswers({ q0: 'A', q1: ['X', 'Y'], q1_other: 'Z' }), { 'Which?': 'A', 'Many?': 'X, Y, Z' });
    assert.deepEqual(toAnswers({ q0: 'A', q0_other: 'mine' }), { 'Which?': 'mine' });

    const { driver, clis } = make(() => undefined);
    const turn = driver.sendPrompt(config(), 'go', undefined, recorder({
      onElicitationRequest: async () => ({ action: 'accept', content: { q0: 'B' } }),
    }).callbacks);
    while (!clis[0]?.prompts.length) await new Promise((r) => setTimeout(r, 1));
    const answer = await canUse(clis[0]!, 'AskUserQuestion', input);
    assert.deepEqual((answer as unknown as { updatedInput: { answers: unknown } }).updatedInput.answers, { 'Which?': 'B' });
    clis[0]!.result(clis[0]!.prompts[0]);
    await turn;
  });

  it('is not ended by the result of a turn Claude had started itself', async () => {
    const { driver } = make((prompt, cli) => {
      cli.result(undefined, { origin: { kind: 'task-notification' }, user_message_uuid: 'someone-else' });
      cli.text('real answer');
      cli.result(prompt);
    });
    const { seen, callbacks } = recorder();
    await driver.sendPrompt(config(), 'go', undefined, callbacks);
    assert.equal(seen.text, 'real answer');
    assert.equal(seen.results.length, 1);
  });

  it('waits for the answer to a steering message that came too late for the first one', async () => {
    const { driver, clis } = make((prompt, cli) => {
      if (cli.prompts.length === 1) return;
      cli.result(cli.prompts[0], { queued_turn_count: 1 });
      cli.text('steered');
      cli.result(prompt);
    });
    const { seen, callbacks } = recorder();
    const turn = driver.sendPrompt(config(), 'go', undefined, callbacks);
    while (!clis[0]?.prompts.length) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(await driver.steerPrompt(config(), 'and this'), { outcome: 'delivered' });
    await turn;
    assert.equal(clis[0]!.prompts[1]!.priority, 'next');
    assert.equal(seen.text, 'steered');
    assert.equal(seen.results[0]!.usage!.totalTokens, 44);
    assert.deepEqual(await driver.steerPrompt(config(), 'late'), { outcome: 'not_running' });
  });

  it('cancels by interrupting, and stops the process when queued work would still run', async () => {
    const { driver, clis } = make((_prompt, cli) => cli.tool('t1', 'Bash', { command: 'sleep 9' }));
    const first = recorder();
    let turn = driver.sendPrompt(config(), 'go', undefined, first.callbacks);
    while (!first.seen.tools.length) await new Promise((r) => setTimeout(r, 1));
    clis[0]!.onInterrupt = () => clis[0]!.result(undefined, { subtype: 'error_during_execution', errors: [], terminal_reason: 'aborted_tools' });
    await driver.cancelTurn('s1');
    await turn;
    assert.equal(first.seen.results[0]!.status, 'canceled');
    assert.equal(first.seen.tools.at(-1)!.status, 'error');
    assert.equal(driver.getActiveSlotCount(), 1);

    const second = recorder();
    turn = driver.sendPrompt(config({ cliConversationId: SESSION }), 'go', undefined, second.callbacks);
    while (!second.seen.tools.length) await new Promise((r) => setTimeout(r, 1));
    clis[0]!.stillQueued = ['x'];
    clis[0]!.onInterrupt = undefined;
    await driver.cancelTurn('s1');
    await turn;
    assert.equal(second.seen.results[0]!.status, 'canceled');
    assert.equal(driver.getActiveSlotCount(), 0);
  });

  it('starts over with a recap when the conversation is gone', async () => {
    const { driver, clis } = make((prompt, cli) => {
      if (cli.options.resume) cli.crash('No conversation found with session ID: old');
      else cli.result(prompt);
    });
    const { seen, callbacks } = recorder();
    await driver.sendPrompt(config({ cliConversationId: 'old', getConversationHandoff: () => 'RECAP' }), 'go', undefined, callbacks);
    assert.equal(clis.length, 2);
    assert.equal(clis[1]!.options.resume, undefined);
    assert.match(JSON.stringify(clis[1]!.prompts[0]!.message.content), /"go".*RECAP/);
    assert.equal(seen.results[0]!.status, 'done');
  });

  it('reports a crash and a refused sign-in once, in words', async () => {
    const crashed = recorder();
    await make((_p, cli) => cli.crash('boom')).driver.sendPrompt(config(), 'go', undefined, crashed.callbacks);
    assert.match(crashed.seen.results[0]!.error!, /stopped unexpectedly. boom/);

    let authFailed = 0;
    const refused = recorder();
    const { driver } = make((prompt, cli) => {
      cli.send({ type: 'assistant', parent_tool_use_id: null, error: 'authentication_failed', message: { id: 'e', content: [{ type: 'text', text: 'raw api text' }] } });
      cli.result(prompt, { is_error: true, result: 'raw api text' });
    }, { onAuthFailed: () => void (authFailed += 1) });
    await driver.sendPrompt(config(), 'go', undefined, refused.callbacks);
    assert.equal(refused.seen.text, '');
    assert.match(refused.seen.results[0]!.error!, /Settings, Claude/);
    assert.equal(authFailed, 1);
  });

  it('follows subagents, also after the turn that started them', async () => {
    const { driver, clis } = make((prompt, cli) => {
      cli.tool('a1', 'Agent', { description: 'Look around', prompt: 'x', subagent_type: 'Explore', run_in_background: true });
      cli.send({ type: 'assistant', parent_tool_use_id: 'a1', message: { id: 'n', content: [{ type: 'tool_use', id: 'n1', name: 'Grep', input: { pattern: 'foo' } }] } });
      cli.toolResult('a1', 'started', { tool_use_result: { status: 'async_launched' } });
      cli.result(prompt);
    });
    const { seen, callbacks } = recorder();
    await driver.sendPrompt(config(), 'go', undefined, callbacks);
    assert.equal(seen.tools.length, 0);
    assert.equal(seen.subagents.at(-1)!.status, 'running');
    assert.equal(seen.subagents.at(-1)!.currentStep, 'Grep foo');
    clis[0]!.send({ type: 'system', subtype: 'task_notification', task_id: 'x', tool_use_id: 'a1', status: 'completed', output_file: '', summary: 'found' });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(seen.subagents.at(-1)!.status, 'done');
    assert.equal(seen.subagents.at(-1)!.summary, 'found');
  });

  it('routes sessions by model, and cancels on the backend that is running', async () => {
    const { driver } = make((prompt, cli) => cli.result(prompt));
    const acpCalls: string[] = [];
    const acp: CliDriver = {
      sendPrompt: async (c) => void acpCalls.push(`send:${c.model}`),
      cancelTurn: async () => void acpCalls.push('cancel'),
      closeSession: async () => void acpCalls.push('close'),
      updateSessionConfig: async (_s, p) => void acpCalls.push(`config:${p.model ?? p.mode}`),
      dispose: async () => undefined,
    };
    const router = createRoutingDriver(() => acp, driver);
    await router.sendPrompt(config({ model: 'gemini-x' }), 'a', undefined, recorder().callbacks);
    const { seen, callbacks } = recorder();
    await router.sendPrompt(config(), 'b', undefined, callbacks);
    assert.equal(seen.results[0]!.status, 'done');
    await router.updateSessionConfig!('s1', { model: 'claude:haiku' });
    await router.updateSessionConfig!('s1', { mode: 'plan' });
    await router.cancelTurn('s1');
    assert.deepEqual(acpCalls, ['send:gemini-x', 'config:plan', 'cancel']);
  });

  it('shows a turn Claude starts by itself, and carries the talk over when the provider changes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'gc-claude-'));
    const events: ServerEvent[] = [];
    const acpConfigs: DriverSessionConfig[] = [];
    let manager!: SessionManager;
    const { driver, clis } = make((prompt, cli) => {
      cli.text('working on it');
      cli.result(prompt);
    }, { onBackgroundTurn: (id, attach) => manager.startBackgroundTurn(id, attach) });
    const acp: CliDriver = {
      sendPrompt: async (c, _p, _a, cb) => {
        acpConfigs.push(c);
        cb.onTurnComplete({ status: 'done', cliConversationId: 'agy-1' });
      },
      cancelTurn: async () => undefined,
      closeSession: async () => undefined,
      dispose: async () => undefined,
    };
    const router = createRoutingDriver(() => acp, driver);
    manager = new SessionManager(dir, () => router, (e) => void events.push(e));
    try {
      const settled = async (n: number) => {
        while (events.filter((e) => e.type === 'turn:finished').length < n) await new Promise((r) => setTimeout(r, 2));
      };
      await manager.init();
      const s = await manager.create({ workspaceId: 'w', cwd: dir, model: 'claude:haiku', mode: 'default' });
      await manager.sendPrompt(s.id, 'build it');
      await settled(1);
      assert.equal(manager.get(s.id)!.cliConversationBackend, 'claude');

      clis[0]!.text('build finished', 'bg');
      clis[0]!.result(undefined, { origin: { kind: 'task-notification' } });
      await settled(2);
      const turns = manager.get(s.id)!.turns;
      assert.deepEqual(turns.map((t) => t.role), ['user', 'assistant', 'assistant']);
      assert.equal(turns[2]!.content, 'build finished');
      assert.equal(manager.get(s.id)!.status, 'idle');

      await manager.update(s.id, { model: 'gemini-x' });
      await manager.sendPrompt(s.id, 'continue');
      await settled(3);
      assert.equal(acpConfigs[0]!.cliConversationId, undefined);
      assert.match(acpConfigs[0]!.conversationHandoff!, /build finished/);
      assert.equal(driver.getActiveSlotCount(), 0);
    } finally {
      await manager.flush();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

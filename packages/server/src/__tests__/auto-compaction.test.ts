import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  computeEffectiveCompactionBudget,
  estimateSessionContextUsage,
  sanitizeAutoCompactionSettings,
  type AutoCompactionSettings,
  type ServerEvent,
  type Session,
  type SubagentBridgeConfig,
} from '@graviton/shared';
import type { CliDriver } from '../drivers/types.js';
import { startServer } from '../index.js';
import {
  buildAutoCompactionPrompt,
  classifyContextOverflowError,
  createInitialCompactionState,
  evaluateProactiveCompaction,
  recordCompactionOutcome,
} from '../services/compaction-service.js';
import {
  OpenAiGeminiBridge,
  trimOpenAiRequestForEmergencyCompact,
  type OpenAiChatRequest,
  type OpenAiMessage,
} from '../services/openai-bridge.js';
import { SessionManager } from '../services/session-manager.js';
import { SubagentBridgeService } from '../services/subagent-bridge.js';

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
}

describe('Auto-Compaction Policy, Classifier, Bridge Trimmer & Orchestration', () => {
  it('computes headroom-safe compaction budgets across small local, 128k/200k, and 1M windows', () => {
    const base = DEFAULT_AUTO_COMPACTION_SETTINGS;

    // 1M Gemini default: 80% = 800k (< 1M - 24k)
    const b1m = computeEffectiveCompactionBudget({ contextWindow: 1_000_000, settings: base });
    assert.equal(b1m.thresholdTokens, 800_000);
    assert.equal(b1m.reserveTokens, 24_000);
    assert.equal(b1m.effectiveThresholdPercent, 80);

    // Optional soft token cap on 1M model (e.g. 250k)
    const bCap = computeEffectiveCompactionBudget({
      contextWindow: 1_000_000,
      settings: { ...base, maxContextTokens: 250_000 },
    });
    assert.equal(bCap.thresholdTokens, 250_000);
    assert.equal(bCap.effectiveThresholdPercent, 25);

    // 16k local Ollama model: 24k reserve clamps to 35% (5,600) so safe ceiling is 10,400
    const b16k = computeEffectiveCompactionBudget({ contextWindow: 16_000, settings: base });
    assert.equal(b16k.reserveTokens, 5_600);
    assert.equal(b16k.safeCeilingTokens, 10_400);
    assert.equal(b16k.thresholdTokens, 10_400);

    // OpenAI override and per-session override precedence
    const bOai = computeEffectiveCompactionBudget({
      contextWindow: 200_000,
      settings: { ...base, openaiThresholdPercent: 72 },
      isOpenAiModel: true,
    });
    assert.equal(bOai.thresholdTokens, 144_000);

    const bSess = computeEffectiveCompactionBudget({
      contextWindow: 200_000,
      settings: { ...base, openaiThresholdPercent: 72 },
      isOpenAiModel: true,
      sessionThresholdPercent: 65,
    });
    assert.equal(bSess.thresholdTokens, 130_000);
  });

  it('sanitizes partial auto-compaction settings safely', () => {
    const clean = sanitizeAutoCompactionSettings({
      enabled: false,
      thresholdPercent: 999,
      reserveTokens: 100,
      maxContextTokens: 300_000,
      timing: 'pre_turn',
      customInstructions: '  Keep DB schema details.  ',
    });
    assert.equal(clean.enabled, false);
    assert.equal(clean.thresholdPercent, 95);
    assert.equal(clean.reserveTokens, 4_000);
    assert.equal(clean.maxContextTokens, 300_000);
    assert.equal(clean.timing, 'pre_turn');
    assert.equal(clean.customInstructions, 'Keep DB schema details.');

    const cleared = sanitizeAutoCompactionSettings(
      { maxContextTokens: null, customInstructions: null },
      clean,
    );
    assert.equal(cleared.maxContextTokens, undefined);
    assert.equal(cleared.customInstructions, undefined);
  });

  it('estimateSessionContextUsage starts strictly after the latest completed compaction checkpoint', () => {
    const hugeOldText = 'x'.repeat(200_000);
    const session = {
      status: 'idle',
      turns: [
        { role: 'user', status: 'done', content: hugeOldText, toolCalls: [], subagents: [] },
        { role: 'assistant', status: 'done', content: hugeOldText, toolCalls: [], subagents: [] },
        {
          role: 'system',
          status: 'done',
          content: '',
          compaction: { beforeTokens: 110_000, afterTokens: 12_000, contextSize: 200_000 },
          toolCalls: [],
          subagents: [],
        },
        { role: 'user', status: 'done', content: 'short follow-up', toolCalls: [], subagents: [] },
      ],
      cumulativeUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
    } as unknown as Session;

    const est = estimateSessionContextUsage(session, 200_000);
    assert.equal(est.size, 200_000);
    assert.equal(est.estimated, true);
    assert.equal(est.source, 'estimate');
    assert.ok(est.used >= 12_000 && est.used < 13_000, `expected ~12k post-checkpoint, got ${est.used}`);
  });

  it('classifies provider context overflow errors accurately and excludes rate/quota errors', () => {
    const oai = classifyContextOverflowError(
      "This model's maximum context length is 131072 tokens. However, your messages resulted in 148200 tokens.",
      400,
    );
    assert.equal(oai.isOverflow, true);
    assert.equal(oai.observedContextWindow, 131_072);
    assert.equal(oai.requestedTokens, 148_200);

    const anthropic = classifyContextOverflowError(
      'prompt is too long: 215432 tokens > 200000 maximum',
      400,
    );
    assert.equal(anthropic.isOverflow, true);
    assert.equal(anthropic.observedContextWindow, 200_000);
    assert.equal(anthropic.requestedTokens, 215_432);

    const gemini = classifyContextOverflowError(
      'The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).',
      400,
    );
    assert.equal(gemini.isOverflow, true);

    const payload413 = classifyContextOverflowError('Request Entity Too Large', 413);
    assert.equal(payload413.isOverflow, true);

    // Must NOT misclassify rate limits / quota / 5h rolling window
    assert.equal(
      classifyContextOverflowError('Rate limit reached for tokens per minute (TPM)', 429).isOverflow,
      false,
    );
    assert.equal(
      classifyContextOverflowError('5-hour rolling quota limit reached', 429).isOverflow,
      false,
    );
    assert.equal(
      classifyContextOverflowError('INSUFFICIENT_CREDITS: prepaid balance exhausted', 402).isOverflow,
      false,
    );
  });

  it('trimOpenAiRequestForEmergencyCompact preserves assistant(tool_calls) <-> tool message pairs', () => {
    const messages: OpenAiMessage[] = [
      { role: 'system', content: 'You are a coding assistant.' },
      { role: 'user', content: 'Initial project goal: build the auth service.' },
    ];

    for (let i = 0; i < 12; i += 1) {
      const callId = `call_${i}`;
      messages.push({
        role: 'assistant',
        content: `Inspecting step ${i}: ${'detail '.repeat(300)}`,
        reasoning_content: 'hidden thinking '.repeat(200),
        tool_calls: [{ id: callId, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${i}.ts"}` } }],
      });
      messages.push({
        role: 'tool',
        tool_call_id: callId,
        content: `FILE_HEAD_${i}\n${'code line\n'.repeat(600)}\nFILE_TAIL_${i}`,
      });
    }
    messages.push({ role: 'user', content: '/compact Preserve everything important.' });

    const req: OpenAiChatRequest = { model: 'deepseek-chat', messages, stream: true };
    const result = trimOpenAiRequestForEmergencyCompact(req, 6_000);

    assert.equal(result.trimmed, true);
    assert.ok(result.trimmedEstimatedTokens <= 6_500, `trimmed=${result.trimmedEstimatedTokens}`);
    assert.equal(result.request.messages[0]?.role, 'system');
    assert.equal(
      result.request.messages[result.request.messages.length - 1]?.content,
      '/compact Preserve everything important.',
    );

    // Validate structural integrity: no orphaned tool replies and every assistant tool_call has its tool reply
    const kept = result.request.messages;
    const expectedToolIds = new Set<string>();
    for (let i = 0; i < kept.length; i += 1) {
      const m = kept[i]!;
      assert.equal(m.reasoning_content, undefined, 'reasoning_content should be stripped');
      if (m.role === 'assistant' && m.tool_calls?.length) {
        const ids = m.tool_calls.map((tc) => tc.id);
        for (const id of ids) expectedToolIds.add(id);
      } else if (m.role === 'tool') {
        assert.ok(
          m.tool_call_id && expectedToolIds.has(m.tool_call_id),
          `Found orphaned tool message for tool_call_id=${m.tool_call_id}`,
        );
        expectedToolIds.delete(m.tool_call_id);
      } else {
        assert.equal(expectedToolIds.size, 0, 'Unmatched assistant tool_calls before next non-tool message');
      }
    }
    assert.equal(expectedToolIds.size, 0);
  });

  it('OpenAiGeminiBridge one-shot emergency trim trims only the armed non-aux call and reports observed window on overflow', async () => {
    const receivedBodies: OpenAiChatRequest[] = [];
    let forceOverflowOnce = false;

    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as OpenAiChatRequest;
      receivedBodies.push(parsed);

      if (forceOverflowOnce) {
        forceOverflowOnce = false;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: "This model's maximum context length is 65536 tokens. However, your messages resulted in 80000 tokens.",
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Compacted summary' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4_000, completion_tokens: 200, total_tokens: 4_200 },
        }),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upstreamAddr = upstream.address();
    const upstreamPort = typeof upstreamAddr === 'object' && upstreamAddr ? upstreamAddr.port : 0;

    const usageEvents: Array<{ slotId: string; isAuxCall: boolean; model: string }> = [];
    const observedWindows: Array<{ slotId?: string; model: string; size: number }> = [];

    const bridge = new OpenAiGeminiBridge(
      () => ({
        enabled: true,
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: 'test-key',
        model: 'test-model',
        models: ['test-model'],
      }),
      {
        onSessionUsage: (slotId, _usage, meta) => {
          usageEvents.push({ slotId, isAuxCall: meta.isAuxCall, model: meta.model });
        },
        onObservedContextWindow: (slotId, model, size) => {
          observedWindows.push({ slotId, model, size });
        },
      },
    );

    try {
      await bridge.start();
      const hugePayload = {
        contents: [
          { role: 'user', parts: [{ text: 'Goal' }] },
          { role: 'model', parts: [{ text: 'A'.repeat(40_000) }] },
          { role: 'user', parts: [{ text: 'B'.repeat(40_000) }] },
          { role: 'user', parts: [{ text: '/compact' }] },
        ],
      };

      // 1. Overflow error triggers onObservedContextWindow with 65536
      forceOverflowOnce = true;
      const errRes = await fetch(
        `${bridge.getBaseUrl('sess-1')}/v1beta/models/gemini-2.5-pro:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify(hugePayload),
        },
      );
      assert.equal(errRes.status, 400);
      assert.deepEqual(observedWindows, [{ slotId: 'sess-1', model: 'test-model', size: 65_536 }]);

      // 2. Arm one-shot emergency trim -> aux flash-lite call does NOT consume it, main call DOES
      bridge.armEmergencyCompactTrim('sess-1', { targetInputTokens: 3_000 });
      const auxRes = await fetch(
        `${bridge.getBaseUrl('sess-1')}/v1beta/models/gemini-2.5-flash-lite:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'title?' }] }] }),
        },
      );
      assert.equal(auxRes.status, 200);
      assert.equal(usageEvents[0]?.isAuxCall, true);

      const compactRes = await fetch(
        `${bridge.getBaseUrl('sess-1')}/v1beta/models/gemini-2.5-pro:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify(hugePayload),
        },
      );
      assert.equal(compactRes.status, 200);
      const trimmedReq = receivedBodies[receivedBodies.length - 1]!;
      assert.ok(
        JSON.stringify(trimmedReq.messages).length < 25_000,
        'armed emergency trim should shrink oversized compaction request',
      );
      assert.equal(usageEvents[1]?.isAuxCall, false);

      // 3. Subsequent normal call is NOT trimmed (strictly one-shot)
      const normalRes = await fetch(
        `${bridge.getBaseUrl('sess-1')}/v1beta/models/gemini-2.5-pro:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify(hugePayload),
        },
      );
      assert.equal(normalRes.status, 200);
      const untrimmedReq = receivedBodies[receivedBodies.length - 1]!;
      assert.ok(
        JSON.stringify(untrimmedReq.messages).length > 75_000,
        'subsequent call after one-shot trim must not be trimmed',
      );
    } finally {
      await bridge.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('SessionManager runs post-turn auto-compaction before draining queued prompts without inflating numTurns', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-autocompact-post-'));
    try {
      const promptsSeen: string[] = [];
      let resolveFirstTurn!: () => void;
      const firstTurnGate = new Promise<void>((r) => {
        resolveFirstTurn = r;
      });

      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, prompt, _attachments, callbacks) {
          promptsSeen.push(prompt);
          if (prompt === 'First heavy task') {
            await firstTurnGate;
            callbacks.onContextUsage?.({ used: 170_000, size: 200_000 });
            callbacks.onTurnComplete({
              status: 'done',
              response: 'Heavy task finished.',
              usage: { inputTokens: 165_000, outputTokens: 5_000, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 170_000 },
            });
            return;
          }
          if (prompt.startsWith('/compact')) {
            callbacks.onContextUsage?.({ used: 22_000, size: 200_000 });
            callbacks.onTurnComplete({
              status: 'done',
              usage: { inputTokens: 5_000, outputTokens: 1_800, thinkingTokens: 0, cacheReadTokens: 165_000, totalTokens: 171_800 },
            });
            return;
          }
          callbacks.onContextUsage?.({ used: 28_000, size: 200_000 });
          callbacks.onTurnComplete({ status: 'done', response: 'Queued follow-up done.' });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, () => {}, {
        getModelContextWindow: () => 200_000,
        getAutoCompactionSettings: () => ({ ...DEFAULT_AUTO_COMPACTION_SETTINGS, thresholdPercent: 80 }),
      });
      await sm.init();

      const session = await sm.create({ workspaceId: 'ws-1', cwd: tmpData, model: 'openai:claude-sonnet' });
      await sm.sendPrompt(session.id, 'First heavy task');
      await sm.enqueuePrompt(session.id, 'Second queued task');
      resolveFirstTurn();

      await waitFor(() => promptsSeen.length === 3 && sm.get(session.id)?.status === 'idle');

      assert.equal(promptsSeen[0], 'First heavy task');
      assert.match(promptsSeen[1]!, /^\/compact\b/);
      assert.equal(promptsSeen[2], 'Second queued task');

      const updated = sm.get(session.id)!;
      assert.equal(updated.numTurns, 2, 'auto-compaction must not inflate numTurns');
      const compactTurn = updated.turns.find((t) => t.role === 'system' && t.compaction);
      assert.ok(compactTurn, 'expected a system compaction turn');
      assert.equal(compactTurn.compaction?.trigger, 'auto_post_turn');
      assert.equal(compactTurn.compaction?.strategy, 'native_acp');
      assert.equal(compactTurn.compaction?.beforeTokens, 170_000);
      assert.equal(compactTurn.compaction?.afterTokens, 22_000);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('SessionManager runs pre-turn guard after switching to a smaller-window model and preserves staged prompt on cancel', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-autocompact-pre-'));
    try {
      const promptsSeen: string[] = [];
      let holdCompact = false;
      let cancelResolver: (() => void) | undefined;

      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, prompt, _attachments, callbacks) {
          promptsSeen.push(prompt);
          if (prompt === 'Initial Gemini work') {
            callbacks.onContextUsage?.({ used: 180_000, size: 1_000_000 });
            callbacks.onTurnComplete({ status: 'done', response: 'Done on 1M model.' });
            return;
          }
          if (prompt.startsWith('/compact')) {
            if (holdCompact) {
              await new Promise<void>((r) => {
                cancelResolver = r;
              });
              callbacks.onTurnComplete({ status: 'canceled' });
              return;
            }
            callbacks.onContextUsage?.({ used: 18_000, size: 128_000 });
            callbacks.onTurnComplete({ status: 'done' });
            return;
          }
          callbacks.onTurnComplete({ status: 'done', response: 'Completed on 128k model.' });
        },
        async cancelTurn() {
          cancelResolver?.();
        },
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, () => {}, {
        getModelContextWindow: (m) => (m.includes('deepseek') ? 128_000 : 1_000_000),
        getAutoCompactionSettings: () => DEFAULT_AUTO_COMPACTION_SETTINGS,
      });
      await sm.init();

      const session = await sm.create({ workspaceId: 'ws-1', cwd: tmpData, model: 'gemini-4-neon-medium' });
      await sm.sendPrompt(session.id, 'Initial Gemini work');
      await waitFor(() => sm.get(session.id)?.status === 'idle');

      // Switch to smaller 128k model -> occupancy jumps to 180k / 128k (>100%)
      await sm.update(session.id, { model: 'openai:deepseek-chat' });

      // 1. Test cancel during pre-turn compaction keeps staged prompt in queuedPrompts
      holdCompact = true;
      await sm.sendPrompt(session.id, 'Keep this prompt safe');
      assert.equal(sm.get(session.id)?.status, 'compacting');
      assert.equal(sm.get(session.id)?.queuedPrompts?.[0]?.prompt, 'Keep this prompt safe');
      await sm.cancelTurn(session.id);
      await waitFor(() => sm.get(session.id)?.status === 'idle');
      assert.equal(sm.get(session.id)?.queuedPrompts?.[0]?.prompt, 'Keep this prompt safe');
      sm.removeQueuedPrompt(session.id, sm.get(session.id)!.queuedPrompts![0]!.id);

      // 2. Now allow pre-turn compaction to complete -> staged prompt runs automatically
      holdCompact = false;
      await sm.sendPrompt(session.id, 'Continue on DeepSeek');
      await waitFor(() => promptsSeen.includes('Continue on DeepSeek') && sm.get(session.id)?.status === 'idle');

      const sysCompact = sm
        .get(session.id)!
        .turns.find((t) => t.role === 'system' && t.compaction?.trigger === 'auto_pre_turn' && t.status === 'done');
      assert.ok(sysCompact);
      assert.equal(sysCompact.compaction?.afterTokens, 18_000);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('escalates overflow recovery Tier 1 -> Tier 2 (bridge trim) with safe auto-retry vs manual-continue when mutating tools ran', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-autocompact-overflow-'));
    try {
      let armedTrimTarget: number | undefined;
      let promptCalls = 0;
      let compactCalls = 0;

      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, prompt, _attachments, callbacks) {
          if (prompt.startsWith('/compact')) {
            compactCalls += 1;
            if (armedTrimTarget === undefined) {
              // Tier 1 /compact itself overflows!
              callbacks.onTurnComplete({
                status: 'error',
                error: "This model's maximum context length is 131072 tokens.",
                errorKind: 'context_overflow',
                observedContextWindow: 131_072,
              });
              return;
            }
            // Tier 2 succeeds thanks to bridge trim
            callbacks.onContextUsage?.({ used: 19_000, size: 131_072 });
            callbacks.onTurnComplete({ status: 'done' });
            return;
          }

          promptCalls += 1;
          if (prompt === 'Read-only prompt that overflows' && promptCalls === 1) {
            callbacks.onToolUpdate({
              id: 't-read',
              name: 'read_file',
              kind: 'read',
              status: 'done',
              title: 'Read file',
              startedAt: Date.now(),
            });
            callbacks.onTurnComplete({
              status: 'error',
              error: 'context_length_exceeded: maximum context length is 131072 tokens',
              errorKind: 'context_overflow',
              observedContextWindow: 131_072,
            });
            return;
          }
          if (prompt === 'Mutating prompt that overflows') {
            callbacks.onToolUpdate({
              id: 't-edit',
              name: 'edit_file',
              kind: 'edit',
              status: 'done',
              title: 'Edit app.ts',
              filePath: 'src/app.ts',
              diff: '+changed',
              startedAt: Date.now(),
            });
            callbacks.onTurnComplete({
              status: 'error',
              error: 'context_length_exceeded',
              errorKind: 'context_overflow',
            });
            return;
          }
          callbacks.onTurnComplete({ status: 'done', response: 'Retried cleanly!' });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, () => {}, {
        getModelContextWindow: () => 200_000,
        isOpenAiModel: () => true,
        armBridgeEmergencyCompactTrim: (_sid, target) => {
          armedTrimTarget = target;
        },
        disarmBridgeEmergencyCompactTrim: () => {
          armedTrimTarget = undefined;
        },
        getAutoCompactionSettings: () => DEFAULT_AUTO_COMPACTION_SETTINGS,
      });
      await sm.init();

      // Case A: 0 mutating tools -> Tier 1 fails -> Tier 2 succeeds -> auto-retries prompt!
      const s1 = await sm.create({ workspaceId: 'ws-1', cwd: tmpData, model: 'openai:deepseek-chat' });
      await sm.sendPrompt(s1.id, 'Read-only prompt that overflows');
      await waitFor(() => promptCalls === 2 && sm.get(s1.id)?.status === 'idle');

      const s1Final = sm.get(s1.id)!;
      assert.equal(compactCalls, 2, 'should have tried Tier 1 then Tier 2');
      const cp1 = s1Final.turns.find((t) => t.role === 'system' && t.compaction);
      assert.equal(cp1?.compaction?.trigger, 'auto_overflow');
      assert.equal(cp1?.compaction?.strategy, 'bridge_trimmed_compact');
      assert.equal(cp1?.compaction?.retriedPrompt, true);
      assert.equal(s1Final.contextUsage?.size, 131_072, 'learned observed context window from error');

      // Case B: Mutating edit tool ran -> Tier 2 recovers context, sets needsManualContinue, does NOT auto-retry!
      const s2 = await sm.create({ workspaceId: 'ws-1', cwd: tmpData, model: 'openai:deepseek-chat' });
      const beforeMutPromptCalls = promptCalls;
      await sm.sendPrompt(s2.id, 'Mutating prompt that overflows');
      await waitFor(
        () =>
          Boolean(sm.get(s2.id)?.turns.some((t) => t.role === 'system' && t.status === 'done')) &&
          sm.get(s2.id)?.status === 'idle',
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(promptCalls, beforeMutPromptCalls + 1, 'must NOT blindly re-run prompt after mutating edit');
      const cp2 = sm.get(s2.id)!.turns.find((t) => t.role === 'system' && t.compaction);
      assert.equal(cp2?.compaction?.needsManualContinue, true);
      assert.equal(cp2?.compaction?.failedPrompt, 'Mutating prompt that overflows');
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('falls back to Tier 3 synthetic session handoff on unrecoverable overflow, and never destroys session on non-overflow errors', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-autocompact-tier3-'));
    try {
      let closedCount = 0;
      let nextSystemPromptAppend: string | undefined;
      let compactErrorMode: 'overflow' | 'quota' = 'overflow';

      const fakeDriver: CliDriver = {
        async sendPrompt(cfg, prompt, _attachments, callbacks) {
          if (prompt.startsWith('/compact')) {
            if (compactErrorMode === 'overflow') {
              callbacks.onTurnComplete({
                status: 'error',
                error: 'prompt is too long: 250000 tokens > 200000 maximum',
                errorKind: 'context_overflow',
              });
            } else {
              callbacks.onTurnComplete({
                status: 'error',
                error: '5-hour rolling quota limit reached',
              });
            }
            return;
          }
          nextSystemPromptAppend = cfg.systemPromptAppend;
          callbacks.onInit?.({ cliConversationId: cfg.cliConversationId ?? 'conv-fresh' });
          callbacks.onTurnComplete({ status: 'done', response: 'ok', cliConversationId: cfg.cliConversationId ?? 'conv-fresh' });
        },
        async cancelTurn() {},
        async closeSession() {
          closedCount += 1;
        },
        async dispose() {},
      };

      const sm = new SessionManager(tmpData, () => fakeDriver, () => {}, {
        getModelContextWindow: () => 200_000,
        isOpenAiModel: () => false,
      });
      await sm.init();

      // 1. Non-overflow failure (quota) during manual compact -> must NOT destroy cliConversationId
      const sQuota = await sm.create({ workspaceId: 'ws-1', cwd: tmpData });
      await sm.sendPrompt(sQuota.id, 'Establish conversation');
      await waitFor(() => sm.get(sQuota.id)?.status === 'idle');
      assert.equal(sm.get(sQuota.id)?.cliConversationId, 'conv-fresh');

      compactErrorMode = 'quota';
      await sm.requestManualCompaction(sQuota.id);
      await waitFor(() => sm.get(sQuota.id)?.status === 'error');
      assert.equal(sm.get(sQuota.id)?.cliConversationId, 'conv-fresh', 'non-overflow error must preserve cliConversationId');
      assert.equal(closedCount, 0);

      // 2. Overflow failure -> Tier 3 synthetic handoff closes slot, clears cliConversationId, injects <CONTEXT_HANDOFF> on next turn
      compactErrorMode = 'overflow';
      await sm.requestManualCompaction(sQuota.id);
      await waitFor(() => sm.get(sQuota.id)?.status === 'idle');
      assert.equal(closedCount, 1);
      assert.equal(sm.get(sQuota.id)?.cliConversationId, undefined);
      const handoffTurn = sm
        .get(sQuota.id)!
        .turns.find((t) => t.role === 'system' && t.compaction?.strategy === 'session_handoff');
      assert.ok(handoffTurn);

      await sm.sendPrompt(sQuota.id, 'Next message after handoff');
      await waitFor(() => sm.get(sQuota.id)?.status === 'idle');
      assert.match(nextSystemPromptAppend ?? '', /<CONTEXT_HANDOFF>/);
      assert.match(nextSystemPromptAppend ?? '', /Establish conversation/);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('trips per-session circuit breaker after consecutive no-op compactions and resets cleanly', () => {
    const state = createInitialCompactionState();
    const settings: AutoCompactionSettings = DEFAULT_AUTO_COMPACTION_SETTINGS;
    const session = {
      id: 's-breaker',
      turns: [{ role: 'user', status: 'done', content: 'hi', toolCalls: [], subagents: [] }],
      pendingPermissions: [],
      contextUsage: { used: 170_000, size: 200_000 },
      cumulativeUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
    } as unknown as Session;

    const r1 = recordCompactionOutcome(state, {
      succeeded: true,
      beforeTokens: 170_000,
      afterTokens: 165_000,
      thresholdTokens: 160_000,
      contextWindow: 200_000,
      userTurnCount: 1,
    });
    assert.equal(r1.breakerTripped, false);

    const r2 = recordCompactionOutcome(state, {
      succeeded: true,
      beforeTokens: 168_000,
      afterTokens: 164_000,
      thresholdTokens: 160_000,
      contextWindow: 200_000,
      userTurnCount: 2,
    });
    assert.equal(r2.breakerTripped, true);
    assert.ok(state.pausedReason);

    const evalPaused = evaluateProactiveCompaction({
      session,
      settings,
      state,
      contextWindow: 200_000,
      isOpenAiModel: true,
      phase: 'post_turn',
    });
    assert.equal(evalPaused.shouldCompact, false);

    // Focus prompt builder includes edited files, open plan steps, active subagents, and custom instructions
    const focus = buildAutoCompactionPrompt({
      session: {
        ...session,
        turns: [
          {
            role: 'assistant',
            status: 'done',
            content: '',
            toolCalls: [{ id: '1', name: 'edit', kind: 'edit', status: 'done', title: 'Edit', filePath: 'src/auth.ts', startedAt: 1 }],
            subagents: [],
            plan: [{ id: 'p1', title: 'Write tests', status: 'in_progress' }],
          },
        ],
      } as unknown as Session,
      settings: { ...settings, customInstructions: 'Preserve SQL schema.' },
      activeSubagentSummary: 'api-worker (running, branch cswarm/api-worker)',
    });
    assert.match(focus, /^\/compact /);
    assert.match(focus, /src\/auth\.ts/);
    assert.match(focus, /Write tests/);
    assert.match(focus, /api-worker/);
    assert.match(focus, /Preserve SQL schema/);
  });

  it('SubagentBridgeService auto-compacts custom workers on threshold and exposes contextUsage + compactionCount', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-subagent-compact-'));
    try {
      const workerPrompts: string[] = [];
      const fakeDriver: CliDriver = {
        async sendPrompt(_cfg, prompt, _attachments, callbacks) {
          workerPrompts.push(prompt);
          if (prompt.startsWith('/compact')) {
            callbacks.onContextUsage?.({ used: 18_000, size: 128_000 });
            callbacks.onTurnComplete({ status: 'done' });
            return;
          }
          callbacks.onContextUsage?.({ used: 110_000, size: 128_000 });
          callbacks.onTurnComplete({ status: 'done', response: 'Worker task complete.' });
        },
        async cancelTurn() {},
        async closeSession() {},
        async dispose() {},
      };

      const cfg: SubagentBridgeConfig = {
        enabled: true,
        defaultModel: 'deepseek-chat',
        defaultProvider: 'openai-compatible',
        defaultWorkspace: 'inherit',
        maxConcurrent: 2,
        defaultTimeoutMs: 30_000,
        autoCleanup: false,
        presets: [],
      };

      const service = new SubagentBridgeService({
        dataDir: tmpData,
        getConfig: () => cfg,
        getOpenAiConfig: () => ({
          enabled: true,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'k',
          model: 'deepseek-chat',
          models: ['deepseek-chat'],
        }),
        getAutoCompactionSettings: () => ({ ...DEFAULT_AUTO_COMPACTION_SETTINGS, thresholdPercent: 80 }),
        getDriver: () => fakeDriver,
        setSessionTarget: () => {},
        clearSessionTarget: () => {},
        getParentSession: (id) => ({ id, cwd: tmpData, mode: 'auto' }),
        onSubagentUpdate: () => {},
        onBoardUpdate: () => {},
        requestParentPermission: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
      });

      await service.handleSpawn('parent-1', tmpData, {
        wait: true,
        workers: [{ name: 'worker-a', role: 'Refactor Coder', brief: 'Refactor module A' }],
      });

      assert.equal(workerPrompts.length, 2, 'worker should auto-compact after exceeding 80% of 128k');
      assert.match(workerPrompts[1]!, /^\/compact\b/);

      const inspected = await service.handleInspect('parent-1', { name: 'worker-a' });
      assert.equal(inspected.compactionCount, 1);
      assert.equal((inspected.contextUsage as { used: number }).used, 18_000);

      const swarmData = service.getSwarmData('parent-1');
      assert.equal(swarmData.workers[0]?.compactionCount, 1);
      assert.equal(swarmData.workers[0]?.contextUsage?.used, 18_000);
      assert.match(service.getCompactWorkerSummary('parent-1') ?? '', /worker-a/);
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('exposes GET/PUT /api/settings/compaction, session overrides, and breaker reset over HTTP', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-compact-api-'));
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpData,
      dataDir: tmpData,
      agyBin: '/nonexistent-agy-for-api-test',
      disableTelemetryScheduler: true,
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // 1. Default settings
      const getRes = await fetch(`${base}/api/settings/compaction`);
      assert.equal(getRes.status, 200);
      const initial = (await getRes.json()) as AutoCompactionSettings;
      assert.equal(initial.enabled, true);
      assert.equal(initial.thresholdPercent, 80);
      assert.equal(initial.timing, 'both');

      // 2. Update and verify persistence + RuntimeStatus exposure
      const putRes = await fetch(`${base}/api/settings/compaction`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({
          thresholdPercent: 72,
          maxContextTokens: 250_000,
          customInstructions: 'Always preserve migration IDs.',
        }),
      });
      assert.equal(putRes.status, 200);
      const putJson = (await putRes.json()) as {
        settings: AutoCompactionSettings;
        runtime: { autoCompaction?: AutoCompactionSettings };
      };
      assert.equal(putJson.settings.thresholdPercent, 72);
      assert.equal(putJson.settings.maxContextTokens, 250_000);
      assert.equal(putJson.runtime.autoCompaction?.thresholdPercent, 72);

      // 3. Per-session override via PATCH + reset endpoint
      const createRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ cwd: tmpData, title: 'Compact API Test' }),
      });
      const created = (await createRes.json()) as Session;

      const patchRes = await fetch(`${base}/api/sessions/${created.id}?compact=1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ autoCompaction: 'off', autoCompactionThresholdPercent: 65 }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as Session;
      assert.equal(patched.autoCompaction, 'off');
      assert.equal(patched.autoCompactionThresholdPercent, 65);

      const resetRes = await fetch(`${base}/api/sessions/${created.id}/compaction/reset?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({}),
      });
      assert.equal(resetRes.status, 200);
    } finally {
      await srv.close();
      await rm(tmpData, { recursive: true, force: true });
    }
  });
});

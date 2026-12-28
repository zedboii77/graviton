import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Session } from '@graviton/shared';
import { startServer } from '../index.js';
import { AcpCliDriver } from '../drivers/acp-driver.js';
import type { CliDriver, DriverCallbacks, DriverSessionConfig } from '../drivers/types.js';
import { PERSONAL_AUTH } from '../services/agy-profile.js';
import { trimOpenAiRequestForEmergencyCompact } from '../services/openai-bridge.js';
import { SessionManager, toCompactSession, toCompactToolCall } from '../services/session-manager.js';
import { writeFakeAgy } from './fake-agy.js';

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function makeStubDriver(): CliDriver {
  return {
    async sendPrompt(
      config: DriverSessionConfig,
      prompt: string,
      _attachments: string[] | undefined,
      callbacks: DriverCallbacks,
    ) {
      callbacks.onInit?.({
        cliConversationId: config.cliConversationId ?? `conv-${config.sessionId}`,
        model: config.model,
        permissionMode: config.mode,
      });
      callbacks.onTextDelta?.(`Echo: ${prompt}`);
      callbacks.onTurnComplete({
        status: 'done',
        response: `Echo: ${prompt}`,
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          thinkingTokens: 0,
          cacheReadTokens: 20,
          totalTokens: 150,
        },
        durationSeconds: 0.2,
      });
    },
    async cancelTurn() {},
    async closeSession() {},
    async dispose() {},
  };
}

describe('Performance & RAM optimizations', () => {
  it('bounds hydrated sessions via LRU, cold-boots from index with 0 hydrated sessions, and preserves stats/search/delete', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-perf-sm-'));
    try {
      const driver = makeStubDriver();
      const sm = new SessionManager(tmpDir, () => driver, () => {}, {
        maxHydratedSessions: 3,
      });
      await sm.init();

      const ids: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const s = await sm.create({
          workspaceId: 'ws-perf',
          cwd: tmpDir,
          title: `Perf Session ${i}`,
          model: 'gemini-4-hydrogen',
        });
        ids.push(s.id);
        await sm.sendPrompt(s.id, `needle-token-${i} payload text`);
        await waitFor(() => sm.get(s.id)?.status === 'idle');
      }

      // Flush writes dirty sessions to disk and evicts excess idle sessions down to LRU cap (3)
      await sm.flush();
      assert.equal(sm.listSummaries().length, 7);
      assert.ok(
        sm.getHydratedCount() <= 3,
        `expected hydrated count <= 3, got ${sm.getHydratedCount()}`,
      );

      // Fresh SessionManager restart should boot purely from summaries + stats indexes (0 hydrated!)
      const sm2 = new SessionManager(tmpDir, () => driver, () => {}, {
        maxHydratedSessions: 3,
      });
      await sm2.init();
      assert.equal(sm2.listSummaries().length, 7);
      assert.equal(
        sm2.getHydratedCount(),
        0,
        'fresh restart with warm indexes should keep 0 cold sessions hydrated in RAM',
      );

      // Stats must aggregate all 7 cold sessions without hydrating them
      const statsBefore = sm2.getStats('ws-perf');
      assert.equal(statsBefore.totalSessions, 7);
      assert.equal(statsBefore.totalTokens, 7 * 150);
      assert.equal(statsBefore.totalTurns, 7);
      assert.equal(sm2.getHydratedCount(), 0);

      // Searching cold sessions must find matches without pinning cold sessions in RAM
      const hits = sm2.searchMessages('needle-token-1');
      assert.ok(hits.length >= 1, 'expected search hit in cold session');
      assert.equal(hits[0]?.sessionId, ids[1]);
      assert.equal(sm2.getHydratedCount(), 0, 'searchMessages must not pin cold sessions in RAM');

      // Accessing sessions on demand hydrates transparently and stays bounded at maxHydratedSessions=3
      for (const id of ids) {
        const loaded = sm2.get(id);
        assert.ok(loaded, `expected session ${id} to hydrate`);
        assert.ok(loaded.turns.length >= 2);
      }
      assert.equal(sm2.getHydratedCount(), 3);

      // Deleting a cold session preserves its lifetime stats in deleted-session-stats without hydrating
      const coldId = ids[0]!;
      const deleted = await sm2.delete(coldId);
      assert.equal(deleted, true);
      const statsAfterDelete = sm2.getStats('ws-perf');
      assert.equal(statsAfterDelete.totalSessions, 7);
      assert.equal(statsAfterDelete.deletedSessions, 1);
      assert.equal(statsAfterDelete.totalTokens, 7 * 150);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not close sessions that are still starting when many start at once', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-perf-burst-'));
    const driver = new AcpCliDriver(await writeFakeAgy(tmpDir), {
      profileDir: path.join(tmpDir, 'profile'),
      getAuth: () => PERSONAL_AUTH,
      maxIdleSlots: 2,
    });
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          let result = '';
          await driver.sendPrompt(
            { sessionId: `burst-${i}`, cwd: tmpDir, model: 'gemini-4-hydrogen', effort: 'medium', mode: 'auto' },
            'go',
            undefined,
            {
              onTextDelta: () => {},
              onToolUpdate: () => {},
              onPermissionRequest: async () => ({ optionId: 'allow', kind: 'allow_once' }),
              onTurnComplete: (res) => {
                result = res.error ?? res.status;
              },
            },
          );
          return result;
        }),
      );
      assert.deepEqual(results, Array(8).fill('done'));
      await waitFor(() => driver.getActiveSlotCount() <= 2);
    } finally {
      await driver.dispose();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('caps idle ACP child processes (maxIdleSlots) and reaps idle processes after idleSlotTimeoutMs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-perf-acp-'));
    const profileDir = path.join(tmpDir, 'profile');
    const fakeAgy = await writeFakeAgy(tmpDir);
    const driver = new AcpCliDriver(fakeAgy, {
      profileDir,
      getAuth: () => PERSONAL_AUTH,
      maxIdleSlots: 2,
      idleSlotTimeoutMs: 400,
    });

    try {
      const runTurn = async (sessionId: string, prompt: string) => {
        let completed = false;
        let cliConvId: string | undefined;
        await driver.sendPrompt(
          {
            sessionId,
            cwd: tmpDir,
            model: 'gemini-4-hydrogen',
            effort: 'medium',
            mode: 'auto',
          },
          prompt,
          undefined,
          {
            onInit: (info) => {
              cliConvId = info.cliConversationId;
            },
            onTextDelta: () => {},
            onToolUpdate: () => {},
            onPermissionRequest: async (req) => ({
              optionId: req.options[0]?.optionId ?? 'allow',
              kind: req.options[0]?.kind ?? 'allow_once',
            }),
            onTurnComplete: (res) => {
              assert.equal(res.status, 'done');
              completed = true;
            },
          },
        );
        assert.equal(completed, true);
        return cliConvId;
      };

      await runTurn('slot-1', 'first');
      await runTurn('slot-2', 'second');
      await runTurn('slot-3', 'third');
      await runTurn('slot-4', 'fourth');

      // maxIdleSlots = 2 should immediately evict older idle slots down to <= 2
      await waitFor(() => driver.getActiveSlotCount() <= 2, 3_000);
      assert.ok(
        driver.getActiveSlotCount() <= 2,
        `expected <= 2 warm slots, got ${driver.getActiveSlotCount()}`,
      );

      // After idleSlotTimeoutMs (400ms), idle sweeper reaps the remaining idle ACP processes to 0
      await waitFor(() => driver.getActiveSlotCount() === 0, 3_000);
      assert.equal(driver.getActiveSlotCount(), 0);

      // Sending a new turn after reaping seamlessly respawns a fresh ACP process
      const convId = await runTurn('slot-1', 'after reap');
      assert.ok(convId, 'expected fresh conversation after reap');
      assert.equal(driver.getActiveSlotCount(), 1);
    } finally {
      await driver.dispose();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('trims large OpenAI emergency compaction payloads in linear time while respecting target budget', () => {
    const messages: Array<{
      role: 'system' | 'user' | 'assistant' | 'tool';
      content: string;
      tool_call_id?: string;
      reasoning_content?: string;
    }> = [{ role: 'system', content: 'You are a helpful coding assistant.' }];

    for (let i = 0; i < 120; i += 1) {
      messages.push({ role: 'user', content: `Task step ${i}: ${'x'.repeat(1_200)}` });
      messages.push({
        role: 'assistant',
        content: `Response ${i}: ${'y'.repeat(1_200)}`,
        reasoning_content: `Long internal chain of thought ${i}: ${'z'.repeat(2_000)}`,
      });
      messages.push({
        role: 'tool',
        tool_call_id: `call-${i}`,
        content: `Command output ${i}: ${'o'.repeat(4_000)}`,
      });
    }
    messages.push({ role: 'user', content: '/compact summarize everything cleanly' });

    const started = performance.now();
    const trimmed = trimOpenAiRequestForEmergencyCompact(
      {
        model: 'deepseek-v4',
        stream: true,
        messages,
      },
      12_000,
    );
    const elapsedMs = performance.now() - started;

    assert.equal(trimmed.trimmed, true);
    assert.ok(
      trimmed.trimmedEstimatedTokens <= 12_000,
      `expected trimmedEstimatedTokens <= 12000, got ${trimmed.trimmedEstimatedTokens}`,
    );
    assert.equal(trimmed.request.messages[0]?.role, 'system');
    assert.equal(
      trimmed.request.messages[trimmed.request.messages.length - 1]?.content,
      '/compact summarize everything cleanly',
    );
    assert.ok(elapsedMs < 500, `expected linear-time emergency trim (<500ms), took ${elapsedMs.toFixed(1)}ms`);
  });

  it('strips inline image base64 and caps oversized tool titles in compact sessions, serves binary images lazily, and supports ETag/304', async () => {
    // 1. Unit check: toCompactToolCall caps oversized titles without mutating the source
    const oversizedTitle = 'x'.repeat(1_000);
    const fullTool = {
      id: 'tc-1',
      name: 'run_command',
      kind: 'command' as const,
      status: 'done' as const,
      title: oversizedTitle,
      startedAt: 1,
      finishedAt: 2,
    };
    const compactTool = toCompactToolCall(fullTool);
    assert.ok(compactTool.title.length <= 320, `expected compact title <= 320, got ${compactTool.title.length}`);
    assert.ok(compactTool.title.endsWith('…'));
    assert.equal(fullTool.title.length, 1_000, 'source tool call title must not be mutated');

    // 2. End-to-end HTTP check: ?compact=1 strips dataBase64, /images/:imageId serves binary with immutable caching, and ETag/304 works
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'graviton-img-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'graviton-img-data-'));
    const fakeAgy = await writeFakeAgy(tmpData);
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      agyBin: fakeAgy,
      userHome: tmpData,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      const createRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Image Session' }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as Session;

      // 1x1 PNG plus extra padding (~48 KB raw -> ~64 KB base64)
      const imgBytes = Buffer.alloc(48 * 1024, 0xab);
      const imgBase64 = imgBytes.toString('base64');

      const promptRes = await fetch(`${base}/api/sessions/${created.id}/prompt?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Check this screenshot',
          images: [
            {
              id: 'img-big-1',
              name: 'screen.png',
              mimeType: 'image/png',
              dataBase64: imgBase64,
            },
          ],
        }),
      });
      assert.equal(promptRes.status, 200);
      const promptCompact = (await promptRes.json()) as Session;
      assert.equal(promptCompact.turns[0]?.images?.length, 1);
      assert.equal(promptCompact.turns[0]?.images?.[0]?.dataBase64, '');
      assert.equal(
        promptCompact.turns[0]?.images?.[0]?.url,
        `/api/sessions/${encodeURIComponent(created.id)}/images/img-big-1`,
      );

      // Wait for fake agy turn to finish so session becomes idle and cacheable
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const listRes = await fetch(`${base}/api/sessions`);
        const summaries = (await listRes.json()) as Array<{ id: string; status: string }>;
        if (summaries.find((s) => s.id === created.id)?.status === 'idle') break;
        await new Promise((r) => setTimeout(r, 30));
      }

      // Compact GET omits inline base64 and emits weak ETag
      const compactGet = await fetch(`${base}/api/sessions/${created.id}?compact=1`);
      assert.equal(compactGet.status, 200);
      const etag = compactGet.headers.get('etag');
      assert.ok(etag, 'expected ETag header on idle GET /api/sessions/:id?compact=1');
      assert.equal(compactGet.headers.get('cache-control'), 'private, no-cache');
      const compactBodyText = await compactGet.text();
      assert.ok(
        compactBodyText.length < 16_000,
        `expected compact JSON without 64KB base64 image, got ${compactBodyText.length} bytes`,
      );
      const compactSession = JSON.parse(compactBodyText) as Session;
      assert.equal(compactSession.turns[0]?.images?.[0]?.dataBase64, '');
      assert.equal(
        compactSession.turns[0]?.images?.[0]?.url,
        `/api/sessions/${encodeURIComponent(created.id)}/images/img-big-1`,
      );

      // Full (non-compact) GET preserves original dataBase64 for backward compatibility
      const fullGet = await fetch(`${base}/api/sessions/${created.id}`);
      assert.equal(fullGet.status, 200);
      const fullSession = (await fullGet.json()) as Session;
      assert.equal(fullSession.turns[0]?.images?.[0]?.dataBase64, imgBase64);

      // Conditional GET with matching If-None-Match returns 304 Not Modified
      const notModified = await fetch(`${base}/api/sessions/${created.id}?compact=1`, {
        headers: { 'If-None-Match': etag! },
      });
      assert.equal(notModified.status, 304);

      // Mutating the session invalidates the ETag even within the same millisecond
      const patchRes = await fetch(`${base}/api/sessions/${created.id}?compact=1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Renamed Image Session' }),
      });
      assert.equal(patchRes.status, 200);
      const afterPatch = await fetch(`${base}/api/sessions/${created.id}?compact=1`, {
        headers: { 'If-None-Match': etag! },
      });
      assert.equal(afterPatch.status, 200);
      assert.notEqual(afterPatch.headers.get('etag'), etag);

      // Lazy binary image endpoint returns exact bytes with immutable cache & sandbox CSP
      const imgRes = await fetch(`${base}/api/sessions/${created.id}/images/img-big-1`);
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get('content-type'), 'image/png');
      assert.match(imgRes.headers.get('cache-control') ?? '', /immutable/);
      assert.match(imgRes.headers.get('content-security-policy') ?? '', /sandbox/);
      const imgEtag = imgRes.headers.get('etag');
      assert.ok(imgEtag);
      const dlBuf = Buffer.from(await imgRes.arrayBuffer());
      assert.ok(dlBuf.equals(imgBytes), 'downloaded image bytes must match original upload');

      // Conditional GET on image returns 304
      const img304 = await fetch(`${base}/api/sessions/${created.id}/images/img-big-1`, {
        headers: { 'If-None-Match': imgEtag! },
      });
      assert.equal(img304.status, 304);

      // Unknown image returns 404
      const img404 = await fetch(`${base}/api/sessions/${created.id}/images/does-not-exist`);
      assert.equal(img404.status, 404);

      // Also verify toCompactSession directly strips steered message images too
      const withSteer: Session = {
        ...fullSession,
        turns: [
          ...fullSession.turns,
          {
            id: 'turn-steer',
            role: 'assistant',
            content: 'working',
            toolCalls: [],
            subagents: [],
            status: 'done',
            createdAt: Date.now(),
            steeredMessages: [
              {
                id: 'steer-1',
                content: 'look here',
                createdAt: Date.now(),
                status: 'delivered',
                images: [
                  { id: 'img-steer-1', name: 's.jpg', mimeType: 'image/jpeg', dataBase64: imgBase64 },
                ],
              },
            ],
          },
        ],
      };
      const compactedSteer = toCompactSession(withSteer);
      const steerImg = compactedSteer.turns.at(-1)?.steeredMessages?.[0]?.images?.[0];
      assert.equal(steerImg?.dataBase64, '');
      assert.equal(
        steerImg?.url,
        `/api/sessions/${encodeURIComponent(created.id)}/images/img-steer-1`,
      );
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });
});

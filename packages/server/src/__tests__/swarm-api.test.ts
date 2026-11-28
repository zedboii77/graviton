import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import type {
  ServerEvent,
  Session,
  SwarmActionResult,
  SwarmSnapshot,
  SwarmWorkerDetail,
} from '@graviton/shared';
import { startServer } from '../index.js';

async function createFakeAgy(dir: string): Promise<string> {
  const binPath = path.join(dir, 'fake-agy.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.5.14-test'); process.exit(0); }
if (args[0] !== 'acp') process.exit(args[0] === 'models' || args[0] === 'agents' ? 1 : 0);
const convId = 'native-conv-12345678';
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const update = (u) => send({ method: 'session/update', params: { sessionId: convId, update: u } });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: convId } });
  else if (msg.method === 'session/prompt') {
    const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const text = promptBlocks.map((b) => b.text || '').join('');
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ack: ' + text.slice(0, 120) } });
    send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 20 } } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

async function waitForIdle(base: string, id: string): Promise<Session> {
  let s: Session | undefined;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 80));
    s = (await (await fetch(`${base}/api/sessions/${id}`)).json()) as Session;
    if (s.status !== 'running') break;
  }
  return s as Session;
}

async function connectWs(port: number): Promise<{
  ws: WebSocket;
  events: ServerEvent[];
  waitForEvent: (pred: (e: ServerEvent) => boolean, timeoutMs?: number) => Promise<ServerEvent>;
  close: () => void;
}> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const events: ServerEvent[] = [];
  const waiters: Array<{
    pred: (e: ServerEvent) => boolean;
    resolve: (e: ServerEvent) => void;
  }> = [];

  ws.on('message', (raw) => {
    try {
      const evt = JSON.parse(raw.toString('utf8')) as ServerEvent;
      events.push(evt);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(evt)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(evt);
        }
      }
    } catch {
      // ignore
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const waitForEvent = (pred: (e: ServerEvent) => boolean, timeoutMs = 4000): Promise<ServerEvent> => {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS event after ${timeoutMs}ms`));
      }, timeoutMs);
      const wrappedResolve = (e: ServerEvent) => {
        clearTimeout(timer);
        resolve(e);
      };
      waiters.push({ pred, resolve: wrappedResolve });
    });
  };

  return {
    ws,
    events,
    waitForEvent,
    close: () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

describe('Unified Swarm Board HTTP API & WebSocket integration', () => {
  it('merges native /swarm disk state, handles /cswarm actions, enforces coordinator routing, and broadcasts live swarm:updated', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'graviton-swarm-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'graviton-swarm-data-'));
    const fakeAgy = await createFakeAgy(tmpData);

    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      agyBin: fakeAgy,
      userHome: tmpData,
    });

    const base = `http://127.0.0.1:${srv.port}`;
    const client = await connectWs(srv.port);

    try {
      // 1. 404 on unknown session
      const missingRes = await fetch(`${base}/api/sessions/does-not-exist/swarm`);
      assert.equal(missingRes.status, 404);

      // 2. Create session & check clean empty snapshot
      const createRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: tmpWorkspace, title: 'Swarm Test Session' }),
      });
      assert.equal(createRes.status, 201);
      const session = (await createRes.json()) as Session;

      const emptySnapRes = await fetch(`${base}/api/sessions/${session.id}/swarm`);
      assert.equal(emptySnapRes.status, 200);
      const emptySnap = (await emptySnapRes.json()) as SwarmSnapshot;
      assert.equal(emptySnap.sessionId, session.id);
      assert.deepEqual(emptySnap.sources, []);
      assert.equal(emptySnap.totalWorkers, 0);
      assert.equal(emptySnap.runningCount, 0);
      assert.deepEqual(emptySnap.messages, []);

      // 3. Run initial prompt so fake-agy attaches cliConversationId = 'native-conv-12345678'
      const promptRes = await fetch(`${base}/api/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Hello coordinator' }),
      });
      assert.equal(promptRes.status, 200);
      const afterPrompt = await waitForIdle(base, session.id);
      assert.equal(afterPrompt.cliConversationId, 'native-conv-12345678');

      // 4. Populate native /swarm disk artifacts under activeProfile/antigravity-acp/brain/<convId>/.system_generated/swarm
      const acpBrainRoot = path.join(tmpData, 'agy-profile', 'antigravity-acp', 'brain');
      const swarmDir = path.join(acpBrainRoot, 'native-conv-12345678', '.system_generated', 'swarm');
      const workerConvId = 'worker-conv-abcd1234';
      const workerLogsDir = path.join(acpBrainRoot, workerConvId, '.system_generated', 'logs');
      await mkdir(swarmDir, { recursive: true });
      await mkdir(workerLogsDir, { recursive: true });

      await writeFile(
        path.join(swarmDir, 'swarm.json'),
        JSON.stringify({
          version: 1,
          backend: 'local',
          swarm_id: 'native-conv-12345678',
          created_at: '2026-11-28T16:00:00Z',
        }),
        'utf8',
      );
      const membersRaw = JSON.stringify({
        title: 'Native Perf Swarm',
        members: {
          coordinator: {
            conversation_id: 'native-conv-12345678',
            role: 'coordinator',
            desired_state: 'RUNNING',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            applied_model: 'gemini-4-neon',
            workspace_mode: 'inherit',
            killed: false,
          },
          'worker-alpha': {
            conversation_id: workerConvId,
            role: 'worker',
            desired_state: 'RUNNING',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            applied_model: 'gemini-flash-worker',
            workspace_mode: 'share',
            last_read_seq: 2,
            killed: false,
          },
        },
      });
      await writeFile(path.join(swarmDir, 'members.json'), membersRaw, 'utf8');

      await writeFile(
        path.join(swarmDir, 'plan.json'),
        JSON.stringify({
          goal: { title: 'Ship Swarm Board', line: 'Unify native and custom swarms.' },
          tasks: { 'worker-alpha': 'Implement backend reader' },
          threads: [
            {
              id: 't-1',
              title: 'Backend',
              goal: 'Read native artifacts safely',
              tasks: ['worker-alpha'],
            },
          ],
        }),
        'utf8',
      );

      const boardLines = [
        JSON.stringify({
          seq: 1,
          agent: 'coordinator',
          text: '@worker-alpha Build the native swarm reader.',
          time: '2026-11-28 16:01:00',
          kind: 'brief',
        }),
        JSON.stringify({
          seq: 2,
          agent: 'worker-alpha',
          text: '@coordinator [done] Reader ready with tests.',
          time: '2026-11-28 16:02:00',
        }),
      ].join('\n') + '\n';
      const boardPath = path.join(swarmDir, 'board.jsonl');
      await writeFile(boardPath, boardLines, 'utf8');

      const transcriptLines = [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-11-28T16:01:02Z',
          content: '<USER_REQUEST>Build the native swarm reader.</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-28T16:01:10Z',
          model: 'gemini-flash-worker',
          input_tokens: 500,
          cache_read_tokens: 100,
          output_tokens: 120,
          thinking: 'Reading swarm directory schema.',
          content: 'Implemented NativeSwarmService.',
          tool_calls: [{ name: 'write_file', title: 'Write native-swarm-service.ts', status: 'DONE' }],
        }),
      ].join('\n') + '\n';
      await writeFile(path.join(workerLogsDir, 'transcript.jsonl'), transcriptLines, 'utf8');

      // 5. GET /api/sessions/:id/swarm merges native data & attaches live watcher
      const nativeSnapRes = await fetch(`${base}/api/sessions/${session.id}/swarm`);
      assert.equal(nativeSnapRes.status, 200);
      const nativeSnap = (await nativeSnapRes.json()) as SwarmSnapshot;
      assert.deepEqual(nativeSnap.sources, ['swarm']);
      assert.equal(nativeSnap.title, 'Native Perf Swarm');
      assert.equal(nativeSnap.plan?.goal?.title, 'Ship Swarm Board');
      assert.equal(nativeSnap.plan?.threads?.length, 1);
      assert.equal(nativeSnap.messages.length, 2);
      assert.ok(nativeSnap.messages[0].mentions?.includes('worker-alpha'));
      const alpha = nativeSnap.workers.find((w) => w.name === 'worker-alpha');
      assert.ok(alpha, 'Expected worker-alpha in native snapshot');
      assert.equal(alpha.source, 'swarm');
      assert.equal(alpha.canInspectTranscript, true);
      assert.equal(alpha.canRespawn, false);
      assert.equal(alpha.task, 'Implement backend reader');

      // 6. GET native worker detail returns synthesized turns & raw recentSteps
      const detailRes = await fetch(
        `${base}/api/sessions/${session.id}/swarm/workers/${encodeURIComponent(alpha.id)}?source=swarm`,
      );
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as SwarmWorkerDetail;
      assert.equal(detail.worker.name, 'worker-alpha');
      assert.ok(detail.recentSteps && detail.recentSteps.length >= 2);
      assert.ok(detail.turns.length >= 1);

      // 7. Native /swarm interactive actions route via coordinator and NEVER mutate internal files
      const boardBefore = await readFile(boardPath, 'utf8');
      const membersBeforeStat = await stat(path.join(swarmDir, 'members.json'));

      const nativePostRes = await fetch(`${base}/api/sessions/${session.id}/swarm/board`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'swarm',
          targetWorker: 'worker-alpha',
          message: 'Please double-check edge cases',
        }),
      });
      assert.equal(nativePostRes.status, 200);
      const nativePostBody = (await nativePostRes.json()) as SwarmActionResult;
      assert.equal(nativePostBody.ok, true);
      assert.equal(nativePostBody.routedVia, 'coordinator');
      assert.ok(nativePostBody.mode === 'prompted' || nativePostBody.mode === 'steered');
      await waitForIdle(base, session.id);

      const nativeMsgRes = await fetch(
        `${base}/api/sessions/${session.id}/swarm/workers/${encodeURIComponent(alpha.id)}/message`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'swarm',
            workerName: 'worker-alpha',
            message: 'Add a quick check',
          }),
        },
      );
      assert.equal(nativeMsgRes.status, 200);
      const nativeMsgBody = (await nativeMsgRes.json()) as SwarmActionResult;
      assert.equal(nativeMsgBody.routedVia, 'coordinator');
      await waitForIdle(base, session.id);

      const nativeSpawnRes = await fetch(`${base}/api/sessions/${session.id}/swarm/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'swarm',
          name: 'worker-beta',
          workspace: 'share',
          brief: 'Audit CSS',
        }),
      });
      assert.equal(nativeSpawnRes.status, 202);
      const nativeSpawnBody = (await nativeSpawnRes.json()) as SwarmActionResult;
      assert.equal(nativeSpawnBody.routedVia, 'coordinator');
      await waitForIdle(base, session.id);

      const nativeKillRes = await fetch(
        `${base}/api/sessions/${session.id}/swarm/workers/${encodeURIComponent(alpha.id)}/kill`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: 'swarm', workerName: 'worker-alpha' }),
        },
      );
      assert.equal(nativeKillRes.status, 200);
      const nativeKillBody = (await nativeKillRes.json()) as SwarmActionResult;
      assert.equal(nativeKillBody.routedVia, 'coordinator');
      await waitForIdle(base, session.id);

      // Verify native internal files untouched by Graviton
      assert.equal(await readFile(boardPath, 'utf8'), boardBefore);
      assert.equal((await stat(path.join(swarmDir, 'members.json'))).mtimeMs, membersBeforeStat.mtimeMs);

      // 8. /cswarm interactive board post + title + live WS swarm:updated event
      const wsPromiseCswarm = client.waitForEvent(
        (e) =>
          e.type === 'swarm:updated' &&
          e.sessionId === session.id &&
          e.snapshot.titles?.cswarm === 'Custom Team' &&
          e.snapshot.messages.some((m) => m.source === 'cswarm' && m.text.includes('Ship it')),
      );

      const cswarmPostRes = await fetch(`${base}/api/sessions/${session.id}/swarm/board`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'cswarm',
          title: 'Custom Team',
          targetWorker: 'coder-1',
          message: 'Ship it!',
        }),
      });
      assert.equal(cswarmPostRes.status, 200);
      const cswarmPostBody = (await cswarmPostRes.json()) as SwarmActionResult;
      assert.equal(cswarmPostBody.ok, true);
      assert.equal(cswarmPostBody.routedVia, 'bridge');
      assert.equal(cswarmPostBody.mode, 'direct');
      assert.ok(cswarmPostBody.snapshot?.sources.includes('cswarm'));
      assert.ok(cswarmPostBody.snapshot?.sources.includes('swarm'));
      await wsPromiseCswarm;

      // 9. Validation errors & kill-all
      const emptyBoardRes = await fetch(`${base}/api/sessions/${session.id}/swarm/board`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'cswarm', message: '   ' }),
      });
      assert.equal(emptyBoardRes.status, 400);

      // Unknown `source` discriminator is rejected instead of being silently coerced.
      const badSourceRes = await fetch(`${base}/api/sessions/${session.id}/swarm/board`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'not-a-source', message: 'hello' }),
      });
      assert.equal(badSourceRes.status, 400);
      assert.match(((await badSourceRes.json()) as { error: string }).error, /cswarm.*swarm/i);

      const badSpawnRes = await fetch(`${base}/api/sessions/${session.id}/swarm/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'cswarm', name: '', brief: '' }),
      });
      assert.equal(badSpawnRes.status, 400);

      // Unknown preset on a /cswarm spawn is a bridge validation error (400).
      const badPresetRes = await fetch(`${base}/api/sessions/${session.id}/swarm/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'cswarm',
          name: 'coder-x',
          brief: 'Do work',
          preset: 'does-not-exist',
        }),
      });
      assert.equal(badPresetRes.status, 400);
      assert.match(((await badPresetRes.json()) as { error: string }).error, /preset/i);

      // `?source=cswarm` detail lookup for a native-only worker is a 404 (sources are not mixed).
      const cswarmScopedDetail = await fetch(
        `${base}/api/sessions/${session.id}/swarm/workers/${encodeURIComponent(alpha.id)}?source=cswarm`,
      );
      assert.equal(cswarmScopedDetail.status, 404);

      // `?source=swarm` for a native worker still resolves.
      const swarmScopedDetail = await fetch(
        `${base}/api/sessions/${session.id}/swarm/workers/${encodeURIComponent(alpha.id)}?source=swarm`,
      );
      assert.equal(swarmScopedDetail.status, 200);
      assert.equal(((await swarmScopedDetail.json()) as SwarmWorkerDetail).worker.name, 'worker-alpha');

      // The cswarm board post is visible in the /cswarm worker detail path even with no workers:
      // an unknown worker id is a 404, and the cswarm board itself round-trips through the snapshot.
      const cswarmSnapRes = await fetch(`${base}/api/sessions/${session.id}/swarm`);
      const cswarmSnap = (await cswarmSnapRes.json()) as SwarmSnapshot;
      assert.ok(cswarmSnap.titles?.cswarm === 'Custom Team');
      assert.ok(cswarmSnap.messages.some((m) => m.source === 'cswarm' && m.text.includes('Ship it')));
      assert.ok(cswarmSnap.channels.some((ch) => ch.name === 'main'));

      const emptyMsgRes = await fetch(`${base}/api/sessions/${session.id}/swarm/workers/nonexistent/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'cswarm', message: '' }),
      });
      assert.equal(emptyMsgRes.status, 400);

      const unknownDetailRes = await fetch(`${base}/api/sessions/${session.id}/swarm/workers/does-not-exist`);
      assert.equal(unknownDetailRes.status, 404);

      const unknownKillRes = await fetch(`${base}/api/sessions/${session.id}/swarm/workers/does-not-exist/kill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'cswarm' }),
      });
      assert.equal(unknownKillRes.status, 404);

      const killAllRes = await fetch(`${base}/api/sessions/${session.id}/swarm/kill-all`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(killAllRes.status, 200);
      const killAllBody = (await killAllRes.json()) as SwarmActionResult;
      assert.equal(killAllBody.ok, true);

      // 10. Live fs.watch WS broadcast when appending to native board.jsonl on disk
      const wsPromiseNativeAppend = client.waitForEvent(
        (e) =>
          e.type === 'swarm:updated' &&
          e.sessionId === session.id &&
          e.snapshot.messages.some((m) => m.source === 'swarm' && m.text.includes('Live watcher ping')),
        5000,
      );

      await writeFile(
        boardPath,
        boardLines +
          JSON.stringify({
            seq: 3,
            agent: 'worker-alpha',
            text: '@coordinator Live watcher ping!',
            time: '2026-11-28 16:03:00',
          }) +
          '\n',
        'utf8',
      );

      const liveEvt = await wsPromiseNativeAppend;
      assert.equal(liveEvt.type, 'swarm:updated');
      if (liveEvt.type === 'swarm:updated') {
        assert.ok(liveEvt.snapshot.messages.some((m) => m.text.includes('Live watcher ping')));
      }
    } finally {
      client.close();
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('serves /cswarm worker detail, spawns via presets, and rejects bad source/preset/message input', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'graviton-cswarm-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'graviton-cswarm-data-'));
    const fakeAgy = await createFakeAgy(tmpData);

    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      agyBin: fakeAgy,
      userHome: tmpData,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    const postJson = (url: string, body: unknown): Promise<Response> =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    try {
      // Configure the Custom Provider + Subagent Bridge so `/cswarm` can spawn workers.
      const providerRes = await postJson(`${base}/api/runtime/openai`, {
        enabled: true,
        name: 'ZCoding',
        baseUrl: 'https://api.example.com/v1',
        model: 'deepseek-v4.1-flash-sg',
        models: ['deepseek-v4.1-flash-sg'],
        apiKey: 'sk-test-key',
      });
      assert.equal(providerRes.status, 200);

      const configRes = await fetch(`${base}/api/runtime/subagents`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          defaultModel: 'deepseek-v4.1-flash-sg',
          defaultEffort: 'high',
          defaultWorkspace: 'inherit',
          presets: [
            { id: 'coder', label: 'Coder', model: 'deepseek-v4.1-flash-sg', workspace: 'inherit' },
          ],
          maxConcurrent: 4,
          defaultTimeoutMs: 60_000,
          autoCleanup: true,
        }),
      });
      assert.equal(configRes.status, 200);

      const createRes = await postJson(`${base}/api/sessions`, { title: 'Cswarm Ops' });
      assert.equal(createRes.status, 201);
      const session = (await createRes.json()) as Session;

      // ---- spawn a worker through a configured preset ---------------------
      const spawnRes = await postJson(`${base}/api/sessions/${session.id}/swarm/workers`, {
        source: 'cswarm',
        name: 'coder-1',
        brief: 'Write the parser',
        preset: 'coder',
        workspace: 'inherit',
      });
      assert.equal(spawnRes.status, 201);
      const spawned = (await spawnRes.json()) as SwarmActionResult;
      assert.equal(spawned.ok, true);
      assert.equal(spawned.routedVia, 'bridge');
      assert.equal(spawned.mode, 'direct');
      assert.equal(spawned.worker?.name, 'coder-1');
      assert.equal(spawned.worker?.source, 'cswarm');
      assert.equal(spawned.worker?.presetId, 'coder');
      assert.equal(spawned.worker?.model, 'deepseek-v4.1-flash-sg');
      assert.equal(spawned.worker?.workspaceMode, 'inherit');
      assert.ok(spawned.snapshot?.sources.includes('cswarm'));
      assert.equal(spawned.snapshot?.workers.length, 1);

      // The brief lands on the cswarm board.
      const brief = spawned.snapshot?.messages.find((m) => m.kind === 'brief');
      assert.ok(brief, 'expected a brief board message');
      assert.equal(brief.source, 'cswarm');
      assert.match(brief.text, /@coder-1/);

      const workerId = spawned.worker!.id;

      // ---- worker detail: explicit cswarm source --------------------------
      const detailCswarm = await fetch(
        `${base}/api/sessions/${session.id}/swarm/workers/${encodeURIComponent(workerId)}?source=cswarm`,
      );
      assert.equal(detailCswarm.status, 200);
      const detail = (await detailCswarm.json()) as SwarmWorkerDetail;
      assert.equal(detail.worker.id, workerId);
      assert.equal(detail.worker.name, 'coder-1');
      assert.equal(detail.worker.source, 'cswarm');
      assert.ok(Array.isArray(detail.turns));
      assert.equal(detail.turns.length >= 1, true);

      // ---- worker detail: source omitted falls back to cswarm -------------
      const detailAuto = await fetch(
        `${base}/api/sessions/${session.id}/swarm/workers/${encodeURIComponent(workerId)}`,
      );
      assert.equal(detailAuto.status, 200);
      assert.equal(((await detailAuto.json()) as SwarmWorkerDetail).worker.name, 'coder-1');

      // ---- validation: unknown preset ------------------------------------
      const badPreset = await postJson(`${base}/api/sessions/${session.id}/swarm/workers`, {
        source: 'cswarm',
        name: 'coder-2',
        brief: 'Do something',
        preset: 'does-not-exist',
      });
      assert.equal(badPreset.status, 400);
      assert.match(((await badPreset.json()) as { error: string }).error, /unknown preset/i);

      // ---- validation: empty message --------------------------------------
      const emptyMessage = await postJson(
        `${base}/api/sessions/${session.id}/swarm/workers/${encodeURIComponent(workerId)}/message`,
        { source: 'cswarm', message: '   ' },
      );
      assert.equal(emptyMessage.status, 400);

      // ---- validation: unknown worker -------------------------------------
      const unknownWorker = await postJson(
        `${base}/api/sessions/${session.id}/swarm/workers/nope/message`,
        { source: 'cswarm', message: 'hello' },
      );
      assert.equal(unknownWorker.status, 404);

      const unknownKill = await postJson(
        `${base}/api/sessions/${session.id}/swarm/workers/nope/kill`,
        { source: 'cswarm' },
      );
      assert.equal(unknownKill.status, 404);

      // ---- validation: unknown `source` discriminator ---------------------
      const badSource = await postJson(`${base}/api/sessions/${session.id}/swarm/board`, {
        source: 'not-a-source',
        message: 'hello',
      });
      assert.equal(badSource.status, 400);
      assert.match(((await badSource.json()) as { error: string }).error, /cswarm.*swarm/i);

      // ---- board title + post ---------------------------------------------
      const titleRes = await postJson(`${base}/api/sessions/${session.id}/swarm/board`, {
        source: 'cswarm',
        title: 'Parser Team',
      });
      assert.equal(titleRes.status, 200);
      assert.equal(((await titleRes.json()) as SwarmActionResult).snapshot?.title, 'Parser Team');

      const postRes = await postJson(`${base}/api/sessions/${session.id}/swarm/board`, {
        source: 'cswarm',
        targetWorker: 'coder-1',
        message: 'Ship it',
      });
      assert.equal(postRes.status, 200);
      const posted = (await postRes.json()) as SwarmActionResult;
      assert.equal(posted.routedVia, 'bridge');
      assert.equal(posted.mode, 'direct');
      const post = posted.snapshot?.messages.find(
        (m) => m.source === 'cswarm' && m.text.includes('Ship it'),
      );
      assert.ok(post);
      assert.equal(post.author, 'user');
      assert.match(post.text, /^@coder-1 /);
      assert.deepEqual(post.mentions, ['coder-1']);
      assert.equal(posted.snapshot?.titles?.cswarm, 'Parser Team');
      assert.equal(posted.snapshot?.title, 'Parser Team');

      // ---- kill-all -------------------------------------------------------
      const killAllRes = await postJson(`${base}/api/sessions/${session.id}/swarm/kill-all`, {});
      assert.equal(killAllRes.status, 200);
      const killed = (await killAllRes.json()) as SwarmActionResult;
      assert.equal(killed.ok, true);
      assert.equal(killed.routedVia, 'bridge');
      assert.equal(killed.mode, 'direct');
      assert.equal(killed.snapshot?.workers.every((w) => w.status !== 'running'), true);
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('folds plain invoke_subagent activities into read-only swarm workers', async () => {
    // A separate server whose fake agy emits a non-managed `subagent_update`, exactly like a
    // plain `invoke_subagent` tool call does.
    const root = await mkdtemp(path.join(os.tmpdir(), 'graviton-swarm-legacy-'));
    const binPath = path.join(root, 'legacy-agy.mjs');
    await writeFile(
      binPath,
      `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.5.14-test'); process.exit(0); }
if (args[0] !== 'acp') process.exit(0);
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'legacy-sess-1' } });
  else if (msg.method === 'session/prompt') {
    const update = (u) => send({ method: 'session/update', params: { sessionId: 'legacy-sess-1', update: u } });
    update({ sessionUpdate: 'subagent_update', sessionId: 'legacy-agent-conv-1', status: 'running', role: 'Researcher', typeName: 'research', summary: 'Reading the docs' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Delegated the research.' } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`,
      'utf8',
    );
    await chmod(binPath, 0o755);

    const dataDir = path.join(root, 'data');
    await mkdir(dataDir, { recursive: true });
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: root,
      dataDir,
      agyBin: binPath,
      userHome: root,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      const createRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Legacy subagent' }),
      });
      const created = (await createRes.json()) as Session;

      const promptRes = await fetch(`${base}/api/sessions/${created.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'delegate this to a subagent' }),
      });
      assert.equal(promptRes.status, 200);
      const done = await waitForIdle(base, created.id);
      assert.equal(done.status, 'idle');

      // The activity is stored on the turn as a *non-managed* subagent.
      const stored =
        [...done.turns].reverse().find((t) => t.role === 'assistant')?.subagents ?? [];
      assert.equal(stored.length, 1);
      assert.equal(stored[0]?.managed, undefined);
      assert.equal(stored[0]?.id, 'legacy-agent-conv-1');

      // It is folded into the unified snapshot as a read-only `swarm` worker.
      const snapRes = await fetch(`${base}/api/sessions/${created.id}/swarm`);
      assert.equal(snapRes.status, 200);
      const snapshot = (await snapRes.json()) as SwarmSnapshot;
      assert.deepEqual(snapshot.sources, ['swarm']);
      assert.equal(snapshot.workers.length, 1);
      const worker = snapshot.workers[0]!;
      assert.equal(worker.id, 'legacy-agent-conv-1');
      assert.equal(worker.source, 'swarm');
      assert.equal(worker.role, 'Researcher');
      assert.equal(worker.conversationId, 'legacy-agent-conv-1');
      assert.equal(worker.summary, 'Reading the docs');
      assert.equal(worker.canMessage, false);
      assert.equal(worker.canKill, false);
      assert.equal(worker.canRespawn, false);
      assert.equal(worker.canInspectTranscript, true);
      assert.equal(snapshot.totalWorkers, 1);
      // A legacy subagent never synthesises a cswarm source.
      assert.equal(snapshot.sources.includes('cswarm'), false);
    } finally {
      await srv.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

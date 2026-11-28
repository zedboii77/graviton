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

      const badSpawnRes = await fetch(`${base}/api/sessions/${session.id}/swarm/workers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'cswarm', name: '', brief: '' }),
      });
      assert.equal(badSpawnRes.status, 400);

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
});

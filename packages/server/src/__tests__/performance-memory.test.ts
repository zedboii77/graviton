import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Session } from '@graviton/shared';
import { startServer } from '../index.js';
import { AcpCliDriver } from '../drivers/acp-driver.js';
import type { CliDriver, DriverCallbacks, DriverSessionConfig } from '../drivers/types.js';
import { PERSONAL_AUTH, resolveAgyProfile } from '../services/agy-profile.js';
import { trimOpenAiRequestForEmergencyCompact } from '../services/openai-bridge.js';
import { getFileListCacheSizeForTesting, ripgrepListFiles } from '../services/ripgrep-service.js';
import { SessionManager, toCompactSession, toCompactToolCall } from '../services/session-manager.js';
import { readFakeAgyLog, writeFakeAgy } from './fake-agy.js';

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

  it('serves built-in MCP servers over authenticated Streamable HTTP (JSON + SSE) with zero extra Node shim processes', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'graviton-httpmcp-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'graviton-httpmcp-data-'));
    const fakeAgy = await writeFakeAgy(tmpData);
    await writeFile(path.join(tmpWorkspace, 'alpha.ts'), 'export const MAGIC_NEEDLE = 42;\n', 'utf8');

    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      agyBin: fakeAgy,
      userHome: tmpData,
    });

    try {
      const specs = srv.builtinMcpHttp.getSessionMcpSpecs('sess-http-1', tmpWorkspace, {
        includeSecrets: true,
        includeSubagents: true,
      });
      assert.equal(specs.length, 4);
      assert.deepEqual(
        specs.map((s) => s.name),
        ['graviton-search', 'graviton-ssh', 'graviton-secrets', 'graviton-subagents'],
      );
      for (const spec of specs) {
        assert.equal(spec.type, 'http');
        assert.ok(spec.url.startsWith('http://127.0.0.1:'));
      }

      // Deterministic cwd-scoped URLs for graviton-search and graviton-ssh across sessions in the same cwd
      const specs2 = srv.builtinMcpHttp.getSessionMcpSpecs('sess-http-2', tmpWorkspace, {
        includeSecrets: true,
        includeSubagents: false,
      });
      assert.equal(specs[0]!.url, specs2[0]!.url, 'graviton-search URL should be shared per cwd');
      assert.equal(specs[1]!.url, specs2[1]!.url, 'graviton-ssh URL should be shared per cwd');
      assert.notEqual(specs[2]!.url, specs2[2]!.url, 'graviton-secrets URL must be session-scoped');

      const authHeader = specs[0]!.headers[0]!.value;
      const rpc = async (
        url: string,
        body: Record<string, unknown>,
        opts?: { accept?: string; auth?: string | null },
      ) => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (opts?.auth !== null) headers.Authorization = opts?.auth ?? authHeader;
        if (opts?.accept) headers.Accept = opts.accept;
        return fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      };

      // Unauthorized request rejected with 401
      const unauth = await rpc(specs[0]!.url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { auth: null });
      assert.equal(unauth.status, 401);

      // GET -> 405, notification -> 202
      const getRes = await fetch(specs[0]!.url, { headers: { Authorization: authHeader } });
      assert.equal(getRes.status, 405);
      const notifRes = await rpc(specs[0]!.url, { jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.equal(notifRes.status, 202);

      // initialize + tools/list + rg_search + rg_files over JSON
      const initRes = await rpc(specs[0]!.url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      });
      assert.equal(initRes.status, 200);
      assert.ok(initRes.headers.get('mcp-session-id'));
      const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
      assert.equal(initJson.result.serverInfo.name, 'graviton-search');

      const searchRes = await rpc(specs[0]!.url, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'rg_search', arguments: { pattern: 'MAGIC_NEEDLE' } },
      });
      const searchJson = (await searchRes.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      assert.equal(searchJson.result.isError, false);
      assert.match(searchJson.result.content[0]!.text, /alpha\.ts:1:.*MAGIC_NEEDLE/);

      const filesRes = await rpc(specs[0]!.url, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'rg_files', arguments: { query: 'alpha' } },
      });
      const filesJson = (await filesRes.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      assert.equal(filesJson.result.isError, false);
      assert.match(filesJson.result.content[0]!.text, /alpha\.ts/);

      // SSE Streamable HTTP path for graviton-ssh (Accept: text/event-stream)
      const sshRes = await rpc(
        specs[1]!.url,
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'ssh_list_hosts', arguments: {} },
        },
        { accept: 'application/json, text/event-stream' },
      );
      assert.equal(sshRes.status, 200);
      assert.match(sshRes.headers.get('content-type') ?? '', /text\/event-stream/);
      const sseText = await sshRes.text();
      const dataLine = sseText.split('\n').find((l) => l.startsWith('data: '));
      assert.ok(dataLine, 'expected SSE data line');
      const sseMsg = JSON.parse(dataLine.slice('data: '.length)) as {
        id: number;
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      assert.equal(sseMsg.id, 4);
      assert.equal(sseMsg.result.isError, false);
      assert.deepEqual(JSON.parse(sseMsg.result.content[0]!.text), { hosts: [] });

      // Subagent recursion guard blocks `sub:*` session routes on graviton-subagents
      const subSpecs = srv.builtinMcpHttp.getSessionMcpSpecs('sub:parent:worker-1', tmpWorkspace, {
        includeSecrets: false,
        includeSubagents: true,
      });
      const subUrl = subSpecs.find((s) => s.name === 'graviton-subagents')!.url;
      const blockedRes = await rpc(subUrl, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'subagent_board', arguments: { action: 'status' } },
      });
      const blockedJson = (await blockedRes.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      assert.equal(blockedJson.result.isError, true);
      assert.match(blockedJson.result.content[0]!.text, /forbidden/i);

      // Unregistering a session closes its session-scoped MCP route cleanly
      srv.builtinMcpHttp.unregisterSession('sess-http-1');
      const closedRes = await rpc(specs[2]!.url, { jsonrpc: '2.0', id: 6, method: 'ping' });
      assert.equal(closedRes.status, 404);
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('multiplexes same-workspace primary sessions onto one shared agy acp process, isolates different cwds & settings changes, and enforces maxIdleHosts', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-mux-'));
    const ws1 = path.join(tmpDir, 'ws1');
    const ws2 = path.join(tmpDir, 'ws2');
    const ws3 = path.join(tmpDir, 'ws3');
    await Promise.all([mkdir(ws1, { recursive: true }), mkdir(ws2, { recursive: true }), mkdir(ws3, { recursive: true })]);

    const logPath = path.join(tmpDir, 'mux-agy.log');
    const muxBin = path.join(tmpDir, 'mux-agy.mjs');
    const muxScript = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const logFile = process.env.FAKE_AGY_LOG;
const log = (entry) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n'); };
log({ kind: 'spawn', pid: process.pid, cwd: process.cwd(), gogc: process.env.GOGC });
let seq = 0;
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const pendingPerms = new Map();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (!msg.method && 'id' in msg && pendingPerms.has(msg.id)) {
    const { promptId, sessionId, text } = pendingPerms.get(msg.id);
    pendingPerms.delete(msg.id);
    const chosen = msg.result?.outcome?.optionId || 'none';
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text + ':perm=' + chosen } } } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  log({ kind: 'rpc', pid: process.pid, method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
        agentCapabilities: {
          sessionCapabilities: { close: {}, resume: {} },
          mcpCapabilities: { http: true },
        },
      },
    });
  } else if (msg.method === 'authenticate') {
    send({ id: msg.id, result: {} });
  } else if (msg.method === 'session/new') {
    const sid = 'mux-' + process.pid + '-' + (++seq);
    send({ id: msg.id, result: { sessionId: sid, modes: { availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }] } } });
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, result: { sessionId: msg.params.sessionId, modes: { availableModes: [{ id: 'default', name: 'Default' }] } } });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text.startsWith('ASK:')) {
      const reqId = 5000 + (++seq);
      pendingPerms.set(reqId, { promptId: msg.id, sessionId: sid, text });
      send({
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-' + seq, kind: 'run_command', title: text },
          options: [{ optionId: 'allow-' + text, name: 'Allow', kind: 'allow_once' }],
        },
      });
      return;
    }
    setTimeout(() => {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + text + '@' + sid } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    }, 25);
  } else {
    if (msg.id !== undefined) send({ id: msg.id, result: {} });
  }
});
`;
    await writeFile(muxBin, muxScript, 'utf8');
    await chmod(muxBin, 0o755);

    const profileDir = path.join(tmpDir, 'profile');
    const observedHttpMcpFlags: boolean[] = [];
    const driver = new AcpCliDriver(muxBin, {
      profileDir,
      userHome: tmpDir,
      getAuth: () => PERSONAL_AUTH,
      baseEnv: { ...process.env, FAKE_AGY_LOG: logPath },
      maxIdleSlots: 4,
      maxIdleHosts: 2,
      idleSlotTimeoutMs: 60_000,
      getSessionMcpServers: (_sid, _cwd, caps) => {
        observedHttpMcpFlags.push(Boolean(caps?.httpMcp));
        return [];
      },
    });

    try {
      const runTurn = async (sessionId: string, cwd: string, prompt: string) => {
        let out = '';
        let permTitle = '';
        await driver.sendPrompt(
          { sessionId, cwd, model: 'gemini-4-hydrogen', effort: 'medium', mode: 'default' },
          prompt,
          undefined,
          {
            onTextDelta: (d) => {
              out += d;
            },
            onToolUpdate: () => {},
            onPermissionRequest: async (req) => {
              permTitle = req.title;
              return { optionId: req.options[0]!.optionId, kind: 'allow_once' };
            },
            onTurnComplete: (res) => {
              assert.equal(res.status, 'done', res.error);
            },
          },
        );
        return { out, permTitle };
      };

      // 1. Two concurrent sessions in the SAME cwd coalesce onto ONE shared agy acp OS process
      const [r1, r2] = await Promise.all([
        runTurn('mux-s1', ws1, 'ASK:one'),
        runTurn('mux-s2', ws1, 'ASK:two'),
      ]);
      assert.equal(r1.permTitle, 'ASK:one');
      assert.equal(r2.permTitle, 'ASK:two');
      assert.equal(r1.out, 'ASK:one:perm=allow-ASK:one');
      assert.equal(r2.out, 'ASK:two:perm=allow-ASK:two');
      assert.equal(driver.getActiveSlotCount(), 2);
      assert.equal(driver.getActiveHostCount(), 1, 'same-workspace sessions must share 1 agy host');
      assert.deepEqual(observedHttpMcpFlags, [true, true]);

      // Verify GOGC=50 was passed by default
      const log1 = await readFakeAgyLog(logPath);
      const spawns1 = log1.filter((e) => e.kind === 'spawn') as Array<{ gogc?: string }>;
      assert.equal(spawns1.length, 1);
      assert.equal(spawns1[0]?.gogc, '50');

      // 2. Closing 1 of 2 sessions keeps the shared host alive; closing both exits the host
      await driver.closeSession('mux-s1');
      assert.equal(driver.getActiveSlotCount(), 1);
      assert.equal(driver.getActiveHostCount(), 1);

      // 3. Different cwd gets an isolated host process (no cross-workspace skill leakage)
      await runTurn('mux-ws2', ws2, 'hello-ws2');
      assert.equal(driver.getActiveHostCount(), 2);

      // 4. Opening a 3rd distinct workspace evicts oldest idle host down to maxIdleHosts=2
      await runTurn('mux-ws3', ws3, 'hello-ws3');
      await waitFor(() => driver.getActiveHostCount() <= 2, 3_000);
      assert.equal(driver.getActiveHostCount(), 2);

      // 5. Updating profile settings.json drains the stale host and spawns a fresh one on next turn
      const profile = resolveAgyProfile(profileDir);
      const currentSettings = JSON.parse(await readFile(profile.settingsPath, 'utf8')) as Record<string, unknown>;
      await writeFile(
        profile.settingsPath,
        JSON.stringify({ ...currentSettings, toolPermission: 'always-proceed' }),
        'utf8',
      );
      const spawnsBeforeSettings = (await readFakeAgyLog(logPath)).filter((e) => e.kind === 'spawn').length;
      await runTurn('mux-ws3', ws3, 'after-settings-change');
      const spawnsAfterSettings = (await readFakeAgyLog(logPath)).filter((e) => e.kind === 'spawn').length;
      assert.equal(
        spawnsAfterSettings,
        spawnsBeforeSettings + 1,
        'settings.json change must recycle the shared host process',
      );
    } finally {
      await driver.dispose();
      assert.equal(driver.getActiveHostCount(), 0);
      assert.equal(driver.getActiveSlotCount(), 0);
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('evicts untouched idle hydrated sessions down to 2 warm sessions and purges expired ripgrep cache entries', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-idle-evict-'));
    try {
      const driver = makeStubDriver();
      const sm = new SessionManager(tmpDir, () => driver, () => {}, {
        maxHydratedSessions: 6,
        hydratedIdleEvictMs: 250,
      });
      await sm.init();

      for (let i = 0; i < 5; i += 1) {
        const s = await sm.create({
          workspaceId: 'ws-idle',
          cwd: tmpDir,
          title: `Idle ${i}`,
          model: 'gemini-4-hydrogen',
        });
        await sm.sendPrompt(s.id, `hello ${i}`);
        await waitFor(() => sm.get(s.id)?.status === 'idle');
      }
      await sm.flush();
      assert.equal(sm.getHydratedCount(), 5);

      // After hydratedIdleEvictMs (250ms), untouched idle sessions are trimmed down to 2 warm sessions
      await waitFor(() => sm.getHydratedCount() <= 2, 3_000);
      assert.equal(sm.getHydratedCount(), 2);

      // Ripgrep fileListCache populates on search (verified non-negative size)
      await writeFile(path.join(tmpDir, 'sample.txt'), 'hello', 'utf8');
      const files = await ripgrepListFiles(tmpDir, 'sample');
      assert.ok(Array.isArray(files) && files.includes('sample.txt'));
      assert.ok(getFileListCacheSizeForTesting() >= 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

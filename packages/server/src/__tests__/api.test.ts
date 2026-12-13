import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { WebSocket } from 'ws';
import type {
  MessageSearchHit,
  RuntimeStatus,
  ServerEvent,
  Session,
  ToolCallDetails,
  WorkspaceProject,
} from '@graviton/shared';
import { startServer } from '../index.js';
import { SessionManager, toCompactToolCall } from '../services/session-manager.js';
import type { CliDriver } from '../drivers/types.js';

/** Minimal fake `agy` that answers --version and completes ACP turns deterministically. */
async function createFakeAgy(dir: string): Promise<string> {
  const binPath = path.join(dir, 'fake-agy.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.5.14-test'); process.exit(0); }
if (args[0] !== 'acp') process.exit(args[0] === 'models' || args[0] === 'agents' ? 1 : 0);
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const update = (u) => send({ method: 'session/update', params: { sessionId: 'fake-sess', update: u } });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'fake-sess' } });
  else if (msg.method === 'session/prompt') {
    for (const n of [1, 2, 3]) {
      update({ sessionUpdate: 'tool_call', toolCallId: 'tc-' + n, kind: 'read_file', title: 'Read hello.ts', status: 'completed' });
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Inspected hello.ts in the workspace.' } });
    send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 15 } } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

async function waitForIdle(base: string, id: string): Promise<Session> {
  let s: Session | undefined;
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 120));
    s = (await (await fetch(`${base}/api/sessions/${id}`)).json()) as Session;
    if (s.status !== 'running') break;
  }
  return s as Session;
}

describe('Graviton HTTP API', () => {
  it('supports runtime probe, workspaces, file read, sessions, prompt turns, and fork', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-data-'));
    await writeFile(path.join(tmpWorkspace, 'hello.ts'), 'export const greeting = "hi";\n', 'utf8');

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
    try {
      // 1. Runtime & Runtime Env
      const rtRes = await fetch(`${base}/api/runtime`);
      assert.equal(rtRes.status, 200);
      const rt = (await rtRes.json()) as RuntimeStatus;
      assert.equal(rt.agyInstalled, true);
      assert.equal(rt.minAgyVersion, '1.5.1');
      assert.equal(rt.recommendedAgyVersion, '1.5.25');
      assert.equal(rt.settingsPath, path.join(tmpData, 'agy-profile', 'antigravity-acp', 'settings.json'));
      assert.ok(rt.availableModels.length >= 5);

      const envGet1 = await fetch(`${base}/api/runtime/env`);
      assert.equal(envGet1.status, 200);
      assert.deepEqual(await envGet1.json(), {
        hasGeminiApiKey: false,
        authMethod: 'oauth-personal',
        gcpProject: '',
        gcpLocation: '',
      });

      const envPost = await fetch(`${base}/api/runtime/env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geminiApiKey: 'test-secret-key' }),
      });
      assert.equal(envPost.status, 200);
      const envPostBody = (await envPost.json()) as Record<string, unknown>;
      assert.equal(envPostBody.hasGeminiApiKey, true);
      assert.equal(envPostBody.authMethod, 'gemini-api-key');
      assert.ok(envPostBody.runtime && typeof envPostBody.runtime === 'object');
      assert.equal('geminiApiKey' in envPostBody, false);

      const envGet2 = await fetch(`${base}/api/runtime/env`);
      assert.equal(envGet2.status, 200);
      const envGet2Body = (await envGet2.json()) as Record<string, unknown>;
      assert.deepEqual(envGet2Body, {
        hasGeminiApiKey: true,
        authMethod: 'gemini-api-key',
        gcpProject: '',
        gcpLocation: '',
      });
      assert.equal('geminiApiKey' in envGet2Body, false);

      // Clear runtime env key
      const envClear = await fetch(`${base}/api/runtime/env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geminiApiKey: '' }),
      });
      assert.equal(envClear.status, 200);
      const envClearBody = (await envClear.json()) as Record<string, unknown>;
      assert.equal(envClearBody.hasGeminiApiKey, false);
      assert.equal(envClearBody.authMethod, 'oauth-personal');

      // Re-enable API-key mode so API-key mode is active below
      const envReset = await fetch(`${base}/api/runtime/env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geminiApiKey: 'test-secret-key' }),
      });
      assert.equal(envReset.status, 200);

      // 2. Workspaces, file read & write (including traversal protection)
      const wsRes = await fetch(`${base}/api/workspaces`);
      const workspaces = (await wsRes.json()) as WorkspaceProject[];
      assert.equal(workspaces.length, 1);

      // 2a. Workspace directory browser & mkdir
      await mkdir(path.join(tmpWorkspace, 'alpha-app'));
      await mkdir(path.join(tmpWorkspace, '.secret-dir'));
      const browseDefaultRes = await fetch(`${base}/api/workspaces/browse`);
      assert.equal(browseDefaultRes.status, 200);
      const browseDefault = (await browseDefaultRes.json()) as {
        path: string;
        entries: Array<{ name: string; hidden: boolean; isWorkspace: boolean }>;
        alreadyAdded: boolean;
        roots: Array<{ label: string; path: string }>;
      };
      assert.equal(browseDefault.path, tmpWorkspace);
      assert.equal(browseDefault.alreadyAdded, true);
      assert.ok(browseDefault.entries.some((e) => e.name === 'alpha-app'));
      assert.ok(!browseDefault.entries.some((e) => e.name === '.secret-dir'));

      const browseHiddenRes = await fetch(
        `${base}/api/workspaces/browse?path=${encodeURIComponent(tmpWorkspace)}&showHidden=1`,
      );
      assert.equal(browseHiddenRes.status, 200);
      const browseHidden = (await browseHiddenRes.json()) as {
        entries: Array<{ name: string; hidden: boolean }>;
      };
      assert.ok(browseHidden.entries.some((e) => e.name === '.secret-dir' && e.hidden));

      const mkdirRes = await fetch(`${base}/api/workspaces/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentPath: tmpWorkspace, name: 'beta-service' }),
      });
      assert.equal(mkdirRes.status, 201);
      const mkdirBody = (await mkdirRes.json()) as { path: string; name: string };
      assert.equal(mkdirBody.name, 'beta-service');
      assert.equal(mkdirBody.path, path.join(tmpWorkspace, 'beta-service'));

      const badMkdirRes = await fetch(`${base}/api/workspaces/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentPath: tmpWorkspace, name: '../escape' }),
      });
      assert.equal(badMkdirRes.status, 400);

      const fileRes = await fetch(
        `${base}/api/files/read?cwd=${encodeURIComponent(tmpWorkspace)}&path=hello.ts`,
      );
      assert.equal(fileRes.status, 200);
      const fileData = (await fileRes.json()) as { content: string };
      assert.match(fileData.content, /greeting/);

      const writeRes = await fetch(`${base}/api/files/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cwd: tmpWorkspace,
          path: 'nested/notes.txt',
          content: 'daily driver note\n',
        }),
      });
      assert.equal(writeRes.status, 200);
      const writeData = (await writeRes.json()) as { path: string; size: number };
      assert.equal(writeData.path, 'nested/notes.txt');
      assert.ok(writeData.size > 0);

      const writeTraversal = await fetch(`${base}/api/files/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cwd: tmpWorkspace,
          path: '../../escape.txt',
          content: 'nope',
        }),
      });
      assert.equal(writeTraversal.status, 500);

      const traversalRes = await fetch(
        `${base}/api/files/read?cwd=${encodeURIComponent(tmpWorkspace)}&path=../../etc/passwd`,
      );
      assert.equal(traversalRes.status, 500);

      // 2b. Notes get & save
      const noteGet1 = await fetch(
        `${base}/api/notes?workspaceId=${encodeURIComponent(workspaces[0].id)}`,
      );
      assert.equal(noteGet1.status, 200);
      const note1 = (await noteGet1.json()) as { workspaceId: string; content: string; updatedAt: number | null };
      assert.equal(note1.content, '');
      assert.equal(note1.updatedAt, null);

      const notePut = await fetch(`${base}/api/notes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: workspaces[0].id,
          content: '# Scratchpad\n- Check endpoints\n',
        }),
      });
      assert.equal(notePut.status, 200);
      const savedNote = (await notePut.json()) as { workspaceId: string; content: string; updatedAt: number };
      assert.match(savedNote.content, /Scratchpad/);
      assert.equal(typeof savedNote.updatedAt, 'number');

      const noteGet2 = await fetch(
        `${base}/api/notes?workspaceId=${encodeURIComponent(workspaces[0].id)}`,
      );
      assert.equal(noteGet2.status, 200);
      const note2 = (await noteGet2.json()) as { content: string; updatedAt: number | null };
      assert.match(note2.content, /Check endpoints/);
      assert.ok(note2.updatedAt !== null);

      // 3. Session creation & prompt turn
      const createRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId: workspaces[0].id,
          model: 'gemini-4-hydrogen-medium',
          mode: 'auto',
          skipPermissions: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const session = (await createRes.json()) as Session;

      const promptRes = await fetch(`${base}/api/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Inspect this workspace',
          images: [
            {
              id: 'img-1',
              name: 'screenshot.png',
              mimeType: 'image/png',
              dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            },
          ],
          quotes: [
            {
              id: 'note-1',
              source: 'Workspace Notes',
              kind: 'note',
              mimeType: 'text/markdown',
              text: '# Project Notes\n\n- Keep attachments out of bubble text',
            },
          ],
        }),
      });
      assert.equal(promptRes.status, 200);
      const sentSession = (await promptRes.json()) as Session;
      assert.equal(sentSession.turns[0].content, 'Inspect this workspace');
      assert.equal(sentSession.turns[0].images?.length, 1);
      assert.equal(sentSession.turns[0].images?.[0].name, 'screenshot.png');
      assert.equal(sentSession.turns[0].quotes?.length, 1);
      assert.equal(sentSession.turns[0].quotes?.[0].source, 'Workspace Notes');
      assert.equal(sentSession.turns[0].quotes?.[0].kind, 'note');

      // 3b. Enqueue & delete queued prompt while session is running
      const queueRes = await fetch(`${base}/api/sessions/${session.id}/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Queued follow-up task' }),
      });
      assert.equal(queueRes.status, 200);
      const queuedSession = (await queueRes.json()) as Session;
      assert.equal(queuedSession.queuedPrompts?.length, 1);
      const queueId = queuedSession.queuedPrompts![0].id;

      const queueDelRes = await fetch(`${base}/api/sessions/${session.id}/queue/${queueId}`, {
        method: 'DELETE',
      });
      assert.equal(queueDelRes.status, 200);
      const unqueuedSession = (await queueDelRes.json()) as Session;
      assert.equal(unqueuedSession.queuedPrompts?.length ?? 0, 0);

      // Wait briefly for the fake agy turn to complete
      let finalSession = session;
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 120));
        const poll = await fetch(`${base}/api/sessions/${session.id}`);
        finalSession = (await poll.json()) as Session;
        if (finalSession.status === 'idle') break;
      }
      assert.equal(finalSession.status, 'idle');
      assert.equal(finalSession.turns.length, 2);
      assert.match(finalSession.turns[1].content, /hello\.ts/);

      // 3c. Message search & Markdown export
      const searchRes = await fetch(`${base}/api/sessions/search?q=${encodeURIComponent('Inspect this workspace')}`);
      assert.equal(searchRes.status, 200);
      const hits = (await searchRes.json()) as MessageSearchHit[];
      assert.ok(hits.some((h) => h.sessionId === session.id && h.role === 'user'));

      const exportRes = await fetch(`${base}/api/sessions/${session.id}/export`);
      assert.equal(exportRes.status, 200);
      const exported = (await exportRes.json()) as { filename: string; markdown: string };
      assert.ok(exported.filename.endsWith('.md'));
      assert.match(exported.markdown, /# Inspect this workspace/);
      assert.match(exported.markdown, /## Token Totals/);

      // 3d. Rename session (normalizes whitespace and ignores empty titles)
      const renameRes = await fetch(`${base}/api/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '  Custom   session\tname  ' }),
      });
      assert.equal(renameRes.status, 200);
      assert.equal(((await renameRes.json()) as Session).title, 'Custom session name');

      const blankRenameRes = await fetch(`${base}/api/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '   ' }),
      });
      assert.equal(blankRenameRes.status, 200);
      assert.equal(((await blankRenameRes.json()) as Session).title, 'Custom session name');

      // 4. Fork session
      const forkRes = await fetch(`${base}/api/sessions/${session.id}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(forkRes.status, 201);
      const forked = (await forkRes.json()) as Session;
      assert.equal(forked.parentSessionId, session.id);
      assert.equal(forked.turns.length, 2);

      // 6. Stats & Rewind
      const statsRes = await fetch(`${base}/api/stats?workspaceId=${encodeURIComponent(workspaces[0].id)}`);
      assert.equal(statsRes.status, 200);
      const stats = (await statsRes.json()) as {
        totalSessions: number;
        totalTokens: number;
        totalToolCalls: number;
        byModel: Array<{ model: string; tokens: number }>;
        byDay: Array<{ date: string; turns: number; tokens: number }>;
      };
      assert.ok(stats.totalSessions >= 2);
      assert.ok(stats.totalTokens > 0);
      assert.ok(stats.totalToolCalls >= 3);
      assert.equal(stats.byDay.length, 14);
      assert.ok(stats.byModel.length >= 1);

      const firstUserTurnId = finalSession.turns[0].id;
      const rewindRes = await fetch(`${base}/api/sessions/${session.id}/rewind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upToTurnId: firstUserTurnId }),
      });
      assert.equal(rewindRes.status, 200);
      const rewound = (await rewindRes.json()) as Session;
      assert.equal(rewound.turns.length, 1);
      assert.equal(rewound.numTurns, 1);

      // 8. Extensions: Skills & MCP
      const skillsRes = await fetch(`${base}/api/extensions/skills?cwd=${encodeURIComponent(tmpWorkspace)}`);
      assert.equal(skillsRes.status, 200);
      const skills = (await skillsRes.json()) as Array<{ name: string; source: string }>;
      assert.ok(skills.some((s) => s.name === 'plan' && s.source === 'builtin'));

      const mcpRes = await fetch(`${base}/api/extensions/mcp`);
      assert.equal(mcpRes.status, 200);
      const mcpServers = (await mcpRes.json()) as unknown[];
      assert.ok(Array.isArray(mcpServers));
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('starts without agy installed and ends prompts with a clear error', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-data-'));
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      agyBin: path.join(tmpData, 'does-not-exist-agy'),
      userHome: tmpData,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      const rt = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      assert.equal(rt.agyInstalled, false);
      assert.match(rt.authHint ?? '', /install agy/i);

      const workspaces = (await (await fetch(`${base}/api/workspaces`)).json()) as WorkspaceProject[];
      const session = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspaceId: workspaces[0].id }),
        })
      ).json()) as Session;

      const promptRes = await fetch(`${base}/api/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello?' }),
      });
      assert.equal(promptRes.status, 200);

      const finalSession = await waitForIdle(base, session.id);
      assert.equal(finalSession.status, 'error');
      const last = finalSession.turns[finalSession.turns.length - 1];
      assert.equal(last.status, 'error');
      assert.ok(last.error && last.error.length > 0);
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });
});

function rawHttpGet(
  targetUrl: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(targetUrl, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    req.on('error', reject);
  });
}

async function createRichPerfFakeAgy(dir: string): Promise<string> {
  const binPath = path.join(dir, 'rich-fake-agy.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.5.14-test'); process.exit(0); }
if (args[0] !== 'acp') process.exit(args[0] === 'models' || args[0] === 'agents' ? 1 : 0);
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const update = (u) => send({ method: 'session/update', params: { sessionId: 'perf-sess', update: u } });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({
      id: msg.id,
      result: {
        sessionId: 'perf-sess',
        configOptions: [
          { id: 'model', name: 'Model', category: 'model', currentValue: 'gemini-4-hydrogen', options: [{ value: 'gemini-4-hydrogen' }, { value: 'gemini-4-neon' }] },
          { id: 'thought_level', name: 'Thinking', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low' }, { value: 'high' }] },
        ],
      },
    });
  } else if (msg.method === 'session/set_config_option') {
    // Deliberately slow ACP RPC to verify PATCH does not block on it
    setTimeout(() => send({ id: msg.id, result: {} }), 350);
  } else if (msg.method === 'session/prompt') {
    const promptText = String(msg.params?.prompt?.[0]?.text ?? '');
    const finish = () => {
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-big',
        kind: 'edit',
        name: 'replace_file_content',
        title: 'Edit app.ts',
        status: 'completed',
        rawInput: {
          CommandLine: 'npm test',
          TargetFile: 'src/app.ts',
          CodeContent: 'x'.repeat(5000),
          extra1: 'a'.repeat(1800),
          extra2: 'b'.repeat(1800),
          extra3: 'c'.repeat(1800),
          extra4: 'd'.repeat(1800),
          extra5: 'e'.repeat(1800),
        },
        content: [
          { type: 'text', text: 'TOOL_START:' + 'o'.repeat(20_000) },
          { type: 'diff', path: 'src/app.ts', oldText: 'old1\\nold2', newText: 'new1\\nnew2\\nnew3\\n' + 'z'.repeat(30_000) },
        ],
      });
      update({
        sessionUpdate: 'plan',
        entries: [
          { id: 'p1', content: 'Edit file', status: 'completed' },
          { id: 'p2', content: 'Verify', status: 'in_progress' },
        ],
      });
      for (let i = 0; i < 10; i++) {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'T' + i + ' ' } });
      }
      for (let i = 0; i < 10; i++) {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'M' + i + ' ' } });
      }
      send({
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 20, outputTokens: 10, thinkingTokens: 5, cacheReadTokens: 0, totalTokens: 35 },
        },
      });
    };
    if (promptText.includes('slow-wait')) {
      setTimeout(finish, 250);
    } else {
      finish();
    }
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

describe('Server performance optimizations', () => {
  it('projects compact tool calls accurately without mutating source objects', () => {
    const full = {
      id: 't1',
      name: 'edit_file',
      kind: 'edit' as const,
      status: 'done' as const,
      title: 'Edit foo.ts',
      filePath: 'src/foo.ts',
      parameters: {
        CommandLine: 'npm test',
        Path: 'src/foo.ts',
        pattern: 'x'.repeat(300),
        CodeContent: 'const x = 1; // giant payload',
      },
      output: 'ok output',
      diff: '--- a/src/foo.ts\n+++ b/src/foo.ts\n@@ -1 +1 @@\n-old1\n+new1\n+new2',
      startedAt: 1,
      finishedAt: 2,
      durationSeconds: 0.001,
    };
    const compact = toCompactToolCall(full);
    assert.equal('output' in compact, false);
    assert.equal('diff' in compact, false);
    assert.equal(compact.hasOutput, true);
    assert.equal(compact.hasDiff, true);
    assert.equal(compact.hasParameters, true);
    assert.deepEqual(compact.diffStats, { add: 2, del: 1 });
    assert.deepEqual(compact.parameters, { CommandLine: 'npm test', Path: 'src/foo.ts' });
    // Source remains intact
    assert.equal(full.output, 'ok output');
    assert.ok(full.diff.includes('+new2'));
    assert.equal(full.parameters.CodeContent, 'const x = 1; // giant payload');
  });

  it('supports ?compact=1, lazy tool details, gzip HTTP, delta WS events, non-blocking PATCH, and per-session persistence', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-perf-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-perf-data-'));
    const tmpStatic = path.join(tmpData, 'static');
    await mkdir(tmpStatic, { recursive: true });
    await writeFile(path.join(tmpStatic, 'app.js'), `console.log("${'a'.repeat(4000)}");\n`, 'utf8');
    await writeFile(path.join(tmpStatic, 'small.js'), 'console.log("hi");\n', 'utf8');

    const fakeAgy = await createRichPerfFakeAgy(tmpData);
    let srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      staticDir: tmpStatic,
      agyBin: fakeAgy,
      userHome: tmpData,
    });

    const base = `http://127.0.0.1:${srv.port}`;
    const wsEvents: ServerEvent[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    ws.on('message', (data) => {
      wsEvents.push(JSON.parse(data.toString('utf8')) as ServerEvent);
    });

    try {
      const workspaces = (await (await fetch(`${base}/api/workspaces`)).json()) as WorkspaceProject[];
      const createRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: workspaces[0].id, model: 'gemini-4-hydrogen' }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as Session;

      // 1. Trigger a turn with large tool output/diff/params + 20 rapid text/thinking chunks
      const promptRes = await fetch(`${base}/api/sessions/${created.id}/prompt?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Run big tool check' }),
      });
      assert.equal(promptRes.status, 200);
      const afterPrompt = (await promptRes.json()) as Session;
      assert.equal(afterPrompt.turns.length, 2);

      const doneSession = await waitForIdle(base, created.id);
      assert.equal(doneSession.status, 'idle');
      const assistantTurn = doneSession.turns[1];
      assert.equal(assistantTurn.toolCalls.length, 1);

      // Verify acp-driver bounds on stored full tool call
      const fullTool = assistantTurn.toolCalls[0];
      assert.ok((fullTool.output?.length ?? 0) <= 16_000);
      assert.ok((fullTool.diff?.length ?? 0) <= 24_000);
      assert.ok(Buffer.byteLength(JSON.stringify(fullTool.parameters), 'utf8') <= 8_192);
      assert.ok(String(fullTool.parameters?.CodeContent ?? '').length <= 2_000 || fullTool.parameters?.CodeContent === undefined);

      // 2. Verify ?compact=1 vs full GET /api/sessions/:id
      const compactRes = await fetch(`${base}/api/sessions/${created.id}?compact=1`);
      assert.equal(compactRes.status, 200);
      const compactSession = (await compactRes.json()) as Session;
      const compactTool = compactSession.turns[1].toolCalls[0];
      assert.equal('output' in compactTool, false);
      assert.equal('diff' in compactTool, false);
      assert.equal(compactTool.hasOutput, true);
      assert.equal(compactTool.hasDiff, true);
      assert.equal(compactTool.hasParameters, true);
      assert.ok(compactTool.diffStats && compactTool.diffStats.add >= 3 && compactTool.diffStats.del >= 2);
      assert.deepEqual(compactTool.parameters, { CommandLine: 'npm test', TargetFile: 'src/app.ts' });

      // Without ?compact=1, full tool details are returned
      const fullRes = await fetch(`${base}/api/sessions/${created.id}`);
      const fullSession = (await fullRes.json()) as Session;
      assert.ok((fullSession.turns[1].toolCalls[0].output?.length ?? 0) > 1000);
      assert.ok((fullSession.turns[1].toolCalls[0].diff?.length ?? 0) > 1000);

      // 3. Verify GET .../tools/:toolId and 404
      const toolDetailRes = await fetch(
        `${base}/api/sessions/${created.id}/turns/${assistantTurn.id}/tools/${fullTool.id}`,
      );
      assert.equal(toolDetailRes.status, 200);
      const toolDetail = (await toolDetailRes.json()) as ToolCallDetails;
      assert.equal(toolDetail.id, fullTool.id);
      assert.equal(toolDetail.output, fullTool.output);
      assert.equal(toolDetail.diff, fullTool.diff);
      assert.deepEqual(toolDetail.parameters, fullTool.parameters);

      const missingToolRes = await fetch(
        `${base}/api/sessions/${created.id}/turns/${assistantTurn.id}/tools/nope`,
      );
      assert.equal(missingToolRes.status, 404);

      // 4. Verify WS delta events & micro-batching & compact WS tool calls
      await new Promise((r) => setTimeout(r, 40));
      const turnAddedEvts = wsEvents.filter((e) => e.type === 'turn:added');
      const turnFinishedEvts = wsEvents.filter((e) => e.type === 'turn:finished');
      const turnPlanEvts = wsEvents.filter((e) => e.type === 'turn:plan');
      const toolUpdateEvts = wsEvents.filter((e) => e.type === 'tool:update');
      const deltaEvts = wsEvents.filter((e) => e.type === 'turn:delta');

      assert.equal(turnAddedEvts.length, 1);
      assert.equal(turnFinishedEvts.length, 1);
      assert.equal(turnPlanEvts.length, 1);
      assert.equal(toolUpdateEvts.length, 1);
      if (toolUpdateEvts[0].type === 'tool:update') {
        assert.equal('output' in toolUpdateEvts[0].toolCall, false);
        assert.equal('diff' in toolUpdateEvts[0].toolCall, false);
        assert.equal(toolUpdateEvts[0].toolCall.hasOutput, true);
        assert.equal(toolUpdateEvts[0].toolCall.hasDiff, true);
      }
      if (turnFinishedEvts[0].type === 'turn:finished') {
        const finTc = turnFinishedEvts[0].turn.toolCalls[0];
        assert.equal('output' in finTc, false);
        assert.equal('diff' in finTc, false);
        assert.equal(finTc.hasOutput, true);
      }
      // 20 rapid text+thinking chunks coalesced well below 20 frames
      assert.ok(deltaEvts.length >= 1 && deltaEvts.length < 10, `expected coalesced deltas, got ${deltaEvts.length}`);
      // Ensure NO session:updated was sent for turns/plan/completion (only initial create)
      const sessionUpdatedForCreated = wsEvents.filter(
        (e) => e.type === 'session:updated' && e.session.id === created.id,
      );
      assert.equal(sessionUpdatedForCreated.length, 1);

      // 5. Verify non-blocking PATCH speed (< 100ms even though fake agy sleeps 350ms on set_config_option)
      const patchStart = performance.now();
      const patchRes = await fetch(`${base}/api/sessions/${created.id}?compact=1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-neon', effort: 'high' }),
      });
      const patchElapsedMs = performance.now() - patchStart;
      assert.equal(patchRes.status, 200);
      assert.ok(patchElapsedMs < 150, `Expected non-blocking PATCH < 150ms, got ${patchElapsedMs.toFixed(1)}ms`);
      const patchedSession = (await patchRes.json()) as Session;
      assert.equal(patchedSession.model, 'gemini-4-neon');
      assert.equal(patchedSession.effort, 'high');
      assert.equal('output' in patchedSession.turns[1].toolCalls[0], false);

      // Wait for async set_config_option to finish before next step
      await new Promise((r) => setTimeout(r, 400));

      // 6. Verify ?compact=1 on queue, delete queue, steer
      const slowPromptRes = await fetch(`${base}/api/sessions/${created.id}/prompt?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'slow-wait task' }),
      });
      assert.equal(slowPromptRes.status, 200);
      const qRes = await fetch(`${base}/api/sessions/${created.id}/queue?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'queued item' }),
      });
      assert.equal(qRes.status, 200);
      const qSess = (await qRes.json()) as Session;
      assert.equal(qSess.queuedPrompts?.length, 1);
      assert.equal('output' in qSess.turns[1].toolCalls[0], false);

      const qId = qSess.queuedPrompts![0].id;
      const qDelRes = await fetch(`${base}/api/sessions/${created.id}/queue/${qId}?compact=1`, {
        method: 'DELETE',
      });
      assert.equal(qDelRes.status, 200);
      const qDelSess = (await qDelRes.json()) as Session;
      assert.equal(qDelSess.queuedPrompts?.length ?? 0, 0);
      assert.equal('output' in qDelSess.turns[1].toolCalls[0], false);

      const steerRes = await fetch(`${base}/api/sessions/${created.id}/steer?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'steered task' }),
      });
      assert.equal(steerRes.status, 200);
      const steerSess = (await steerRes.json()) as Session;
      assert.equal('output' in steerSess.turns[1].toolCalls[0], false);
      await waitForIdle(base, created.id);

      // 7. Verify HTTP gzip compression on JSON > 2048 bytes and static files > 2048 bytes
      const gzipJson = await rawHttpGet(`${base}/api/sessions/${created.id}`, {
        'Accept-Encoding': 'gzip',
      });
      assert.equal(gzipJson.status, 200);
      assert.equal(gzipJson.headers['content-encoding'], 'gzip');
      assert.match(String(gzipJson.headers['vary'] ?? ''), /Accept-Encoding/i);
      const parsedFromGz = JSON.parse(gunzipSync(gzipJson.body).toString('utf8')) as Session;
      assert.equal(parsedFromGz.id, created.id);

      const plainJson = await rawHttpGet(`${base}/api/sessions/${created.id}`, {
        'Accept-Encoding': 'identity',
      });
      assert.equal(plainJson.headers['content-encoding'], undefined);

      const gzipStatic = await rawHttpGet(`${base}/app.js`, { 'Accept-Encoding': 'gzip' });
      assert.equal(gzipStatic.status, 200);
      assert.equal(gzipStatic.headers['content-encoding'], 'gzip');
      assert.match(String(gzipStatic.headers['vary'] ?? ''), /Accept-Encoding/i);
      assert.match(gunzipSync(gzipStatic.body).toString('utf8'), /console\.log/);

      const smallStatic = await rawHttpGet(`${base}/small.js`, { 'Accept-Encoding': 'gzip' });
      assert.equal(smallStatic.status, 200);
      assert.equal(smallStatic.headers['content-encoding'], undefined);

      // 8. Verify per-session compact persistence + flush on close + reload + delete
      ws.close();
      await srv.close();

      const perSessionFile = path.join(tmpData, 'sessions', `${created.id}.json`);
      const indexFile = path.join(tmpData, 'sessions-index.json');
      const rawSessionFile = await readFile(perSessionFile, 'utf8');
      const rawIndexFile = await readFile(indexFile, 'utf8');
      // Compact JSON has no pretty-printing indentation
      assert.equal(rawSessionFile.includes('\n  '), false);
      assert.equal(rawIndexFile.includes('\n  '), false);
      assert.equal((JSON.parse(rawSessionFile) as Session).id, created.id);

      // Restart server and verify session reloads cleanly from sessions/
      srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        defaultCwd: tmpWorkspace,
        dataDir: tmpData,
        staticDir: tmpStatic,
        agyBin: fakeAgy,
        userHome: tmpData,
      });
      const base2 = `http://127.0.0.1:${srv.port}`;
      const reloadedRes = await fetch(`${base2}/api/sessions/${created.id}?compact=1`);
      assert.equal(reloadedRes.status, 200);
      const reloaded = (await reloadedRes.json()) as Session;
      assert.equal(reloaded.model, 'gemini-4-neon');
      assert.ok(reloaded.turns.length >= 2);

      // Delete removes individual session file and persists deletion across restarts
      const delRes = await fetch(`${base2}/api/sessions/${created.id}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      await assert.rejects(access(perSessionFile));
      await srv.close();

      srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        defaultCwd: tmpWorkspace,
        dataDir: tmpData,
        staticDir: tmpStatic,
        agyBin: fakeAgy,
        userHome: tmpData,
      });
      const afterDeleteGet = await fetch(`http://127.0.0.1:${srv.port}/api/sessions/${created.id}`);
      assert.equal(afterDeleteGet.status, 404);
    } finally {
      if (ws.readyState === WebSocket.OPEN) ws.close();
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('SessionManager non-blocking updateSessionConfig does not delay PATCH', async () => {
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sm-nonblock-'));
    try {
      let driverCalls = 0;
      const slowDriver: CliDriver = {
        async sendPrompt() {},
        async cancelTurn() {},
        async closeSession() {},
        async updateSessionConfig() {
          driverCalls += 1;
          await new Promise((r) => setTimeout(r, 300));
        },
        async dispose() {},
      };
      const events: ServerEvent[] = [];
      const sm = new SessionManager(tmpData, () => slowDriver, (e) => events.push(e));
      await sm.init();
      const s = await sm.create({ workspaceId: 'ws', cwd: tmpData });

      const t0 = performance.now();
      const updated = await sm.update(s.id, { model: 'gemini-4-neon', effort: 'xhigh' });
      const dt = performance.now() - t0;
      assert.ok(updated);
      assert.ok(dt < 50, `Expected update() < 50ms, got ${dt.toFixed(1)}ms`);
      assert.equal(driverCalls, 1);
      assert.ok(events.some((e) => e.type === 'session:patch' && e.patch.model === 'gemini-4-neon'));
      await sm.flush();
    } finally {
      await rm(tmpData, { recursive: true, force: true });
    }
  });

  it('returns 404 (not index.html) for missing static assets while keeping SPA fallback', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-static-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-static-data-'));
    const tmpStatic = await mkdtemp(path.join(os.tmpdir(), 'gc-static-dist-'));
    await mkdir(path.join(tmpStatic, 'assets'), { recursive: true });
    await writeFile(path.join(tmpStatic, 'index.html'), '<!doctype html><html><body>SPA</body></html>', 'utf8');
    await writeFile(path.join(tmpStatic, 'assets', 'SettingsModal-new123.js'), 'export const x = 1;\n', 'utf8');

    const fakeAgy = await createFakeAgy(tmpData);
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      staticDir: tmpStatic,
      agyBin: fakeAgy,
      userHome: tmpData,
    });

    const base = `http://127.0.0.1:${srv.port}`;
    try {
      // Missing hashed JS chunk must return 404 (never 200 text/html SPA fallback)
      const staleChunk = await fetch(`${base}/assets/SettingsModal-old999.js`);
      assert.equal(staleChunk.status, 404);
      assert.equal(staleChunk.headers.get('cache-control'), 'no-store');

      // Missing top-level asset with file extension must also return 404
      const missingIcon = await fetch(`${base}/missing-icon.png`);
      assert.equal(missingIcon.status, 404);

      // Hidden dotfiles in staticDir must return 404 (not served or SPA-fallback)
      await writeFile(path.join(tmpStatic, '.secret-meta.json'), '{"hidden":true}', 'utf8');
      const hiddenDotfile = await fetch(`${base}/.secret-meta.json`);
      assert.equal(hiddenDotfile.status, 404);

      // Existing hashed JS chunk serves JS with immutable cache header
      const liveChunk = await fetch(`${base}/assets/SettingsModal-new123.js`);
      assert.equal(liveChunk.status, 200);
      assert.match(liveChunk.headers.get('content-type') ?? '', /javascript/);
      assert.match(liveChunk.headers.get('cache-control') ?? '', /immutable/);

      // Root & SPA client route return index.html with strict no-store cache headers
      const rootRes = await fetch(`${base}/`);
      assert.equal(rootRes.status, 200);
      assert.match(rootRes.headers.get('content-type') ?? '', /text\/html/);
      assert.equal(rootRes.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');

      const spaRes = await fetch(`${base}/sessions/abc-123`);
      assert.equal(spaRes.status, 200);
      assert.match(await spaRes.text(), /SPA/);
      assert.equal(spaRes.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
      await rm(tmpStatic, { recursive: true, force: true });
    }
  });

  it('responds to WebSocket ping probes with pong echoing timestamp', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-ws-ping-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-ws-ping-data-'));
    const tmpStatic = await mkdtemp(path.join(os.tmpdir(), 'gc-ws-ping-dist-'));
    const fakeAgy = await createFakeAgy(tmpData);
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      staticDir: tmpStatic,
      agyBin: fakeAgy,
      userHome: tmpData,
    });

    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      const ts = Date.now();
      const pongPromise = new Promise<ServerEvent>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timed out waiting for pong')), 3_000);
        ws.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString('utf8')) as ServerEvent;
          if (parsed.type === 'pong') {
            clearTimeout(timeout);
            resolve(parsed);
          }
        });
      });

      ws.send(JSON.stringify({ type: 'ping', ts }));
      const pong = await pongPromise;
      assert.equal(pong.type, 'pong');
      if (pong.type === 'pong') {
        assert.equal(pong.ts, ts);
      }
    } finally {
      if (ws.readyState === WebSocket.OPEN) ws.close();
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
      await rm(tmpStatic, { recursive: true, force: true });
    }
  });

  it('accepts multi-MB image prompts up to 25 MiB and cleanly rejects >25 MiB with 413 + Connection: close', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-large-img-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-large-img-data-'));
    const tmpStatic = await mkdtemp(path.join(os.tmpdir(), 'gc-large-img-dist-'));
    const fakeAgy = await createFakeAgy(tmpData);
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      staticDir: tmpStatic,
      agyBin: fakeAgy,
      userHome: tmpData,
    });

    const base = `http://127.0.0.1:${srv.port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      const createRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: tmpWorkspace }),
      });
      assert.equal(createRes.status, 201);
      const session = (await createRes.json()) as Session;

      // 1. Oversized prompt (> 25 MiB declared Content-Length) returns 413 cleanly with Connection: close
      const httpMod = await import('node:http');
      const rejectRes = await new Promise<{ status: number; connection: string; body: string }>(
        (resolve, reject) => {
          const req = httpMod.request(
            {
              host: '127.0.0.1',
              port: srv.port,
              path: `/api/sessions/${session.id}/prompt`,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': String(26 * 1024 * 1024),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  connection: String(res.headers.connection ?? ''),
                  body: Buffer.concat(chunks).toString('utf8'),
                });
              });
            },
          );
          req.on('error', reject);
          req.write('{"prompt":"oversized"}');
        },
      );
      assert.equal(rejectRes.status, 413);
      assert.equal(rejectRes.connection.toLowerCase(), 'close');
      const rejectJson = JSON.parse(rejectRes.body) as { error?: string };
      assert.match(rejectJson.error ?? '', /Request body too large \(max 25 MB\)/);

      // Session must still be clean/empty after rejected 413
      const after413Res = await fetch(`${base}/api/sessions/${session.id}`);
      const after413 = (await after413Res.json()) as Session;
      assert.equal(after413.numTurns, 0);

      // 2. An 11 MiB image prompt (> old 10 MiB default cap, < 25 MiB prompt cap) succeeds
      //    and keeps the WebSocket open.
      const largeBase64 = 'A'.repeat(11 * 1024 * 1024);
      const promptRes = await fetch(`${base}/api/sessions/${session.id}/prompt?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Inspect large screenshot',
          images: [
            {
              id: 'img-large',
              name: '4k.jpg',
              mimeType: 'image/jpeg',
              dataBase64: largeBase64,
            },
          ],
        }),
      });
      assert.equal(promptRes.status, 200);
      const sent = (await promptRes.json()) as Session;
      assert.equal(sent.numTurns, 1);
      assert.equal(sent.turns[0]?.images?.[0]?.name, '4k.jpg');
      assert.equal(ws.readyState, WebSocket.OPEN);
    } finally {
      if (ws.readyState === WebSocket.OPEN) ws.close();
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
      await rm(tmpStatic, { recursive: true, force: true });
    }
  });
});

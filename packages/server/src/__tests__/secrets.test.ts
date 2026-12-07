import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { PendingSecretRequest, ServerEvent } from '@graviton/shared';
import { startServer } from '../index.js';
import {
  SecretService,
  formatCommandPreview,
  redactSecrets,
} from '../services/secret-service.js';

describe('Secret Ask Service (unit)', () => {
  it('redacts single, multiple, overlapping, and truncated secret values cleanly', () => {
    const secrets = {
      SHORT: 'abc',
      LONG: 'xxabcxx',
      TOKEN: 'ghp_1234567890SECRET',
    };
    const out = redactSecrets(
      'Header: Bearer ghp_1234567890SECRET; nested xxabcxx and abc end',
      secrets,
    );
    assert.equal(out, 'Header: Bearer [secret:TOKEN]; nested [secret:LONG] and [secret:SHORT] end');
    assert.equal(out.includes('ghp_1234567890SECRET'), false);

    // Truncated leading tail
    const tail = redactSecrets('890SECRET after', secrets, { cutAtStart: true });
    assert.equal(tail, '[secret:TOKEN] after');
  });

  it('escapes invisible / control / bidi characters in command previews', () => {
    const preview = formatCommandPreview('git', ['push', 'hello\u202Eworld', "a'b"]);
    assert.match(preview, /^git push 'hello\\u\{202E\}world' 'a'\\''b'$/);
  });

  it('supports secret.run with redaction, 10-min chat leases, saved project secrets, and forget', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gc-secret-unit-'));
    const events: ServerEvent[] = [];
    const svc = new SecretService({
      dataDir: tmpDir,
      emit: (e) => events.push(e),
      resolveProjectId: async () => 'proj-1',
    });

    try {
      const waitForPending = async (sessionId: string): Promise<PendingSecretRequest[]> => {
        for (let i = 0; i < 40; i += 1) {
          const list = svc.listPending(sessionId);
          if (list.length > 0) return list;
          await new Promise((r) => setTimeout(r, 10));
        }
        return svc.listPending(sessionId);
      };

      // 1. secret.run waits for user card, injects env, redacts stdout/stderr, remembers lease
      const runPromise = svc.handleRun('sess-1', tmpDir, {
        program: process.execPath,
        args: ['-e', 'console.log("OUT=" + process.env.API_TOKEN); console.error("ERR=" + process.env.API_TOKEN);'],
        reason: 'Test secret injection and redaction',
        inputs: [{ env: 'API_TOKEN', label: 'API Token', placeholder: 'sk-...' }],
      });

      const pending = await waitForPending('sess-1');
      assert.equal(pending.length, 1);
      assert.equal(pending[0].kind, 'run');
      assert.deepEqual(pending[0].missingEnvs, ['API_TOKEN']);
      assert.equal(pending[0].canSaveProject, true);

      svc.answer(pending[0].id, {
        values: { API_TOKEN: 'sk-super-secret-value-999' },
        remember: ['API_TOKEN'],
        save: ['API_TOKEN'],
      });

      const res = await runPromise;
      assert.deepEqual(res.answer, { status: 'ran', outcome: 'exited', exitCode: 0 });
      assert.equal(String(res.stdout).trim(), 'OUT=[secret:API_TOKEN]');
      assert.equal(String(res.stderr).trim(), 'ERR=[secret:API_TOKEN]');
      assert.deepEqual(res.remembered, ['API_TOKEN']);
      assert.deepEqual(res.saved, ['API_TOKEN']);

      // 2. Second run in same session reuses 10-min lease WITHOUT prompting
      const res2 = await svc.handleRun('sess-1', tmpDir, {
        program: process.execPath,
        args: ['-e', 'console.log(process.env.API_TOKEN === "sk-super-secret-value-999")'],
        reason: 'Verify lease reuse',
        inputs: [{ env: 'API_TOKEN', label: 'API Token' }],
      });
      assert.equal(svc.listPending('sess-1').length, 0);
      assert.equal(String(res2.stdout).trim(), 'true');

      // 3. Forget session lease -> next run shows saved-secret card (no raw value exposed!)
      const forgetLease = await svc.handleForget('sess-1', tmpDir, {});
      assert.equal(forgetLease.forgotten, 1);

      const run3Promise = svc.handleRun('sess-1', tmpDir, {
        program: process.execPath,
        args: ['-e', 'console.log(process.env.API_TOKEN ? "HAS_SECRET" : "MISSING")'],
        reason: 'Confirm saved secret',
        inputs: [{ env: 'API_TOKEN', label: 'API Token' }],
      });

      const pending3 = await waitForPending('sess-1');
      assert.equal(pending3.length, 1);
      assert.deepEqual(pending3[0].savedEnvs, ['API_TOKEN']);
      assert.deepEqual(pending3[0].missingEnvs, []);
      assert.equal(JSON.stringify(pending3[0]).includes('sk-super-secret-value-999'), false);

      // Forget saved right on the card -> switches field to missingEnvs
      const updatedCard = await svc.forgetSavedOnCard(pending3[0].id, 'API_TOKEN');
      assert.deepEqual(updatedCard.savedEnvs, []);
      assert.deepEqual(updatedCard.missingEnvs, ['API_TOKEN']);

      // Decline after forgetting
      svc.answer(pending3[0].id, { declined: true });
      const res3 = await run3Promise;
      assert.deepEqual(res3.answer, { status: 'declined' });

      // 4. secret.request writes a 0600 file and returns only its path
      const reqPromise = svc.handleRequest('sess-1', {
        label: 'Deploy Key',
        reason: 'Upload certificate',
      });
      const pendingReq = svc.listPending('sess-1');
      assert.equal(pendingReq.length, 1);
      assert.equal(pendingReq[0].kind, 'request');

      svc.answer(pendingReq[0].id, { value: 'PRIVATE-KEY-CONTENT' });
      const reqRes = (await reqPromise) as { answer: { status: string; file: string } };
      assert.equal(reqRes.answer.status, 'saved');
      assert.ok(reqRes.answer.file);
      assert.equal(await readFile(reqRes.answer.file, 'utf8'), 'PRIVATE-KEY-CONTENT');
      if (process.platform !== 'win32') {
        const st = await stat(reqRes.answer.file);
        assert.equal(st.mode & 0o777, 0o600);
      }

      assert.ok(events.some((e) => e.type === 'secret:requested'));
      assert.ok(events.some((e) => e.type === 'secret:updated'));
      assert.ok(events.some((e) => e.type === 'secret:resolved'));
    } finally {
      svc.dispose();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('distinguishes timed 10-min lease from whole-session memory and clears on clearSession', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gc-secret-sess-'));
    let clock = 1_000_000;
    const svc = new SecretService({
      dataDir: tmpDir,
      emit: () => {},
      leaseMs: 10 * 60_000,
      now: () => clock,
    });

    const waitForPending = async (sessionId: string): Promise<PendingSecretRequest[]> => {
      for (let i = 0; i < 40; i += 1) {
        const list = svc.listPending(sessionId);
        if (list.length > 0) return list;
        await new Promise((r) => setTimeout(r, 10));
      }
      return svc.listPending(sessionId);
    };

    try {
      const p1 = svc.handleRun('sess-life', tmpDir, {
        program: process.execPath,
        args: ['-e', 'console.log(Boolean(process.env.SHORT_KEY && process.env.SESSION_KEY))'],
        reason: 'Test timed vs whole-session retention',
        inputs: [
          { env: 'SHORT_KEY', label: 'Short Key' },
          { env: 'SESSION_KEY', label: 'Session Key' },
        ],
      });
      const [card1] = await waitForPending('sess-life');
      svc.answer(card1.id, {
        values: { SHORT_KEY: 'short-val', SESSION_KEY: 'session-val' },
        remember: ['SHORT_KEY'],
        rememberSession: ['SESSION_KEY'],
      });
      const r1 = await p1;
      assert.equal(String(r1.stdout).trim(), 'true');

      // Advance clock by 2 hours: SHORT_KEY expires, SESSION_KEY stays remembered!
      clock += 2 * 60 * 60_000;

      const p2 = svc.handleRun('sess-life', tmpDir, {
        program: process.execPath,
        args: ['-e', 'console.log("OK")'],
        reason: 'Verify SESSION_KEY survived 2 hours while SHORT_KEY expired',
        inputs: [
          { env: 'SHORT_KEY', label: 'Short Key' },
          { env: 'SESSION_KEY', label: 'Session Key' },
        ],
      });
      const [card2] = await waitForPending('sess-life');
      assert.deepEqual(card2.missingEnvs, ['SHORT_KEY']);
      assert.deepEqual(card2.reusedEnvs, ['SESSION_KEY']);
      svc.answer(card2.id, { declined: true });
      await p2;

      // clearSession drops whole-session memory too
      svc.clearSession('sess-life');
      const p3 = svc.handleRun('sess-life', tmpDir, {
        program: process.execPath,
        args: ['-e', 'console.log("OK")'],
        reason: 'Verify SESSION_KEY cleared',
        inputs: [{ env: 'SESSION_KEY', label: 'Session Key' }],
      });
      const [card3] = await waitForPending('sess-life');
      assert.deepEqual(card3.missingEnvs, ['SESSION_KEY']);
      svc.answer(card3.id, { declined: true });
      await p3;
    } finally {
      svc.dispose();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Secret Ask HTTP API & stdio MCP shim (integration)', () => {
  it('connects stdio MCP shim -> SecretMcpBridge -> WebUI HTTP endpoints with auth enforcement', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-sec-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-sec-data-'));
    const uiPassword = 'secret-test-ui-password';

    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      agyBin: path.join(tmpData, 'no-agy'),
      userHome: tmpData,
      uiPassword,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      // Unauthenticated access to /api/secrets/pending must return 401
      assert.equal((await fetch(`${base}/api/secrets/pending`)).status, 401);

      // Login to get opaque session cookie
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: uiPassword }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];

      // Spawn the real stdio MCP shim just like `agy acp` does
      const spec = srv.secretBridge.getMcpServerSpec('sess-mcp-1', tmpWorkspace);
      const envObj: NodeJS.ProcessEnv = { ...process.env };
      for (const e of spec.env) envObj[e.name] = e.value;

      const child = spawn(spec.command, spec.args, {
        cwd: tmpWorkspace,
        env: envObj,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const pendingRpc = new Map<number, (msg: Record<string, unknown>) => void>();
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === 'number') {
          pendingRpc.get(msg.id)?.(msg);
          pendingRpc.delete(msg.id);
        }
      });

      const rpc = (id: number, method: string, params?: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          pendingRpc.set(id, resolve);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        const initRes = await rpc(1, 'initialize', { protocolVersion: '2025-11-25' });
        assert.ok((initRes.result as Record<string, unknown>)?.capabilities);

        const listRes = await rpc(2, 'tools/list', {});
        const listedTools =
          (listRes.result as { tools: Array<{ name: string; _meta?: Record<string, unknown> }> })
            .tools ?? [];
        const tools = listedTools.map((t) => t.name);
        assert.deepEqual(tools, [
          'graviton_secret_run',
          'graviton_secret_request',
          'graviton_secret_forget',
        ]);
        for (const tool of listedTools) {
          assert.equal(tool._meta?.['antigravity/alwaysLoad'], true);
        }

        // Call graviton_secret_run over MCP
        const callPromise = rpc(3, 'tools/call', {
          name: 'graviton_secret_run',
          arguments: {
            program: process.execPath,
            args: ['-e', 'console.log("GOT:" + process.env.GH_PAT + ":PW=" + (process.env.GRAVITON_PASSWORD || "UNSET"))'],
            reason: 'Push repository changes safely',
            inputs: [{ env: 'GH_PAT', label: 'GitHub PAT', placeholder: 'ghp_...' }],
          },
        });

        // Poll /api/secrets/pending until the card appears
        let pending: PendingSecretRequest[] = [];
        for (let i = 0; i < 40; i += 1) {
          const r = await fetch(`${base}/api/secrets/pending?sessionId=sess-mcp-1`, {
            headers: { Cookie: cookie },
          });
          assert.equal(r.status, 200);
          pending = (await r.json()) as PendingSecretRequest[];
          if (pending.length > 0) break;
          await new Promise((res) => setTimeout(res, 40));
        }
        assert.equal(pending.length, 1);
        assert.equal(pending[0].kind, 'run');

        // Submit secret via authenticated WebUI endpoint
        const ansRes = await fetch(`${base}/api/secrets/${encodeURIComponent(pending[0].id)}/answer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ values: { GH_PAT: 'ghp_realTokenShouldBeRedacted123' } }),
        });
        assert.equal(ansRes.status, 200);

        const mcpResult = (await callPromise) as {
          result: { content: Array<{ text: string }>; isError: boolean };
        };
        assert.equal(mcpResult.result.isError, false);
        const parsed = JSON.parse(mcpResult.result.content[0].text) as {
          answer: { status: string; exitCode: number };
          stdout: string;
        };
        assert.equal(parsed.answer.status, 'ran');
        assert.equal(parsed.answer.exitCode, 0);
        assert.equal(parsed.stdout.trim(), 'GOT:[secret:GH_PAT]:PW=UNSET');
        assert.equal(parsed.stdout.includes('ghp_realTokenShouldBeRedacted123'), false);
      } finally {
        child.kill('SIGTERM');
      }
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });
});

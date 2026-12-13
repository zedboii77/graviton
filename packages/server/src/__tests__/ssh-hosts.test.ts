import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import type { ServerEvent } from '@graviton/shared';
import {
  SshHostError,
  SshHostService,
  SshMcpBridge,
  parseSshConfigText,
} from '../services/ssh-host-service.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'graviton-ssh-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function createFakeBin(dir: string, name: string, scriptBody: string): Promise<string> {
  const binPath = path.join(dir, name);
  await fs.writeFile(binPath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  await fs.chmod(binPath, 0o755);
  return binPath;
}

describe('SshHostService & graviton-ssh MCP bridge', () => {
  it('persists hosts with 0600 permissions, isolates secrets, and supports update/delete', async () => {
    await withTempDir(async (dir) => {
      const events: ServerEvent[] = [];
      const svc = new SshHostService({
        dataDir: dir,
        emit: (e) => events.push(e),
      });

      const fakeKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nSUPER_SECRET_KEY_BODY\n-----END OPENSSH PRIVATE KEY-----';
      const created = await svc.create({
        name: 'prod-api',
        host: '10.0.1.42',
        port: 2222,
        username: 'deploy',
        authType: 'key',
        privateKey: fakeKey,
        passphrase: 'my-key-passphrase',
        defaultDir: '/srv/app',
        tags: ['prod', 'docker', 'prod'],
        notes: 'Ubuntu 24.04 production node',
      });

      assert.equal(created.name, 'prod-api');
      assert.equal(created.port, 2222);
      assert.equal(created.hasPrivateKey, true);
      assert.equal(created.hasPassphrase, true);
      assert.equal(created.hasPassword, false);
      assert.deepEqual(created.tags, ['prod', 'docker']);
      assert.equal('privateKey' in created, false);
      assert.equal('passphrase' in created, false);
      assert.equal('password' in created, false);

      // Verify 0600 permissions on hosts.json and stored key file
      const hostsJsonPath = path.join(dir, 'ssh-hosts', 'hosts.json');
      const keyFilePath = path.join(dir, 'ssh-hosts', 'keys', created.id);
      const hostsStat = await fs.stat(hostsJsonPath);
      const keyStat = await fs.stat(keyFilePath);
      assert.equal(hostsStat.mode & 0o777, 0o600);
      assert.equal(keyStat.mode & 0o777, 0o600);
      const storedKey = await fs.readFile(keyFilePath, 'utf8');
      assert.equal(storedKey, `${fakeKey}\n`);

      // Lookup supports case-insensitive names and @vm: prefix
      assert.equal((await svc.get('PROD-API'))?.id, created.id);
      assert.equal((await svc.get('@vm:prod-api'))?.id, created.id);
      assert.equal((await svc.get('vm:prod-api'))?.id, created.id);

      // Update without re-sending key preserves stored key; clearPassphrase removes passphrase
      const updated = await svc.update(created.id, {
        name: 'prod-api',
        host: '10.0.1.43',
        port: 2222,
        username: 'deploy',
        authType: 'key',
        clearPassphrase: true,
      });
      assert.equal(updated.host, '10.0.1.43');
      assert.equal(updated.hasPrivateKey, true);
      assert.equal(updated.hasPassphrase, false);

      // System prompt includes metadata and NEVER secrets
      const prompt = await svc.formatHostsForSystemPrompt();
      assert.match(prompt, /<graviton_ssh>/);
      assert.match(prompt, /prod-api: deploy@10\.0\.1\.43:2222/);
      assert.equal(prompt.includes('SUPER_SECRET_KEY_BODY'), false);
      assert.equal(prompt.includes('my-key-passphrase'), false);

      // Delete removes host and key file
      await svc.delete(created.id);
      assert.deepEqual(await svc.list(), []);
      await assert.rejects(() => fs.stat(keyFilePath), /ENOENT/);
      assert.ok(events.some((e) => e.type === 'ssh:hosts'));
    });
  });

  it('rejects duplicate names and SSH option injection in host/username', async () => {
    await withTempDir(async (dir) => {
      const svc = new SshHostService({ dataDir: dir });
      await svc.create({
        name: 'staging',
        host: '10.0.0.10',
        username: 'ubuntu',
        authType: 'agent',
      });

      await assert.rejects(
        () =>
          svc.create({
            name: 'STAGING',
            host: '10.0.0.11',
            username: 'ubuntu',
            authType: 'agent',
          }),
        (err: unknown) => err instanceof SshHostError && err.statusCode === 409,
      );

      await assert.rejects(
        () =>
          svc.create({
            name: 'bad-host',
            host: '-oProxyCommand=evil',
            username: 'ubuntu',
            authType: 'agent',
          }),
        (err: unknown) => err instanceof SshHostError && err.statusCode === 400,
      );

      await assert.rejects(
        () =>
          svc.create({
            name: 'bad-user',
            host: '10.0.0.12',
            username: '-evil',
            authType: 'agent',
          }),
        (err: unknown) => err instanceof SshHostError && err.statusCode === 400,
      );
    });
  });

  it('parses ~/.ssh/config and skips wildcards while marking existing hosts', () => {
    const config = `
      # Comment line
      Host *
        ServerAliveInterval 60

      Host prod-web prod-worker
        HostName 192.168.10.20
        User deploy
        Port 2222
        IdentityFile ~/.ssh/prod_ed25519
        ProxyJump bastion

      Host *.internal
        User admin

      Host home-nas
        HostName 10.0.0.5
    `;
    const candidates = parseSshConfigText(config, new Set(['prod-worker']), 'ubuntu');
    assert.equal(candidates.length, 3);

    assert.deepEqual(candidates[0], {
      name: 'prod-web',
      host: '192.168.10.20',
      port: 2222,
      username: 'deploy',
      authType: 'key_path',
      keyPath: '~/.ssh/prod_ed25519',
      jumpHost: 'bastion',
      alreadyExists: false,
    });
    assert.equal(candidates[1]?.name, 'prod-worker');
    assert.equal(candidates[1]?.alreadyExists, true);
    assert.deepEqual(candidates[2], {
      name: 'home-nas',
      host: '10.0.0.5',
      port: 22,
      username: 'ubuntu',
      authType: 'agent',
      alreadyExists: false,
    });
  });

  it('executes ssh/scp with SSH_ASKPASS, redacts passwords from output, and updates test status', async () => {
    await withTempDir(async (dir) => {
      const fakeSsh = await createFakeBin(
        dir,
        'fake-ssh',
        [
          'ASKPASS_OUT=""',
          'if [ -n "$SSH_ASKPASS" ]; then ASKPASS_OUT=$("$SSH_ASKPASS"); fi',
          'printf "ARGS:%s\\n" "$*"',
          'printf "ASKPASS:%s\\n" "$ASKPASS_OUT"',
          'printf "REQ:%s\\n" "$SSH_ASKPASS_REQUIRE"',
          'printf "__GRAVITON_SSH_OK__\\nLinux prod-box\\n"',
        ].join('\n'),
      );
      const fakeScp = await createFakeBin(
        dir,
        'fake-scp',
        'printf "SCP_ARGS:%s\\n" "$*"',
      );

      const svc = new SshHostService({
        dataDir: dir,
        sshBin: fakeSsh,
        scpBin: fakeScp,
      });

      const trickyPassword = "p@ss'w\"o$r%d\\1";
      const created = await svc.create({
        name: 'pw-box',
        host: '10.20.30.40',
        port: 2200,
        username: 'ops',
        authType: 'password',
        password: trickyPassword,
        defaultDir: '/opt/my app',
      });

      const execRes = await svc.execCommand('@vm:pw-box', { command: 'uptime' });
      assert.equal(execRes.exitCode, 0);
      assert.equal(execRes.host, 'pw-box');
      assert.match(execRes.stdout, /-p 2200/);
      assert.match(execRes.stdout, /-- ops@10\.20\.30\.40 cd '\/opt\/my app' && uptime/);
      assert.match(execRes.stdout, /REQ:force/);
      // Exact password was produced by askpass script AND redacted before returning!
      assert.match(execRes.stdout, /ASKPASS:\[secret:SSH_PASSWORD\]/);
      assert.equal(execRes.stdout.includes(trickyPassword), false);

      // Test host records status + latency
      const testRes = await svc.testHost('pw-box');
      assert.equal(testRes.ok, true);
      assert.equal(testRes.host.lastTestOk, true);
      assert.ok(typeof testRes.host.lastTestedAt === 'number');

      // Upload via scp uses -P (capital P) and -r when recursive
      const upRes = await svc.transferFile('upload', 'pw-box', {
        localPath: 'dist',
        remotePath: '/srv/dist',
        recursive: true,
        sessionCwd: dir,
      });
      assert.equal(upRes.ok, true);
      assert.match(upRes.stdout, /-P 2200/);
      assert.match(upRes.stdout, /-r/);
      assert.match(upRes.stdout, /ops@10\.20\.30\.40:\/srv\/dist/);
    });
  });

  it('exposes graviton-ssh MCP tools over stdio backed by authenticated loopback bridge', async () => {
    await withTempDir(async (dir) => {
      const fakeSsh = await createFakeBin(
        dir,
        'fake-ssh',
        'printf "__GRAVITON_SSH_OK__\\nhost-ok\\n"',
      );
      const svc = new SshHostService({ dataDir: dir, sshBin: fakeSsh });
      await svc.create({
        name: 'lab-vm',
        host: '127.0.0.9',
        username: 'dev',
        authType: 'agent',
      });

      const bridge = new SshMcpBridge(svc);
      await bridge.start();
      try {
        // Unauthorized bridge call rejected
        const unauthRes = await fetch(`${bridge.getUrl()}/mcp/ssh/list`, {
          method: 'POST',
          headers: { Authorization: 'Bearer wrong-token' },
          body: '{}',
        });
        assert.equal(unauthRes.status, 401);

        // Spawn stdio MCP shim
        const spec = bridge.getMcpServerSpec('sess-1', dir);
        assert.equal(spec.name, 'graviton-ssh');
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const e of spec.env) env[e.name] = e.value;

        const child = spawn(spec.command, spec.args, {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        try {
          const rl = readline.createInterface({ input: child.stdout! });
          const pending = new Map<number, (msg: Record<string, unknown>) => void>();
          rl.on('line', (line) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            const id = msg.id as number | undefined;
            if (id !== undefined && pending.has(id)) {
              const fn = pending.get(id)!;
              pending.delete(id);
              fn(msg);
            }
          });

          const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
            new Promise<Record<string, unknown>>((resolve) => {
              pending.set(id, resolve);
              child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
            });

          const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25' });
          assert.equal(
            ((init.result as Record<string, unknown>).serverInfo as Record<string, unknown>).name,
            'graviton-ssh',
          );

          const listTools = await rpc(2, 'tools/list');
          const toolNames = (
            (listTools.result as { tools: Array<{ name: string }> }).tools
          ).map((t) => t.name);
          assert.deepEqual(toolNames, [
            'ssh_list_hosts',
            'ssh_exec',
            'ssh_upload',
            'ssh_download',
            'ssh_test',
          ]);

          const listCall = await rpc(3, 'tools/call', {
            name: 'ssh_list_hosts',
            arguments: {},
          });
          const listText = (listCall.result as { content: Array<{ text: string }> }).content[0]!.text;
          const listData = JSON.parse(listText) as { hosts: Array<{ name: string }> };
          assert.equal(listData.hosts.length, 1);
          assert.equal(listData.hosts[0]!.name, 'lab-vm');

          const execCall = await rpc(4, 'tools/call', {
            name: 'ssh_exec',
            arguments: { host: '@vm:lab-vm', command: 'whoami' },
          });
          const execText = (execCall.result as { content: Array<{ text: string }> }).content[0]!.text;
          const execData = JSON.parse(execText) as { host: string; exitCode: number; stdout: string };
          assert.equal(execData.host, 'lab-vm');
          assert.equal(execData.exitCode, 0);
          assert.match(execData.stdout, /host-ok/);

          const missingCall = await rpc(5, 'tools/call', {
            name: 'ssh_exec',
            arguments: { host: 'does-not-exist', command: 'whoami' },
          });
          assert.equal((missingCall.result as { isError?: boolean }).isError, true);
        } finally {
          child.kill();
        }
      } finally {
        await bridge.close();
      }
    });
  });
});

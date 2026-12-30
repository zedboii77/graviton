import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MODELS, findModelDescriptor, type ClaudeProviderStatus, type RuntimeStatus } from '@graviton/shared';
import { startServer } from '../index.js';
import { buildClaudeEnv, findClaudeExecutables, isVersionAtLeast, resolveClaudeExecutable } from '../services/claude-cli.js';
import { extractClaudeSignInUrl } from '../services/claude-signin.js';
import {
  ClaudeProviderService,
  buildClaudeModelDescriptors,
  claudeQuotaGroup,
  sanitizeClaudeSettings,
  type ClaudeSdk,
} from '../services/claude-provider.js';

const MODELS = [
  { value: 'default', resolvedModel: 'claude-big', displayName: 'Default', description: '' },
  { value: 'big', resolvedModel: 'claude-big', displayName: 'Big', description: 'Large', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'xhigh'] as const },
  { value: 'old', resolvedModel: 'claude-haiku-4-5', displayName: 'Old', description: '' },
];

/** A `claude` that signs in with the code "good" and keeps that in its config folder. */
async function fakeClaude(dir: string, version = '2.1.400'): Promise<string> {
  const bin = path.join(dir, `claude-${version}.mjs`);
  await writeFile(
    bin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2).join(' ');
const home = process.env.CLAUDE_CONFIG_DIR ?? ${JSON.stringify(path.join(dir, 'default-home'))};
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls.log'))}, args + '\\n');
const flag = path.join(home, 'signed-in');
if (args === '--version') console.log('${version} (Claude Code)');
else if (args === 'auth status --json') {
  const loggedIn = fs.existsSync(flag);
  console.log(JSON.stringify({ loggedIn, ...(loggedIn ? { apiProvider: 'firstParty', subscriptionType: 'max' } : {}) }));
  process.exit(loggedIn ? 0 : 1);
} else if (args === 'auth logout') fs.rmSync(flag, { force: true });
else if (args.startsWith('auth login')) {
  if (process.env.BROWSER !== 'true') process.exit(3);
  console.log('Visit https://evil.example/x or');
  console.log('\\u001b[36mhttps://claude.ai/oauth/authorize?state=1\\u001b[0m');
  process.stdin.once('data', (d) => {
    if (String(d).trim() !== 'good') process.exit(1);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(flag, '1');
    process.exit(0);
  });
}
`,
  );
  await chmod(bin, 0o755);
  return bin;
}

/** Puts a `claude` that reports `version` in `bin`, the way npm does it on this platform. */
async function installFake(bin: string, version: string): Promise<string> {
  await mkdir(bin, { recursive: true });
  const script = `console.log(process.argv[2] === '--version' ? '${version} (Claude Code)' : '{}')`;
  if (process.platform !== 'win32') {
    const file = path.join(bin, 'claude');
    await writeFile(file, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
    return file;
  }
  const pkg = path.join(bin, 'node_modules', '@anthropic-ai', 'claude-code');
  await mkdir(pkg, { recursive: true });
  await writeFile(path.join(bin, 'claude.cmd'), '@echo off');
  await writeFile(path.join(pkg, 'cli.js'), script);
  return path.join(pkg, 'cli.js');
}

const fakeSdk = {
  query: () => ({
    initializationResult: async () => ({ models: MODELS, account: { subscriptionType: 'Claude Max', apiProvider: 'firstParty', email: 'me@example.com' } }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits: { five_hour: { utilization: 25, resets_at: '2030-01-01T00:00:00Z' } } }),
    close: () => undefined,
  }),
} as unknown as ClaudeSdk;

describe('Claude provider', () => {
  let dir = '';
  let bin = '';
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'gc-claude-'));
    bin = await fakeClaude(dir);
  });
  after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  const make = (over: Partial<ConstructorParameters<typeof ClaudeProviderService>[0]> = {}) => {
    const seen = { persisted: 0, respawned: 0 };
    const service = new ClaudeProviderService({
      dataDir: path.join(dir, 'data'),
      userHome: dir,
      baseEnv: { PATH: process.env.PATH },
      defaultBinary: bin,
      settings: { enabled: true },
      onChange: () => undefined,
      onPersist: async () => void (seen.persisted += 1),
      onSpawnConfigChanged: async () => void (seen.respawned += 1),
      loadSdk: async () => fakeSdk,
      ...over,
    });
    return { service, seen };
  };

  it('starts nothing while it is turned off', async () => {
    const log = path.join(dir, 'calls.log');
    await rm(log, { force: true });
    const { service } = make({ settings: undefined });
    await service.refresh();
    const status = service.getStatus();
    assert.equal(status.enabled, false);
    assert.equal(status.installed, true);
    assert.deepEqual(service.getModels(), []);
    await assert.rejects(service.getSpawnConfig(), /turned off/);
    await assert.rejects(access(log));
  });

  it('signs in with a pasted code, for one account only', async () => {
    const { service, seen } = make();
    await service.refresh();
    assert.match(service.getStatus().issue!, /Sign in/);
    const account = await service.createAccount('Work');
    await service.activateAccount(account.id);

    let st = await service.signIn.start(account.id);
    assert.equal(st.phase, 'awaiting-code');
    assert.equal(st.authorizationUrl, 'https://claude.ai/oauth/authorize?state=1');
    await assert.rejects(service.signIn.start(account.id), /already running/);
    assert.throws(() => service.signIn.submit('two words'), /does not look like/);
    service.signIn.submit('wrong');
    const wait = async () => {
      while (service.signIn.status().phase === 'verifying') await new Promise((r) => setTimeout(r, 10));
      return service.signIn.status();
    };
    assert.equal((await wait()).phase, 'error');

    await service.signIn.start(account.id);
    service.signIn.submit(' good \n');
    st = await wait();
    assert.equal(st.phase, 'success');
    assert.doesNotMatch(JSON.stringify(st), /good/);
    await service.refresh();
    const status = service.getStatus();
    assert.equal(status.ready, true);
    assert.equal(status.authLabel, 'Claude Max');
    assert.ok(seen.respawned > 0);
    assert.equal((await service.getSpawnConfig()).env.CLAUDE_CONFIG_DIR, account.configDir);
    assert.equal((await service.getQuota())!.buckets[0]!.remainingFraction, 0.75);

    await service.activateAccount('default');
    assert.equal(service.getStatus().signedIn, false);
    await service.removeAccount(account.id);
    await assert.rejects(access(account.configDir));
    await assert.rejects(service.removeAccount('default'), /cannot be removed/);
    service.dispose();
  });

  it('cancels a running sign-in', async () => {
    const { service } = make();
    await service.signIn.start('default');
    assert.equal(service.signIn.cancel().phase, 'canceled');
    assert.throws(() => service.signIn.submit('good'), /No Claude sign-in/);
  });

  it('uses an API key without ever showing it', async () => {
    const { service } = make();
    await service.setAccountEnv('default', 'ANTHROPIC_API_KEY', 'sk-secret');
    assert.equal(service.getStatus().ready, true);
    assert.deepEqual(service.getStatus().accounts[0]!.envNames, ['ANTHROPIC_API_KEY']);
    assert.doesNotMatch(JSON.stringify([service.getStatus(), service.toPersisted(), service.getModels()]), /sk-secret/);
    assert.equal((await service.getSpawnConfig()).env.ANTHROPIC_API_KEY, 'sk-secret');
    await assert.rejects(service.setAccountEnv('default', 'CLAUDE_CONFIG_DIR', '/x'), /sets CLAUDE_CONFIG_DIR itself/);
    await assert.rejects(service.setAccountEnv('../x', 'A', 'b'), /Unknown Claude account/);
    await service.setAccountEnv('default', 'ANTHROPIC_API_KEY', null);
    assert.equal(service.getStatus().signedIn, false);
  });

  describe('installing the CLI', () => {
    const windows = process.platform === 'win32';
    const exe = windows ? 'claude.exe' : 'claude';
    const platform = windows ? 'win32-test' : 'linux-test';
    let binary: Buffer;
    let server: http.Server;
    let requests: Array<string | undefined> = [];
    let release = { latest: '2.1.400', checksum: '', dropFirst: false, hang: false };
    before(async () => {
      // Node itself plays the downloaded binary: "node install" runs the file "install" in its folder.
      binary = await readFile(process.execPath);
      server = http.createServer((req, res) => {
        if (req.url === '/latest') return void res.end(release.latest);
        if (req.url === '/2.1.400/manifest.json') {
          return void res.end(JSON.stringify({ platforms: { [platform]: { checksum: release.checksum, size: binary.length } } }));
        }
        if (req.url !== `/2.1.400/${platform}/${exe}`) return void res.writeHead(404).end();
        const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
        requests.push(req.headers.range);
        res.writeHead(from ? 206 : 200, { 'content-length': binary.length - from });
        if (release.hang || (release.dropFirst && requests.length === 1)) {
          res.write(binary.subarray(0, 1_000_000), () => release.hang || setTimeout(() => res.destroy(), 50));
        } else res.end(binary.subarray(from));
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    });
    after(() => {
      server.closeAllConnections();
      server.close();
    });

    const setup = async (over: Partial<typeof release> = {}) => {
      release = { latest: '2.1.400', checksum: createHash('sha256').update(binary).digest('hex'), dropFirst: false, hang: false, ...over };
      requests = [];
      const home = await mkdtemp(path.join(dir, 'home-'));
      const bin = path.join(home, '.local', 'bin');
      await writeFile(
        path.join(home, 'install'),
        `const fs = require('node:fs'), path = require('node:path');
if (process.env.HOME !== ${JSON.stringify(home)}) process.exit(9);
fs.cpSync(${JSON.stringify(path.join(home, 'ready'))}, ${JSON.stringify(bin)}, { recursive: true });`,
      );
      await installFake(path.join(home, 'ready'), '2.1.400');
      const { service, seen } = make({
        userHome: home,
        dataDir: path.join(home, 'data'),
        defaultBinary: undefined,
        baseEnv: { PATH: home, ...(windows ? { SystemRoot: process.env.SystemRoot } : {}) },
        settings: undefined,
        installer: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, platform, retryDelayMs: 5 },
      });
      const settled = async () => {
        while (service.installer.active) await new Promise((r) => setTimeout(r, 20));
        await assert.rejects(access(path.join(home, 'data', 'claude-download')), 'the download is deleted');
        return service.getStatus();
      };
      return { service, seen, home, settled };
    };

    it('downloads it when Claude is turned on, and resumes after a dropped connection', async () => {
      const { service, settled } = await setup({ dropFirst: true });
      await service.refresh();
      assert.equal(service.getStatus().install.phase, 'idle');
      assert.equal(requests.length, 0);
      await service.update({ enabled: true });
      assert.equal(service.getStatus().install.phase, 'downloading');
      const status = await settled();
      assert.equal(status.install.error, undefined);
      assert.equal(status.install.phase, 'success');
      assert.deepEqual([status.installed, status.version, status.versionOk], [true, '2.1.400', true]);
      assert.equal(requests.length, 2);
      assert.match(requests[1]!, /^bytes=[1-9]\d*-$/);
    });

    it('never runs a file that fails the checksum', async () => {
      const { service, home, settled } = await setup({ checksum: 'a'.repeat(64) });
      await service.update({ enabled: true });
      const status = await settled();
      assert.equal(status.install.phase, 'error');
      assert.match(status.install.error!, /checksum/);
      assert.equal(status.installed, false);
      await assert.rejects(access(path.join(home, '.local')));
    });

    it('stops when canceled or turned off, and explains a strange answer', async () => {
      const first = await setup({ hang: true });
      await first.service.update({ enabled: true });
      while (!first.service.getStatus().install.downloadedBytes) await new Promise((r) => setTimeout(r, 10));
      await first.service.update({ enabled: false });
      assert.equal((await first.settled()).install.phase, 'canceled');

      const second = await setup({ latest: '<html>' });
      await second.service.update({ enabled: true });
      assert.match((await second.settled()).install.error!, /unexpected answer/);
    });

    it('does not install next to a location the server was started with', async () => {
      const { service } = make({ defaultBinary: path.join(dir, 'nope'), settings: undefined });
      await service.update({ enabled: true });
      assert.equal(service.getStatus().install.phase, 'idle');
      assert.throws(() => service.startInstall(), /started with/);
    });
  });

  it('finds the CLI outside PATH and prefers one that is new enough', async () => {
    const home = await mkdtemp(path.join(dir, 'scan-'));
    const onPath = path.join(home, 'on-path');
    const old = await installFake(onPath, '2.0.0');
    const good = await installFake(path.join(home, '.bun', 'bin'), '2.1.400');
    const env = { PATH: onPath };
    assert.deepEqual((await findClaudeExecutables('claude', env, { home })).slice(0, 2), [old, good]);
    const { service } = make({ userHome: home, defaultBinary: undefined, baseEnv: env });
    await service.refresh();
    assert.equal(service.getStatus().resolvedPath, good);
    assert.equal(service.getStatus().versionOk, true);

    // The desktop app has the same file name.
    const desktop = path.join(home, 'WindowsApps');
    await mkdir(desktop);
    await writeFile(path.join(desktop, 'claude.exe'), '');
    const found = await findClaudeExecutables('claude', { PATH: desktop }, { home, platform: 'win32' });
    assert.ok(!found.some((f) => f.startsWith(desktop)));
  });

  it('names an outdated or missing CLI instead of failing later', async () => {
    const old = make({ defaultBinary: await fakeClaude(dir, '2.0.1') }).service;
    await old.refresh();
    assert.match(old.getStatus().issue!, /2\.0\.1 is too old/);
    const none = make({ defaultBinary: path.join(dir, 'nope') }).service;
    await none.refresh();
    assert.match(none.getStatus().issue!, /not installed/);
    await assert.rejects(none.update({ binaryPath: path.join(dir, 'nope2') }), /No Claude CLI/);
  });

  it('lists models under their own IDs, never mixed up with agy’s', () => {
    const models = buildClaudeModelDescriptors(MODELS as never, ['claude-extra'], 'Claude Max');
    assert.deepEqual(models.map((m) => m.id), ['claude:big', 'claude:old', 'claude:claude-extra']);
    assert.deepEqual(models[0]!.efforts, ['low', 'medium', 'xhigh']);
    assert.equal(models[1]!.contextWindow, 200_000);
    assert.equal(findModelDescriptor([...DEFAULT_MODELS, ...models], 'claude:big')!.provider, 'claude');
    // A Claude model that is gone must not silently become somebody else's.
    assert.equal(findModelDescriptor(DEFAULT_MODELS, 'claude:big'), undefined);
    assert.equal(findModelDescriptor(models, 'big'), undefined);
  });

  it('reads limits, links, versions and settings defensively', async () => {
    assert.equal(claudeQuotaGroup(null), undefined);
    assert.equal(claudeQuotaGroup({ five_hour: { utilization: null } }), undefined);
    assert.equal(claudeQuotaGroup({ seven_day: { utilization: 130 } })!.buckets[0]!.remainingFraction, 0);
    assert.equal(extractClaudeSignInUrl('https://claude.ai.evil.com/x https://u:p@claude.ai/x http://claude.ai/x'), undefined);
    assert.equal(isVersionAtLeast('2.1.327', '2.1.327'), true);
    assert.equal(isVersionAtLeast('2.1.99', '2.1.327'), false);
    const clean = sanitizeClaudeSettings({ enabled: 'yes', activeAccountId: 'x', accounts: [{ id: '../../etc' }], customModels: ['ok', 'bad id', 1] });
    assert.deepEqual([clean.enabled, clean.activeAccountId, clean.accounts, clean.customModels], [false, 'default', [], ['ok']]);
    const env = buildClaudeEnv({ PATH: 'p', CLAUDECODE: '1', GRAVITON_PASSWORD: 'x', CLAUDE_CODE_USE_BEDROCK: '1' }, { vars: { A: 'b' }, configDir: '/c' });
    assert.deepEqual(env, { PATH: 'p', CLAUDE_CODE_USE_BEDROCK: '1', A: 'b', CLAUDE_CONFIG_DIR: '/c' });
    assert.equal(await resolveClaudeExecutable('surely-not-installed', { PATH: dir }, { home: dir }), undefined);
  });

  it('keeps settings and secrets apart on disk, and off the API', async () => {
    const dataDir = path.join(dir, 'server-data');
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: dir,
      dataDir,
      userHome: dir,
      agyBin: path.join(dir, 'no-agy'),
      claudeBin: bin,
      disableTelemetryScheduler: true,
    });
    const call = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}${url}`, {
        method,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as ClaudeProviderStatus & { error?: string } };
    };
    try {
      assert.equal((await call('GET', '/api/claude')).body.enabled, false);
      const on = await call('POST', '/api/claude', { enabled: true });
      assert.equal(on.body.enabled, true);
      assert.equal(on.body.signedIn, false);
      assert.equal((await call('POST', '/api/claude/accounts/default/env', { name: 'MY_TOKEN', value: 'sk-secret' })).status, 200);
      assert.equal((await call('POST', '/api/claude/accounts/nope/activate', {})).status, 404);
      assert.equal((await call('POST', '/api/claude', { customModels: ['bad id'] })).status, 400);
      assert.equal((await call('GET', '/api/claude/what')).status, 404);
      const runtime = (await call('GET', '/api/runtime')).body as unknown as RuntimeStatus;
      assert.deepEqual(runtime.claudeProvider!.accounts[0]!.envNames, ['MY_TOKEN']);
      assert.ok(!runtime.availableModels.some((m) => m.provider === 'claude'));
      assert.doesNotMatch(JSON.stringify(runtime), /sk-secret/);
    } finally {
      await srv.close();
    }
    assert.doesNotMatch(await readFile(path.join(dataDir, 'runtime.json'), 'utf8'), /sk-secret/);
    assert.match(await readFile(path.join(dataDir, 'provider-credentials.json'), 'utf8'), /sk-secret/);
  });
});

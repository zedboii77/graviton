import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { UpdatesStatus } from '@graviton/shared';
import {
  UpdateService,
  defaultRepoRoot,
  detectAgyManifestPlatform,
  type CommandRunner,
} from '../services/update-service.js';
import { SERVER_VERSION } from '../version.js';
import { startServer } from '../index.js';
import { writeFakeAgy } from './fake-agy.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('UpdateService (agy CLI & Graviton check + auto-update)', () => {
  it('detects release manifest platforms accurately', () => {
    assert.equal(detectAgyManifestPlatform('linux', 'x64', false), 'linux_amd64');
    assert.equal(detectAgyManifestPlatform('linux', 'arm64', true), 'linux_arm64_musl');
    assert.equal(detectAgyManifestPlatform('darwin', 'arm64'), 'darwin_arm64');
    assert.equal(detectAgyManifestPlatform('win32', 'x64'), 'windows_amd64');
  });

  it('checks agy manifest and Graviton git upstream, runs updates, and honors idle-only auto-update', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-upd-unit-'));
    await mkdir(path.join(tmp, '.git'), { recursive: true });
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'graviton', version: '0.1.0' }), 'utf8');

    let installedAgyVersion = '1.5.15';
    let busy = true;
    let behind = 2;
    let dirty = false;
    let restarted = false;
    let agyRefreshed = 0;
    const executedCmds: string[] = [];

    const mockRun: CommandRunner = async (cmd, args) => {
      executedCmds.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'agy' && args[0] === 'update') {
        installedAgyVersion = '1.5.18';
        return { stdout: 'Updated to 1.5.18\n', stderr: '' };
      }
      if (cmd === 'git') {
        const sub = args.join(' ');
        if (sub === 'rev-parse --abbrev-ref HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'rev-parse --short HEAD') return { stdout: behind > 0 ? 'aaa1111\n' : 'bbb2222\n', stderr: '' };
        if (sub === 'rev-parse HEAD') return { stdout: 'aaa11110000\n', stderr: '' };
        if (sub.startsWith('status --porcelain')) return { stdout: dirty ? ' M README.md\n' : '', stderr: '' };
        if (sub.includes('@{u}') && args[0] === 'rev-parse' && args.includes('--symbolic-full-name')) {
          return { stdout: 'origin/main\n', stderr: '' };
        }
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-list') return { stdout: `0\t${behind}\n`, stderr: '' };
        if (sub === 'rev-parse --short @{u}') return { stdout: 'bbb2222\n', stderr: '' };
        if (args[0] === 'log') return { stdout: 'Add new awesome feature\n', stderr: '' };
        if (args[0] === 'show') return { stdout: JSON.stringify({ name: 'graviton', version: '0.1.1' }), stderr: '' };
        if (args[0] === 'pull') {
          behind = 0;
          return { stdout: 'Fast-forward\n', stderr: '' };
        }
        if (args[0] === 'diff') return { stdout: 'packages/server/src/index.ts\n', stderr: '' };
      }
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') {
        return { stdout: 'built ok\n', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ version: '1.5.18', url: 'https://example.com/agy', sha512: 'abc' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const svc = new UpdateService({
      repoRoot: tmp,
      currentVersion: '0.1.0',
      disableScheduler: true,
      getAgyBin: () => 'agy',
      getAgyVersion: () => installedAgyVersion,
      isAgyInstalled: () => true,
      isBusy: () => busy,
      onAgyUpdated: async () => {
        agyRefreshed++;
      },
      fetchImpl: mockFetch,
      runCommand: mockRun,
      scheduleRestart: async () => {
        restarted = true;
        return true;
      },
    });

    try {
      // 1. Check detects both updates and settles checking=false in returned snapshot
      const checked = await svc.checkNow();
      assert.equal(checked.checking, false);
      assert.equal(checked.agy.currentVersion, '1.5.15');
      assert.equal(checked.agy.latestVersion, '1.5.18');
      assert.equal(checked.agy.updateAvailable, true);
      assert.equal(checked.graviton.updateAvailable, true);
      assert.equal(checked.graviton.latestVersion, '0.1.1');
      assert.equal(checked.graviton.behindCount, 2);
      assert.equal(checked.graviton.canUpdate, true);
      assert.equal(checked.graviton.latestSummary, 'Add new awesome feature');

      // 2. Auto-update cycle does NOT apply while sessions are busy
      await svc.updateSettings({ autoUpdateAgy: true, autoUpdateGraviton: true });
      await svc.runAutoUpdateCycle();
      assert.equal(installedAgyVersion, '1.5.15');
      assert.equal(behind, 2);
      assert.equal(restarted, false);

      // 3. Dirty working tree blocks Graviton update cleanly
      dirty = true;
      const dirtyCheck = await svc.checkNow();
      assert.equal(dirtyCheck.graviton.canUpdate, false);
      assert.match(dirtyCheck.graviton.cannotUpdateReason ?? '', /uncommitted changes/i);
      dirty = false;

      // 4. Once idle, auto-update applies both agy update and Graviton pull + build + restart
      busy = false;
      await svc.runAutoUpdateCycle();
      assert.equal(installedAgyVersion, '1.5.18');
      assert.equal(agyRefreshed, 1);
      assert.equal(behind, 0);
      assert.equal(restarted, true);
      assert.ok(executedCmds.includes('agy update'));
      assert.ok(executedCmds.includes('git pull --ff-only'));
      assert.ok(executedCmds.includes('npm run build'));

      const finalStatus = svc.getStatus();
      assert.equal(finalStatus.agy.updateAvailable, false);
      assert.equal(finalStatus.graviton.updateAvailable, false);
      assert.equal(finalStatus.graviton.restarting, true);
    } finally {
      svc.dispose();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('persists auto-update switches across server restarts via HTTP API', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-upd-http-'));
    const ws = path.join(tmp, 'ws');
    const dataDir = path.join(tmp, 'data');
    await mkdir(ws);
    const fakeBin = await writeFakeAgy(tmp);

    let srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: ws,
      dataDir,
      agyBin: fakeBin,
      userHome: tmp,
    });
    try {
      let base = `http://127.0.0.1:${srv.port}`;

      const initRes = await fetch(`${base}/api/runtime/updates`);
      assert.equal(initRes.status, 200);
      const initStatus = (await initRes.json()) as UpdatesStatus;
      assert.equal(initStatus.settings.autoUpdateAgy, false);
      assert.equal(initStatus.settings.autoUpdateGraviton, false);

      const putRes = await fetch(`${base}/api/runtime/updates/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoUpdateAgy: true, autoUpdateGraviton: true }),
      });
      assert.equal(putRes.status, 200);
      const updated = (await putRes.json()) as UpdatesStatus;
      assert.equal(updated.settings.autoUpdateAgy, true);
      assert.equal(updated.settings.autoUpdateGraviton, true);

      // Invalid target rejected with 400
      const badApply = await fetch(`${base}/api/runtime/updates/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'unknown' }),
      });
      assert.equal(badApply.status, 400);

      // Restart server and verify persisted auto-update switches survive
      await srv.close();
      srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        defaultCwd: ws,
        dataDir,
        agyBin: fakeBin,
        userHome: tmp,
      });
      base = `http://127.0.0.1:${srv.port}`;
      const afterRestart = (await (await fetch(`${base}/api/runtime/updates`)).json()) as UpdatesStatus;
      assert.equal(afterRestart.settings.autoUpdateAgy, true);
      assert.equal(afterRestart.settings.autoUpdateGraviton, true);
    } finally {
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('keeps monorepo package manifests and CLI --version in lockstep with SERVER_VERSION', async () => {
    const manifestPaths = [
      'package.json',
      'packages/shared/package.json',
      'packages/server/package.json',
      'packages/web/package.json',
    ];
    for (const rel of manifestPaths) {
      const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, rel), 'utf8')) as {
        version?: string;
      };
      assert.equal(pkg.version, SERVER_VERSION, `${rel} version must match SERVER_VERSION`);
    }

    const { stdout } = await execFileAsync(process.execPath, [
      path.join(REPO_ROOT, 'bin/graviton.mjs'),
      '--version',
    ]);
    assert.equal(stdout.trim(), `graviton v${SERVER_VERSION}`);
  });

  it('bumps all workspace manifests and package-lock.json via scripts/bump-version.mjs', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-bump-'));
    try {
      await mkdir(path.join(tmp, 'packages/shared'), { recursive: true });
      await mkdir(path.join(tmp, 'packages/server'), { recursive: true });
      await mkdir(path.join(tmp, 'packages/web'), { recursive: true });

      await writeFile(
        path.join(tmp, 'package.json'),
        JSON.stringify({ name: 'graviton', version: '0.1.0' }, null, 2),
      );
      await writeFile(
        path.join(tmp, 'packages/shared/package.json'),
        JSON.stringify({ name: '@graviton/shared', version: '0.1.0' }, null, 2),
      );
      await writeFile(
        path.join(tmp, 'packages/server/package.json'),
        JSON.stringify({ name: '@graviton/server', version: '0.1.0' }, null, 2),
      );
      await writeFile(
        path.join(tmp, 'packages/web/package.json'),
        JSON.stringify({ name: '@graviton/web', version: '0.1.0' }, null, 2),
      );
      await writeFile(
        path.join(tmp, 'package-lock.json'),
        JSON.stringify(
          {
            name: 'graviton',
            version: '0.1.0',
            lockfileVersion: 3,
            packages: {
              '': { name: 'graviton', version: '0.1.0' },
              'packages/shared': { name: '@graviton/shared', version: '0.1.0' },
              'packages/server': { name: '@graviton/server', version: '0.1.0' },
              'packages/web': { name: '@graviton/web', version: '0.1.0' },
            },
          },
          null,
          2,
        ),
      );

      const script = path.join(REPO_ROOT, 'scripts/bump-version.mjs');

      // Dry run does not mutate disk
      await execFileAsync(process.execPath, [script, 'minor', '--dry-run', '--root', tmp]);
      assert.equal(JSON.parse(await readFile(path.join(tmp, 'package.json'), 'utf8')).version, '0.1.0');

      // Real minor bump updates all manifests + lockfile
      await execFileAsync(process.execPath, [script, 'minor', '--root', tmp]);
      for (const rel of [
        'package.json',
        'packages/shared/package.json',
        'packages/server/package.json',
        'packages/web/package.json',
      ]) {
        assert.equal(JSON.parse(await readFile(path.join(tmp, rel), 'utf8')).version, '0.2.0');
      }
      const lock = JSON.parse(await readFile(path.join(tmp, 'package-lock.json'), 'utf8')) as {
        version: string;
        packages: Record<string, { version: string }>;
      };
      assert.equal(lock.version, '0.2.0');
      assert.equal(lock.packages[''].version, '0.2.0');
      assert.equal(lock.packages['packages/shared'].version, '0.2.0');
      assert.equal(lock.packages['packages/server'].version, '0.2.0');
      assert.equal(lock.packages['packages/web'].version, '0.2.0');

      // Patch bump increments to 0.2.1
      await execFileAsync(process.execPath, [script, 'patch', '--root', tmp]);
      assert.equal(JSON.parse(await readFile(path.join(tmp, 'package.json'), 'utf8')).version, '0.2.1');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('resolves monorepo root accurately, ignores non-release commits, and detects newer version on disk', async () => {
    assert.equal(defaultRepoRoot(), REPO_ROOT);

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-upd-ver-'));
    await mkdir(path.join(tmp, '.git'), { recursive: true });
    await writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'graviton', version: '0.3.0' }), 'utf8');

    let upstreamVersion = '0.3.0';
    let behind = 3;
    let restarted = false;
    const ran: string[] = [];

    const mockRun: CommandRunner = async (cmd, args) => {
      ran.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'git') {
        const sub = args.join(' ');
        if (sub === 'rev-parse --abbrev-ref HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'rev-parse --short HEAD') return { stdout: 'aaa1111\n', stderr: '' };
        if (sub.startsWith('status --porcelain')) return { stdout: '', stderr: '' };
        if (sub.includes('@{u}') && args[0] === 'rev-parse' && args.includes('--symbolic-full-name')) {
          return { stdout: 'origin/main\n', stderr: '' };
        }
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-list') return { stdout: `0\t${behind}\n`, stderr: '' };
        if (sub === 'rev-parse --short @{u}') return { stdout: 'bbb2222\n', stderr: '' };
        if (args[0] === 'log') return { stdout: 'Refactor internal helper\n', stderr: '' };
        if (args[0] === 'show') {
          return { stdout: JSON.stringify({ name: 'graviton', version: upstreamVersion }), stderr: '' };
        }
      }
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') {
        return { stdout: 'built ok\n', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ version: '1.5.19' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    try {
      // 1. Upstream has 3 new commits, but package.json is still 0.3.0 -> NOT an update
      const sameVerSvc = new UpdateService({
        repoRoot: tmp,
        currentVersion: '0.3.0',
        disableScheduler: true,
        getAgyBin: () => 'agy',
        getAgyVersion: () => '1.5.19',
        isAgyInstalled: () => true,
        isBusy: () => false,
        onAgyUpdated: async () => {},
        fetchImpl: mockFetch,
        runCommand: mockRun,
      });
      const sameCheck = await sameVerSvc.checkNow();
      assert.equal(sameCheck.checking, false);
      assert.equal(sameCheck.graviton.behindCount, 3);
      assert.equal(sameCheck.graviton.updateAvailable, false);
      assert.ok(ran.some((c) => c === 'git fetch --quiet --no-tags origin main'));
      sameVerSvc.dispose();

      // 2. Running server is 0.2.1 while disk/upstream is 0.3.0 (behindCount=0) -> updateAvailable=true, rebuilds & restarts without pull
      behind = 0;
      upstreamVersion = '0.3.0';
      ran.length = 0;
      const staleServerSvc = new UpdateService({
        repoRoot: tmp,
        currentVersion: '0.2.1',
        disableScheduler: true,
        getAgyBin: () => 'agy',
        getAgyVersion: () => '1.5.19',
        isAgyInstalled: () => true,
        isBusy: () => false,
        onAgyUpdated: async () => {},
        fetchImpl: mockFetch,
        runCommand: mockRun,
        scheduleRestart: async () => {
          restarted = true;
          return true;
        },
      });
      const staleCheck = await staleServerSvc.checkNow();
      assert.equal(staleCheck.graviton.updateAvailable, true);
      assert.equal(staleCheck.graviton.latestVersion, '0.3.0');
      assert.equal(staleCheck.graviton.canUpdate, true);

      const applied = await staleServerSvc.updateGraviton();
      assert.equal(restarted, true);
      assert.equal(applied.graviton.restarting, true);
      assert.equal(applied.graviton.updateAvailable, false);
      assert.equal(ran.some((c) => c.startsWith('git pull')), false);
      assert.ok(ran.includes('npm run build'));
      staleServerSvc.dispose();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

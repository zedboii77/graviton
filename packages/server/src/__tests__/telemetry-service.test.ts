import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TelemetryStatus } from '@graviton/shared';
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  TelemetryService,
  buildTelemetryPayload,
  detectTelemetryEnvOptOut,
  generateInstallId,
  isValidInstallId,
  resolveTelemetryEndpoint,
} from '../services/telemetry-service.js';
import { startServer } from '../index.js';
import { writeFakeAgy } from './fake-agy.js';

describe('TelemetryService (anonymous opt-out server heartbeat)', () => {
  it('detects DO_NOT_TRACK, GRAVITON_TELEMETRY=0, CI, and test opt-outs', () => {
    assert.equal(detectTelemetryEnvOptOut({}), undefined);
    assert.equal(detectTelemetryEnvOptOut({ DO_NOT_TRACK: '1' }), 'DO_NOT_TRACK=1');
    assert.equal(detectTelemetryEnvOptOut({ DO_NOT_TRACK: 'true' }), 'DO_NOT_TRACK=1');
    assert.equal(detectTelemetryEnvOptOut({ GRAVITON_TELEMETRY: '0' }), 'GRAVITON_TELEMETRY=0');
    assert.equal(detectTelemetryEnvOptOut({ GRAVITON_TELEMETRY: 'false' }), 'GRAVITON_TELEMETRY=0');
    assert.equal(detectTelemetryEnvOptOut({ CI: 'true' }), 'CI');
    assert.equal(detectTelemetryEnvOptOut({ NODE_ENV: 'test' }), 'test');
  });

  it('keeps placeholder or empty endpoints dormant and validates real URLs', () => {
    assert.equal(DEFAULT_TELEMETRY_ENDPOINT, 'https://telemetry.gravitonsite.web.id/v1/ping');
    assert.equal(resolveTelemetryEndpoint(undefined, {}), DEFAULT_TELEMETRY_ENDPOINT);
    assert.equal(resolveTelemetryEndpoint('', {}), null);
    assert.equal(resolveTelemetryEndpoint('https://telemetry.example.com/v1/ping', {}), null);
    assert.equal(resolveTelemetryEndpoint('https://placeholder.yourdomain.com/v1/ping', {}), null);
    assert.equal(resolveTelemetryEndpoint('ftp://stats.graviton.dev/v1/ping', {}), null);
    assert.equal(
      resolveTelemetryEndpoint(undefined, { GRAVITON_TELEMETRY_URL: 'https://stats.graviton.dev/v1/ping' }),
      'https://stats.graviton.dev/v1/ping',
    );
  });

  it('builds a strictly minimal zero-PII payload and sends heartbeats only when active', async () => {
    const id = generateInstallId();
    assert.equal(isValidInstallId(id), true);

    const payload = buildTelemetryPayload({
      installId: id,
      version: '0.3.2',
      platform: 'linux',
      arch: 'x64',
      nodeVersion: '24.22.3',
    });
    assert.deepEqual(payload, {
      installId: id,
      version: '0.3.2',
      os: 'linux',
      arch: 'x64',
      node: '24',
    });

    const received: Array<{ url: string; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      received.push({ url: String(input), body: String(init?.body ?? '') });
      return new Response(null, { status: 204 });
    };

    const svc = new TelemetryService({
      installId: id,
      enabled: true,
      endpoint: 'https://stats.graviton.dev/v1/ping',
      env: {},
      version: '0.3.2',
      platform: 'linux',
      arch: 'x64',
      nodeVersion: '24.22.3',
      disableScheduler: true,
      fetchImpl: mockFetch,
    });

    assert.equal(svc.getStatus().active, true);
    assert.equal(await svc.sendHeartbeat(), true);
    assert.equal(received.length, 1);
    assert.deepEqual(JSON.parse(received[0].body), payload);
    assert.ok(typeof svc.getStatus().lastSentAt === 'number');

    // Opting out stops future heartbeats immediately
    await svc.updateSettings({ enabled: false });
    assert.equal(svc.getStatus().active, false);
    assert.equal(await svc.sendHeartbeat(), false);
    assert.equal(received.length, 1);

    // Network errors are swallowed silently
    const failingSvc = new TelemetryService({
      installId: id,
      enabled: true,
      endpoint: 'https://stats.graviton.dev/v1/ping',
      env: {},
      disableScheduler: true,
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    assert.equal(await failingSvc.sendHeartbeat(), false);

    svc.dispose();
    failingSvc.dispose();
  });

  it('persists installId and opt-out preference via GET/PUT /api/runtime/telemetry', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-tel-http-'));
    const dataDir = path.join(tmp, 'data');
    const fakeAgy = await writeFakeAgy(tmp);

    const server1 = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmp,
      agyBin: fakeAgy,
      dataDir,
      disableTelemetryScheduler: true,
    });

    let firstInstallId = '';
    try {
      const base = `http://127.0.0.1:${server1.port}`;
      const r1 = await fetch(`${base}/api/runtime/telemetry`);
      assert.equal(r1.status, 200);
      const st1 = (await r1.json()) as TelemetryStatus;
      assert.equal(st1.enabled, true);
      assert.equal(st1.endpointConfigured, true);
      assert.equal(st1.active, false);
      assert.equal(st1.disabledByEnv, 'test');
      assert.equal(isValidInstallId(st1.previewPayload.installId), true);
      firstInstallId = st1.previewPayload.installId;

      const bad = await fetch(`${base}/api/runtime/telemetry`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: 'nope' }),
      });
      assert.equal(bad.status, 400);

      const r2 = await fetch(`${base}/api/runtime/telemetry`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(r2.status, 200);
      const st2 = (await r2.json()) as TelemetryStatus;
      assert.equal(st2.enabled, false);
      assert.equal(st2.previewPayload.installId, firstInstallId);
    } finally {
      await server1.close();
    }

    // Verify persistence on disk and across restart
    const runtimeJson = JSON.parse(await readFile(path.join(dataDir, 'runtime.json'), 'utf8')) as {
      telemetry?: { enabled?: boolean; installId?: string };
    };
    assert.equal(runtimeJson.telemetry?.enabled, false);
    assert.equal(runtimeJson.telemetry?.installId, firstInstallId);

    const server2 = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmp,
      agyBin: fakeAgy,
      dataDir,
      disableTelemetryScheduler: true,
    });
    try {
      const r3 = await fetch(`http://127.0.0.1:${server2.port}/api/runtime/telemetry`);
      const st3 = (await r3.json()) as TelemetryStatus;
      assert.equal(st3.enabled, false);
      assert.equal(st3.previewPayload.installId, firstInstallId);
    } finally {
      await server2.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('delivers heartbeats end-to-end into the standalone SQLite collector and aggregates DAU/WAU/MAU', async () => {
    const collectorPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../tools/telemetry-collector/server.mjs',
    );
    const { createCollectorServer } = (await import(pathToFileURL(collectorPath).href)) as {
      createCollectorServer: (opts: { dbPath: string; statsToken: string }) => {
        server: import('node:http').Server;
        close: () => Promise<void>;
      };
    };
    const collector = createCollectorServer({
      dbPath: ':memory:',
      statsToken: 'secret-stats-token',
    });

    await new Promise<void>((resolve) => collector.server.listen(0, '127.0.0.1', resolve));
    const addr = collector.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      const idA = generateInstallId();
      const idB = generateInstallId();

      const svcA = new TelemetryService({
        installId: idA,
        enabled: true,
        endpoint: `${base}/v1/ping`,
        env: {},
        version: '0.3.2',
        platform: 'linux',
        arch: 'x64',
        nodeVersion: '24.22.3',
        disableScheduler: true,
      });
      const svcB = new TelemetryService({
        installId: idB,
        enabled: true,
        endpoint: `${base}/v1/ping`,
        env: {},
        version: '0.3.3',
        platform: 'darwin',
        arch: 'arm64',
        nodeVersion: '22.10.0',
        disableScheduler: true,
      });

      // Duplicate ping from install A on the same day should deduplicate in DAU
      assert.equal(await svcA.sendHeartbeat(), true);
      assert.equal(await svcA.sendHeartbeat(), true);
      assert.equal(await svcB.sendHeartbeat(), true);

      // Invalid ping payload is rejected
      const invalidRes = await fetch(`${base}/v1/ping`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installId: 'not-a-uuid', version: '0.3.2' }),
      });
      assert.equal(invalidRes.status, 400);

      // /v1/stats requires Bearer auth
      const unauth = await fetch(`${base}/v1/stats`);
      assert.equal(unauth.status, 401);

      const authRes = await fetch(`${base}/v1/stats`, {
        headers: { Authorization: 'Bearer secret-stats-token' },
      });
      assert.equal(authRes.status, 200);
      const stats = (await authRes.json()) as {
        totalInstalls: number;
        dau: number;
        wau: number;
        mau: number;
        newLast7d: number;
        byVersion: Array<{ version: string; installs: number }>;
        byOs: Array<{ os: string; installs: number }>;
        byArch: Array<{ arch: string; installs: number }>;
        dailySeries: Array<{ day: string; active: number }>;
      };

      assert.equal(stats.totalInstalls, 2);
      assert.equal(stats.dau, 2);
      assert.equal(stats.wau, 2);
      assert.equal(stats.mau, 2);
      assert.equal(stats.newLast7d, 2);
      assert.equal(stats.byVersion.length, 2);
      assert.equal(stats.byOs.length, 2);
      assert.equal(stats.byArch.length, 2);
      assert.equal(stats.dailySeries.length, 1);
      assert.equal(stats.dailySeries[0].active, 2);

      svcA.dispose();
      svcB.dispose();
    } finally {
      await collector.close();
    }
  });
});

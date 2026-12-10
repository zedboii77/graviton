import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import type { ServerEvent, SystemResourcesSnapshot } from '@graviton/shared';
import {
  SystemMetricsService,
  computeCpuPercent,
  computeStorageMetrics,
  parseLinuxMemInfo,
  resolveLinuxMountPoint,
  sumCpuTicks,
} from '../services/system-metrics.js';
import { startServer } from '../index.js';
import { writeFakeAgy } from './fake-agy.js';

function makeCpu(user: number, sys: number, idle: number): os.CpuInfo {
  return {
    model: 'Test CPU',
    speed: 3000,
    times: { user, nice: 0, sys, idle, irq: 0 },
  };
}

describe('SystemMetricsService', () => {
  it('computes CPU usage percentage from tick deltas', () => {
    const prev = sumCpuTicks([makeCpu(100, 50, 850), makeCpu(100, 50, 850)]);
    const curr = sumCpuTicks([makeCpu(150, 100, 950), makeCpu(150, 100, 950)]);
    // Per core: totalDelta = 200, idleDelta = 100 -> 50% busy
    assert.equal(computeCpuPercent(prev, curr), 50);
    // Zero delta falls back to previous known percentage
    assert.equal(computeCpuPercent(curr, curr, 42.5), 42.5);
  });

  it('parses Linux /proc/meminfo using MemAvailable and falls back cleanly', () => {
    const withAvailable = [
      'MemTotal:       16000000 kB',
      'MemFree:         1000000 kB',
      'MemAvailable:   10000000 kB',
      'Buffers:          500000 kB',
      'Cached:          8500000 kB',
    ].join('\n');
    const parsed = parseLinuxMemInfo(withAvailable);
    assert.ok(parsed);
    assert.equal(parsed.totalBytes, 16_000_000 * 1024);
    assert.equal(parsed.availableBytes, 10_000_000 * 1024);
    assert.equal(parsed.usedBytes, 6_000_000 * 1024);
    assert.equal(parsed.usagePercent, 37.5);

    const withoutAvailable = [
      'MemTotal:       8000000 kB',
      'MemFree:        2000000 kB',
      'Buffers:         500000 kB',
      'Cached:         1500000 kB',
    ].join('\n');
    const fallback = parseLinuxMemInfo(withoutAvailable);
    assert.ok(fallback);
    assert.equal(fallback.availableBytes, 4_000_000 * 1024);
    assert.equal(fallback.usagePercent, 50);

    assert.equal(parseLinuxMemInfo('invalid'), null);
  });

  it('resolves longest matching Linux mount point including escaped spaces', () => {
    const mounts = [
      '/dev/sda1 / ext4 rw 0 0',
      '/dev/sdb1 /mnt/data ext4 rw 0 0',
      '/dev/sdc1 /mnt/my\\040drive ext4 rw 0 0',
    ].join('\n');
    assert.equal(resolveLinuxMountPoint('/root/Projects/graviton', mounts), '/');
    assert.equal(resolveLinuxMountPoint('/mnt/data/projects', mounts), '/mnt/data');
    assert.equal(resolveLinuxMountPoint('/mnt/my drive/work', mounts), '/mnt/my drive');
  });

  it('computes storage bytes and df-compatible usage percentage', () => {
    const metrics = computeStorageMetrics('/', {
      bsize: 4096,
      frsize: 4096,
      blocks: 1000,
      bfree: 250,
      bavail: 200,
    });
    assert.ok(metrics);
    assert.equal(metrics.path, '/');
    assert.equal(metrics.totalBytes, 1000 * 4096);
    assert.equal(metrics.usedBytes, 750 * 4096);
    assert.equal(metrics.availableBytes, 200 * 4096);
    // used / (used + available) = 750 / 950 = 78.9%
    assert.equal(metrics.usagePercent, 78.9);
  });

  it('samples live CPU/RAM/storage and caches storage between refresh intervals', async () => {
    let clock = 10_000;
    let cpuTick = 0;
    let statCalls = 0;
    const cpuSeq = [
      [makeCpu(100, 0, 900)],
      [makeCpu(130, 20, 950)], // delta: busy=50, total=100 -> 50%
      [makeCpu(140, 20, 1040)], // delta: busy=10, total=100 -> 10%
    ];

    const svc = new SystemMetricsService({
      storagePath: '/workspace',
      storageRefreshMs: 10_000,
      minSampleIntervalMs: 0,
      platform: 'linux',
      now: () => clock,
      getCpus: () => cpuSeq[Math.min(cpuTick++, cpuSeq.length - 1)],
      getLoadAvg: () => [1.234, 0.9, 0.5],
      readMemInfo: async () => 'MemTotal: 1000000 kB\nMemAvailable: 250000 kB\n',
      readMounts: async () => '/dev/root / ext4 rw 0 0\n',
      statFs: async () => {
        statCalls += 1;
        return { bsize: 4096, frsize: 4096, blocks: 1000, bfree: 400, bavail: 400 };
      },
    });

    const first = await svc.getSnapshot();
    assert.equal(first.cpu.usagePercent, 50);
    assert.equal(first.cpu.cores, 1);
    assert.equal(first.cpu.loadAvg1m, 1.23);
    assert.equal(first.memory.usagePercent, 75);
    assert.equal(first.storage?.usagePercent, 60);
    assert.equal(statCalls, 1);

    clock += 2_000;
    const second = await svc.getSnapshot();
    assert.equal(second.cpu.usagePercent, 10);
    assert.equal(statCalls, 1, 'storage should stay cached within storageRefreshMs');

    clock += 10_000;
    await svc.getSnapshot();
    assert.equal(statCalls, 2, 'storage should refresh after storageRefreshMs');

    svc.dispose();
  });

  it('exposes GET /api/runtime/resources and pushes system:resources on WebSocket connect', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-res-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-res-data-'));
    const fakeAgy = await writeFakeAgy(tmpData);
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      agyBin: fakeAgy,
      userHome: tmpData,
      disableTelemetryScheduler: true,
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const res = await fetch(`${base}/api/runtime/resources`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as SystemResourcesSnapshot;
      assert.ok(body.cpu.cores >= 1);
      assert.ok(body.cpu.usagePercent >= 0 && body.cpu.usagePercent <= 100);
      assert.ok(body.memory.totalBytes > 0);
      assert.ok(body.memory.usagePercent >= 0 && body.memory.usagePercent <= 100);
      assert.ok(body.storage && body.storage.totalBytes > 0);
      assert.ok(body.sampledAt > 0);

      // Verify WebSocket pushes initial `system:resources` event automatically on connect.
      const wsEvent = await new Promise<SystemResourcesSnapshot>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error('Timed out waiting for system:resources WebSocket event'));
        }, 5_000);
        ws.on('message', (raw) => {
          const evt = JSON.parse(raw.toString('utf8')) as ServerEvent;
          if (evt.type === 'system:resources') {
            clearTimeout(timeout);
            ws.close();
            resolve(evt.resources);
          }
        });
        ws.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });

      assert.ok(wsEvent.cpu.cores >= 1);
      assert.ok(wsEvent.memory.totalBytes > 0);
      assert.ok(wsEvent.storage && wsEvent.storage.totalBytes > 0);
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });
});

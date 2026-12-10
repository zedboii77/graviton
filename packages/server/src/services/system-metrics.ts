import { readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  CpuUsageMetrics,
  MemoryUsageMetrics,
  StorageUsageMetrics,
  SystemResourcesSnapshot,
} from '@graviton/shared';

export interface CpuTickTotals {
  idle: number;
  total: number;
}

export interface StatFsLike {
  bsize: number;
  frsize?: number;
  blocks: number;
  bfree: number;
  bavail: number;
}

export interface SystemMetricsServiceOptions {
  /** Filesystem path whose mount/partition is measured for storage usage. */
  storagePath?: string;
  /** Live polling interval while subscribers are active (default: 2000ms). */
  intervalMs?: number;
  /** Minimum interval between `statfs` storage checks (default: 10000ms). */
  storageRefreshMs?: number;
  /** Reuse the last snapshot if sampled within this window (default: 500ms). */
  minSampleIntervalMs?: number;
  /** Invoked whenever a periodic live sample completes. */
  onSample?: (snapshot: SystemResourcesSnapshot) => void;
  // Injectable overrides for deterministic unit testing:
  getCpus?: () => os.CpuInfo[];
  getLoadAvg?: () => number[];
  getTotalMem?: () => number;
  getFreeMem?: () => number;
  readMemInfo?: () => Promise<string | null>;
  readMounts?: () => Promise<string | null>;
  statFs?: (targetPath: string) => Promise<StatFsLike>;
  platform?: NodeJS.Platform;
  now?: () => number;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

export function sumCpuTicks(cpus: os.CpuInfo[]): CpuTickTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

export function computeCpuPercent(
  prev: CpuTickTotals | null,
  curr: CpuTickTotals,
  fallbackPercent?: number,
): number {
  if (prev) {
    const totalDelta = curr.total - prev.total;
    const idleDelta = curr.idle - prev.idle;
    if (totalDelta > 0) {
      const busyDelta = Math.max(0, totalDelta - Math.max(0, idleDelta));
      return clampPercent((busyDelta / totalDelta) * 100);
    }
    if (fallbackPercent !== undefined) {
      return clampPercent(fallbackPercent);
    }
  }
  if (curr.total > 0) {
    const busy = Math.max(0, curr.total - curr.idle);
    return clampPercent((busy / curr.total) * 100);
  }
  return 0;
}

/**
 * Parses Linux `/proc/meminfo` so RAM usage matches `free -h` / `htop`
 * (excluding reclaimable page cache & buffers instead of raw `os.freemem()`).
 */
export function parseLinuxMemInfo(content: string): MemoryUsageMetrics | null {
  const valuesKb = new Map<string, number>();
  for (const line of content.split('\n')) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i.exec(line.trim());
    if (match) {
      valuesKb.set(match[1], Number(match[2]));
    }
  }

  const totalKb = valuesKb.get('MemTotal');
  if (!totalKb || !Number.isFinite(totalKb) || totalKb <= 0) {
    return null;
  }

  let availableKb = valuesKb.get('MemAvailable');
  if (availableKb === undefined) {
    const freeKb = valuesKb.get('MemFree') ?? 0;
    const buffersKb = valuesKb.get('Buffers') ?? 0;
    const cachedKb = valuesKb.get('Cached') ?? 0;
    const reclaimableKb = valuesKb.get('SReclaimable') ?? 0;
    availableKb = freeKb + buffersKb + cachedKb + reclaimableKb;
  }

  const totalBytes = totalKb * 1024;
  const availableBytes = Math.min(totalBytes, Math.max(0, availableKb * 1024));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usagePercent = totalBytes > 0 ? clampPercent((usedBytes / totalBytes) * 100) : 0;

  return {
    usedBytes,
    totalBytes,
    availableBytes,
    usagePercent,
  };
}

/**
 * Resolves the mount point containing `targetPath` from Linux `/proc/mounts`.
 */
export function resolveLinuxMountPoint(targetPath: string, mountsContent: string): string {
  const normalizedTarget = path.resolve(targetPath);
  let bestMatch = '/';
  for (const line of mountsContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    // Unescape octal sequences used by /proc/mounts (e.g. \040 for space).
    const mountPoint = parts[1].replace(/\\([0-7]{3})/g, (_, oct: string) =>
      String.fromCharCode(Number.parseInt(oct, 8)),
    );
    if (!mountPoint.startsWith('/')) continue;
    const matches =
      mountPoint === '/' ||
      normalizedTarget === mountPoint ||
      normalizedTarget.startsWith(mountPoint.endsWith('/') ? mountPoint : `${mountPoint}/`);
    if (matches && mountPoint.length > bestMatch.length) {
      bestMatch = mountPoint;
    }
  }
  return bestMatch;
}

export function computeStorageMetrics(displayPath: string, stat: StatFsLike): StorageUsageMetrics | undefined {
  const blockSize = Number(stat.frsize || stat.bsize || 0);
  const totalBlocks = Number(stat.blocks || 0);
  const freeBlocks = Number(stat.bfree || 0);
  const availBlocks = Number(stat.bavail || 0);
  if (!Number.isFinite(blockSize) || blockSize <= 0 || !Number.isFinite(totalBlocks) || totalBlocks <= 0) {
    return undefined;
  }

  const totalBytes = totalBlocks * blockSize;
  const usedBlocks = Math.max(0, totalBlocks - freeBlocks);
  const usedBytes = usedBlocks * blockSize;
  const availableBytes = Math.max(0, availBlocks * blockSize);
  // Match `df` usage calculation: used / (used + available) accounts for root-reserved blocks on ext4.
  const effectiveTotal = usedBytes + availableBytes;
  const usagePercent =
    effectiveTotal > 0
      ? clampPercent((usedBytes / effectiveTotal) * 100)
      : totalBytes > 0
        ? clampPercent((usedBytes / totalBytes) * 100)
        : 0;

  return {
    path: displayPath,
    usedBytes,
    totalBytes,
    availableBytes,
    usagePercent,
  };
}

export class SystemMetricsService {
  private readonly storagePath: string;
  private readonly intervalMs: number;
  private readonly storageRefreshMs: number;
  private readonly minSampleIntervalMs: number;
  private readonly onSample?: (snapshot: SystemResourcesSnapshot) => void;
  private readonly getCpus: () => os.CpuInfo[];
  private readonly getLoadAvg: () => number[];
  private readonly getTotalMem: () => number;
  private readonly getFreeMem: () => number;
  private readonly readMemInfo: () => Promise<string | null>;
  private readonly readMounts: () => Promise<string | null>;
  private readonly statFs: (targetPath: string) => Promise<StatFsLike>;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;

  private prevCpuTicks: CpuTickTotals | null = null;
  private lastCpuPercent: number | undefined;
  private lastSnapshot: SystemResourcesSnapshot | null = null;
  private lastStorage: StorageUsageMetrics | undefined;
  private lastStorageAt = 0;
  private resolvedMountPath: string | null = null;
  private inFlight: Promise<SystemResourcesSnapshot> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: SystemMetricsServiceOptions = {}) {
    this.storagePath = options.storagePath || process.cwd() || '/';
    this.intervalMs = Math.max(500, options.intervalMs ?? 2_000);
    this.storageRefreshMs = Math.max(1_000, options.storageRefreshMs ?? 10_000);
    this.minSampleIntervalMs = Math.max(0, options.minSampleIntervalMs ?? 500);
    this.onSample = options.onSample;
    this.getCpus = options.getCpus ?? (() => os.cpus());
    this.getLoadAvg = options.getLoadAvg ?? (() => os.loadavg());
    this.getTotalMem = options.getTotalMem ?? (() => os.totalmem());
    this.getFreeMem = options.getFreeMem ?? (() => os.freemem());
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? (() => Date.now());
    this.readMemInfo =
      options.readMemInfo ??
      (async () => {
        try {
          return await readFile('/proc/meminfo', 'utf8');
        } catch {
          return null;
        }
      });
    this.readMounts =
      options.readMounts ??
      (async () => {
        try {
          return await readFile('/proc/mounts', 'utf8');
        } catch {
          return null;
        }
      });
    this.statFs = options.statFs ?? ((targetPath) => statfs(targetPath));

    // Seed CPU baseline so the first requested snapshot already reflects a live delta.
    try {
      const initialCpus = this.getCpus();
      if (initialCpus.length > 0) {
        this.prevCpuTicks = sumCpuTicks(initialCpus);
      }
    } catch {
      // ignore baseline errors
    }
  }

  /** Start periodic live sampling (idempotent). */
  start(): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => {
      if (this.disposed) return;
      void this.sample(false)
        .then((snapshot) => {
          if (!this.disposed) {
            this.onSample?.(snapshot);
          }
        })
        .catch(() => {
          // ignore transient sampling errors
        });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** Stop periodic live sampling while keeping service reusable when clients reconnect. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Permanently stop all timers on server shutdown. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  /** Returns the latest system resource snapshot (reusing recent reading within `minSampleIntervalMs`). */
  async getSnapshot(force = false): Promise<SystemResourcesSnapshot> {
    if (
      !force &&
      this.lastSnapshot &&
      this.now() - this.lastSnapshot.sampledAt < this.minSampleIntervalMs
    ) {
      return this.lastSnapshot;
    }
    return this.sample(force);
  }

  private async sample(forceStorage = false): Promise<SystemResourcesSnapshot> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const task = this.collectSnapshot(forceStorage).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  private async collectSnapshot(forceStorage: boolean): Promise<SystemResourcesSnapshot> {
    const sampledAt = this.now();
    const cpu = this.sampleCpu();
    const [memory, storage] = await Promise.all([
      this.sampleMemory(),
      this.sampleStorage(sampledAt, forceStorage),
    ]);

    const snapshot: SystemResourcesSnapshot = {
      cpu,
      memory,
      ...(storage ? { storage } : {}),
      sampledAt,
    };
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  private sampleCpu(): CpuUsageMetrics {
    const cpus = this.getCpus();
    const cores = Math.max(1, cpus.length);
    const currTicks = sumCpuTicks(cpus);
    const usagePercent = computeCpuPercent(this.prevCpuTicks, currTicks, this.lastCpuPercent);
    this.prevCpuTicks = currTicks;
    this.lastCpuPercent = usagePercent;

    let loadAvg1m: number | undefined;
    if (this.platform !== 'win32') {
      const load = this.getLoadAvg()[0];
      if (typeof load === 'number' && Number.isFinite(load)) {
        loadAvg1m = Math.round(load * 100) / 100;
      }
    }

    return {
      usagePercent,
      cores,
      ...(loadAvg1m !== undefined ? { loadAvg1m } : {}),
    };
  }

  private async sampleMemory(): Promise<MemoryUsageMetrics> {
    if (this.platform === 'linux') {
      const raw = await this.readMemInfo();
      if (raw) {
        const parsed = parseLinuxMemInfo(raw);
        if (parsed) return parsed;
      }
    }

    const totalBytes = Math.max(0, this.getTotalMem());
    const availableBytes = Math.min(totalBytes, Math.max(0, this.getFreeMem()));
    const usedBytes = Math.max(0, totalBytes - availableBytes);
    const usagePercent = totalBytes > 0 ? clampPercent((usedBytes / totalBytes) * 100) : 0;

    return {
      usedBytes,
      totalBytes,
      availableBytes,
      usagePercent,
    };
  }

  private async sampleStorage(nowMs: number, force: boolean): Promise<StorageUsageMetrics | undefined> {
    if (!force && this.lastStorage && nowMs - this.lastStorageAt < this.storageRefreshMs) {
      return this.lastStorage;
    }

    const displayPath = await this.getDisplayMountPath();
    const candidates = [this.storagePath, path.parse(path.resolve(this.storagePath)).root || '/'];
    for (const candidate of candidates) {
      try {
        const stat = await this.statFs(candidate);
        const metrics = computeStorageMetrics(displayPath, stat);
        if (metrics) {
          this.lastStorage = metrics;
          this.lastStorageAt = nowMs;
          return metrics;
        }
      } catch {
        // try next fallback path
      }
    }
    return this.lastStorage;
  }

  private async getDisplayMountPath(): Promise<string> {
    if (this.resolvedMountPath) return this.resolvedMountPath;
    if (this.platform === 'linux') {
      const mounts = await this.readMounts();
      if (mounts) {
        this.resolvedMountPath = resolveLinuxMountPoint(this.storagePath, mounts);
        return this.resolvedMountPath;
      }
    }
    this.resolvedMountPath = path.parse(path.resolve(this.storagePath)).root || '/';
    return this.resolvedMountPath;
  }
}

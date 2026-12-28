/**
 * Anonymous, opt-out daily server heartbeat for counting active Graviton installations.
 *
 * - Sends ONLY: `{ installId, version, os, arch, node }` — zero prompts, paths, emails,
 *   tokens, hostnames, or raw IP persistence.
 * - Respects `DO_NOT_TRACK=1`, `GRAVITON_TELEMETRY=0`, `CI`, and test environments.
 * - Stays dormant while `DEFAULT_TELEMETRY_ENDPOINT` is empty/placeholder unless
 *   `GRAVITON_TELEMETRY_URL` is configured.
 * - Fire-and-forget with a short timeout; network errors are silently swallowed so
 *   telemetry never delays startup or clutters logs.
 */
import { randomUUID } from 'node:crypto';
import type { TelemetryPayload, TelemetrySettings, TelemetryStatus } from '@graviton/shared';
import { SERVER_VERSION } from '../version.js';

/**
 * Default Graviton telemetry collector URL (Cloudflare Worker + D1).
 * Can always be overridden with the `GRAVITON_TELEMETRY_URL` environment variable,
 * or disabled via `GRAVITON_TELEMETRY=0`, `DO_NOT_TRACK=1`, or Settings → System and updates.
 */
export const DEFAULT_TELEMETRY_ENDPOINT = 'https://telemetry.gravitonsite.web.id/v1/ping';

const INITIAL_PING_DELAY_MS = 30_000; // 30s after server startup
const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PING_TIMEOUT_MS = 3_000;

export const UUID_V4_LIKE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidInstallId(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_LIKE_RE.test(value.trim());
}

export function generateInstallId(): string {
  return randomUUID();
}

function isTruthyEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function isFalsyEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'no' || v === 'off';
}

/**
 * Returns the reason telemetry is disabled by environment variables / execution context,
 * or `undefined` when environment permits telemetry.
 */
export function detectTelemetryEnvOptOut(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (isTruthyEnv(env.DO_NOT_TRACK)) return 'DO_NOT_TRACK=1';
  if (isFalsyEnv(env.GRAVITON_TELEMETRY)) return 'GRAVITON_TELEMETRY=0';
  if (isTruthyEnv(env.CI)) return 'CI';
  if (env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT)) return 'test';
  return undefined;
}

/**
 * Validates and resolves the active collector URL.
 * Returns `null` when empty, invalid, or still using an example placeholder hostname.
 */
export function resolveTelemetryEndpoint(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = (override ?? env.GRAVITON_TELEMETRY_URL ?? DEFAULT_TELEMETRY_ENDPOINT).trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'example.com' || host.endsWith('.example.com') || host.includes('placeholder')) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function buildTelemetryPayload(opts: {
  installId: string;
  version?: string;
  platform?: string;
  arch?: string;
  nodeVersion?: string;
}): TelemetryPayload {
  const rawNode = (opts.nodeVersion ?? process.versions.node ?? '').trim();
  const nodeMajor = rawNode.split('.')[0] || '0';
  return {
    installId: opts.installId,
    version: (opts.version ?? SERVER_VERSION).trim() || '0.0.0',
    os: (opts.platform ?? process.platform).trim() || 'unknown',
    arch: (opts.arch ?? process.arch).trim() || 'unknown',
    node: nodeMajor,
  };
}

export interface TelemetryServiceOptions {
  installId: string;
  /** Persisted opt-out preference (defaults to true). */
  enabled?: boolean;
  /** Override collector endpoint URL (defaults to GRAVITON_TELEMETRY_URL / DEFAULT_TELEMETRY_ENDPOINT). */
  endpoint?: string;
  /** Override process.env (useful in tests). */
  env?: NodeJS.ProcessEnv;
  /** Override running version / platform info (useful in tests). */
  version?: string;
  platform?: string;
  arch?: string;
  nodeVersion?: string;
  /** Skip automatic timers (useful in unit tests). */
  disableScheduler?: boolean;
  initialDelayMs?: number;
  intervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onSettingsChanged?: (settings: TelemetrySettings) => Promise<void> | void;
}

export class TelemetryService {
  private readonly installId: string;
  private enabled: boolean;
  private readonly endpoint: string | null;
  private readonly disabledByEnv: string | undefined;
  private readonly payload: TelemetryPayload;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly initialDelayMs: number;
  private readonly intervalMs: number;
  private readonly disableScheduler: boolean;
  private readonly onSettingsChanged?: (settings: TelemetrySettings) => Promise<void> | void;

  private lastSentAt: number | undefined;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private activeAbort: AbortController | null = null;
  private disposed = false;

  constructor(opts: TelemetryServiceOptions) {
    this.installId = isValidInstallId(opts.installId) ? opts.installId.trim() : generateInstallId();
    this.enabled = opts.enabled !== false;
    const env = opts.env ?? process.env;
    this.disabledByEnv = detectTelemetryEnvOptOut(env);
    this.endpoint = resolveTelemetryEndpoint(opts.endpoint, env);
    this.payload = buildTelemetryPayload({
      installId: this.installId,
      version: opts.version,
      platform: opts.platform,
      arch: opts.arch,
      nodeVersion: opts.nodeVersion,
    });
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? PING_TIMEOUT_MS;
    this.initialDelayMs = opts.initialDelayMs ?? INITIAL_PING_DELAY_MS;
    this.intervalMs = opts.intervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.disableScheduler = Boolean(opts.disableScheduler);
    this.onSettingsChanged = opts.onSettingsChanged;

    if (!this.disableScheduler && this.isActive()) {
      this.startSchedule();
    }
  }

  isActive(): boolean {
    return !this.disposed && this.enabled && !this.disabledByEnv && Boolean(this.endpoint);
  }

  getInstallId(): string {
    return this.installId;
  }

  getStatus(): TelemetryStatus {
    return {
      enabled: this.enabled,
      active: this.isActive(),
      ...(this.disabledByEnv ? { disabledByEnv: this.disabledByEnv } : {}),
      endpointConfigured: Boolean(this.endpoint),
      previewPayload: { ...this.payload },
      ...(this.lastSentAt !== undefined ? { lastSentAt: this.lastSentAt } : {}),
    };
  }

  async updateSettings(patch: Partial<TelemetrySettings>): Promise<TelemetryStatus> {
    if (typeof patch.enabled === 'boolean' && patch.enabled !== this.enabled) {
      this.enabled = patch.enabled;
      await this.onSettingsChanged?.({ enabled: this.enabled });
      if (this.isActive()) {
        if (!this.disableScheduler) this.startSchedule();
      } else {
        this.stopSchedule();
      }
    }
    return this.getStatus();
  }

  /** Sends one anonymous heartbeat ping if telemetry is currently active. Never throws. */
  async sendHeartbeat(): Promise<boolean> {
    if (!this.isActive() || !this.endpoint) return false;

    const controller = new AbortController();
    this.activeAbort = controller;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': `graviton/${this.payload.version}`,
        },
        body: JSON.stringify(this.payload),
        signal: controller.signal,
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) {
        this.lastSentAt = Date.now();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  private startSchedule(): void {
    this.stopSchedule();
    if (this.disposed || !this.isActive()) return;

    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.sendHeartbeat();
    }, this.initialDelayMs);
    this.initialTimer.unref?.();

    this.intervalTimer = setInterval(() => {
      void this.sendHeartbeat();
    }, this.intervalMs);
    this.intervalTimer.unref?.();
  }

  private stopSchedule(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopSchedule();
  }
}

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AccountQuotaSnapshot,
  QuotaBucket,
  QuotaGroup,
  QuotaWindow,
} from '@graviton/shared';
import {
  agyAuthConfigIssue,
  buildAgySpawnEnv,
  prepareAgyProfile,
  resolveAgyProfile,
  type AgyAuthConfig,
  type AgyProfile,
} from './agy-profile.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const EPOCH_CUTOFF_MS = Date.UTC(1971, 0, 1);

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function classifyWindow(rawWindow: unknown, id: string, name: string): QuotaWindow {
  const w = typeof rawWindow === 'string' ? rawWindow.trim().toLowerCase() : '';
  if (w === '5h' || w === 'five_hour' || w === 'five-hour') return '5h';
  if (w === 'weekly' || w === 'week' || w === '7d') return 'weekly';
  const combined = `${id} ${name}`.toLowerCase();
  if (/(5h|5[- ]?hour|five[- ]?hour)/.test(combined)) return '5h';
  if (/week/.test(combined)) return 'weekly';
  return 'other';
}

function normalizeResetTime(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < EPOCH_CUTOFF_MS) return undefined;
  return new Date(ms).toISOString();
}

const WINDOW_RANK: Record<QuotaWindow, number> = {
  '5h': 0,
  weekly: 1,
  other: 2,
};

function sortBuckets(buckets: QuotaBucket[]): QuotaBucket[] {
  return [...buckets].sort((a, b) => WINDOW_RANK[a.window] - WINDOW_RANK[b.window]);
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');
}

/**
 * Parses `agy usage --json` (1.5.22+), `agy -p /usage --output-format json`, or plain TSV
 * `/usage` output into a normalized `AccountQuotaSnapshot`.
 */
export function parseAgyUsageOutput(
  stdout: string,
  accountTier?: string,
  now: number = Date.now(),
): AccountQuotaSnapshot {
  const clean = stripAnsi(stdout).replace(/^\uFEFF/, '').trim();
  if (!clean) {
    return {
      available: false,
      ...(accountTier ? { accountTier } : {}),
      groups: [],
      fetchedAt: now,
      error: 'No quota data returned by agy.',
    };
  }

  // 1. Structured JSON envelope from `agy usage --json` or `agy -p /usage --output-format json`
  if (clean.startsWith('{')) {
    try {
      type RawQuotaGroup = {
        name?: string;
        description?: string;
        buckets?: Array<{
          id?: string;
          name?: string;
          description?: string;
          window?: string;
          remaining_fraction?: number;
          remainingFraction?: number;
          reset_time?: string;
          resetTime?: string;
        }>;
      };
      const parsed = JSON.parse(clean) as {
        status?: string;
        error?: string;
        response?: string;
        description?: string;
        groups?: RawQuotaGroup[];
        data?: {
          description?: string;
          groups?: RawQuotaGroup[];
        };
        command?: {
          name?: string;
          data?: {
            description?: string;
            groups?: RawQuotaGroup[];
          };
        };
      };

      if (parsed.status && parsed.status.toUpperCase() !== 'SUCCESS') {
        return {
          available: false,
          ...(accountTier ? { accountTier } : {}),
          groups: [],
          fetchedAt: now,
          error: parsed.error || 'Could not load account quota.',
        };
      }

      const rawGroups = parsed.command?.data?.groups ?? parsed.data?.groups ?? parsed.groups;
      const rawDescription =
        parsed.command?.data?.description ?? parsed.data?.description ?? parsed.description;
      if (Array.isArray(rawGroups) && rawGroups.length > 0) {
        const groups: QuotaGroup[] = [];
        for (const g of rawGroups) {
          if (!g || typeof g.name !== 'string' || !g.name.trim()) continue;
          const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
          const buckets: QuotaBucket[] = [];
          for (const b of rawBuckets) {
            if (!b) continue;
            const rawFrac =
              typeof b.remaining_fraction === 'number'
                ? b.remaining_fraction
                : typeof b.remainingFraction === 'number'
                  ? b.remainingFraction
                  : Number.NaN;
            if (!Number.isFinite(rawFrac)) continue;
            const id = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : `${g.name}-${buckets.length}`;
            const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : id;
            const resetTime = normalizeResetTime(b.reset_time ?? b.resetTime);
            buckets.push({
              id,
              name,
              window: classifyWindow(b.window, id, name),
              remainingFraction: clampFraction(rawFrac),
              ...(resetTime ? { resetTime } : {}),
              ...(typeof b.description === 'string' && b.description.trim()
                ? { description: b.description.trim() }
                : {}),
            });
          }
          if (buckets.length > 0) {
            groups.push({
              name: g.name.trim(),
              ...(typeof g.description === 'string' && g.description.trim()
                ? { description: g.description.trim() }
                : {}),
              buckets: sortBuckets(buckets),
            });
          }
        }

        if (groups.length > 0) {
          return {
            available: true,
            ...(accountTier ? { accountTier } : {}),
            ...(typeof rawDescription === 'string' && rawDescription.trim()
              ? { description: rawDescription.trim() }
              : {}),
            groups,
            fetchedAt: now,
          };
        }
      }

      if (typeof parsed.response === 'string' && parsed.response.trim()) {
        return parseAgyUsageTsv(parsed.response, accountTier, now);
      }
    } catch {
      // Fall through to TSV parser
    }
  }

  return parseAgyUsageTsv(clean, accountTier, now);
}

function parseAgyUsageTsv(
  text: string,
  accountTier?: string,
  now: number = Date.now(),
): AccountQuotaSnapshot {
  const byGroup = new Map<string, QuotaBucket[]>();
  const order: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [groupName, bucketName, pctRaw, resetRaw] = cols;
    const pctMatch = pctRaw.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!groupName || !bucketName || !pctMatch) continue;
    const pct = Number.parseFloat(pctMatch[1]);
    if (!Number.isFinite(pct)) continue;

    let list = byGroup.get(groupName);
    if (!list) {
      list = [];
      byGroup.set(groupName, list);
      order.push(groupName);
    }
    const win = classifyWindow(undefined, bucketName, bucketName);
    const resetTime = normalizeResetTime(resetRaw);
    list.push({
      id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${win}`,
      name: bucketName,
      window: win,
      remainingFraction: clampFraction(pct / 100),
      ...(resetTime ? { resetTime } : {}),
    });
  }

  const groups: QuotaGroup[] = order
    .map((name) => ({ name, buckets: sortBuckets(byGroup.get(name) ?? []) }))
    .filter((g) => g.buckets.length > 0);

  if (groups.length === 0) {
    return {
      available: false,
      ...(accountTier ? { accountTier } : {}),
      groups: [],
      fetchedAt: now,
      error: 'Could not parse quota response from agy.',
    };
  }

  return {
    available: true,
    ...(accountTier ? { accountTier } : {}),
    groups,
    fetchedAt: now,
  };
}

/**
 * Prepares a profile-scoped home directory whose `.gemini/antigravity-cli` points to
 * Graviton's own `antigravity-acp` profile directory so `agy -p /usage` queries
 * the exact same account without copying or reading any credentials.
 */
async function ensureQuotaHome(profile: AgyProfile): Promise<string> {
  const quotaHome = path.join(profile.geminiHome, '.quota-home');
  const dotGemini = path.join(quotaHome, '.gemini');
  const linkPath = path.join(dotGemini, 'antigravity-cli');
  await fs.mkdir(dotGemini, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.chmod(quotaHome, 0o700).catch(() => undefined);
    await fs.chmod(dotGemini, 0o700).catch(() => undefined);
  }
  const target = path.resolve(profile.acpDirectory);
  let existing: string | undefined;
  try {
    existing = path.resolve(path.dirname(linkPath), await fs.readlink(linkPath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      await fs.rm(linkPath, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (existing !== target) {
    if (existing !== undefined) {
      await fs.rm(linkPath, { force: true }).catch(() => undefined);
    }
    await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  }
  return quotaHome;
}

export interface QuotaServiceOptions {
  agyBin: () => string;
  isAgyInstalled: () => boolean;
  profileDir: string | (() => string);
  getAuth: () => AgyAuthConfig;
  getAccountTier?: () => string | undefined;
  userHome?: string;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  cacheTtlMs?: number;
}

export class QuotaService {
  private cached?: AccountQuotaSnapshot;
  private inFlight?: Promise<AccountQuotaSnapshot>;
  private generation = 0;
  private readonly supportsUsageJsonByBin = new Map<string, boolean>();

  constructor(private readonly options: QuotaServiceOptions) {}

  invalidate(): void {
    this.generation += 1;
    this.cached = undefined;
    this.inFlight = undefined;
  }

  async getQuota(forceRefresh = false): Promise<AccountQuotaSnapshot> {
    const ttl = this.options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    if (!forceRefresh && this.cached && Date.now() - this.cached.fetchedAt < ttl) {
      return this.cached;
    }
    if (!forceRefresh && this.inFlight) return this.inFlight;

    const gen = this.generation;
    const promise = this.fetchQuotaNow()
      .then((snap) => {
        if (this.generation === gen) {
          this.cached = snap;
        }
        return snap;
      })
      .finally(() => {
        if (this.inFlight === promise) this.inFlight = undefined;
      });

    this.inFlight = promise;
    return promise;
  }

  private async fetchQuotaNow(): Promise<AccountQuotaSnapshot> {
    const now = Date.now();
    const accountTier = this.options.getAccountTier?.();
    if (!this.options.isAgyInstalled()) {
      return {
        available: false,
        groups: [],
        fetchedAt: now,
        error: 'Antigravity CLI (agy) is not installed.',
      };
    }

    const auth = this.options.getAuth();
    if (
      auth.authMethod === 'gemini-api-key' ||
      auth.authMethod === 'agent-platform' ||
      auth.authMethod === 'openai-compatible'
    ) {
      return {
        available: false,
        ...(accountTier ? { accountTier } : {}),
        groups: [],
        fetchedAt: now,
        error: 'Account quota applies to Google account and Gemini Enterprise plans.',
      };
    }

    const configIssue = agyAuthConfigIssue(auth);
    if (configIssue) {
      return {
        available: false,
        ...(accountTier ? { accountTier } : {}),
        groups: [],
        fetchedAt: now,
        error: configIssue,
      };
    }

    const baseEnv = this.options.baseEnv ?? process.env;
    const rawProfileDir =
      typeof this.options.profileDir === 'function' ? this.options.profileDir() : this.options.profileDir;
    const profile = resolveAgyProfile(rawProfileDir, baseEnv);
    await prepareAgyProfile({ profile, auth, userHome: this.options.userHome });
    const quotaHome = await ensureQuotaHome(profile);

    const spawnEnv = buildAgySpawnEnv(baseEnv, profile, auth);
    spawnEnv.HOME = quotaHome;
    if (process.platform === 'win32') {
      spawnEnv.USERPROFILE = quotaHome;
    }
    spawnEnv.GEMINI_HOME = path.join(quotaHome, '.gemini');
    spawnEnv.NO_COLOR = '1';
    spawnEnv.FORCE_COLOR = '0';

    const execOpts = {
      timeout: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: spawnEnv,
    };

    const agyBin = this.options.agyBin();
    const runUsageArgs = async (
      args: string[],
    ): Promise<{ snapshot?: AccountQuotaSnapshot; authError?: boolean; unsupported?: boolean }> => {
      try {
        const { stdout } = await execFileAsync(agyBin, args, execOpts);
        const parsed = parseAgyUsageOutput(stdout ?? '', accountTier, Date.now());
        return { snapshot: parsed };
      } catch (err: unknown) {
        const execErr = err as { stdout?: string; stderr?: string; message?: string };
        const stdout = typeof execErr?.stdout === 'string' ? execErr.stdout : '';
        const stderr = typeof execErr?.stderr === 'string' ? execErr.stderr : '';
        if (stdout.trim()) {
          const parsed = parseAgyUsageOutput(stdout, accountTier, Date.now());
          if (parsed.available) return { snapshot: parsed };
        }
        const combined = `${stderr}\n${execErr?.message ?? ''}`;
        if (/authentication required|not signed in|sign in|login|oauth/i.test(combined)) {
          return { authError: true };
        }
        if (/unknown command|unrecognized|unknown option|invalid option/i.test(combined)) {
          return { unsupported: true };
        }
        return {};
      }
    };

    // Prefer native `agy usage --json` (1.5.22+); remember unsupported binaries so we don't spawn two agy processes every 30s.
    let primary: { snapshot?: AccountQuotaSnapshot; authError?: boolean; unsupported?: boolean } = {};
    if (this.supportsUsageJsonByBin.get(agyBin) !== false) {
      primary = await runUsageArgs(['usage', '--json']);
      if (primary.snapshot?.available) {
        this.supportsUsageJsonByBin.set(agyBin, true);
        return primary.snapshot;
      }
      if (primary.authError) {
        return {
          available: false,
          ...(accountTier ? { accountTier } : {}),
          groups: [],
          fetchedAt: Date.now(),
          error: 'Sign in with Google to view account quota.',
        };
      }
      if (primary.unsupported) {
        this.supportsUsageJsonByBin.set(agyBin, false);
      }
    }

    const fallback = await runUsageArgs(['-p', '/usage', '--output-format', 'json']);
    if (fallback.snapshot) return fallback.snapshot;
    if (fallback.authError) {
      return {
        available: false,
        ...(accountTier ? { accountTier } : {}),
        groups: [],
        fetchedAt: Date.now(),
        error: 'Sign in with Google to view account quota.',
      };
    }
    return (
      primary.snapshot ?? {
        available: false,
        ...(accountTier ? { accountTier } : {}),
        groups: [],
        fetchedAt: Date.now(),
        error: 'Unable to load account quota right now.',
      }
    );
  }
}

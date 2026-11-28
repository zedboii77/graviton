/**
 * Update checker & idle-safe auto-updater for both Antigravity CLI (`agy`) and Graviton.
 *
 * - `agy` CLI: queries Google's official Antigravity CLI release manifest (non-destructive)
 *   and runs `agy update` when updating.
 * - Graviton: inspects the local git checkout against its upstream tracking branch via
 *   `git fetch`, applies fast-forward updates (`git pull --ff-only`, conditional `npm install`,
 *   `npm run build`), and schedules a delayed transient systemd restart when running under
 *   `graviton.service` so HTTP/WS responses complete cleanly.
 * - Auto-updates only run while zero sessions are active (`running` / `waiting_permission`).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  AgyUpdateInfo,
  GravitonUpdateInfo,
  UpdateSettings,
  UpdatesStatus,
} from '@graviton/shared';
import { compareSemver, parseSemver } from '../config.js';
import { SERVER_VERSION } from '../version.js';

const execFileAsync = promisify(execFile);

const AGY_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const INITIAL_AUTO_CHECK_DELAY_MS = 60 * 1000; // 1 minute after startup
const MANIFEST_TIMEOUT_MS = 6_000;
const GIT_TIMEOUT_MS = 12_000;
const UPDATE_TIMEOUT_MS = 180_000;

export interface CommandRunnerResult {
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<CommandRunnerResult>;

export interface UpdateServiceOptions {
  getAgyBin: () => string;
  getAgyVersion: () => string | undefined;
  isAgyInstalled: () => boolean;
  isBusy: () => boolean;
  onAgyUpdated: () => Promise<void>;
  onSettingsChanged?: (settings: UpdateSettings) => Promise<void> | void;
  onStatusChanged?: (status: UpdatesStatus) => void;
  initialSettings?: Partial<UpdateSettings>;
  /** Override repository root (defaults to Graviton monorepo root). */
  repoRoot?: string;
  /** Override running Graviton version (defaults to SERVER_VERSION; useful in tests). */
  currentVersion?: string;
  /** Disable automatic background timers (useful in tests). */
  disableScheduler?: boolean;
  fetchImpl?: typeof fetch;
  runCommand?: CommandRunner;
  /** Override delayed service restart behavior (useful in tests). */
  scheduleRestart?: () => Promise<boolean>;
}

const defaultRunCommand: CommandRunner = async (cmd, args, opts) => {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    cwd: opts?.cwd,
    env: opts?.env,
    timeout: opts?.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: stdout ?? '', stderr: stderr ?? '' };
};

/** Detects the release manifest platform string matching Antigravity CLI's official installer. */
export function detectAgyManifestPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  isMusl?: boolean,
): string | null {
  const mappedArch =
    arch === 'x64' || arch === 'amd64'
      ? 'amd64'
      : arch === 'arm64' || arch === 'aarch64'
        ? 'arm64'
        : null;
  if (!mappedArch) return null;

  if (platform === 'darwin') return `darwin_${mappedArch}`;
  if (platform === 'win32') return `windows_${mappedArch}`;
  if (platform === 'linux') {
    const musl =
      isMusl ??
      (existsSync('/lib/libc.musl-x86_64.so.1') || existsSync('/lib/libc.musl-aarch64.so.1'));
    return musl ? `linux_${mappedArch}_musl` : `linux_${mappedArch}`;
  }
  return null;
}

export function defaultRepoRoot(fromDir: string = path.dirname(fileURLToPath(import.meta.url))): string {
  // File lives at packages/server/{src,dist}/services/update-service.{ts,js} -> 4 levels up is repo root.
  const direct = path.resolve(fromDir, '../../../..');
  if (existsSync(path.join(direct, '.git')) && existsSync(path.join(direct, 'package.json'))) {
    return direct;
  }
  let cursor = path.resolve(fromDir);
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(path.join(cursor, '.git')) && existsSync(path.join(cursor, 'package.json'))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return direct;
}

function buildSafeEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (
      upper === 'GRAVITON_PASSWORD' ||
      upper === 'GRAVITON_PASSWORD_FILE' ||
      upper === 'AGY_CLI_DISABLE_AUTO_UPDATE'
    ) {
      continue;
    }
    env[k] = v;
  }
  return {
    ...env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    GIT_TERMINAL_PROMPT: '0',
    ...(extra ?? {}),
  };
}

function parseSemverTag(raw: string | undefined): string | undefined {
  const tuple = parseSemver(raw);
  return tuple ? `${tuple[0]}.${tuple[1]}.${tuple[2]}` : undefined;
}

export class UpdateService {
  private readonly repoRoot: string;
  private readonly runningVersion: string;
  private readonly fetchImpl: typeof fetch;
  private readonly runCmd: CommandRunner;
  private settings: UpdateSettings;
  private checking = false;
  private lastCheckedAt?: number;
  private agyState: AgyUpdateInfo;
  private gravitonState: GravitonUpdateInfo;
  private checkPromise: Promise<UpdatesStatus> | null = null;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(private readonly options: UpdateServiceOptions) {
    this.repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : defaultRepoRoot();
    this.runningVersion = options.currentVersion ?? SERVER_VERSION;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.runCmd = options.runCommand ?? defaultRunCommand;
    this.settings = {
      autoUpdateAgy: Boolean(options.initialSettings?.autoUpdateAgy),
      autoUpdateGraviton: Boolean(options.initialSettings?.autoUpdateGraviton),
    };
    this.agyState = {
      installed: options.isAgyInstalled(),
      currentVersion: parseSemverTag(options.getAgyVersion()) ?? options.getAgyVersion(),
      updateAvailable: false,
      updating: false,
    };
    this.gravitonState = {
      currentVersion: this.runningVersion,
      source: existsSync(path.join(this.repoRoot, '.git')) ? 'git' : 'package',
      updateAvailable: false,
      canUpdate: false,
      updating: false,
    };

    if (!options.disableScheduler) {
      this.syncScheduler();
    }
  }

  private emitStatus(): void {
    this.options.onStatusChanged?.(this.getStatus());
  }

  private syncScheduler(): void {
    if (this.disposed) return;
    const anyAuto = this.settings.autoUpdateAgy || this.settings.autoUpdateGraviton;
    if (!anyAuto) {
      if (this.initialTimer) {
        clearTimeout(this.initialTimer);
        this.initialTimer = undefined;
      }
      if (this.intervalTimer) {
        clearInterval(this.intervalTimer);
        this.intervalTimer = undefined;
      }
      return;
    }

    if (!this.initialTimer && !this.lastCheckedAt) {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = undefined;
        void this.runAutoUpdateCycle();
      }, INITIAL_AUTO_CHECK_DELAY_MS);
      this.initialTimer.unref?.();
    }

    if (!this.intervalTimer) {
      this.intervalTimer = setInterval(() => {
        void this.runAutoUpdateCycle();
      }, DEFAULT_CHECK_INTERVAL_MS);
      this.intervalTimer.unref?.();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
  }

  getSettings(): UpdateSettings {
    return { ...this.settings };
  }

  getStatus(): UpdatesStatus {
    const installed = this.options.isAgyInstalled();
    const rawCur = this.options.getAgyVersion();
    const currentVersion = parseSemverTag(rawCur) ?? rawCur;
    const curTuple = parseSemver(currentVersion);
    const latestTuple = parseSemver(this.agyState.latestVersion);
    const agyUpdateAvailable =
      installed && curTuple && latestTuple ? compareSemver(curTuple, latestTuple) < 0 : false;

    return {
      settings: { ...this.settings },
      checking: this.checking,
      ...(this.lastCheckedAt !== undefined ? { lastCheckedAt: this.lastCheckedAt } : {}),
      agy: {
        ...this.agyState,
        installed,
        ...(currentVersion ? { currentVersion } : {}),
        updateAvailable: agyUpdateAvailable,
      },
      graviton: {
        ...this.gravitonState,
        currentVersion: this.runningVersion,
      },
    };
  }

  async updateSettings(patch: Partial<UpdateSettings>): Promise<UpdatesStatus> {
    const next: UpdateSettings = {
      autoUpdateAgy:
        typeof patch.autoUpdateAgy === 'boolean' ? patch.autoUpdateAgy : this.settings.autoUpdateAgy,
      autoUpdateGraviton:
        typeof patch.autoUpdateGraviton === 'boolean'
          ? patch.autoUpdateGraviton
          : this.settings.autoUpdateGraviton,
    };
    this.settings = next;
    await this.options.onSettingsChanged?.({ ...next });
    if (!this.options.disableScheduler) {
      this.syncScheduler();
    }
    this.emitStatus();
    return this.getStatus();
  }

  private async checkAgy(): Promise<void> {
    const installed = this.options.isAgyInstalled();
    const rawCur = this.options.getAgyVersion();
    const currentVersion = parseSemverTag(rawCur) ?? rawCur;
    const platform = detectAgyManifestPlatform();
    const now = Date.now();

    if (!platform) {
      this.agyState = {
        ...this.agyState,
        installed,
        currentVersion,
        updateAvailable: false,
        lastCheckedAt: now,
        error: `Unsupported platform for automatic manifest lookup (${process.platform} ${process.arch}).`,
      };
      return;
    }

    try {
      const res = await this.fetchImpl(`${AGY_MANIFEST_BASE}/${platform}.json`, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': `Graviton/${SERVER_VERSION}` },
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Release manifest returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as { version?: unknown };
      const latestVersion =
        typeof data.version === 'string' ? parseSemverTag(data.version) ?? data.version.trim() : undefined;
      if (!latestVersion) {
        throw new Error('Release manifest did not include a version.');
      }
      const curTuple = parseSemver(currentVersion);
      const latestTuple = parseSemver(latestVersion);
      const updateAvailable = Boolean(
        installed && curTuple && latestTuple && compareSemver(curTuple, latestTuple) < 0,
      );
      this.agyState = {
        ...this.agyState,
        installed,
        currentVersion,
        latestVersion,
        updateAvailable,
        lastCheckedAt: now,
        error: undefined,
      };
    } catch (err) {
      this.agyState = {
        ...this.agyState,
        installed,
        currentVersion,
        lastCheckedAt: now,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async isValidGravitonGitRepo(): Promise<boolean> {
    try {
      await fs.access(path.join(this.repoRoot, '.git'));
      const pkgRaw = await fs.readFile(path.join(this.repoRoot, 'package.json'), 'utf8');
      const pkg = JSON.parse(pkgRaw) as { name?: string };
      return pkg.name === 'graviton';
    } catch {
      return false;
    }
  }

  private async readDiskGravitonVersion(): Promise<string | undefined> {
    try {
      const raw = await fs.readFile(path.join(this.repoRoot, 'package.json'), 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parseSemverTag(parsed.version) ?? parsed.version.trim();
      }
    } catch {
      // Ignore unreadable package.json
    }
    return undefined;
  }

  private async checkGraviton(opts?: { skipFetch?: boolean }): Promise<void> {
    const now = Date.now();
    const isGit = await this.isValidGravitonGitRepo();
    if (!isGit) {
      this.gravitonState = {
        ...this.gravitonState,
        currentVersion: this.runningVersion,
        source: 'package',
        updateAvailable: false,
        canUpdate: false,
        cannotUpdateReason: 'Graviton is not running from a git checkout.',
        lastCheckedAt: now,
        error: undefined,
      };
      return;
    }

    const env = buildSafeEnv();
    const git = (args: string[]) => this.runCmd('git', args, { cwd: this.repoRoot, env, timeoutMs: GIT_TIMEOUT_MS });

    try {
      const [branchRes, headRes, statusRes, upstreamRes, diskVersion] = await Promise.all([
        git(['rev-parse', '--abbrev-ref', 'HEAD']),
        git(['rev-parse', '--short', 'HEAD']),
        // Only tracked modifications block fast-forward pulls; untracked files do not.
        git(['status', '--porcelain', '--untracked-files=no']),
        git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => ({
          stdout: '',
          stderr: '',
        })),
        this.readDiskGravitonVersion(),
      ]);
      const branch = branchRes.stdout.trim() || undefined;
      const currentCommit = headRes.stdout.trim() || undefined;
      const dirty = statusRes.stdout.trim().length > 0;
      const upstreamRef = upstreamRes.stdout.trim();

      if (!upstreamRef) {
        this.gravitonState = {
          ...this.gravitonState,
          currentVersion: this.runningVersion,
          source: 'git',
          branch,
          currentCommit,
          dirty,
          updateAvailable: false,
          canUpdate: false,
          cannotUpdateReason: 'Current branch has no upstream remote configured.',
          lastCheckedAt: now,
          error: undefined,
        };
        return;
      }

      if (!opts?.skipFetch) {
        const slashIdx = upstreamRef.indexOf('/');
        if (slashIdx > 0) {
          const remote = upstreamRef.slice(0, slashIdx);
          const remoteBranch = upstreamRef.slice(slashIdx + 1);
          await git(['fetch', '--quiet', '--no-tags', remote, remoteBranch]);
        } else {
          await git(['fetch', '--quiet', '--no-tags']);
        }
      }

      const [countsRes, latestCommitRes, latestSummaryRes, pkgShowRes] = await Promise.all([
        git(['rev-list', '--left-right', '--count', 'HEAD...@{u}']),
        git(['rev-parse', '--short', '@{u}']),
        git(['log', '-1', '--format=%s', '@{u}']),
        git(['show', '@{u}:package.json']).catch(() => ({ stdout: '', stderr: '' })),
      ]);

      const [aheadRaw, behindRaw] = countsRes.stdout.trim().split(/\s+/);
      const aheadCount = Number.parseInt(aheadRaw ?? '0', 10) || 0;
      const behindCount = Number.parseInt(behindRaw ?? '0', 10) || 0;
      const latestCommit = latestCommitRes.stdout.trim() || undefined;
      const latestSummary = latestSummaryRes.stdout.trim().slice(0, 140) || undefined;

      let upstreamVersion: string | undefined;
      if (pkgShowRes.stdout.trim()) {
        try {
          const parsedPkg = JSON.parse(pkgShowRes.stdout) as { version?: unknown };
          if (typeof parsedPkg.version === 'string' && parsedPkg.version.trim()) {
            upstreamVersion = parseSemverTag(parsedPkg.version) ?? parsedPkg.version.trim();
          }
        } catch {
          // Optional
        }
      }

      // Track SemVer release bumps only (not every intermediate commit).
      // Pick the highest known version between upstream and the local checkout on disk
      // (so a newly pulled/bumped version waiting for a service restart is also detected).
      const runningTuple = parseSemver(this.runningVersion);
      const upstreamTuple = parseSemver(upstreamVersion);
      const diskTuple = parseSemver(diskVersion);

      let latestVersion = upstreamVersion ?? diskVersion;
      let latestTuple = upstreamTuple ?? diskTuple;
      if (upstreamTuple && diskTuple && compareSemver(diskTuple, upstreamTuple) > 0) {
        latestVersion = diskVersion;
        latestTuple = diskTuple;
      }

      const updateAvailable = Boolean(
        runningTuple && latestTuple && compareSemver(runningTuple, latestTuple) < 0,
      );
      const needsPull = behindCount > 0 && Boolean(upstreamTuple && runningTuple && compareSemver(runningTuple, upstreamTuple) < 0);

      let canUpdate = true;
      let cannotUpdateReason: string | undefined;
      if (needsPull && dirty) {
        canUpdate = false;
        cannotUpdateReason = 'Working tree has uncommitted changes. Commit or stash them before updating.';
      } else if (needsPull && aheadCount > 0) {
        canUpdate = false;
        cannotUpdateReason = 'Local branch has diverged from upstream (cannot fast-forward).';
      }

      this.gravitonState = {
        ...this.gravitonState,
        currentVersion: this.runningVersion,
        ...(latestVersion ? { latestVersion } : {}),
        source: 'git',
        branch,
        currentCommit,
        latestCommit,
        latestSummary,
        behindCount,
        aheadCount,
        dirty,
        updateAvailable,
        canUpdate,
        cannotUpdateReason,
        lastCheckedAt: now,
        error: undefined,
      };
    } catch (err) {
      this.gravitonState = {
        ...this.gravitonState,
        currentVersion: this.runningVersion,
        source: 'git',
        lastCheckedAt: now,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async checkNow(): Promise<UpdatesStatus> {
    if (this.checkPromise) return this.checkPromise;
    this.checking = true;
    this.emitStatus();

    this.checkPromise = (async () => {
      try {
        await Promise.all([this.checkAgy(), this.checkGraviton()]);
        this.lastCheckedAt = Date.now();
      } finally {
        this.checking = false;
        this.checkPromise = null;
        this.emitStatus();
      }
      return this.getStatus();
    })();

    return this.checkPromise;
  }

  async updateAgy(): Promise<UpdatesStatus> {
    if (this.agyState.updating) return this.getStatus();
    if (!this.options.isAgyInstalled()) {
      throw new Error('Antigravity CLI (agy) is not installed on this server.');
    }

    this.agyState = { ...this.agyState, updating: true, error: undefined };
    this.emitStatus();

    try {
      const agyBin = this.options.getAgyBin();
      await this.runCmd(agyBin, ['update'], {
        env: buildSafeEnv(),
        timeoutMs: UPDATE_TIMEOUT_MS,
      });
      await this.options.onAgyUpdated();
      await this.checkAgy();
      this.agyState = {
        ...this.agyState,
        updating: false,
        lastUpdatedAt: Date.now(),
        error: undefined,
      };
      this.emitStatus();
      return this.getStatus();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.agyState = {
        ...this.agyState,
        updating: false,
        error: message,
      };
      this.emitStatus();
      throw new Error(`Failed to update Antigravity CLI: ${message}`);
    }
  }

  private async defaultScheduleRestart(): Promise<boolean> {
    if (process.platform !== 'linux') return false;
    try {
      const env = buildSafeEnv();
      // Only trigger systemd restart when graviton.service is active on this host
      const isActive = await this.runCmd('systemctl', ['is-active', 'graviton.service'], {
        env,
        timeoutMs: 4_000,
      });
      if (isActive.stdout.trim() !== 'active') return false;

      const unit = `graviton-update-${Date.now()}`;
      await this.runCmd(
        'sudo',
        ['-n', 'systemd-run', '--on-active=3s', `--unit=${unit}`, '/bin/systemctl', 'restart', 'graviton.service'],
        { env, timeoutMs: 6_000 },
      );
      return true;
    } catch {
      return false;
    }
  }

  async updateGraviton(): Promise<UpdatesStatus> {
    if (this.gravitonState.updating) return this.getStatus();

    this.gravitonState = { ...this.gravitonState, updating: true, restarting: false, error: undefined };
    this.emitStatus();

    const env = buildSafeEnv();
    const runRepo = (cmd: string, args: string[], timeoutMs = UPDATE_TIMEOUT_MS) =>
      this.runCmd(cmd, args, { cwd: this.repoRoot, env, timeoutMs });

    try {
      await this.checkGraviton();
      if (this.gravitonState.source !== 'git') {
        throw new Error(this.gravitonState.cannotUpdateReason ?? 'Graviton is not running from a git checkout.');
      }
      if (!this.gravitonState.canUpdate) {
        throw new Error(this.gravitonState.cannotUpdateReason ?? 'Graviton cannot fast-forward update right now.');
      }
      if (!this.gravitonState.updateAvailable) {
        this.gravitonState = { ...this.gravitonState, updating: false };
        this.emitStatus();
        return this.getStatus();
      }

      const needsPull = (this.gravitonState.behindCount ?? 0) > 0;
      if (needsPull) {
        const prevHead = (await runRepo('git', ['rev-parse', 'HEAD'], GIT_TIMEOUT_MS)).stdout.trim();
        await runRepo('git', ['pull', '--ff-only'], GIT_TIMEOUT_MS);

        const changedFiles = (
          await runRepo('git', ['diff', '--name-only', `${prevHead}..HEAD`], GIT_TIMEOUT_MS)
        ).stdout
          .split(/\r?\n/)
          .map((f) => f.trim())
          .filter(Boolean);

        const depsChanged = changedFiles.some(
          (f) => f === 'package.json' || f === 'package-lock.json' || f.endsWith('/package.json'),
        );
        if (depsChanged) {
          await runRepo('npm', ['install', '--no-audit', '--no-fund'], UPDATE_TIMEOUT_MS);
        }
      }

      await runRepo('npm', ['run', 'build'], UPDATE_TIMEOUT_MS);
      await this.checkGraviton({ skipFetch: true });

      const restarted = this.options.scheduleRestart
        ? await this.options.scheduleRestart()
        : await this.defaultScheduleRestart();

      this.gravitonState = {
        ...this.gravitonState,
        updateAvailable: false,
        updating: false,
        restarting: restarted,
        lastUpdatedAt: Date.now(),
        error: undefined,
      };
      this.emitStatus();
      return this.getStatus();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.gravitonState = {
        ...this.gravitonState,
        updating: false,
        restarting: false,
        error: message,
      };
      this.emitStatus();
      throw new Error(`Failed to update Graviton: ${message}`);
    }
  }

  /** Background idle-safe auto-update cycle. Never interrupts active agent turns. */
  async runAutoUpdateCycle(): Promise<void> {
    if (this.disposed) return;
    if (!this.settings.autoUpdateAgy && !this.settings.autoUpdateGraviton) return;

    try {
      const status = await this.checkNow();
      if (this.disposed || this.options.isBusy()) return;

      if (this.settings.autoUpdateAgy && status.agy.updateAvailable && !status.agy.updating) {
        try {
          await this.updateAgy();
        } catch {
          // Recorded on agyState.error; do not crash background loop
        }
      }

      if (this.disposed || this.options.isBusy()) return;

      if (
        this.settings.autoUpdateGraviton &&
        status.graviton.updateAvailable &&
        status.graviton.canUpdate &&
        !status.graviton.updating
      ) {
        try {
          await this.updateGraviton();
        } catch {
          // Recorded on gravitonState.error; do not crash background loop
        }
      }
    } catch {
      // Non-fatal background check error
    }
  }
}

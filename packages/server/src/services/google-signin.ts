/**
 * Remote Google sign-in for a cloud-hosted Graviton.
 *
 * Runs `agy acp --login` (the CLI's remote-friendly flow): with no display it prints a Google link
 * instead of opening a browser on the server. The user opens the link on any device, signs in, and
 * pastes the code (or the final page URL) back; it is written to the child's stdin.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { GoogleSignInStatus } from '@graviton/shared';
import {
  AUTH_STDOUT_PREFIX,
  agyLoginResponse,
  buildAcpArgs,
  buildAgySpawnEnv,
  parseAuthorizationUrl,
  prepareAgyProfile,
  resolveAgyProfile,
  type AgyAuthConfig,
  type AuthorizationUrl,
} from './agy-profile.js';

export class GoogleSignInError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly status?: GoogleSignInStatus,
  ) {
    super(message);
  }
}

export interface GoogleSignInOptions {
  agyBin: () => string;
  /** Either a fixed profile directory or a resolver for named isolated profiles. */
  profileDir: string | ((profileId?: string) => { profileId: string; profileDir: string });
  getAuth: () => AgyAuthConfig;
  userHome?: string;
  baseEnv?: NodeJS.ProcessEnv;
  /** Called after agy exits successfully so the server can refresh runtime status. */
  onSignedIn?: (profileId: string) => Promise<void> | void;
  /** Whole-flow timeout. */
  timeoutMs?: number;
  /** How long agy may take to print the Google link. */
  linkTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_LINK_TIMEOUT_MS = 90_000;
const GOOGLE_LINK_PREFIX = 'https://accounts.google.com/';
const NO_LINK_MESSAGE =
  'Antigravity did not show a Google sign-in link in time. Check the server network connection and try again.';
const FAILED_MESSAGE = 'Antigravity could not finish Google sign-in. Start sign-in again.';
const INVALID_LINK_MESSAGE = 'Antigravity returned an invalid Google sign-in link.';

type Phase = GoogleSignInStatus['phase'];

export class GoogleSignInService {
  private phase: Phase = 'idle';
  private targetProfileId?: string;
  private child?: ChildProcessWithoutNullStreams;
  private pending?: AuthorizationUrl;
  private error?: string;
  private startedAt?: number;
  private deadline?: number;
  private timers: NodeJS.Timeout[] = [];
  private tempCwd?: string;
  private finished = false;
  private codeSent = false;
  private stderrTail = '';

  constructor(private readonly options: GoogleSignInOptions) {}

  status(): GoogleSignInStatus {
    const active = this.isActive();
    return {
      phase: this.phase,
      ...(this.targetProfileId && (active || this.phase === 'success' || this.phase === 'error')
        ? { profileId: this.targetProfileId }
        : {}),
      ...(this.pending && (active || this.phase === 'success')
        ? { authorizationUrl: this.pending.authorizationUrl }
        : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      ...(active && this.deadline ? { expiresInMs: Math.max(0, this.deadline - Date.now()) } : {}),
    };
  }

  private isActive(): boolean {
    return this.phase === 'starting' || this.phase === 'awaiting-code' || this.phase === 'verifying';
  }

  private resolveTarget(profileId?: string): { profileId: string; profileDir: string } {
    if (typeof this.options.profileDir === 'function') {
      return this.options.profileDir(profileId);
    }
    return { profileId: profileId || 'default', profileDir: this.options.profileDir };
  }

  async start(profileId?: string): Promise<GoogleSignInStatus> {
    const auth = this.options.getAuth();
    if (auth.authMethod !== 'oauth-personal') {
      throw new GoogleSignInError(
        'Sign in with Google is only used by the "Google account" method. Choose it first.',
        400,
      );
    }
    if (this.isActive()) {
      throw new GoogleSignInError(
        'A Google sign-in is already in progress. Finish or cancel it first.',
        409,
        this.status(),
      );
    }

    const target = this.resolveTarget(profileId);

    this.reset();
    this.targetProfileId = target.profileId;
    this.phase = 'starting';
    this.startedAt = Date.now();
    this.deadline = this.startedAt + (this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    try {
      const baseEnv = this.options.baseEnv ?? process.env;
      const profile = resolveAgyProfile(target.profileDir, baseEnv);
      await prepareAgyProfile({ profile, auth, userHome: this.options.userHome });
      const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...env } = buildAgySpawnEnv(
        baseEnv,
        profile,
        auth,
      );
      // Without a display agy prints the link instead of opening a browser on this machine.
      this.tempCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'gc-agy-login-'));
      const child = spawn(this.options.agyBin(), [...buildAcpArgs(profile), '--login'], {
        cwd: this.tempCwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
      this.child = child;
      this.attach(child);
    } catch (err) {
      this.fail(
        `Could not start Antigravity sign-in: ${err instanceof Error ? err.message : String(err)}`,
      );
      return this.status();
    }

    this.timers.push(
      setTimeout(() => {
        if (this.phase === 'starting') this.fail(NO_LINK_MESSAGE);
      }, this.options.linkTimeoutMs ?? DEFAULT_LINK_TIMEOUT_MS).unref(),
      setTimeout(() => {
        if (this.isActive()) this.fail('Google sign-in timed out. Start sign-in again.');
      }, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS).unref(),
    );

    // Give agy a moment to print the link so the first response usually already carries it.
    await this.waitForPhaseChange('starting', 4_000);
    return this.status();
  }

  private waitForPhaseChange(from: Phase, maxMs: number): Promise<void> {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        if (this.phase !== from || Date.now() - started >= maxMs) resolve();
        else setTimeout(tick, 25);
      };
      tick();
    });
  }

  private attach(child: ChildProcessWithoutNullStreams): void {
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (raw) => {
      let line = raw.trim();
      if (line.startsWith(AUTH_STDOUT_PREFIX)) line = line.slice(AUTH_STDOUT_PREFIX.length).trim();
      if (!line.startsWith(GOOGLE_LINK_PREFIX)) return;
      if (this.pending || this.phase !== 'starting') return;
      const parsed = parseAuthorizationUrl(line, 'code');
      if (!parsed) {
        this.fail(INVALID_LINK_MESSAGE);
        return;
      }
      this.pending = parsed;
      this.phase = 'awaiting-code';
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2_000);
    });
    child.stdin.on('error', () => {
      // The child may exit before reading; the exit handler reports the outcome.
    });

    child.on('error', (err) => {
      this.fail(`Could not start Antigravity sign-in: ${err.message}`);
    });

    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (this.finished) return;
      if (code === 0) {
        void this.succeed();
      } else if (this.phase === 'starting') {
        this.fail(this.pending ? FAILED_MESSAGE : NO_LINK_MESSAGE);
      } else {
        this.fail(FAILED_MESSAGE);
      }
    });
  }

  /** Writes the pasted code (or Google's final URL) to agy. Throws GoogleSignInError for bad input. */
  submit(response: string): GoogleSignInStatus {
    if (this.phase !== 'awaiting-code' || !this.pending || !this.child) {
      throw new GoogleSignInError(
        this.isActive()
          ? 'Waiting for the Google link. Try again in a moment.'
          : 'No Google sign-in is waiting for a code. Start sign-in first.',
        409,
        this.status(),
      );
    }
    const value = agyLoginResponse(this.pending, response);
    if (!value) {
      throw new GoogleSignInError(
        'That does not look like the code from Google. Paste the code shown on the Google page, or the full address of that page.',
        400,
        this.status(),
      );
    }
    this.codeSent = true;
    this.phase = 'verifying';
    this.child.stdin.write(`${value}\n`);
    return this.status();
  }

  cancel(): GoogleSignInStatus {
    if (this.isActive()) {
      this.finish('canceled');
    }
    return this.status();
  }

  cancelIfProfile(profileId: string): void {
    if (this.targetProfileId === profileId && this.isActive()) {
      this.finish('canceled');
    }
  }

  async dispose(): Promise<void> {
    this.finish(this.isActive() ? 'canceled' : this.phase);
  }

  private reset(): void {
    this.clearTimers();
    this.targetProfileId = undefined;
    this.pending = undefined;
    this.error = undefined;
    this.startedAt = undefined;
    this.deadline = undefined;
    this.finished = false;
    this.codeSent = false;
    this.stderrTail = '';
    this.phase = 'idle';
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  private killChild(): void {
    const child = this.child;
    this.child = undefined;
    if (child) {
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
    if (this.tempCwd) {
      void fs.rm(this.tempCwd, { recursive: true, force: true }).catch(() => undefined);
      this.tempCwd = undefined;
    }
  }

  private finish(phase: Phase): void {
    this.finished = true;
    this.clearTimers();
    this.killChild();
    this.phase = phase;
  }

  private fail(message: string): void {
    if (this.finished) return;
    this.error = message;
    this.finish('error');
  }

  private async succeed(): Promise<void> {
    const profileId = this.targetProfileId ?? 'default';
    this.finish('success');
    try {
      await this.options.onSignedIn?.(profileId);
    } catch {
      // Sign-in itself worked; a failed status refresh is not a sign-in failure.
    }
  }
}

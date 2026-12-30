/**
 * Signing in to Claude from the browser, for a Graviton that may run on another machine.
 *
 * Runs the CLI's own `claude auth login`. The person signs in on Anthropic's page and pastes the
 * one-time code it shows, which goes straight to the CLI's stdin. Graviton never logs or stores the
 * code and never sees a token: success is the CLI's exit code plus `claude auth status`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ClaudeSignInMethod, ClaudeSignInStatus } from '@graviton/shared';
import { claudeCommand } from './claude-cli.js';

export class ClaudeProviderError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface ClaudeSignInOptions {
  resolve: (accountId: string) => Promise<{ executable: string; env: NodeJS.ProcessEnv; cwd: string }>;
  /** Asks the CLI whether the account is signed in now. */
  isSignedIn: (accountId: string) => Promise<boolean>;
  /** The CLI may have changed the sign-in, even when the flow did not succeed. */
  onChanged: (accountId: string) => Promise<void> | void;
  timeoutMs?: number;
  linkTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_LINK_TIMEOUT_MS = 45_000;
const MAX_CODE_LENGTH = 4_096;
const METHODS: readonly ClaudeSignInMethod[] = ['claudeai', 'console', 'sso'];
// Terminal colours and hyperlinks around the printed link.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -/]*[@-~])/g;

/** The first Anthropic sign-in link in CLI output. Links to anywhere else are ignored. */
export function extractClaudeSignInUrl(text: string): string | undefined {
  for (const [raw] of text.replace(ANSI, '').matchAll(/https:\/\/\S+/g)) {
    const link = raw.replace(/[.,;:!?)>\]"']+$/, '');
    try {
      const url = new URL(link);
      if (
        !url.username &&
        !url.password &&
        /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/.test(url.hostname)
      ) {
        return link;
      }
    } catch {
      // Not a link after all.
    }
  }
  return undefined;
}

export class ClaudeSignInService {
  private state: Omit<ClaudeSignInStatus, 'expiresInMs'> = { phase: 'idle' };
  private child?: ChildProcessWithoutNullStreams;
  private deadline = 0;
  private timers: NodeJS.Timeout[] = [];
  /** Changes with every flow, so a late event from an old one cannot touch the current one. */
  private flow = 0;

  constructor(private readonly options: ClaudeSignInOptions) {}

  status(): ClaudeSignInStatus {
    return {
      ...this.state,
      ...(this.isActive() ? { expiresInMs: Math.max(0, this.deadline - Date.now()) } : {}),
    };
  }

  private isActive(): boolean {
    return ['starting', 'awaiting-code', 'verifying'].includes(this.state.phase);
  }

  async start(accountId: string, method: ClaudeSignInMethod = 'claudeai'): Promise<ClaudeSignInStatus> {
    if (!METHODS.includes(method)) throw new ClaudeProviderError('Unknown Claude sign-in method.', 400);
    if (this.isActive()) {
      throw new ClaudeProviderError('A Claude sign-in is already running. Finish or cancel it first.', 409);
    }
    const flow = ++this.flow;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.deadline = Date.now() + timeoutMs;
    this.state = { phase: 'starting', accountId, method, startedAt: Date.now() };

    let target: Awaited<ReturnType<ClaudeSignInOptions['resolve']>>;
    try {
      target = await this.options.resolve(accountId);
    } catch (err) {
      this.fail(flow, err instanceof Error ? err.message : String(err));
      return this.status();
    }
    if (flow !== this.flow || !this.isActive()) return this.status();

    const cmd = claudeCommand(target.executable, ['auth', 'login', `--${method}`]);
    const child = spawn(cmd.command, cmd.args, {
      cwd: target.cwd,
      // The CLI reads BROWSER=true as "no browser here" and prints the link instead of opening one.
      env: { ...target.env, BROWSER: 'true' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const linkSeen = new Promise<void>((resolve) => {
      let tail = '';
      const scan = (chunk: Buffer) => {
        if (flow !== this.flow || this.state.phase !== 'starting') return;
        tail = (tail + chunk.toString('utf8')).slice(-32_768);
        // Only whole lines: a link cut off by a chunk border would be a broken one.
        const end = tail.lastIndexOf('\n');
        const url = end >= 0 ? extractClaudeSignInUrl(tail.slice(0, end)) : undefined;
        if (!url) return;
        this.state = { ...this.state, phase: 'awaiting-code', authorizationUrl: url };
        resolve();
      };
      child.stdout.on('data', scan);
      child.stderr.on('data', scan);
      child.on('close', () => resolve());
      child.on('error', () => resolve());
    });
    child.stdin.on('error', () => undefined);
    child.on('error', (err) => this.fail(flow, `Could not start the Claude sign-in: ${err.message}`));
    child.on('close', (code) => void this.finished(flow, accountId, code));

    this.timers.push(
      setTimeout(() => {
        if (this.state.phase === 'starting') {
          this.fail(flow, 'Claude did not show a sign-in link in time. Check the server’s network connection and try again.');
        }
      }, this.options.linkTimeoutMs ?? DEFAULT_LINK_TIMEOUT_MS).unref(),
      setTimeout(() => this.fail(flow, 'The Claude sign-in timed out. Start it again.'), timeoutMs).unref(),
    );

    // The link usually takes a second or two; waiting for it spares the page a poll.
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([linkSeen, new Promise((r) => (grace = setTimeout(r, 5_000)))]);
    clearTimeout(grace);
    return this.status();
  }

  submit(pasted: string): ClaudeSignInStatus {
    if (this.state.phase !== 'awaiting-code' || !this.child) {
      throw new ClaudeProviderError('No Claude sign-in is waiting for a code. Start it first.', 409);
    }
    const code = pasted.trim();
    if (!code || code.length > MAX_CODE_LENGTH || /\s/.test(code)) {
      throw new ClaudeProviderError('That does not look like the code. Paste exactly what Claude’s page shows.', 400);
    }
    this.state = { ...this.state, phase: 'verifying' };
    this.child.stdin.write(`${code}\n`);
    return this.status();
  }

  cancel(): ClaudeSignInStatus {
    if (this.isActive()) this.end({ phase: 'canceled', accountId: this.state.accountId });
    return this.status();
  }

  cancelFor(accountId: string): void {
    if (this.state.accountId === accountId) this.cancel();
  }

  dispose(): void {
    this.cancel();
  }

  private async finished(flow: number, accountId: string, code: number | null): Promise<void> {
    if (flow !== this.flow || !this.isActive()) return;
    this.child = undefined;
    const signedIn = code === 0 && (await this.options.isSignedIn(accountId).catch(() => false));
    if (flow !== this.flow || !this.isActive()) return;
    if (signedIn) this.end({ phase: 'success', accountId });
    else this.fail(flow, 'Claude could not finish the sign-in. Start it again.');
    await Promise.resolve(this.options.onChanged(accountId)).catch(() => undefined);
  }

  private fail(flow: number, error: string): void {
    if (flow !== this.flow || !this.isActive()) return;
    this.end({ phase: 'error', accountId: this.state.accountId, error });
  }

  private end(state: ClaudeSignInStatus): void {
    this.state = state;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    const child = this.child;
    this.child = undefined;
    if (child) {
      child.stdin.end();
      child.kill();
    }
  }
}

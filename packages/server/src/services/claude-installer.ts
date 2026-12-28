/**
 * Installs the Claude CLI for people without a terminal on the server.
 *
 * Takes the same steps as Anthropic's own install script (https://claude.ai/install.sh and .ps1):
 * latest version, its manifest, the binary, a SHA-256 check, then the binary's own `install` command,
 * which puts `claude` in `~/.local/bin`. Nothing is changed in what Anthropic ships.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ClaudeInstallStatus } from '@graviton/shared';
import { ClaudeProviderError } from './claude-signin.js';

const RELEASES_URL = 'https://downloads.claude.ai/claude-code-releases';
const REQUEST_TIMEOUT_MS = 30_000;
/** A download that receives nothing for this long is started again from where it stopped. */
const STALL_TIMEOUT_MS = 45_000;
const DOWNLOAD_ATTEMPTS = 5;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export interface ClaudeInstallerOptions {
  /** Folder for the download. Belongs to the installer, which empties it. */
  downloadDir: string;
  /** Environment for the CLI's own `install` command. */
  env: () => NodeJS.ProcessEnv;
  cwd: string;
  /** Looks for the CLI again. Throws when it still cannot be used. */
  confirm: () => Promise<void>;
  /** The phase changed. Progress within the download is only visible through `status()`. */
  onChange: () => void;
  baseUrl?: string;
  platform?: string;
  stallTimeoutMs?: number;
  retryDelayMs?: number;
}

function output(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 5_000 }, (_err, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
}

/** Name of this machine's build in Anthropic's release manifest. */
export async function detectClaudePlatform(): Promise<string> {
  const { platform } = process;
  let arch: string = process.arch;
  if (!['linux', 'darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
    throw new ClaudeProviderError(`Claude is not available for this kind of server (${platform}, ${arch}).`, 409);
  }
  // Node built for Intel or x64 can run emulated on an ARM machine.
  if (platform === 'darwin' && arch === 'x64') {
    if ((await output('sysctl', ['-n', 'sysctl.proc_translated'])).trim() === '1') arch = 'arm64';
  }
  if (platform === 'win32' && process.env.PROCESSOR_ARCHITEW6432 === 'ARM64') arch = 'arm64';
  if (platform !== 'linux') return `${platform}-${arch}`;
  const musl =
    (await fs.readdir('/lib').catch(() => [])).some((f) => f.startsWith('libc.musl-')) ||
    (await output('ldd', ['/bin/ls'])).includes('musl');
  return `linux-${arch}${musl ? '-musl' : ''}`;
}

const megabytes = (bytes: number) => `${Math.ceil(bytes / 1_000_000)} MB`;

export class ClaudeInstaller {
  private state: ClaudeInstallStatus = { phase: 'idle' };
  private abort?: AbortController;
  private child?: ChildProcess;
  private running?: Promise<void>;

  constructor(private readonly options: ClaudeInstallerOptions) {}

  status(): ClaudeInstallStatus {
    return { ...this.state };
  }

  get active(): boolean {
    return Boolean(this.running);
  }

  /** Starts in the background; a second call joins the running installation. */
  start(): ClaudeInstallStatus {
    if (this.running) return this.status();
    const abort = new AbortController();
    this.abort = abort;
    this.set({ phase: 'downloading' });
    this.running = this.install(abort.signal)
      .then(
        () => this.set({ phase: 'success', ...(this.state.version ? { version: this.state.version } : {}) }),
        (err: unknown) => {
          if (abort.signal.aborted) this.set({ phase: 'canceled' });
          else this.set({ phase: 'error', error: err instanceof Error ? err.message : String(err) });
        },
      )
      .finally(() => {
        this.running = undefined;
        this.options.onChange();
      });
    return this.status();
  }

  /** Resolves when nothing is running any more and the download is gone. */
  async cancel(): Promise<ClaudeInstallStatus> {
    this.abort?.abort();
    this.child?.kill();
    await this.running;
    return this.status();
  }

  private set(state: ClaudeInstallStatus): void {
    this.state = state;
    this.options.onChange();
  }

  private async install(signal: AbortSignal): Promise<void> {
    if (process.getuid?.() === 0 && process.env.SUDO_USER && process.env.SUDO_USER !== 'root' && !process.env.CLAUDE_INSTALL_ALLOW_SUDO) {
      throw new Error('Graviton runs under sudo, so Claude would end up in the wrong home folder. Start Graviton without sudo.');
    }
    const platform = this.options.platform ?? (await detectClaudePlatform());
    const { downloadDir } = this.options;
    const clean = () => fs.rm(downloadDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    // A server that was stopped halfway may have left hundreds of megabytes behind.
    await clean();
    await fs.mkdir(downloadDir, { recursive: true, mode: 0o700 });
    try {
      const version = (await this.request('latest', signal)).trim();
      if (!VERSION_RE.test(version)) {
        throw new Error('Anthropic’s download service gave an unexpected answer. It may not be available in this region.');
      }
      const { checksum, size } = await this.readManifest(version, platform, signal);
      this.set({ phase: 'downloading', version, downloadedBytes: 0, totalBytes: size });

      const disk = await fs.statfs(downloadDir).catch(() => undefined);
      // Once for the download, once for the installed copy.
      if (disk && disk.bavail * disk.bsize < size * 2) {
        throw new Error(`Not enough free disk space. Installing Claude needs about ${megabytes(size * 2)}.`);
      }

      const exe = platform.startsWith('win32') ? 'claude.exe' : 'claude';
      const file = path.join(downloadDir, exe);
      const actual = await this.download(`${version}/${platform}/${exe}`, file, size, signal);
      if (actual !== checksum) {
        throw new Error('The download does not match Anthropic’s checksum, so it was deleted. Try again.');
      }
      await fs.chmod(file, 0o700);

      this.set({ phase: 'installing', version });
      await this.setUp(file, signal);
      signal.throwIfAborted();
      await this.options.confirm();
    } finally {
      await clean().catch(() => undefined);
    }
  }

  private async fetch(name: string, signal: AbortSignal, headers?: Record<string, string>): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.options.baseUrl ?? RELEASES_URL}/${name}`, { signal, ...(headers ? { headers } : {}) });
    } catch (err) {
      const cause = (err as { cause?: { code?: string } }).cause?.code;
      throw new Error(`Anthropic’s download service could not be reached${cause ? ` (${cause})` : ''}. Check the server’s network connection.`);
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error(`Anthropic’s download service answered with an error (${res.status}).`), {
      permanent: res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429,
    });
  }

  /** Tries again after network trouble, but not after an answer that will stay the same. */
  private async retrying<T>(signal: AbortSignal, attempt: () => Promise<T>, progress = () => 0): Promise<T> {
    for (let n = 1; ; n += 1) {
      const before = progress();
      try {
        return await attempt();
      } catch (err) {
        signal.throwIfAborted();
        // A shaky connection that still gets somewhere may take as many tries as it needs.
        if (progress() > before) n = 1;
        if (n >= DOWNLOAD_ATTEMPTS || (err as { permanent?: boolean }).permanent) throw err;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, (this.options.retryDelayMs ?? 1_000) * n);
          signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
        });
        signal.throwIfAborted();
      }
    }
  }

  private request(name: string, signal: AbortSignal): Promise<string> {
    return this.retrying(signal, async () => {
      const res = await this.fetch(name, AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]));
      return res.text().catch(() => {
        throw new Error('Anthropic’s download service stopped answering. Check the server’s network connection.');
      });
    });
  }

  private async readManifest(version: string, platform: string, signal: AbortSignal): Promise<{ checksum: string; size: number }> {
    let entry: { checksum?: unknown; size?: unknown } | undefined;
    try {
      const manifest = JSON.parse(await this.request(`${version}/manifest.json`, signal)) as {
        platforms?: Record<string, { checksum?: unknown; size?: unknown }>;
      } | null;
      entry = manifest?.platforms?.[platform];
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
    const { checksum, size } = entry ?? {};
    if (typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum) || typeof size !== 'number' || !(size > 0)) {
      throw new Error(`Anthropic offers no Claude ${version} for this kind of server (${platform}).`);
    }
    return { checksum, size };
  }

  /** Saves the file and returns its SHA-256. An interrupted transfer goes on where it stopped. */
  private async download(name: string, file: string, size: number, signal: AbortSignal): Promise<string> {
    const handle = await fs.open(file, 'w', 0o600);
    let hash = createHash('sha256');
    let offset = 0;
    try {
      await this.retrying(signal, async () => {
        const stall = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        const alive = () => {
          clearTimeout(timer);
          timer = setTimeout(() => stall.abort(), this.options.stallTimeoutMs ?? STALL_TIMEOUT_MS);
        };
        alive();
        try {
          const res = await this.fetch(
            name,
            AbortSignal.any([signal, stall.signal]),
            offset > 0 ? { range: `bytes=${offset}-` } : undefined,
          );
          if (offset > 0 && res.status !== 206) {
            // The server sends the whole file again.
            hash = createHash('sha256');
            offset = 0;
            await handle.truncate(0);
          }
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            alive();
            if (offset + chunk.length > size) {
              throw Object.assign(new Error('The download is larger than Anthropic announced, so it was stopped.'), { permanent: true });
            }
            for (let done = 0; done < chunk.length; ) {
              done += (await handle.write(chunk, done, chunk.length - done, offset + done)).bytesWritten;
            }
            hash.update(chunk);
            offset += chunk.length;
            this.state = { ...this.state, downloadedBytes: offset };
          }
          if (offset < size) throw new Error('The download stopped before it was complete.');
        } catch (err) {
          const { code, permanent } = err as { code?: string; permanent?: boolean };
          if (code === 'ENOSPC') throw Object.assign(new Error('The server’s disk is full.'), { permanent: true });
          if (permanent || signal.aborted) throw err;
          throw new Error('The download was interrupted several times. Check the server’s network connection and try again.');
        } finally {
          clearTimeout(timer);
        }
      }, () => offset);
    } finally {
      await handle.close();
    }
    return hash.digest('hex');
  }

  /** `claude install`: copies itself to its final place and sets up the launcher. */
  private setUp(file: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(file, ['install'], {
        cwd: this.options.cwd,
        env: this.options.env(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;
      let tail = '';
      const collect = (chunk: Buffer) => (tail = (tail + chunk.toString('utf8')).slice(-4_096));
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        child.kill('SIGKILL');
      }, SETUP_TIMEOUT_MS);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Claude’s installer could not be started: ${err.message}`));
      });
      child.on('close', (code, killedBy) => {
        clearTimeout(timer);
        this.child = undefined;
        if (code === 0 || signal.aborted) return resolve();
        if (late) return reject(new Error('Claude’s installer took too long and was stopped. Try again.'));
        if (killedBy === 'SIGKILL') {
          return reject(new Error('The system stopped Claude’s installer, usually because memory ran out. It needs about 512 MB.'));
        }
        // eslint-disable-next-line no-control-regex
        const lines = tail.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
        reject(new Error(`Claude’s installer failed${lines.length ? `: ${lines.slice(-3).join(' ').slice(0, 300)}` : ` (exit code ${code}).`}`));
      });
    });
  }
}

/**
 * Finding and launching the Claude CLI installed on this machine.
 *
 * Graviton always runs the unmodified binary Anthropic ships and leaves credentials to it: nothing
 * here reads, stores or forwards a Claude token.
 */
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Oldest CLI that takes settings and MCP headers over stdin instead of the world-readable command line. */
export const MIN_CLAUDE_VERSION = '2.1.327';

const COMMAND_TIMEOUT_MS = 20_000;
const MAX_COMMAND_OUTPUT = 256 * 1024;

/**
 * Set by a Claude session for its own children. If Graviton itself was started from one, a CLI that
 * inherits them would act as part of that session.
 */
const HOST_SESSION_VARIABLES = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'ELECTRON_RUN_AS_NODE',
  // Graviton's own secrets have no business in an agent's shell.
  'GRAVITON_PASSWORD',
  'GRAVITON_PASSWORD_FILE',
]);

export function buildClaudeEnv(
  base: NodeJS.ProcessEnv,
  account: { configDir?: string; vars?: Record<string, string> } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!HOST_SESSION_VARIABLES.has(key.toUpperCase())) env[key] = value;
  }
  Object.assign(env, account.vars);
  // CLAUDE_CONFIG_DIR rather than HOME: changing HOME would hide the macOS Keychain sign-in.
  if (account.configDir) env.CLAUDE_CONFIG_DIR = account.configDir;
  return env;
}

export function installCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? 'irm https://claude.ai/install.ps1 | iex'
    : 'curl -fsSL https://claude.ai/install.sh | bash';
}

async function isRunnable(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await fs.stat(file)).isFile()) return false;
    if (platform !== 'win32') await fs.access(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** npm and WinGet put a `.cmd` launcher on PATH, which cannot be spawned without a shell. */
async function resolveWindowsShim(shim: string): Promise<string | undefined> {
  const dir = path.dirname(shim);
  const candidates = [
    path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
  ];
  try {
    // pnpm keeps packages under a hashed folder that only its launcher knows.
    const target = /"%~dp0\\([^"%\r\n]+\\claude-code\\(?:bin\\claude\.exe|cli\.js))"/i.exec(
      await fs.readFile(shim, 'utf8'),
    )?.[1];
    if (target) candidates.unshift(path.join(dir, target));
  } catch {
    // Unreadable launcher: the usual places are still worth a look.
  }
  for (const file of candidates) {
    if (await isRunnable(file, 'win32')) return file;
  }
  return undefined;
}

/** Per-version folders of a version manager, newest first. */
async function versionDirs(root: string, ...rest: string[]): Promise<string[]> {
  const names = await fs.readdir(root).catch(() => [] as string[]);
  return names
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((name) => path.join(root, name, ...rest));
}

/**
 * Where installers and package managers put `claude`. A server started by systemd or a desktop
 * launcher often lacks the user's own PATH, so these are searched after it.
 */
async function wellKnownDirs(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<string[]> {
  const nodeDir = path.dirname(process.execPath);
  const shared = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.bun', 'bin'),
    ...(env.PNPM_HOME ? [env.PNPM_HOME] : []),
  ];
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    const roaming = env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
    const packages = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    const winget = await fs.readdir(packages).catch(() => [] as string[]);
    return [
      ...shared,
      path.join(roaming, 'npm'),
      path.join(local, 'Microsoft', 'WinGet', 'Links'),
      ...winget.filter((d) => d.startsWith('Anthropic.ClaudeCode')).map((d) => path.join(packages, d)),
      path.join(local, 'pnpm'),
      path.join(local, 'Volta', 'bin'),
      path.join(home, 'scoop', 'shims'),
      nodeDir,
    ];
  }
  return [
    ...shared,
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.asdf', 'shims'),
    nodeDir,
    ...(await versionDirs(path.join(home, '.nvm', 'versions', 'node'), 'bin')),
    ...(await versionDirs(path.join(home, '.local', 'share', 'fnm', 'node-versions'), 'installation', 'bin')),
    '/opt/homebrew/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/snap/bin',
  ];
}

/** Claude's desktop app is also called claude.exe, but it is a window, not the CLI. */
const isDesktopAppDir = (dir: string) => /[\\/](?:WindowsApps|AnthropicClaude)(?:[\\/]|$)/i.test(dir);

/** Full path of the Claude CLI, or undefined when it is not installed. */
export async function resolveClaudeExecutable(
  binary: string,
  env: NodeJS.ProcessEnv,
  opts: { home?: string; platform?: NodeJS.Platform } = {},
): Promise<string | undefined> {
  return (await findClaudeExecutables(binary, env, opts))[0];
}

/** Every Claude CLI on this machine, the one a terminal would start first. */
export async function findClaudeExecutables(
  binary: string,
  env: NodeJS.ProcessEnv,
  opts: { home?: string; platform?: NodeJS.Platform } = {},
): Promise<string[]> {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? os.homedir();
  const name = binary.trim() || 'claude';

  const check = async (file: string): Promise<string | undefined> => {
    if (!(await isRunnable(file, platform))) return undefined;
    return platform === 'win32' && /\.(?:cmd|bat|ps1)$/i.test(file) ? resolveWindowsShim(file) : file;
  };

  if (/[\\/]/.test(name)) {
    const file = await check(path.resolve(name.replace(/^~(?=[\\/])/, home)));
    return file ? [file] : [];
  }

  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const dirs = [
    ...(env[pathKey] ?? '').split(path.delimiter),
    ...(await wellKnownDirs(home, env, platform)),
  ].filter((dir) => path.isAbsolute(dir) && !(platform === 'win32' && isDesktopAppDir(dir)));
  const names =
    platform === 'win32' && !path.extname(name) ? [`${name}.exe`, `${name}.cmd`] : [name];
  const found = new Map<string, string>();
  for (const dir of new Set(dirs)) {
    for (const file of names) {
      const hit = await check(path.join(dir, file));
      // The same installation is often reachable through several links.
      const real = hit && (await fs.realpath(hit).catch(() => hit));
      if (hit && real && !found.has(real)) found.set(real, hit);
    }
  }
  return [...found.values()];
}

/** An npm install may resolve to a script, which needs Node to run it. */
export function claudeCommand(executable: string, args: string[]): { command: string; args: string[] } {
  return /\.[cm]?js$/i.test(executable)
    ? { command: process.execPath, args: [executable, ...args] }
    : { command: executable, args };
}

/** Runs a short CLI command to its end. Never throws; `code` is null when it could not finish. */
export function runClaude(
  executable: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs?: number },
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    const cmd = claudeCommand(executable, args);
    const child = spawn(cmd.command, cmd.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? COMMAND_TIMEOUT_MS);
    const finish = (code: number | null) => {
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_COMMAND_OUTPUT) stdout += chunk;
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

export function parseClaudeVersion(text: string): string | undefined {
  return /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1];
}

export function isVersionAtLeast(version: string, min: string): boolean {
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

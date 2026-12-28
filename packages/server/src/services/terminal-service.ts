import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const CWD_SENTINEL_PREFIX = '\n__GC_CWD__';
const CWD_SENTINEL_LINE_RE = /\r?\n?__GC_CWD__([^\r\n]+)\r?\n?/;
const MAX_SENTINEL_HOLD_CHARS = CWD_SENTINEL_PREFIX.length + 4096;
const MAX_TRACKED_TERMINAL_CWDS = 64;

function mightEndWithSentinelPrefix(text: string): boolean {
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline === -1) return false;
  const tail = text.slice(lastNewline);
  if (tail.length > MAX_SENTINEL_HOLD_CHARS) return false;
  if (tail.startsWith(CWD_SENTINEL_PREFIX)) return true;
  return CWD_SENTINEL_PREFIX.startsWith(tail);
}

/**
 * Windows has no process groups, and Git Bash detaches what it starts from the Windows process
 * tree. Its own `ps` still knows which processes belong together, so end each of those with
 * everything below it, then the shell.
 */
const END_BASH_GROUP = `ps | awk -v shell="$1" '
  { sub(/^[A-Z]/, ""); group[NR] = $3; id[NR] = $4; if ($4 == shell) target = $3 }
  END { for (i in id) if (target && group[i] == target) print id[i] }
' | while read -r id; do taskkill //pid "$id" //T //F; done`;

function killWindowsTree(proc: ChildProcess): void {
  const endShell = () => {
    if (proc.exitCode !== null) return;
    spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on(
      'error',
      () => proc.kill(),
    );
  };
  const bash = findWindowsBash();
  if (!bash) {
    endShell();
    return;
  }
  spawn(bash, ['-lc', END_BASH_GROUP, 'bash', String(proc.pid)], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, MSYSTEM: 'MINGW64' },
  })
    .on('error', endShell)
    .on('close', endShell);
}

function signalProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform !== 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fall back to direct child signaling if process group already gone or not detached
    }
  }
  if (process.platform === 'win32' && proc.pid) {
    killWindowsTree(proc);
    return;
  }
  try {
    proc.kill(signal);
  } catch {
    // Process already exited
  }
}

/** Git Bash when installed, so commands read the same as on Linux and macOS. */
function findWindowsBash(): string | undefined {
  const { ProgramFiles, LOCALAPPDATA } = process.env;
  // Not Git\bin\bash.exe: that is a launcher, so its process id is not the shell's.
  return [
    ProgramFiles,
    process.env['ProgramFiles(x86)'],
    LOCALAPPDATA && path.join(LOCALAPPDATA, 'Programs'),
  ]
    .filter((base): base is string => Boolean(base))
    .map((base) => path.join(base, 'Git', 'usr', 'bin', 'bash.exe'))
    .find((file) => existsSync(file));
}

/**
 * The shell and arguments that run `command`, then print the folder it ended in so the next
 * command can continue from there.
 */
export function shellInvocation(command: string): { file: string; args: string[] } {
  const bashScript = (pwd: string) =>
    `trap '__gc_rc=$?; printf "\\n__GC_CWD__%s\\n" "${pwd}"; exit $__gc_rc' EXIT\n${command}`;
  if (process.platform !== 'win32') return { file: '/bin/bash', args: ['-lc', bashScript('$PWD')] };

  const bash = findWindowsBash();
  // `pwd -W` gives C:/… rather than the /c/… form other programs cannot open.
  if (bash) return { file: bash, args: ['-lc', bashScript('$(pwd -W)')] };
  return {
    file: 'powershell.exe',
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $LASTEXITCODE = 0
try {
${command}
if (-not $? -and $LASTEXITCODE -eq 0) { $LASTEXITCODE = 1 }
} finally {
[Console]::Out.Write("\`n__GC_CWD__" + (Get-Location).ProviderPath + "\`n")
}
exit $LASTEXITCODE`,
    ],
  };
}

export class TerminalService {
  private readonly processes = new Map<string, ChildProcess>();
  private readonly cwdByTerminal = new Map<string, string>();

  getCwd(terminalId: string): string | undefined {
    return this.cwdByTerminal.get(terminalId);
  }

  private setCwd(terminalId: string, dir: string): void {
    this.cwdByTerminal.delete(terminalId);
    this.cwdByTerminal.set(terminalId, dir);
    if (this.cwdByTerminal.size > MAX_TRACKED_TERMINAL_CWDS) {
      const oldest = this.cwdByTerminal.keys().next().value;
      if (oldest !== undefined) this.cwdByTerminal.delete(oldest);
    }
  }

  exec(
    terminalId: string,
    cwd: string,
    command: string,
    onOutput: (stream: 'stdout' | 'stderr' | 'system', data: string) => void,
    onExit: (code: number | null) => void,
  ): void {
    this.kill(terminalId);

    const tracked = this.cwdByTerminal.get(terminalId);
    const effectiveCwd = tracked && existsSync(tracked) ? tracked : cwd;
    if (!existsSync(effectiveCwd)) {
      onOutput('system', `The folder ${effectiveCwd} does not exist.\n`);
      onExit(1);
      return;
    }
    const shell = shellInvocation(command);

    const scrubbedEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      const upper = key.toUpperCase();
      if (upper === 'GRAVITON_PASSWORD' || upper === 'GRAVITON_PASSWORD_FILE') continue;
      scrubbedEnv[key] = value;
    }

    const child = spawn(shell.file, shell.args, {
      cwd: effectiveCwd,
      detached: process.platform !== 'win32',
      env: {
        ...scrubbedEnv,
        FORCE_COLOR: '1',
        CLICOLOR_FORCE: '1',
        TERM: 'xterm-256color',
        // Keeps Git Bash in `cwd` instead of moving to the home folder.
        CHERE_INVOKING: '1',
        ...(process.platform === 'win32' ? { MSYSTEM: 'MINGW64' } : {}),
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.processes.set(terminalId, child);

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutBuffer = '';

    const extractSentinels = (input: string): string => {
      if (!input.includes(CWD_SENTINEL_PREFIX)) return input;
      let current = input;
      while (true) {
        const match = current.match(/\n__GC_CWD__([^\r\n]*)\r?\n/);
        if (!match || match.index === undefined) break;
        const nextCwd = match[1].trim();
        if (nextCwd) {
          this.setCwd(terminalId, nextCwd);
        }
        current =
          current.slice(0, match.index) +
          current.slice(match.index + match[0].length);
      }
      return current;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = stdoutDecoder.write(chunk);
      if (!text) return;
      stdoutBuffer = extractSentinels(stdoutBuffer + text);
      if (!stdoutBuffer) return;

      if (mightEndWithSentinelPrefix(stdoutBuffer)) {
        const lastNewline = stdoutBuffer.lastIndexOf('\n');
        const safe = stdoutBuffer.slice(0, lastNewline);
        stdoutBuffer = stdoutBuffer.slice(lastNewline);
        if (safe) onOutput('stdout', safe);
      } else {
        const out = stdoutBuffer;
        stdoutBuffer = '';
        onOutput('stdout', out);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      if (text) onOutput('stderr', text);
    });

    const flushRemaining = () => {
      const stderrTail = stderrDecoder.end();
      if (stderrTail) onOutput('stderr', stderrTail);
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail) stdoutBuffer += stdoutTail;
      if (!stdoutBuffer) return;
      stdoutBuffer = extractSentinels(stdoutBuffer);
      const finalMatch = stdoutBuffer.match(CWD_SENTINEL_LINE_RE);
      if (finalMatch && finalMatch.index !== undefined) {
        const nextCwd = finalMatch[1].trim();
        if (nextCwd) {
          this.setCwd(terminalId, nextCwd);
        }
        stdoutBuffer =
          stdoutBuffer.slice(0, finalMatch.index) +
          stdoutBuffer.slice(finalMatch.index + finalMatch[0].length);
      }
      if (stdoutBuffer) {
        const out = stdoutBuffer;
        stdoutBuffer = '';
        onOutput('stdout', out);
      }
    };

    let exited = false;
    child.on('error', (err: Error) => {
      if (exited) return;
      exited = true;
      if (this.processes.get(terminalId) === child) {
        this.processes.delete(terminalId);
      }
      flushRemaining();
      onOutput('system', `Process error: ${err.message}\n`);
      onExit(1);
    });

    child.on('close', (code: number | null) => {
      if (exited) return;
      exited = true;
      if (this.processes.get(terminalId) === child) {
        this.processes.delete(terminalId);
      }
      flushRemaining();
      onExit(code);
    });
  }

  kill(terminalId: string): boolean {
    const existing = this.processes.get(terminalId);
    if (!existing) return false;
    this.processes.delete(terminalId);
    try {
      signalProcessTree(existing, 'SIGINT');
      if (process.platform === 'win32') return true;
      const termTimer = setTimeout(() => {
        signalProcessTree(existing, 'SIGTERM');
      }, 600);
      termTimer.unref?.();
      const killTimer = setTimeout(() => {
        signalProcessTree(existing, 'SIGKILL');
      }, 1800);
      killTimer.unref?.();
      const clearTimers = () => {
        clearTimeout(termTimer);
        clearTimeout(killTimer);
      };
      existing.once('exit', clearTimers);
      existing.once('close', clearTimers);
    } catch {
      return false;
    }
    return true;
  }

  closeTerminal(terminalId: string): void {
    this.kill(terminalId);
    this.cwdByTerminal.delete(terminalId);
  }

  dispose(): void {
    for (const terminalId of Array.from(this.processes.keys())) {
      this.kill(terminalId);
    }
    this.cwdByTerminal.clear();
  }
}

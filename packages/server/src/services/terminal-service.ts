import { spawn, type ChildProcess } from 'node:child_process';

const CWD_SENTINEL_PREFIX = '\n__GC_CWD__';
const CWD_SENTINEL_LINE_RE = /\r?\n?__GC_CWD__([^\r\n]+)\r?\n?/;

function mightEndWithSentinelPrefix(text: string): boolean {
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline === -1) return false;
  const tail = text.slice(lastNewline);
  if (tail.startsWith(CWD_SENTINEL_PREFIX)) return true;
  return CWD_SENTINEL_PREFIX.startsWith(tail);
}

export class TerminalService {
  private readonly processes = new Map<string, ChildProcess>();
  private readonly cwdByTerminal = new Map<string, string>();

  getCwd(terminalId: string): string | undefined {
    return this.cwdByTerminal.get(terminalId);
  }

  exec(
    terminalId: string,
    cwd: string,
    command: string,
    onOutput: (stream: 'stdout' | 'stderr' | 'system', data: string) => void,
    onExit: (code: number | null) => void,
  ): void {
    this.kill(terminalId);

    const effectiveCwd = this.cwdByTerminal.get(terminalId) ?? cwd;
    const wrappedCommand = `trap '__gc_rc=$?; printf "\\n__GC_CWD__%s\\n" "$PWD"; exit $__gc_rc' EXIT\n${command}`;

    const scrubbedEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      const upper = key.toUpperCase();
      if (upper === 'GRAVITON_PASSWORD' || upper === 'GRAVITON_PASSWORD_FILE') continue;
      scrubbedEnv[key] = value;
    }

    const child = spawn('/bin/bash', ['-lc', wrappedCommand], {
      cwd: effectiveCwd,
      env: {
        ...scrubbedEnv,
        FORCE_COLOR: '1',
        CLICOLOR_FORCE: '1',
        TERM: 'xterm-256color',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.processes.set(terminalId, child);

    let stdoutBuffer = '';

    const extractSentinels = (input: string): string => {
      let current = input;
      while (true) {
        const match = current.match(/\n__GC_CWD__([^\r\n]*)\r?\n/);
        if (!match || match.index === undefined) break;
        const nextCwd = match[1].trim();
        if (nextCwd) {
          this.cwdByTerminal.set(terminalId, nextCwd);
        }
        current =
          current.slice(0, match.index) +
          current.slice(match.index + match[0].length);
      }
      return current;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer = extractSentinels(stdoutBuffer + chunk.toString('utf8'));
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
      onOutput('stderr', chunk.toString('utf8'));
    });

    const flushRemaining = () => {
      if (!stdoutBuffer) return;
      stdoutBuffer = extractSentinels(stdoutBuffer);
      const finalMatch = stdoutBuffer.match(CWD_SENTINEL_LINE_RE);
      if (finalMatch && finalMatch.index !== undefined) {
        const nextCwd = finalMatch[1].trim();
        if (nextCwd) {
          this.cwdByTerminal.set(terminalId, nextCwd);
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

    child.on('error', (err: Error) => {
      if (this.processes.get(terminalId) === child) {
        this.processes.delete(terminalId);
      }
      flushRemaining();
      onOutput('system', `Process error: ${err.message}\n`);
      onExit(1);
    });

    child.on('close', (code: number | null) => {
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
      existing.kill('SIGINT');
      setTimeout(() => {
        if (!existing.killed && existing.exitCode === null) {
          try {
            existing.kill('SIGTERM');
          } catch {
            // Process already exited
          }
        }
      }, 600).unref();
      setTimeout(() => {
        if (!existing.killed && existing.exitCode === null) {
          try {
            existing.kill('SIGKILL');
          } catch {
            // Process already exited
          }
        }
      }, 1800).unref();
    } catch {
      return false;
    }
    return true;
  }

  dispose(): void {
    for (const terminalId of Array.from(this.processes.keys())) {
      this.kill(terminalId);
    }
    this.cwdByTerminal.clear();
  }
}

/**
 * Terminal shells for the whole page, grouped by project. Output keeps arriving here while the
 * panel is closed or another project is open.
 */
import { useMemo, useSyncExternalStore } from 'react';
import type { ClientEvent, ServerEvent } from '@graviton/shared';

export interface OutputChunk {
  stream: 'stdout' | 'stderr' | 'system';
  data: string;
}

export interface CommandRun {
  id: string;
  command: string;
  /** Folder the command started in. */
  cwd: string;
  output: OutputChunk[];
  /** Older output was dropped to keep the page fast. */
  trimmed: boolean;
  status: 'running' | 'stopping' | 'done' | 'lost';
  stopped: boolean;
  code: number | null;
  startedAt: number;
  endedAt?: number;
}

export interface Shell {
  id: string;
  project: string;
  name: string;
  /** Folder the next command starts in. */
  cwd: string;
  runs: CommandRun[];
}

type Send = (event: ClientEvent) => boolean;

const MAX_RUNS = 40;
const MAX_CHARS_PER_RUN = 120_000;
const MAX_HISTORY = 100;

let shells: Shell[] = [];
let activeByProject = new Map<string, string>();
let send: Send = () => false;
let nextId = 1;
const history: string[] = [];
const listeners = new Set<() => void>();

/** Output waiting for the next frame, so a chatty command does not redraw hundreds of times. */
const pending = new Map<string, OutputChunk[]>();
let flushTimer: number | null = null;

function update(next: Shell[]): void {
  shells = next;
  for (const fn of listeners) fn();
}

const patchShell = (id: string, change: (s: Shell) => Shell) =>
  update(shells.map((s) => (s.id === id ? change(s) : s)));

const patchLastRun = (id: string, change: (r: CommandRun) => CommandRun) =>
  patchShell(id, (s) => ({ ...s, runs: s.runs.map((r, i) => (i === s.runs.length - 1 ? change(r) : r)) }));

export const lastRun = (shell: Shell | undefined): CommandRun | undefined => shell?.runs[shell.runs.length - 1];
export const isBusy = (shell: Shell | undefined): boolean => {
  const status = lastRun(shell)?.status;
  return status === 'running' || status === 'stopping';
};

function append(run: CommandRun, chunks: OutputChunk[]): CommandRun {
  const output = [...run.output];
  for (const chunk of chunks) {
    const last = output[output.length - 1];
    if (last?.stream === chunk.stream) output[output.length - 1] = { ...last, data: last.data + chunk.data };
    else output.push({ ...chunk });
  }
  let excess = output.reduce((n, c) => n + c.data.length, 0) - MAX_CHARS_PER_RUN;
  const trimmed = run.trimmed || excess > 0;
  while (excess > 0 && output.length > 0) {
    const first = output[0];
    if (first.data.length <= excess) {
      excess -= first.data.length;
      output.shift();
    } else {
      // Cut at a line start, so the first line shown is whole.
      const newline = first.data.indexOf('\n', excess);
      output[0] = { ...first, data: first.data.slice(newline < 0 ? excess : newline + 1) };
      excess = 0;
    }
  }
  return { ...run, output, trimmed };
}

function flush(): void {
  if (flushTimer !== null) window.clearTimeout(flushTimer);
  flushTimer = null;
  const batches = [...pending];
  pending.clear();
  for (const [id, chunks] of batches) patchLastRun(id, (r) => append(r, chunks));
}

function addShell(project: string): Shell {
  const taken = new Set(shells.filter((s) => s.project === project).map((s) => s.name));
  let number = 1;
  while (taken.has(`Shell ${number}`)) number++;
  const shell: Shell = { id: `shell-${nextId++}`, project, name: `Shell ${number}`, cwd: project, runs: [] };
  activeByProject = new Map(activeByProject).set(project, shell.id);
  update([...shells, shell]);
  return shell;
}

function activeShell(project: string): Shell | undefined {
  const own = shells.filter((s) => s.project === project);
  return own.find((s) => s.id === activeByProject.get(project)) ?? own[0];
}

export const terminal = {
  /** Called once with the socket's send; it returns false while disconnected. */
  connect(fn: Send): void {
    send = fn;
  },

  receive(event: Extract<ServerEvent, { type: 'terminal:output' | 'terminal:exit' }>): void {
    if (event.type === 'terminal:output') {
      pending.set(event.terminalId, [
        ...(pending.get(event.terminalId) ?? []),
        { stream: event.stream, data: event.data },
      ]);
      // A timer rather than an animation frame: those pause in background tabs.
      flushTimer ??= window.setTimeout(flush, 40);
      return;
    }
    flush();
    patchShell(event.terminalId, (s) => ({ ...s, cwd: event.cwd ?? s.cwd }));
    patchLastRun(event.terminalId, (r) => ({ ...r, status: 'done', code: event.code, endedAt: Date.now() }));
  },

  /** The server ends every command of a socket that drops. */
  connectionLost(): void {
    if (!shells.some(isBusy)) return;
    flush();
    update(
      shells.map((s) =>
        isBusy(s)
          ? {
              ...s,
              // The server forgets the folder too.
              cwd: s.project,
              runs: s.runs.map((r, i) =>
                i === s.runs.length - 1 ? { ...r, status: 'lost', endedAt: Date.now() } : r,
              ),
            }
          : { ...s, cwd: s.project },
      ),
    );
  },

  /** Runs in the project's current shell, or a new one when that is busy. */
  run(project: string, command: string): boolean {
    const text = command.trim();
    if (!text) return false;
    const current = activeShell(project);
    const shell = current && !isBusy(current) ? current : addShell(project);
    if (!send({ type: 'terminal:exec', terminalId: shell.id, cwd: shell.cwd, command: text })) return false;
    const index = history.indexOf(text);
    if (index >= 0) history.splice(index, 1);
    history.unshift(text);
    history.length = Math.min(history.length, MAX_HISTORY);
    const run: CommandRun = {
      id: `run-${nextId++}`,
      command: text,
      cwd: shell.cwd,
      output: [],
      trimmed: false,
      status: 'running',
      stopped: false,
      code: null,
      startedAt: Date.now(),
    };
    patchShell(shell.id, (s) => ({ ...s, runs: [...s.runs, run].slice(-MAX_RUNS) }));
    return true;
  },

  stop(id: string): void {
    if (!isBusy(shells.find((s) => s.id === id))) return;
    send({ type: 'terminal:kill', terminalId: id });
    // Done only once the server confirms, so late output stays with its own command.
    patchLastRun(id, (r) => ({ ...r, status: 'stopping', stopped: true }));
  },

  clear(id: string): void {
    patchShell(id, (s) => ({ ...s, runs: isBusy(s) ? s.runs.slice(-1) : [] }));
  },

  addShell,

  select(project: string, id: string): void {
    activeByProject = new Map(activeByProject).set(project, id);
    update([...shells]);
  },

  close(id: string): void {
    send({ type: 'terminal:kill', terminalId: id, close: true });
    pending.delete(id);
    update(shells.filter((s) => s.id !== id));
  },

  history: (): readonly string[] => history,
};

export function useShells(project: string): { shells: Shell[]; active: Shell | undefined } {
  const all = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => shells,
  );
  return useMemo(
    () => ({ shells: all.filter((s) => s.project === project), active: activeShell(project) }),
    [all, project],
  );
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Plus,
  Square,
  Trash2,
  X,
} from 'lucide-react';

export interface TerminalLine {
  id: string;
  stream: 'stdout' | 'stderr' | 'system';
  data: string;
}

export interface TerminalShellEntry {
  id: string;
  name: string;
  lines: TerminalLine[];
  running: boolean;
}

export interface TerminalPanelProps {
  cwd: string;
  terminalOutput: TerminalLine[];
  running: boolean;
  onRunCommand: (cmd: string) => void;
  onKillCommand: () => void;
  onClearTerminal: () => void;
  shells?: TerminalShellEntry[];
  activeShellId?: string;
  onSelectShell?: (id: string) => void;
  onAddShell?: () => void;
  onCloseShell?: (id: string) => void;
}

const QUICK_COMMANDS = ['pwd', 'agy --version', 'agy models', 'ls -la'];

const ANSI_FG_COLORS: Record<number, string> = {
  30: 'ansi-fg-black',
  31: 'ansi-fg-red',
  32: 'ansi-fg-green',
  33: 'ansi-fg-yellow',
  34: 'ansi-fg-blue',
  35: 'ansi-fg-magenta',
  36: 'ansi-fg-cyan',
  37: 'ansi-fg-white',
  90: 'ansi-fg-bright-black',
  91: 'ansi-fg-bright-red',
  92: 'ansi-fg-bright-green',
  93: 'ansi-fg-bright-yellow',
  94: 'ansi-fg-bright-blue',
  95: 'ansi-fg-bright-magenta',
  96: 'ansi-fg-bright-cyan',
  97: 'ansi-fg-bright-white',
};

interface AnsiStyleState {
  fgClass: string | null;
  bold: boolean;
  dim: boolean;
}

export function renderAnsiText(text: string): React.ReactNode {
  if (!text.includes('\x1b[')) {
    return text;
  }

  const sgrPattern = /\x1b\[([0-9;]*)m/g;
  const nodes: React.ReactNode[] = [];
  let state: AnsiStyleState = { fgClass: null, bold: false, dim: false };
  let lastIndex = 0;
  let segmentIndex = 0;
  let match: RegExpExecArray | null;

  const pushChunk = (chunk: string) => {
    if (!chunk) return;
    const classes: string[] = [];
    if (state.fgClass) classes.push(state.fgClass);
    if (state.bold) classes.push('ansi-bold');
    if (state.dim) classes.push('ansi-dim');

    if (classes.length === 0) {
      nodes.push(chunk);
    } else {
      nodes.push(
        <span key={segmentIndex++} className={classes.join(' ')}>
          {chunk}
        </span>
      );
    }
  };

  while ((match = sgrPattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      pushChunk(text.slice(lastIndex, match.index));
    }
    lastIndex = sgrPattern.lastIndex;

    const rawCodes = match[1];
    const codes = rawCodes === '' ? [0] : rawCodes.split(';').map((c) => Number.parseInt(c || '0', 10));

    for (const code of codes) {
      if (!Number.isFinite(code) || code === 0) {
        state = { fgClass: null, bold: false, dim: false };
      } else if (code === 1) {
        state = { ...state, bold: true };
      } else if (code === 2) {
        state = { ...state, dim: true };
      } else if (code === 22) {
        state = { ...state, bold: false, dim: false };
      } else if (code === 39) {
        state = { ...state, fgClass: null };
      } else if (ANSI_FG_COLORS[code]) {
        state = { ...state, fgClass: ANSI_FG_COLORS[code] };
      }
    }
  }

  if (lastIndex < text.length) {
    pushChunk(text.slice(lastIndex));
  }

  if (nodes.length === 0) return '';
  if (nodes.length === 1) return nodes[0];
  return <>{nodes}</>;
}

const TerminalLineRow = React.memo(function TerminalLineRow({
  entry,
}: {
  entry: TerminalLine;
}) {
  const rendered = useMemo(() => renderAnsiText(entry.data), [entry.data]);
  return (
    <pre className={`terminal-line terminal-stream-${entry.stream}`}>
      {rendered}
    </pre>
  );
});

export const TerminalPanel = React.memo(function TerminalPanel({
  cwd,
  terminalOutput,
  running,
  onRunCommand,
  onKillCommand,
  onClearTerminal,
  shells,
  activeShellId,
  onSelectShell,
  onAddShell,
  onCloseShell,
}: TerminalPanelProps) {
  const [command, setCommand] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);

  const logEndRef = useRef<HTMLDivElement | null>(null);

  const activeShell = useMemo(() => {
    if (!shells || shells.length === 0) return null;
    if (activeShellId) {
      return shells.find((s) => s.id === activeShellId) ?? shells[0];
    }
    return shells[0];
  }, [shells, activeShellId]);

  const effectiveOutput = activeShell ? activeShell.lines : terminalOutput;
  const effectiveRunning = activeShell ? activeShell.running : running;

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [effectiveOutput]);

  const executeCommand = (cmd: string) => {
    const trimmed = cmd.trim();
    if (!trimmed) return;
    setHistory((prev) => [trimmed, ...prev.filter((item) => item !== trimmed)].slice(0, 50));
    setHistoryIndex(-1);
    onRunCommand(trimmed);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!command.trim() || effectiveRunning) return;
    executeCommand(command);
    setCommand('');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      if (history.length === 0) return;
      e.preventDefault();
      const nextIdx = Math.min(historyIndex + 1, history.length - 1);
      setHistoryIndex(nextIdx);
      setCommand(history[nextIdx]);
    } else if (e.key === 'ArrowDown') {
      if (historyIndex < 0) return;
      e.preventDefault();
      const nextIdx = historyIndex - 1;
      setHistoryIndex(nextIdx);
      setCommand(nextIdx >= 0 ? history[nextIdx] : '');
    }
  };

  return (
    <div className="terminal-panel">
      <div className="terminal-shell-view">
        {shells && shells.length > 0 && (
          <div className="terminal-shell-tabs" role="tablist" aria-label="Terminal shells">
            {shells.map((shell) => {
              const isActive = activeShell?.id === shell.id;
              return (
                <div
                  key={shell.id}
                  className={`terminal-shell-tab${isActive ? ' active' : ''}`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className="terminal-shell-tab-btn"
                    onClick={() => onSelectShell?.(shell.id)}
                  >
                    <span
                      className={`terminal-shell-dot${shell.running ? ' running' : ''}`}
                      aria-hidden="true"
                    />
                    <span>{shell.name}</span>
                  </button>
                  {onCloseShell && shells.length > 1 && (
                    <button
                      type="button"
                      className="icon-btn xs terminal-shell-close"
                      onClick={() => onCloseShell(shell.id)}
                      title={`Close ${shell.name}`}
                      aria-label={`Close ${shell.name}`}
                    >
                      <X size={12} strokeWidth={1.75} />
                    </button>
                  )}
                </div>
              );
            })}
            {onAddShell && (
              <button
                type="button"
                className="icon-btn terminal-shell-add"
                onClick={onAddShell}
                title="New terminal shell"
                aria-label="New terminal shell"
              >
                <Plus size={14} strokeWidth={1.75} />
              </button>
            )}
          </div>
        )}

        <div className="terminal-quick-bar">
          <div className="terminal-quick-commands">
            {QUICK_COMMANDS.map((cmd) => (
              <button
                key={cmd}
                type="button"
                className="terminal-quick-btn"
                disabled={effectiveRunning}
                onClick={() => executeCommand(cmd)}
              >
                <code>{cmd}</code>
              </button>
            ))}
          </div>
          <div className="terminal-cwd-badge" title={cwd}>
            {cwd}
          </div>
        </div>

        <div className="terminal-output" role="log" aria-live="polite">
          {effectiveOutput.length === 0 ? (
            <div className="terminal-empty">
              Run a command in <code>{cwd}</code>, or pick one above.
            </div>
          ) : (
            effectiveOutput.map((entry) => (
              <TerminalLineRow key={entry.id} entry={entry} />
            ))
          )}
          <div ref={logEndRef} />
        </div>

        <form className="terminal-input-bar" onSubmit={handleSubmit}>
          <span className="terminal-prompt">$</span>
          <input
            type="text"
            className="field-input terminal-command-input"
            placeholder={
              effectiveRunning
                ? 'Command running...'
                : 'Type a command'
            }
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={effectiveRunning}
            aria-label="Shell command"
          />
          {effectiveRunning ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={onKillCommand}
            >
              <Square size={14} strokeWidth={1.75} />
              <span>Stop</span>
            </button>
          ) : (
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!command.trim()}
            >
              <Play size={14} strokeWidth={1.75} />
              <span>Run</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn terminal-clear"
            onClick={onClearTerminal}
            title="Clear output"
            aria-label="Clear output"
          >
            <Trash2 size={16} strokeWidth={1.75} />
          </button>
        </form>
      </div>
    </div>
  );
});

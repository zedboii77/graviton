import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowDown, Copy, CornerDownLeft, Eraser, MessageSquarePlus, Plus, RotateCw, Square, X } from 'lucide-react';
import { copyText } from '../lib/clipboard';
import { renderAnsi, stripAnsi } from '../lib/ansi';
import { projectName, resolveProjectPath } from '../lib/files-api';
import { formatDuration } from '../lib/format';
import { isBusy, lastRun, terminal, useShells, type CommandRun } from '../lib/terminal-store';

export interface TerminalPanelProps {
  /** Project folder. Each project has its own shells. */
  cwd: string;
  connected: boolean;
  onAddToMessage: (title: string, text: string) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

const SUGGESTIONS = ['git status', 'ls -la', 'agy --version'];
/** What one command may add to a message; the end of the output is what usually matters. */
const MAX_QUOTE_CHARS = 8_000;

function folderLabel(folder: string, project: string): string {
  const at = resolveProjectPath(folder, project);
  if (!at) return projectName(project);
  return at.external ? at.path : `${projectName(project)}/${at.path}`;
}

const plainOutput = (run: CommandRun) => stripAnsi(run.output.map((c) => c.data).join('')).trim();

function RunStatus({ run }: { run: CommandRun }) {
  const running = run.status === 'running' || run.status === 'stopping';
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);

  const seconds = ((run.endedAt ?? now) - run.startedAt) / 1000;
  if (run.status === 'stopping') return <span className="term-status">Stopping…</span>;
  if (running) {
    return (
      <span className="term-status">
        <span className="session-ball is-running" aria-hidden="true" />
        {seconds >= 1 ? `${Math.floor(seconds)}s` : 'Running'}
      </span>
    );
  }
  if (run.status === 'lost') return <span className="term-status is-bad">Connection lost</span>;
  if (run.stopped) return <span className="term-status">Stopped</span>;
  if (run.code) return <span className="term-status is-bad">Exit code {run.code}</span>;
  return <span className="term-status">{formatDuration(seconds)}</span>;
}

const Run = memo(function Run({
  run,
  project,
  canRun,
  onAddToMessage,
  onNotify,
}: {
  run: CommandRun;
  project: string;
  canRun: boolean;
} & Pick<TerminalPanelProps, 'onAddToMessage' | 'onNotify'>) {
  const rendered = useMemo(
    () =>
      run.output.map((chunk, i) => (
        <span key={i} className={`is-${chunk.stream}`}>
          {renderAnsi(chunk.data)}
        </span>
      )),
    [run.output],
  );
  const finished = run.status === 'done' || run.status === 'lost';
  const isEmpty = !run.output.some((c) => c.data.trim());

  const copy = () =>
    copyText(plainOutput(run)).then(
      () => onNotify('Output copied'),
      () => onNotify('Copy failed', 'error'),
    );
  const addToMessage = () => {
    const output = plainOutput(run);
    const kept =
      output.length > MAX_QUOTE_CHARS ? `[earlier output left out]\n${output.slice(-MAX_QUOTE_CHARS)}` : output;
    const result = run.code ? `\n[exit code ${run.code}]` : '';
    onAddToMessage(run.command.split('\n')[0].slice(0, 60), `$ ${run.command}\n${kept}${result}`);
  };

  return (
    <section className="term-run" aria-label={run.command}>
      <header>
        <code title={`In ${folderLabel(run.cwd, project)}`}>{run.command}</code>
        <RunStatus run={run} />
        <span className="term-run-actions">
          {!isEmpty && (
            <button type="button" className="icon-btn" title="Copy output" aria-label="Copy output" onClick={copy}>
              <Copy size={14} strokeWidth={1.7} />
            </button>
          )}
          {finished && (
            <>
              <button
                type="button"
                className="icon-btn"
                title="Add to message"
                aria-label="Add this command and its output to the message"
                onClick={addToMessage}
              >
                <MessageSquarePlus size={14} strokeWidth={1.7} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="Run again"
                aria-label="Run again"
                disabled={!canRun}
                onClick={() => terminal.run(project, run.command)}
              >
                <RotateCw size={14} strokeWidth={1.7} />
              </button>
            </>
          )}
        </span>
      </header>
      {run.trimmed && <p className="term-note">Earlier output was dropped to keep things fast.</p>}
      {!isEmpty && <pre>{rendered}</pre>}
      {isEmpty && finished && <p className="term-note">No output</p>}
    </section>
  );
});

export const TerminalPanel = memo(function TerminalPanel({
  cwd,
  connected,
  onAddToMessage,
  onNotify,
}: TerminalPanelProps) {
  const { shells, active } = useShells(cwd);
  const [draft, setDraft] = useState('');
  const [recall, setRecall] = useState(-1);
  const [pinned, setPinned] = useState(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const busy = isBusy(active);
  const canRun = connected && !busy;
  const latest = lastRun(active);

  // Follow new output, unless the user has scrolled up to read.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinned) el.scrollTop = el.scrollHeight;
  }, [active?.runs, pinned]);
  useLayoutEffect(() => setPinned(true), [active?.id, latest?.id]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft]);

  const run = (command: string) => {
    if (!canRun || !terminal.run(cwd, command)) return;
    setDraft('');
    setRecall(-1);
    inputRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const el = e.currentTarget;
    const history = terminal.history();
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      run(draft);
    } else if (e.ctrlKey && e.key.toLowerCase() === 'c' && el.selectionStart === el.selectionEnd) {
      e.preventDefault();
      if (busy && active) terminal.stop(active.id);
      else setDraft('');
    } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      if (active) terminal.clear(active.id);
    } else if (
      (e.key === 'ArrowUp' && !draft.slice(0, el.selectionStart).includes('\n') && recall < history.length - 1) ||
      (e.key === 'ArrowDown' && !draft.slice(el.selectionEnd).includes('\n') && recall >= 0)
    ) {
      e.preventDefault();
      const next = recall + (e.key === 'ArrowUp' ? 1 : -1);
      setRecall(next);
      setDraft(next < 0 ? '' : history[next]);
    }
  };

  return (
    <div className="term">
      {/* The first shell appears with the first command */}
      {shells.length > 0 && (
        <div className="term-shells">
          <div role="tablist" aria-label="Shells">
            {shells.map((s) => (
              <span key={s.id} className={s === active ? 'is-active' : ''}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={s === active}
                  onClick={() => terminal.select(cwd, s.id)}
                >
                  {isBusy(s) && <span className="session-ball is-running" role="img" aria-label="Running" />}
                  {s.name}
                </button>
                {shells.length > 1 && (
                  <button
                    type="button"
                    aria-label={isBusy(s) ? `Stop and close ${s.name}` : `Close ${s.name}`}
                    title={isBusy(s) ? 'Stop and close' : 'Close'}
                    onClick={() => terminal.close(s.id)}
                  >
                    <X size={13} />
                  </button>
                )}
              </span>
            ))}
          </div>
          <button
            type="button"
            className="icon-btn"
            title="New shell"
            aria-label="New shell"
            onClick={() => {
              terminal.addShell(cwd);
              inputRef.current?.focus();
            }}
          >
            <Plus size={16} />
          </button>
          {active && active.runs.length > 0 && (
            <button
              type="button"
              className="icon-btn term-clear"
              title="Clear (Ctrl+L)"
              aria-label="Clear output"
              onClick={() => terminal.clear(active.id)}
            >
              <Eraser size={15} strokeWidth={1.7} />
            </button>
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        className="term-scroll"
        // Focusable, so the keyboard can scroll it
        tabIndex={0}
        role="log"
        aria-label="Command output"
        aria-live="off"
        onScroll={(e) => {
          const el = e.currentTarget;
          setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
      >
        {active && active.runs.length > 0 ? (
          active.runs.map((r) => (
            <Run
              key={r.id}
              run={r}
              project={cwd}
              canRun={canRun}
              onAddToMessage={onAddToMessage}
              onNotify={onNotify}
            />
          ))
        ) : (
          <div className="panel-empty">
            <strong>Run commands in {projectName(cwd)}</strong>
            <span>Output can go straight into your message. Commands that ask for input will not work here.</span>
            <div className="term-suggestions">
              {SUGGESTIONS.map((command) => (
                <button key={command} type="button" disabled={!canRun} onClick={() => run(command)}>
                  {command}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      <span className="sr-only" role="status">
        {latest && !busy && `${latest.command} ${latest.stopped ? 'stopped' : latest.code ? `failed with exit code ${latest.code}` : 'finished'}`}
      </span>

      {!pinned && (
        <button type="button" className="term-latest" onClick={() => setPinned(true)}>
          <ArrowDown size={14} />
          Latest output
        </button>
      )}

      <form
        className="term-input"
        onSubmit={(e) => {
          e.preventDefault();
          run(draft);
        }}
        onClick={(e) => e.target === e.currentTarget && inputRef.current?.focus()}
      >
        <span className="term-folder" title={active?.cwd ?? cwd}>
          {folderLabel(active?.cwd ?? cwd, cwd)}
        </span>
        <textarea
          ref={inputRef}
          rows={1}
          value={draft}
          placeholder={!connected ? 'Disconnected, retrying' : busy ? 'Type the next command' : 'Type a command'}
          aria-label="Command"
          onChange={(e) => {
            setDraft(e.target.value);
            setRecall(-1);
          }}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
        />
        {busy && active ? (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={latest?.status === 'stopping'}
            title="Stop (Ctrl+C)"
            onClick={() => terminal.stop(active.id)}
          >
            <Square size={11} fill="currentColor" />
            Stop
          </button>
        ) : (
          <button type="submit" className="btn btn-ink" disabled={!canRun || !draft.trim()}>
            <CornerDownLeft size={14} />
            Run
          </button>
        )}
      </form>
    </div>
  );
});

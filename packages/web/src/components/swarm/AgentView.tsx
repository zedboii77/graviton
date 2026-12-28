import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, Check, ChevronRight, MoreHorizontal, X } from 'lucide-react';
import type {
  SubagentWorkerTurn,
  SwarmTranscriptStep,
  SwarmWorker,
  SwarmWorkerDetail,
  ToolCallItem,
} from '@graviton/shared';
import { api } from '../../lib/api';
import { formatTokens } from '../../lib/format';
import { MarkdownView } from '../../lib/markdown';
import { DiffLines } from '../DiffLines';
import { ModelIcon } from '../ModelIcon';
import type { MenuAnchor } from '../sidebar/Menu';
import { AgentMenu, type StopKind } from './AgentList';
import {
  agentLine,
  Elapsed,
  MessageBox,
  messageOf,
  needsApproval,
  StatusBall,
  statusText,
  type Notify,
} from './swarm-parts';

const REFRESH_MS = 4000;
const FIRST_TURNS = 20;

type OpenFile = (path: string, line?: number) => void;

function Thinking({ text, expand }: { text: string; expand: boolean }) {
  return (
    <details className="swarm-think" open={expand}>
      <summary>
        <ChevronRight size={13} aria-hidden="true" />
        Thinking
      </summary>
      <p>{text}</p>
    </details>
  );
}

const Step = memo(function Step({ tool, onOpenFile }: { tool: ToolCallItem; onOpenFile: OpenFile }) {
  const [open, setOpen] = useState(false);
  const failed = tool.status === 'error' || tool.status === 'denied';
  const more = Boolean(tool.diff || tool.output || tool.error);
  const title = tool.title || tool.name;
  // Many titles already contain the file, so only add it when it says something new.
  const file = tool.filePath?.split(/[\\/]/).pop();
  return (
    <li className={open ? 'is-open' : ''}>
      <button type="button" disabled={!more} aria-expanded={more ? open : undefined} onClick={() => setOpen((v) => !v)}>
        {tool.status === 'running' ? (
          <span className="session-ball is-running" role="img" aria-label="Running" />
        ) : failed ? (
          <X size={13} strokeWidth={2.4} className="is-bad" aria-label={tool.status === 'denied' ? 'Denied' : 'Failed'} />
        ) : (
          <Check size={13} strokeWidth={2.2} aria-label="Done" />
        )}
        <span title={tool.filePath || title}>
          {title}
          {file && !title.includes(file) && ` ${file}`}
        </span>
        {more && <ChevronRight size={13} aria-hidden="true" />}
      </button>
      {open && (
        <div className="swarm-step-detail">
          {tool.filePath && (
            <button type="button" className="swarm-more" onClick={() => onOpenFile(tool.filePath!)}>
              Open {file}
            </button>
          )}
          {tool.error && <p className="is-bad">{tool.error.message}</p>}
          {tool.diff ? <DiffLines diff={tool.diff} /> : tool.output && <pre>{tool.output}</pre>}
        </div>
      )}
    </li>
  );
});

function Steps({ tools, live, onOpenFile }: { tools: ToolCallItem[]; live: boolean; onOpenFile: OpenFile }) {
  const failed = tools.filter((t) => t.status === 'error' || t.status === 'denied').length;
  // Open while working, folded once done, and left alone after the reader touches it.
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? live;
  return (
    <div className="swarm-steps">
      <button type="button" className="swarm-more" aria-expanded={shown} onClick={() => setOpen(!shown)}>
        <ChevronRight size={13} aria-hidden="true" />
        {tools.length} step{tools.length === 1 ? '' : 's'}
        {failed > 0 && `, ${failed} failed`}
      </button>
      {shown && (
        <ul>
          {tools.map((t) => (
            <Step key={t.id} tool={t} onOpenFile={onOpenFile} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Said({ label, text }: { label: string; text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 260 || text.split('\n').length > 4;
  return (
    <div className="swarm-said">
      <strong>{label}</strong>
      <p className={open ? 'is-open' : ''}>{text}</p>
      {long && (
        <button type="button" className="swarm-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
}

function Turn({ turn, first, expand, onOpenFile }: { turn: SubagentWorkerTurn; first: boolean; expand: boolean; onOpenFile: OpenFile }) {
  const live = turn.status === 'running';
  return (
    <article className="swarm-turn">
      {turn.prompt.trim() && <Said label={first ? 'Task' : 'Follow-up'} text={turn.prompt.trim()} />}
      {turn.thinking?.trim() && <Thinking text={turn.thinking.trim()} expand={expand} />}
      {turn.toolCalls.length > 0 && <Steps tools={turn.toolCalls} live={live} onOpenFile={onOpenFile} />}
      {turn.steeredMessages?.map((m) => (
        <Said
          key={m.id}
          label={m.status === 'pending_permission' ? 'Sent while working, not read yet' : 'Sent while working'}
          text={m.content}
        />
      ))}
      {turn.response && <MarkdownView content={turn.response} streaming={live} onOpenFile={onOpenFile} />}
      {turn.error && (
        <p className="swarm-error" role="alert">
          {turn.error}
        </p>
      )}
      {turn.status === 'canceled' && !turn.error && <p className="swarm-event">Stopped before it finished</p>}
    </article>
  );
}

/** Antigravity's own agents only report single steps, not whole turns. */
const NativeStep = memo(function NativeStep({ step, expand }: { step: SwarmTranscriptStep; expand: boolean }) {
  const user = step.type === 'USER_INPUT';
  const text = step.content?.trim();
  return (
    <article className="swarm-turn">
      {step.thinking?.trim() && <Thinking text={step.thinking.trim()} expand={expand} />}
      {text && (user ? <Said label="Message" text={text} /> : <MarkdownView content={text} compact />)}
      {step.toolCalls && step.toolCalls.length > 0 && (
        <ul className="swarm-native-steps">
          {step.toolCalls.map((t, i) => (
            <li key={i}>{t.title || t.name}</li>
          ))}
        </ul>
      )}
    </article>
  );
});

interface FileDiff {
  path: string;
  diff: string;
}

/** One entry per changed file. Files git has no diff for (new, untracked) are listed without one. */
function splitDiff(diff: string | undefined, changed: string[]): FileDiff[] {
  const found: FileDiff[] = [];
  const text = (diff ?? '').split(/\n\nUntracked files:\n/)[0];
  for (const part of text.split(/^(?=diff --git )/m)) {
    if (!part.startsWith('diff --git ')) continue;
    const path =
      /^\+\+\+ b\/(.+?)\s*$/m.exec(part)?.[1] ??
      /^--- a\/(.+?)\s*$/m.exec(part)?.[1] ??
      /^diff --git a\/.* b\/(.+?)\s*$/m.exec(part)?.[1];
    if (!path) continue;
    const body = part.indexOf('\n@@');
    found.push({ path, diff: body < 0 ? '' : part.slice(body + 1) });
  }
  const seen = new Set(found.map((f) => f.path));
  return [...found, ...changed.filter((p) => !seen.has(p)).map((path) => ({ path, diff: '' }))];
}

function Changes({ detail }: { detail: SwarmWorkerDetail }) {
  const git = detail.gitSummary;
  const files = useMemo(() => splitDiff(git?.diff, git?.changedFiles ?? []), [git]);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  if (files.length === 0) return <p className="panel-hint">It has not changed any files yet.</p>;
  const untracked = new Set((git?.diff?.split(/\n?\n?Untracked files:\n/)[1] ?? '').split('\n').map((l) => l.replace(/^- /, '')));
  return (
    <div className="swarm-changes">
      {git?.branch && (
        <p className="panel-hint">
          On branch <code>{git.branch}</code>. Ask the main agent to merge it when you are happy with it.
        </p>
      )}
      {files.map((f) => {
        const open = !closed.has(f.path);
        return (
          <section key={f.path}>
            <button
              type="button"
              aria-expanded={open}
              title={f.path}
              onClick={() =>
                setClosed((set) => {
                  const next = new Set(set);
                  if (!next.delete(f.path)) next.add(f.path);
                  return next;
                })
              }
            >
              <ChevronRight size={13} aria-hidden="true" />
              <span>{f.path}</span>
              {untracked.has(f.path) && <span className="panel-tag">New</span>}
            </button>
            {open &&
              (f.diff ? (
                <DiffLines diff={f.diff} />
              ) : (
                <p className="changes-note">
                  {untracked.has(f.path) ? 'A new file that is not committed yet.' : 'No text changes to show.'}
                </p>
              ))}
          </section>
        );
      })}
    </div>
  );
}

function whyNoMessages(w: SwarmWorker): string {
  if (w.role === 'coordinator') return 'This is the main agent. Talk to it in the chat.';
  if (w.canRespawn) return 'This agent has ended.';
  if (w.status === 'killed') return 'This agent has been closed.';
  return 'The main agent started this one, so it cannot be messaged directly.';
}

export function AgentView({
  sessionId,
  worker,
  draft,
  busy,
  syncNonce,
  expandThinking,
  onDraft,
  onSend,
  onBack,
  onStop,
  onRunAgain,
  onOpenFile,
  onNotify,
}: {
  sessionId: string;
  worker: SwarmWorker;
  draft: string;
  busy: boolean;
  syncNonce: number;
  expandThinking: boolean;
  onDraft: (text: string) => void;
  onSend: (text: string) => Promise<boolean>;
  /** Missing when the list is visible next to it. */
  onBack?: () => void;
  onStop: (worker: SwarmWorker, kind: StopKind) => void;
  onRunAgain: (worker: SwarmWorker) => void;
  onOpenFile: OpenFile;
  onNotify: Notify;
}) {
  const [detail, setDetail] = useState<SwarmWorkerDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'work' | 'changes'>('work');
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [limit, setLimit] = useState(FIRST_TURNS);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const request = useRef(0);

  const load = useCallback(async () => {
    const mine = ++request.current;
    try {
      const data = await api.getSwarmWorkerDetail(sessionId, worker.id, worker.source);
      if (mine !== request.current) return;
      setDetail(data);
      setError(null);
    } catch (err) {
      if (mine === request.current) setError(messageOf(err));
    }
  }, [sessionId, worker.id, worker.source]);

  // Load now and whenever the agent moves on; the text it is writing needs a slow poll as well.
  const running = worker.status === 'running';
  useEffect(() => {
    const id = window.setTimeout(() => void load(), 150);
    return () => window.clearTimeout(id);
  }, [load, worker.status, worker.toolCallCount, worker.turnCount, syncNonce]);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [load, running]);
  useEffect(() => () => void (request.current += 1), []);

  const turns = detail?.turns ?? [];
  const steps = turns.length === 0 ? (detail?.recentSteps ?? []).filter((s) => s.content?.trim() || s.thinking?.trim() || s.toolCalls?.length) : [];
  const shownTurns = turns.slice(-limit);
  const changed = detail?.gitSummary?.changedFiles.length ?? 0;
  const canSeeChanges = changed > 0 || worker.canInspectDiff;
  const tab = canSeeChanges ? view : 'work';

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinned.current && tab === 'work') el.scrollTop = el.scrollHeight;
  }, [detail, tab]);
  useLayoutEffect(() => {
    if (tab === 'changes') scrollRef.current?.scrollTo(0, 0);
  }, [tab]);

  const facts = [
    worker.role.toLowerCase() !== worker.name.toLowerCase() && worker.role,
    worker.usage && worker.usage.totalTokens > 0 && `${formatTokens(worker.usage.totalTokens)} tokens`,
    worker.worktreeBranch || (worker.workspaceMode === 'inherit' && 'in the project folder'),
  ].filter(Boolean) as string[];

  return (
    <div className="swarm-agent">
      <header className="pform-head">
        {onBack && (
          <button type="button" className="icon-btn" aria-label="Back to agents" title="Back" onClick={onBack}>
            <ArrowLeft size={16} />
          </button>
        )}
        <StatusBall worker={worker} />
        <strong title={worker.name}>{worker.name}</strong>
        <span className="swarm-state">
          {busy ? 'Stopping…' : statusText(worker)} <Elapsed worker={worker} />
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label={`Actions for ${worker.name}`}
          aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: r.right, top: r.top, bottom: r.bottom, align: 'end' });
          }}
        >
          <MoreHorizontal size={16} />
        </button>
      </header>
      <p className="swarm-about">
        {worker.model && (
          <span>
            <ModelIcon
              model={worker.model}
              provider={worker.modelProvider === 'google' ? 'google' : worker.providerName}
              size={13}
            />
            {worker.model}
          </span>
        )}
        {facts.map((f) => (
          <span key={f} title={f}>
            {f}
          </span>
        ))}
      </p>

      {canSeeChanges && (
        <div className="panel-switch" role="group" aria-label="View">
          <button type="button" aria-pressed={tab === 'work'} onClick={() => setView('work')}>
            Work
          </button>
          <button type="button" aria-pressed={tab === 'changes'} onClick={() => setView('changes')}>
            Changes{changed > 0 && ` ${changed}`}
          </button>
        </div>
      )}
      {needsApproval(worker) && (
        <div className="panel-banner" role="status">
          <span>It is waiting for you to approve a step. You can do that in the chat.</span>
        </div>
      )}
      {error && detail && (
        <div className="panel-banner" role="alert">
          <span>This view stopped updating: {error}</span>
          <button type="button" className="btn btn-ghost" onClick={() => void load()}>
            Try again
          </button>
        </div>
      )}

      {!detail ? (
        <div className="panel-empty">
          {error ? (
            <>
              <strong>This agent’s work could not be loaded</strong>
              <span>{error}</span>
              <button type="button" className="btn btn-ghost" onClick={() => void load()}>
                Try again
              </button>
            </>
          ) : (
            <span role="status">Loading…</span>
          )}
        </div>
      ) : (
        <div
          ref={scrollRef}
          className="swarm-scroll swarm-work"
          tabIndex={0}
          aria-label={tab === 'work' ? `What ${worker.name} did` : `Files ${worker.name} changed`}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (tab === 'work') pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          }}
        >
          {tab === 'changes' ? (
            <Changes detail={detail} />
          ) : (
            <>
              {shownTurns.length < turns.length && (
                <button type="button" className="btn btn-ghost swarm-earlier" onClick={() => setLimit((n) => n + FIRST_TURNS)}>
                  Show earlier work
                </button>
              )}
              {shownTurns.map((t, i) => {
                const at = turns.length - shownTurns.length + i;
                return <Turn key={at} turn={t} first={at === 0} expand={expandThinking} onOpenFile={onOpenFile} />;
              })}
              {steps.map((s) => (
                <NativeStep key={s.index} step={s} expand={expandThinking} />
              ))}
              {turns.length === 0 && steps.length === 0 && (
                <p className="panel-hint">{running ? 'It is getting started.' : 'It left no record of its work.'}</p>
              )}
              {worker.status === 'error' && worker.error && !turns.some((t) => t.error) && (
                <p className="swarm-error" role="alert">
                  {worker.error}
                </p>
              )}
              {running && (
                <p className="swarm-now" role="status">
                  <span className="session-ball is-running" aria-hidden="true" />
                  {agentLine(worker) || 'Working'}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {worker.canMessage ? (
        <MessageBox
          value={draft}
          label={`Message to ${worker.name}`}
          placeholder={running ? `Tell ${worker.name} something while it works` : `Give ${worker.name} more to do`}
          hint={worker.source === 'swarm' ? 'The main agent passes this on.' : undefined}
          onChange={onDraft}
          onSend={(text) => {
            pinned.current = true;
            return onSend(text).then((ok) => {
              if (ok) void load();
              return ok;
            });
          }}
        />
      ) : (
        <div className="swarm-ended">
          <AlertCircle size={15} strokeWidth={1.7} aria-hidden="true" />
          <span>{whyNoMessages(worker)}</span>
          {worker.canRespawn && worker.source === 'cswarm' && (
            <button type="button" className="btn btn-ghost" onClick={() => onRunAgain(worker)}>
              Run again
            </button>
          )}
        </div>
      )}

      {menu && (
        <AgentMenu
          worker={worker}
          anchor={menu}
          busy={busy}
          onClose={() => setMenu(null)}
          onStop={onStop}
          onRunAgain={onRunAgain}
          onNotify={onNotify}
        />
      )}
    </div>
  );
}

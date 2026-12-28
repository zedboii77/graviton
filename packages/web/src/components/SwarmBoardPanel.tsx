import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, MoreHorizontal, Pencil, Plus, RefreshCw, Settings, Square } from 'lucide-react';
import type { SwarmSnapshot, SwarmWorker } from '@graviton/shared';
import { api } from '../lib/api';
import { formatTokens } from '../lib/format';
import { setSwarmPlace, useSwarmPlace, type SwarmView } from '../lib/swarm-store';
import { ConfirmDialog, PromptDialog } from './files/ConfirmDialog';
import { Menu, MenuItem, type MenuAnchor } from './sidebar/Menu';
import { AgentList, type StopKind } from './swarm/AgentList';
import { AgentView } from './swarm/AgentView';
import { newStart, startAgain, StartAgentForm } from './swarm/StartAgentForm';
import { SwarmMessages } from './swarm/SwarmMessages';
import { hasPlan, SwarmPlan } from './swarm/SwarmPlan';
import { groupOf, keyOf, makeRunAction, MessageBox, sendToAgent, type Notify } from './swarm/swarm-parts';

/** From this width the agents stay visible next to whatever is open. */
const WIDE_PX = 780;

export interface SwarmBoardPanelProps {
  sessionId: string | null;
  snapshot: SwarmSnapshot | null;
  loading: boolean;
  /** Why the last load failed. */
  error: string | null;
  /** An agent's key, id, name or conversation id. */
  selectedWorkerId: string | null;
  onSelectWorker: (id: string | null) => void;
  onRefresh: () => void;
  onSnapshotUpdate: (snapshot: SwarmSnapshot) => void;
  onOpenFile: (path: string, line?: number) => void;
  onPrefillComposer: (text: string) => void;
  onOpenSubagentSettings: () => void;
  onNotify: Notify;
  syncNonce: number;
  autoExpandReasoning: boolean;
}

export const SwarmBoardPanel = memo(function SwarmBoardPanel(props: SwarmBoardPanelProps) {
  const { sessionId } = props;
  if (!sessionId) {
    return (
      <div className="panel-empty">
        <strong>No session open</strong>
        <span>Agents belong to a session. Open or start one to see them here.</span>
      </div>
    );
  }
  // A fresh panel per session, so nothing half done carries over to another one.
  return <Swarm key={sessionId} {...props} sessionId={sessionId} />;
});

function summary(workers: SwarmWorker[], tokens: number): string {
  const count = (group: string) => workers.filter((w) => groupOf(w) === group).length;
  const parts = [
    [count('attention'), count('attention') === 1 ? 'needs a look' : 'need a look'],
    [count('working'), 'working'],
    [count('waiting'), 'waiting'],
    [count('closed'), 'closed'],
  ]
    .filter(([n]) => n)
    .map(([n, label]) => `${n} ${label}`);
  if (tokens > 0) parts.push(`${formatTokens(tokens)} tokens`);
  return parts.join(', ');
}

function Swarm({
  sessionId,
  snapshot,
  loading,
  error,
  selectedWorkerId,
  onSelectWorker,
  onRefresh,
  onSnapshotUpdate,
  onOpenFile,
  onPrefillComposer,
  onOpenSubagentSettings,
  onNotify,
  syncNonce,
  autoExpandReasoning,
}: SwarmBoardPanelProps & { sessionId: string }) {
  const place = useSwarmPlace(sessionId);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [asking, setAsking] = useState<
    { kind: 'rename' } | { kind: 'stop-all' } | { kind: StopKind; worker: SwarmWorker } | null
  >(null);
  const [wide, setWide] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setWide(el.clientWidth >= WIDE_PX));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const run = useMemo(() => makeRunAction(onSnapshotUpdate, onNotify), [onSnapshotUpdate, onNotify]);

  const workers = snapshot?.workers ?? [];
  const messages = snapshot?.messages ?? [];
  const sources = snapshot?.sources ?? [];
  const mixed = sources.length > 1;
  const plan = snapshot?.plan;
  const canStart = Boolean(snapshot && (snapshot.cswarmAvailable || sources.includes('swarm')));

  const wanted = selectedWorkerId?.trim();
  const selected = wanted
    ? (workers.find((w) => keyOf(w) === wanted) ??
      workers.find((w) => w.id === wanted || w.conversationId === wanted) ??
      workers.find((w) => w.name.toLowerCase() === wanted.toLowerCase()) ??
      null)
    : null;

  const views: SwarmView[] = ['agents', 'messages', ...(hasPlan(plan) ? (['plan'] as const) : [])];
  const fallback: SwarmView =
    workers.length > 0 ? 'agents' : messages.length > 0 ? 'messages' : hasPlan(plan) ? 'plan' : 'agents';
  const chosen = place.view && views.includes(place.view) ? place.view : fallback;
  // The list has its own column when there is room.
  const view = wide && chosen === 'agents' ? 'messages' : chosen;

  const open = (w: SwarmWorker) => onSelectWorker(keyOf(w));
  const runAgain = (w: SwarmWorker) => setSwarmPlace(sessionId, { start: startAgain(w) });

  const stop = async (worker: SwarmWorker, kind: StopKind) => {
    setAsking(null);
    const key = keyOf(worker);
    setBusy((set) => new Set(set).add(key));
    const res = await run(`${worker.name} could not be stopped`, () =>
      api.killSwarmWorker(sessionId, worker.id, {
        source: worker.source,
        workerName: worker.name,
        removeWorktree: kind === 'discard',
        deleteBranch: kind === 'discard',
      }),
    );
    setBusy((set) => new Set([...set].filter((k) => k !== key)));
    if (res?.routedVia === 'coordinator') onNotify(`Asked the main agent to stop ${worker.name}`);
  };

  const askStop = (worker: SwarmWorker, kind: StopKind) => {
    // Closing an agent that has finished its turn loses nothing: it can be run again.
    if (kind === 'stop' && worker.source === 'cswarm' && worker.status !== 'running') void stop(worker, kind);
    else setAsking({ kind, worker });
  };

  const live = workers.filter((w) => w.source === 'cswarm' && w.canKill && (w.status === 'running' || w.status === 'waiting'));
  const stopAll = async () => {
    setAsking(null);
    const keys = live.map(keyOf);
    setBusy((set) => new Set([...set, ...keys]));
    await run('The agents could not be stopped', () => api.killAllSwarmWorkers(sessionId));
    setBusy((set) => new Set([...set].filter((k) => !keys.includes(k))));
  };

  // ---- Group message: one choice says both which swarm and who ----
  const targets = sources.flatMap((source) => {
    const list = workers.filter((w) => w.source === source && w.canMessage);
    return [{ value: `${source}:`, source, label: 'Everyone', worker: undefined as SwarmWorker | undefined }].concat(
      list.map((w) => ({ value: `${source}:@${w.id}`, source, label: w.name, worker: w })),
    );
  });
  const target = targets.find((t) => t.value === place.target) ?? targets[0];
  const sendMessage = async (text: string): Promise<boolean> => {
    if (!target) return false;
    if (target.worker) return sendToAgent(sessionId, target.worker, text, run, onNotify);
    const res = await run('Your message was not sent', () =>
      api.postSwarmBoard(sessionId, { source: target.source, message: text }),
    );
    if (res?.routedVia === 'coordinator') onNotify('The main agent will post this for you');
    return res !== null;
  };

  if (place.start && snapshot) {
    return (
      <div className="swarm" ref={rootRef}>
        <StartAgentForm
          // A new form when another agent is run again
          key={place.start.againId ?? 'new'}
          sessionId={sessionId}
          snapshot={snapshot}
          start={place.start}
          onSnapshot={onSnapshotUpdate}
          onNotify={onNotify}
        />
      </div>
    );
  }

  const failed = error && (
    <div className="panel-banner" role="alert">
      <span>The swarm could not be refreshed: {error}</span>
      <button type="button" className="btn btn-ghost" onClick={onRefresh}>
        Try again
      </button>
    </div>
  );

  if (!snapshot || (workers.length === 0 && messages.length === 0 && !hasPlan(plan))) {
    return (
      <div className="swarm" ref={rootRef}>
        {snapshot && failed}
        <div className="panel-empty">
          {!snapshot && error ? (
            <>
              <strong>The swarm could not be loaded</strong>
              <span>{error}</span>
              <button type="button" className="btn btn-ghost" disabled={loading} onClick={onRefresh}>
                {loading ? 'Trying…' : 'Try again'}
              </button>
            </>
          ) : !snapshot ? (
            <span role="status">Loading…</span>
          ) : (
            <>
              <strong>Put more agents on it</strong>
              <span>
                Split a big task between several agents. They work side by side, share what they find, and you can follow
                and guide each one here.
              </span>
              <div className="swarm-first">
                {snapshot.cswarmAvailable ? (
                  <>
                    <button type="button" className="btn btn-primary" onClick={() => setSwarmPlace(sessionId, { start: newStart(snapshot) })}>
                      <Plus size={15} />
                      Start an agent
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={() => onPrefillComposer('/cswarm ')}>
                      Let the main agent split it up
                      <ArrowUpRight size={14} />
                    </button>
                  </>
                ) : (
                  <button type="button" className="btn btn-primary" onClick={() => onPrefillComposer('/swarm ')}>
                    Let the main agent split it up
                  </button>
                )}
              </div>
              {snapshot.cswarmAvailable ? (
                <button type="button" className="swarm-more" onClick={() => onPrefillComposer('/swarm ')}>
                  Use Antigravity’s own swarm instead
                </button>
              ) : (
                <button type="button" className="swarm-more" onClick={onOpenSubagentSettings}>
                  Choose which models agents use
                </button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  const list = (
    <AgentList
      workers={workers}
      selected={selected && keyOf(selected)}
      busy={busy}
      mixed={mixed}
      onOpen={open}
      onStop={askStop}
      onRunAgain={runAgain}
      onNotify={onNotify}
    />
  );

  const agent = selected && (
    <AgentView
      key={keyOf(selected)}
      sessionId={sessionId}
      worker={selected}
      draft={place.agentDrafts[keyOf(selected)] ?? ''}
      busy={busy.has(keyOf(selected))}
      syncNonce={syncNonce}
      expandThinking={autoExpandReasoning}
      onDraft={(text) => setSwarmPlace(sessionId, { agentDrafts: { ...place.agentDrafts, [keyOf(selected)]: text } })}
      onSend={(text) => sendToAgent(sessionId, selected, text, run, onNotify)}
      onBack={wide ? undefined : () => onSelectWorker(null)}
      onStop={askStop}
      onRunAgain={runAgain}
      onOpenFile={onOpenFile}
      onNotify={onNotify}
    />
  );

  const group =
    view === 'plan' && hasPlan(plan) ? (
      <SwarmPlan plan={plan} workers={workers} onOpenAgent={open} />
    ) : view === 'messages' ? (
      <SwarmMessages messages={messages} channels={snapshot.channels} workers={workers} onOpenAgent={open} onOpenFile={onOpenFile}>
        {target && (
          <MessageBox
            value={place.draft}
            label="Message"
            placeholder={target.worker ? `Message ${target.worker.name}` : 'Message everyone'}
            hint={target.source === 'swarm' ? 'The main agent passes this on.' : undefined}
            onChange={(draft) => setSwarmPlace(sessionId, { draft })}
            onSend={sendMessage}
          >
            {targets.length > 1 && (
              <label className="swarm-to">
                To
                <select value={target.value} onChange={(e) => setSwarmPlace(sessionId, { target: e.target.value })}>
                  {mixed
                    ? sources.map((s) => (
                        <optgroup key={s} label={s === 'swarm' ? 'Antigravity (/swarm)' : 'Your models (/cswarm)'}>
                          {targets
                            .filter((t) => t.source === s)
                            .map((t) => (
                              <option key={t.value} value={t.value}>
                                {t.label}
                              </option>
                            ))}
                        </optgroup>
                      ))
                    : targets.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                </select>
              </label>
            )}
          </MessageBox>
        )}
      </SwarmMessages>
    ) : (
      list
    );

  const title = snapshot.title?.trim();
  const counts = summary(workers, snapshot.totalTokens);
  const choose = (action: () => void) => () => {
    setMenu(null);
    action();
  };
  const switcher = (
    <div className="panel-switch" role="group" aria-label="Show">
      {views
        .filter((v) => !(wide && v === 'agents'))
        .map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={view === v && !(wide && selected)}
            onClick={() => {
              setSwarmPlace(sessionId, { view: v });
              if (selected) onSelectWorker(null);
            }}
          >
            {v === 'agents' ? 'Agents' : v === 'messages' ? 'Messages' : 'Plan'}
          </button>
        ))}
    </div>
  );

  return (
    <div className={`swarm${wide ? ' is-wide' : ''}`} ref={rootRef}>
      {(wide || !selected) && (
        <>
          <header className="swarm-head">
            <div>
              {title && <h2 title={title}>{title}</h2>}
              <p title={counts}>{counts || 'No agents yet'}</p>
            </div>
            <button
              type="button"
              className="icon-btn"
              aria-label="Swarm actions"
              aria-haspopup="menu"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setMenu({ x: r.right, top: r.top, bottom: r.bottom, align: 'end' });
              }}
            >
              <MoreHorizontal size={16} />
            </button>
            {canStart && (
              <button type="button" className="btn btn-ghost panel-new" onClick={() => setSwarmPlace(sessionId, { start: newStart(snapshot) })}>
                <Plus size={15} />
                Agent
              </button>
            )}
          </header>
          {failed}
          {!wide && switcher}
        </>
      )}

      {wide ? (
        <div className="swarm-columns">
          {list}
          <div className="swarm-main">
            {(views.length > 2 || selected) && switcher}
            {agent ?? group}
          </div>
        </div>
      ) : (
        (agent ?? group)
      )}

      {menu && (
        <Menu anchor={menu} title={title || 'Swarm'} onClose={() => setMenu(null)}>
          {sources.includes('cswarm') && (
            <MenuItem icon={<Pencil size={16} />} onSelect={choose(() => setAsking({ kind: 'rename' }))}>
              Rename
            </MenuItem>
          )}
          <MenuItem icon={<RefreshCw size={16} />} onSelect={choose(onRefresh)}>
            Refresh
          </MenuItem>
          <MenuItem icon={<Settings size={16} />} onSelect={choose(onOpenSubagentSettings)}>
            Agent settings
          </MenuItem>
          {live.length > 0 && (
            <MenuItem danger icon={<Square size={15} />} onSelect={choose(() => setAsking({ kind: 'stop-all' }))}>
              Stop all agents
            </MenuItem>
          )}
        </Menu>
      )}

      {asking?.kind === 'rename' && (
        <PromptDialog
          title="Rename this swarm"
          label="Name"
          initial={snapshot.titles?.cswarm ?? title ?? ''}
          confirmLabel="Rename"
          onCancel={() => setAsking(null)}
          onSubmit={async (name) => {
            const res = await api.postSwarmBoard(sessionId, { source: 'cswarm', title: name });
            if (res.snapshot) onSnapshotUpdate(res.snapshot);
            setAsking(null);
          }}
        />
      )}
      {asking?.kind === 'stop-all' && (
        <ConfirmDialog
          title={live.length === 1 ? `Stop ${live[0]?.name}?` : `Stop all ${live.length} agents?`}
          message={
            <p>
              Work in progress ends now. Their branches and edits are kept
              {mixed ? '. Agents in Antigravity’s own swarm keep going.' : '.'}
            </p>
          }
          confirmLabel="Stop"
          danger
          onConfirm={() => void stopAll()}
          onCancel={() => setAsking(null)}
        />
      )}
      {(asking?.kind === 'stop' || asking?.kind === 'discard') && (
        <ConfirmDialog
          title={`Stop ${asking.worker.name}${asking.kind === 'discard' ? ' and delete its branch' : ''}?`}
          message={
            asking.kind === 'discard' ? (
              <p>
                Everything it changed on <strong>{asking.worker.worktreeBranch ?? 'its branch'}</strong> is deleted, unless
                it was already merged. This cannot be undone.
              </p>
            ) : asking.worker.source === 'swarm' ? (
              <p>The main agent is asked to keep the work it needs and then close it. This one cannot be run again.</p>
            ) : (
              <p>Work in progress ends now. What it has already changed is kept, and you can run it again.</p>
            )
          }
          confirmLabel={asking.kind === 'discard' ? 'Delete' : 'Stop'}
          danger
          onConfirm={() => void stop(asking.worker, asking.kind as StopKind)}
          onCancel={() => setAsking(null)}
        />
      )}
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { SwarmSnapshot, SwarmWorker } from '@graviton/shared';
import { api } from '../../lib/api';
import { setSwarmPlace, type StartDraft } from '../../lib/swarm-store';
import { Field } from '../PanelField';
import { messageOf, type Notify } from './swarm-parts';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED = new Set(['all', 'coordinator']);
const isLive = (w: SwarmWorker) => w.status === 'running' || w.status === 'waiting';

/** First free "agent-1", "agent-2"… */
function suggestName(workers: SwarmWorker[]): string {
  const taken = new Set(workers.map((w) => w.name.toLowerCase()));
  let n = 1;
  while (taken.has(`agent-${n}`)) n += 1;
  return `agent-${n}`;
}

export function newStart(snapshot: SwarmSnapshot): StartDraft {
  const source = snapshot.cswarmAvailable ? 'cswarm' : 'swarm';
  return {
    source,
    name: suggestName(snapshot.workers),
    brief: '',
    preset: '',
    role: '',
    workspace: source === 'cswarm' ? (snapshot.cswarmDefaultWorkspace ?? 'worktree') : 'inherit',
  };
}

/** The same form, filled in from an agent that has ended. */
export function startAgain(worker: SwarmWorker): StartDraft {
  return {
    source: 'cswarm',
    name: worker.name,
    brief: worker.brief ?? '',
    preset: worker.presetId && worker.presetId !== 'default' ? worker.presetId : '',
    role: worker.role,
    workspace: worker.workspaceMode === 'worktree' ? 'worktree' : 'inherit',
    againId: worker.id,
  };
}

function nameProblem(name: string, start: StartDraft, workers: SwarmWorker[]): string | null {
  if (!name) return 'Give the agent a name.';
  if (!NAME_RE.test(name)) return 'Use up to 24 lowercase letters, numbers and dashes, like tests-1.';
  if (RESERVED.has(name)) return `“${name}” is reserved. Choose another name.`;
  if (workers.some((w) => w.source === start.source && isLive(w) && w.name.toLowerCase() === name)) {
    return `${name} is already part of this swarm. Choose another name.`;
  }
  return null;
}

export function StartAgentForm({
  sessionId,
  snapshot,
  start,
  onSnapshot,
  onNotify,
}: {
  sessionId: string;
  snapshot: SwarmSnapshot;
  start: StartDraft;
  onSnapshot: (s: SwarmSnapshot) => void;
  onNotify: Notify;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const briefRef = useRef<HTMLTextAreaElement>(null);
  const again = start.againId !== undefined;
  const both = snapshot.cswarmAvailable && snapshot.sources.includes('swarm') && !again;
  const custom = start.source === 'cswarm';
  const presets = snapshot.cswarmPresets ?? [];

  useEffect(() => {
    const el = briefRef.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const set = (change: Partial<StartDraft>) => {
    setSwarmPlace(sessionId, { start: { ...start, ...change } });
    setError(null);
  };
  const close = () => setSwarmPlace(sessionId, { start: null });

  const name = start.name.trim();
  const badName = again ? null : nameProblem(name, start, snapshot.workers);
  // Complain about the name as soon as it is wrong, but not while it is empty and untouched.
  const showName = badName && (tried || name) ? badName : null;
  const noBrief = !start.brief.trim();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTried(true);
    if (badName) return nameRef.current?.focus();
    if (noBrief) return briefRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      const res = again
        ? await api.respawnSwarmWorker(sessionId, start.againId!, {
            preset: start.preset || 'default',
            workspace: start.workspace === 'worktree' ? 'worktree' : 'inherit',
            brief: start.brief.trim(),
          })
        : await api.spawnSwarmWorker(sessionId, {
            source: start.source,
            name,
            brief: start.brief.trim(),
            workspace: start.workspace,
            ...(custom && start.preset ? { preset: start.preset } : {}),
            ...(custom && start.role.trim() ? { role: start.role.trim() } : {}),
          });
      if (res.snapshot) onSnapshot(res.snapshot);
      close();
      onNotify(res.routedVia === 'coordinator' ? `Asked the main agent to start ${name}` : `${name} is on it`);
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  };

  const defaultModel = snapshot.cswarmDefaultModel;
  return (
    <form
      className="swarm-form"
      onSubmit={(e) => void submit(e)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit(e);
      }}
    >
      <div className="pform-head">
        <button type="button" className="icon-btn" aria-label="Back to agents" title="Back" onClick={close}>
          <ArrowLeft size={16} />
        </button>
        <strong>{again ? `Run ${start.name} again` : 'Start an agent'}</strong>
      </div>
      <div className="pform-body">
        {both && (
          <Field
            label="Kind of agent"
            hint={
              custom
                ? `Runs on ${snapshot.cswarmProviderName || 'your chosen models'} and starts right away.`
                : 'Runs in Antigravity’s own swarm. The main agent starts it for you.'
            }
          >
            {(id) => (
              <select
                id={id}
                className="field-select"
                value={start.source}
                onChange={(e) => {
                  const source = e.target.value === 'swarm' ? 'swarm' : 'cswarm';
                  // Each kind has its own choices for where it works.
                  set({ source, workspace: source === 'cswarm' ? (snapshot.cswarmDefaultWorkspace ?? 'worktree') : 'inherit' });
                }}
              >
                <option value="cswarm">Your models (/cswarm)</option>
                <option value="swarm">Antigravity (/swarm)</option>
              </select>
            )}
          </Field>
        )}
        <Field label="What should it do?">
          {(id) => (
            <textarea
              ref={briefRef}
              id={id}
              className="field-input"
              rows={6}
              value={start.brief}
              aria-invalid={tried && noBrief}
              placeholder="Write tests for the rate limiter in src/limits. Only touch files in test/limits. Done when npm test passes."
              onChange={(e) => set({ brief: e.target.value })}
            />
          )}
        </Field>
        {!again && (
          <Field label="Name" hint={showName ? <span className="is-bad">{showName}</span> : 'Mention it as @name in messages.'}>
            {(id) => (
              <input
                ref={nameRef}
                id={id}
                className="field-input"
                value={start.name}
                maxLength={40}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                aria-invalid={Boolean(showName)}
                onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/\s+/g, '-') })}
              />
            )}
          </Field>
        )}
        {custom && (
          <Field label="Model">
            {(id) => (
              <select id={id} className="field-select" value={start.preset} onChange={(e) => set({ preset: e.target.value })}>
                <option value="">Default{defaultModel ? `: ${defaultModel}` : ''}</option>
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}: {p.model}
                  </option>
                ))}
                {start.preset && !presets.some((p) => p.id === start.preset) && (
                  <option value={start.preset}>{start.preset} (no longer in Settings)</option>
                )}
              </select>
            )}
          </Field>
        )}
        <Field
          label="Works in"
          hint={
            start.workspace === 'inherit'
              ? 'Its edits land straight in your project.'
              : start.workspace === 'share'
                ? 'Antigravity’s “share” mode: one copy, used by several agents.'
                : 'Its edits stay on a branch until someone merges them.'
          }
        >
          {(id) => (
            <select
              id={id}
              className="field-select"
              value={start.workspace}
              onChange={(e) => set({ workspace: e.target.value as StartDraft['workspace'] })}
            >
              <option value="inherit">The project folder</option>
              {custom ? (
                <option value="worktree">Its own copy (git worktree)</option>
              ) : (
                <>
                  <option value="branch">Its own copy (branch)</option>
                  <option value="share">A copy shared between agents</option>
                </>
              )}
            </select>
          )}
        </Field>
        {custom && !again && (
          <Field label="Role" optional>
            {(id) => (
              <input
                id={id}
                className="field-input"
                value={start.role}
                maxLength={80}
                placeholder="Tester"
                autoComplete="off"
                onChange={(e) => set({ role: e.target.value })}
              />
            )}
          </Field>
        )}
      </div>
      <div className="pform-foot">
        {(error || (tried && noBrief)) && <p role="alert">{error ?? 'Say what the agent should do.'}</p>}
        <button type="button" className="btn btn-ghost" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Starting…' : again ? 'Run again' : 'Start agent'}
        </button>
      </div>
    </form>
  );
}

import { memo, useEffect, useMemo, useState } from 'react';
import { ChevronDown, Folder } from 'lucide-react';
import type { PermissionRequest, Session, SessionSummary, WorkspaceProject } from '@graviton/shared';
import { formatRelativeTime } from '../lib/format';
import type { WellItem } from '../lib/gravity-well';
import { GravityWell } from './GravityWell';
import { Menu, MenuItem, type MenuAnchor } from './sidebar/Menu';

const MAX_NEED = 5;
const MAX_WORK = 6;
const MAX_DONE = 7;
/** Longer or multi-line commands must be read in full in the session before approving. */
const MAX_INLINE_COMMAND = 72;

export interface HomeHeroProps {
  sessions: SessionSummary[];
  workspaces: WorkspaceProject[];
  activeWorkspaceId: string;
  onChooseWorkspace: (id: string) => void;
  onOpenSession: (id: string) => void;
  onLoadSession: (id: string, signal: AbortSignal) => Promise<Session>;
  onResolvePermission: (sessionId: string, permissionId: string, optionId: string) => Promise<unknown>;
}

function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function describeRequest(request: PermissionRequest): { text: string; code?: string } {
  if (request.isUserInput) return { text: 'Has a question for you' };
  if (request.command) {
    const command = request.command.trim();
    const short = command.length <= MAX_INLINE_COMMAND && !command.includes('\n');
    return short ? { text: 'Wants to run', code: command } : { text: 'Wants to run a command' };
  }
  if (request.filePath) {
    return { text: 'Wants to use', code: request.filePath.split(/[\\/]/).pop() };
  }
  return { text: request.title || 'Needs your approval' };
}

export const HomeHero = memo(function HomeHero({
  sessions,
  workspaces,
  activeWorkspaceId,
  onChooseWorkspace,
  onOpenSession,
  onLoadSession,
  onResolvePermission,
}: HomeHeroProps) {
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Session | null>(null);
  const [approving, setApproving] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [projectMenu, setProjectMenu] = useState<MenuAnchor | null>(null);

  const { items, need, finishedCount } = useMemo(() => {
    const live = sessions.filter((s) => !s.archived).sort((a, b) => b.updatedAt - a.updatedAt);
    const today = startOfToday();
    const needing = live.filter((s) => s.status === 'waiting_permission');
    const working = live.filter((s) => s.status === 'running' || s.status === 'compacting');
    const finished = live.filter(
      (s) => (s.status === 'idle' || s.status === 'error') && s.numTurns > 0 && s.updatedAt >= today,
    );
    const toItem = (status: WellItem['status']) => (s: SessionSummary): WellItem => ({
      id: s.id,
      title: s.title,
      status,
      note:
        status === 'work'
          ? s.status === 'compacting'
            ? 'Compacting'
            : 'Working'
          : s.status === 'error'
            ? 'stopped with an error'
            : formatRelativeTime(s.updatedAt),
    });
    return {
      need: needing,
      finishedCount: finished.length,
      items: [
        ...needing.slice(0, MAX_NEED).map(toItem('need')),
        ...working.slice(0, MAX_WORK).map(toItem('work')),
        ...finished.slice(0, MAX_DONE).map(toItem('done')),
      ],
    };
  }, [sessions]);

  const selected = need.find((s) => s.id === chosenId) ?? need[0];
  const detailKey = selected
    ? `${selected.id}:${selected.updatedAt}:${selected.pendingPermissionCount}`
    : '';

  // Summaries only say that a session is waiting; load it to show what it is asking for.
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    onLoadSession(selected.id, controller.signal).then(
      (session) => {
        if (!controller.signal.aborted) setDetail(session);
      },
      () => undefined,
    );
    return () => controller.abort();
    // detailKey covers every selected field this reads.
  }, [detailKey, onLoadSession]);

  const request =
    selected && detail?.id === selected.id
      ? detail.pendingPermissions.find((p) => !p.resolved)
      : undefined;
  const description = request ? describeRequest(request) : null;
  const allowOnce =
    request?.command && description?.code && !request.isUserInput && !request.autoReview
      ? request.options.find((o) => o.kind === 'allow_once' && !o.warning)
      : undefined;

  const approve = async () => {
    if (!selected || !request || !allowOnce) return;
    setApproving(request.id);
    setError('');
    try {
      await onResolvePermission(selected.id, request.id, allowOnce.optionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send your approval. Open the session to retry.');
      setApproving(null);
    }
  };

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0];

  const greeting =
    need.length === 0
      ? 'What should we build next?'
      : need.length === 1
        ? 'One session needs you'
        : `${need.length} sessions need you`;

  return (
    <section className="home-hero" aria-label="Home">
      <GravityWell
        items={items}
        selectedId={selected?.id}
        onSelect={setChosenId}
        onOpen={onOpenSession}
        finishedCount={finishedCount}
      >
        {selected && (
          <>
            <div className="well-request-title">{selected.title}</div>
            <div className="well-request-what">
              {description ? description.text : 'Waiting for you'}
              {description?.code && <code title={request?.command}>{description.code}</code>}
            </div>
            {error && (
              <div className="well-request-error" role="alert">
                {error}
              </div>
            )}
            <div className="well-request-actions">
              {allowOnce && (
                <button
                  type="button"
                  className="btn btn-ink"
                  disabled={approving === request?.id}
                  onClick={() => void approve()}
                >
                  Allow once
                </button>
              )}
              <button
                type="button"
                className={`btn ${allowOnce ? 'btn-ghost' : 'btn-ink'}`}
                onClick={() => onOpenSession(selected.id)}
              >
                {allowOnce ? 'Open' : 'Review'}
              </button>
            </div>
          </>
        )}
      </GravityWell>

      <h1 className="home-greeting">{greeting}</h1>
      {activeWorkspace && (
        <>
          <button
            type="button"
            className="home-project"
            aria-label={`Project for the new session: ${activeWorkspace.name}`}
            aria-haspopup="menu"
            aria-expanded={Boolean(projectMenu)}
            title={activeWorkspace.path}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setProjectMenu({ x: r.left + r.width / 2, top: r.top, bottom: r.bottom, align: 'center' });
            }}
          >
            <Folder size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="home-project-name">{activeWorkspace.name}</span>
            <ChevronDown size={14} strokeWidth={1.75} className="home-project-chevron" aria-hidden="true" />
          </button>

          {projectMenu && (
            <Menu
              anchor={projectMenu}
              title="Project"
              className="home-project-menu"
              onClose={() => setProjectMenu(null)}
            >
              {workspaces.map((w) => (
                <MenuItem
                  key={w.id}
                  icon={<Folder size={14} strokeWidth={1.75} className="home-project-item-icon" aria-hidden="true" />}
                  checked={w.id === activeWorkspace.id}
                  radio
                  title={w.path}
                  onSelect={() => {
                    onChooseWorkspace(w.id);
                    setProjectMenu(null);
                  }}
                >
                  <span className="home-project-item-label">{w.name}</span>
                </MenuItem>
              ))}
            </Menu>
          )}
        </>
      )}
    </section>
  );
});

const STARTERS = [
  {
    title: 'Explain this codebase',
    prompt: 'Explain this codebase: the architecture, key entry points, and how to run the tests.',
  },
  {
    title: 'Find and fix a bug',
    prompt:
      'Help me find and fix a bug. Reproduce the problem, trace the root cause, and make a minimal fix. The problem: ',
  },
  { title: 'Write tests', prompt: 'Write tests for ' },
  {
    title: 'Plan a feature',
    prompt:
      '/plan Outline a step-by-step implementation plan, with the files to change, for: ',
  },
];

export const HomeStarters = memo(function HomeStarters({
  onPick,
}: {
  onPick: (prompt: string) => void;
}) {
  return (
    <div className="home-starters">
      {STARTERS.map((s) => (
        <button key={s.title} type="button" onClick={() => onPick(s.prompt)}>
          {s.title}
        </button>
      ))}
    </div>
  );
});

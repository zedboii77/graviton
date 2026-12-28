import { memo, useEffect, useRef, useState } from 'react';
import { CircleAlert, MoreHorizontal, Pin } from 'lucide-react';
import type { SessionSummary } from '@graviton/shared';
import { formatRelativeTime, formatShortAge } from '../../lib/format';
import type { MenuAnchor } from './Menu';

const STATUS_LABELS: Record<SessionSummary['status'], string> = {
  idle: 'Finished',
  running: 'Working',
  compacting: 'Compacting',
  waiting_permission: 'Waiting for your approval',
  error: 'Stopped with an error',
};

export function SessionBall({ status, fresh }: { status: SessionSummary['status']; fresh?: boolean }) {
  const label = fresh && status === 'idle' ? 'Finished, not opened yet' : STATUS_LABELS[status];
  return (
    <span className="srow-status" role="img" aria-label={label} title={label}>
      {status === 'error' ? (
        <CircleAlert size={14} strokeWidth={2} />
      ) : (
        <span className={`session-ball is-${status} ${fresh ? 'is-fresh' : ''}`} />
      )}
    </span>
  );
}

export interface SessionRowProps {
  session: SessionSummary;
  active: boolean;
  /** Finished while the user was elsewhere, and not opened since. */
  fresh: boolean;
  menuOpen: boolean;
  editing: boolean;
  /** Shown instead of the time in lists that mix projects. */
  projectName?: string;
  showTime: boolean;
  onOpen: (id: string) => void;
  onOpenMenu: (id: string, anchor: MenuAnchor) => void;
  onStartRename: (id: string) => void;
  onFinishRename: (id: string, title: string | null) => void;
}

export const SessionRow = memo(function SessionRow({
  session: s,
  active,
  fresh,
  menuOpen,
  editing,
  projectName,
  showTime,
  onOpen,
  onOpenMenu,
  onStartRename,
  onFinishRename,
}: SessionRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState(s.title);
  const settledRef = useRef(false);
  const refocusRef = useRef(false);

  useEffect(() => {
    if (!editing) {
      // Enter and Escape hand focus back to the row; clicking elsewhere does not.
      if (refocusRef.current) rowRef.current?.querySelector('button')?.focus();
      refocusRef.current = false;
      return;
    }
    settledRef.current = false;
    setDraft(s.title);
    // Only when editing starts: a live title update must not overwrite typing.
  }, [editing]);

  // Keep the open session in view when it is opened from elsewhere (search, home, a shortcut).
  useEffect(() => {
    if (active) rowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (editing) {
    const finish = (title: string | null) => {
      if (settledRef.current) return;
      settledRef.current = true;
      const clean = title?.replace(/\s+/g, ' ').trim();
      onFinishRename(s.id, clean && clean !== s.title ? clean : null);
    };
    return (
      <div className="srow is-editing" ref={rowRef}>
        <SessionBall status={s.status} fresh={fresh} />
        <input
          className="srow-input"
          aria-label="Session name. Enter saves, Escape cancels."
          value={draft}
          maxLength={120}
          dir="auto"
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => finish(draft)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' || e.key === 'Escape') refocusRef.current = true;
            if (e.key === 'Enter') finish(draft);
            if (e.key === 'Escape') {
              e.stopPropagation();
              finish(null);
            }
          }}
        />
      </div>
    );
  }

  return (
    <div
      ref={rowRef}
      className={`srow is-${s.status} ${active ? 'is-active' : ''} ${menuOpen ? 'is-menu-open' : ''} ${fresh ? 'is-fresh' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault();
        onOpenMenu(s.id, { x: e.clientX, top: e.clientY, bottom: e.clientY, align: 'start' });
      }}
    >
      <button
        type="button"
        className="srow-main"
        aria-current={active ? 'true' : undefined}
        title={s.title}
        onClick={() => onOpen(s.id)}
        onDoubleClick={() => onStartRename(s.id)}
        onKeyDown={(e) => {
          if (e.key === 'F2') {
            e.preventDefault();
            onStartRename(s.id);
          }
        }}
      >
        <SessionBall status={s.status} fresh={fresh} />
        <span className="srow-title" dir="auto">
          {s.title}
        </span>
        {s.pinned && <Pin size={12} className="srow-pin" aria-label="Pinned" />}
        {projectName ? (
          <span className="srow-meta is-project" title={projectName}>
            {projectName}
          </span>
        ) : showTime ? (
          <span className="srow-meta" title={formatRelativeTime(s.updatedAt)}>
            {formatShortAge(s.updatedAt)}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className="srow-more"
        aria-label={`Actions for ${s.title}`}
        title="Session actions"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          onOpenMenu(s.id, { x: r.right, top: r.top, bottom: r.bottom, align: 'end' });
        }}
      >
        <MoreHorizontal size={16} />
      </button>
    </div>
  );
});

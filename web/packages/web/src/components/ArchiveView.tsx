import { useMemo, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Folder,
  Search,
  Trash2,
} from 'lucide-react';
import type { SessionSummary, WorkspaceProject } from '@graviton/shared';
import { formatRelativeTime, formatTokens } from '../lib/format';
import { EmptyState, PageHeader } from './PageKit';
import { ModelIcon } from './ModelIcon';

export interface ArchiveViewProps {
  sessions: SessionSummary[];
  workspaces: WorkspaceProject[];
  onRestoreSession: (id: string) => Promise<void>;
  onDeleteSession: (id: string) => void | Promise<void>;
  onOpenSession: (id: string) => void;
}

export function ArchiveView({
  sessions,
  workspaces,
  onRestoreSession,
  onDeleteSession,
  onOpenSession,
}: ArchiveViewProps) {
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const workspaceMap = useMemo(() => {
    const map = new Map<string, WorkspaceProject>();
    for (const ws of workspaces) {
      map.set(ws.id, ws);
    }
    return map;
  }, [workspaces]);

  const archivedSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions
      .filter((s) => s.archived)
      .filter((s) => {
        if (!q) return true;
        const ws = workspaceMap.get(s.workspaceId);
        return (
          s.title.toLowerCase().includes(q) ||
          s.model.toLowerCase().includes(q) ||
          (ws?.name.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [search, sessions, workspaceMap]);

  const groupedByWorkspace = useMemo(() => {
    const groups: Array<{
      workspaceId: string;
      workspaceName: string;
      workspacePath: string;
      items: SessionSummary[];
    }> = [];
    const indexMap = new Map<string, number>();

    for (const session of archivedSessions) {
      let idx = indexMap.get(session.workspaceId);
      if (idx === undefined) {
        const ws = workspaceMap.get(session.workspaceId);
        idx = groups.length;
        indexMap.set(session.workspaceId, idx);
        groups.push({
          workspaceId: session.workspaceId,
          workspaceName: ws?.name ?? 'Unknown workspace',
          workspacePath: ws?.path ?? session.cwd,
          items: [],
        });
      }
      groups[idx].items.push(session);
    }

    return groups;
  }, [archivedSessions, workspaceMap]);

  const totalArchived = useMemo(
    () => sessions.filter((s) => s.archived).length,
    [sessions]
  );

  const handleRestore = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await onRestoreSession(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore session');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = (id: string) => {
    setError(null);
    void onDeleteSession(id);
  };

  return (
    <div className="workspace-page archive-page">
      <PageHeader
        title="Archive"
        description={
          totalArchived === 0
            ? 'Sessions you archive show up here.'
            : `${totalArchived} archived session${totalArchived === 1 ? '' : 's'}. Restore one to bring it back to the sidebar.`
        }
        actions={
          <div className="archive-search-wrap">
            <Search size={16} strokeWidth={1.75} className="archive-search-icon" />
            <input
              type="text"
              className="field-input archive-search-input"
              placeholder="Filter sessions"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Filter archived sessions"
            />
          </div>
        }
      />

      {error && <div className="diff-error-banner">{error}</div>}

      {archivedSessions.length === 0 ? (
        <EmptyState
          icon={<Archive size={22} strokeWidth={1.75} />}
          title={totalArchived === 0 ? 'Nothing archived yet' : 'No sessions match your filter'}
        >
          <p>
            {totalArchived === 0
              ? 'Archive finished sessions from the sidebar to keep your list tidy.'
              : `Nothing matched “${search}”.`}
          </p>
        </EmptyState>
      ) : (
        <div className="archive-groups">
          {groupedByWorkspace.map((group) => (
            <section key={group.workspaceId} className="archive-group">
              <div className="archive-group-header">
                <Folder size={16} strokeWidth={1.75} />
                <span className="archive-group-name">{group.workspaceName}</span>
                <span className="archive-group-count">{group.items.length}</span>
              </div>

              <div className="archive-list">
                {group.items.map((session) => {
                  const isBusy = busyId === session.id;
                  return (
                    <article key={session.id} className="archive-row">
                      <div className="archive-row-main archive-row-info">
                        <div className="archive-row-title">{session.title || 'Untitled session'}</div>
                        <div className="archive-row-meta">
                          <span>{formatRelativeTime(session.updatedAt)}</span>
                          <span>{session.numTurns} turns</span>
                          <span>{formatTokens(session.totalTokens)} tokens</span>
                          <span className="archive-model">
                            <ModelIcon model={session.model} size={12} />
                            {session.model}
                          </span>
                        </div>
                      </div>

                      <div className="archive-row-actions">
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => onOpenSession(session.id)}
                          disabled={isBusy}
                        >
                          <ArrowUpRight size={16} strokeWidth={1.75} />
                          <span>Open</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => void handleRestore(session.id)}
                          disabled={isBusy}
                        >
                          <ArchiveRestore size={16} strokeWidth={1.75} />
                          <span>Restore</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn danger"
                          onClick={() => void handleDelete(session.id)}
                          disabled={isBusy}
                          aria-label="Delete permanently"
                          title="Delete permanently"
                        >
                          <Trash2 size={16} strokeWidth={1.75} />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

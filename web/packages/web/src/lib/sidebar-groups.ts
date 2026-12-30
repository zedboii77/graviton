import type { SessionSummary, WorkspaceProject } from '@graviton/shared';

export interface ProjectGroup {
  id: string;
  name: string;
  path?: string;
  /** Sessions at rest in this project. Waiting and working ones are listed above. */
  sessions: SessionSummary[];
  /** Every open session in this project, including waiting and working ones. */
  total: number;
}

export interface SidebarGroups {
  needsYou: SessionSummary[];
  working: SessionSummary[];
  projects: ProjectGroup[];
}

export const ORPHAN_GROUP_ID = '__other__';

export function isWorking(s: SessionSummary): boolean {
  return s.status === 'running' || s.status === 'compacting';
}

export function groupSessions(
  sessions: SessionSummary[],
  workspaces: WorkspaceProject[],
  hiddenId?: string | null,
): SidebarGroups {
  const open = sessions
    .filter((s) => !s.archived && s.id !== hiddenId)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  const known = new Set(workspaces.map((w) => w.id));
  const toGroup = (id: string, name: string, own: SessionSummary[], path?: string): ProjectGroup => ({
    id,
    name,
    path,
    sessions: own.filter((s) => s.status !== 'waiting_permission' && !isWorking(s)),
    total: own.length,
  });

  const projects = workspaces.map((w) =>
    toGroup(w.id, w.name, open.filter((s) => s.workspaceId === w.id), w.path),
  );
  // Removing a project keeps its sessions, so they still need somewhere to live.
  const orphans = open.filter((s) => !known.has(s.workspaceId));
  if (orphans.length > 0) projects.push(toGroup(ORPHAN_GROUP_ID, 'Other sessions', orphans));

  return {
    needsYou: open.filter((s) => s.status === 'waiting_permission'),
    working: open.filter(isWorking),
    projects,
  };
}

/** First `limit` sessions, plus the open one if it would otherwise be hidden. */
export function capSessions(
  sessions: SessionSummary[],
  limit: number,
  activeId: string | null,
): SessionSummary[] {
  // Hiding a single row behind "Show 1 more" would not save any space.
  if (sessions.length <= limit + 1) return sessions;
  const head = sessions.slice(0, limit);
  const active = sessions.find((s) => s.id === activeId);
  return active && !head.includes(active) ? [...head, active] : head;
}

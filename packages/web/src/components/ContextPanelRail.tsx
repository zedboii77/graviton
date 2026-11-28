import {
  BookMarked,
  FileCode2,
  Keyboard,
  Network,
  PieChart,
  Terminal,
} from 'lucide-react';

export type ContextSurfaceId = 'context' | 'swarm' | 'files' | 'terminal' | 'notes';

export interface ContextPanelRailProps {
  activeSurface: ContextSurfaceId | null;
  onToggleSurface: (surface: ContextSurfaceId) => void;
  onOpenShortcuts: () => void;
  onOpenSettings?: () => void;
  /** Number of running swarm workers for the active session (live badge). */
  activeSwarmCount?: number;
  /** True when the active session has a swarm board worth opening, even if idle. */
  hasSwarmActivity?: boolean;
}

export function ContextPanelRail({
  activeSurface,
  onToggleSurface,
  onOpenShortcuts,
  activeSwarmCount = 0,
  hasSwarmActivity = false,
}: ContextPanelRailProps) {
  const btn = (
    id: ContextSurfaceId,
    label: string,
    icon: React.ReactNode,
    badge?: React.ReactNode,
  ) => (
    <button
      type="button"
      className={`oc-rail-btn ${activeSurface === id ? 'active' : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={activeSurface === id}
      onClick={() => onToggleSurface(id)}
    >
      {icon}
      {badge}
    </button>
  );

  const swarmBadge =
    activeSwarmCount > 0 ? (
      <span className="oc-rail-badge active" aria-hidden="true">
        {activeSwarmCount > 9 ? '9+' : activeSwarmCount}
      </span>
    ) : hasSwarmActivity ? (
      <span className="oc-rail-dot" aria-hidden="true" />
    ) : undefined;

  return (
    <aside className="oc-context-rail" aria-label="Side panel">
      <div className="oc-rail-group">
        {btn('context', 'Context', <PieChart size={16} strokeWidth={1.75} />)}
        {btn('swarm', 'Swarm', <Network size={16} strokeWidth={1.75} />, swarmBadge)}
        {btn('files', 'Files', <FileCode2 size={16} strokeWidth={1.75} />)}
        {btn('terminal', 'Terminal', <Terminal size={16} strokeWidth={1.75} />)}
        {btn('notes', 'Notes', <BookMarked size={16} strokeWidth={1.75} />)}
      </div>

      <div className="oc-rail-spacer" />

      <div className="oc-rail-group">
        <button
          type="button"
          className="oc-rail-btn"
          title="Keyboard shortcuts (?)"
          aria-label="Keyboard shortcuts"
          onClick={onOpenShortcuts}
        >
          <Keyboard size={16} strokeWidth={1.75} />
        </button>
      </div>
    </aside>
  );
}

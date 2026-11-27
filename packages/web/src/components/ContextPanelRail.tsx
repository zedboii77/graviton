import {
  BookMarked,
  FileCode2,
  Keyboard,
  PieChart,
  Terminal,
} from 'lucide-react';

export type ContextSurfaceId = 'context' | 'files' | 'terminal' | 'notes';

export interface ContextPanelRailProps {
  activeSurface: ContextSurfaceId | null;
  onToggleSurface: (surface: ContextSurfaceId) => void;
  onOpenShortcuts: () => void;
  onOpenSettings?: () => void;
}

export function ContextPanelRail({
  activeSurface,
  onToggleSurface,
  onOpenShortcuts,
}: ContextPanelRailProps) {
  const btn = (
    id: ContextSurfaceId,
    label: string,
    icon: React.ReactNode,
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
    </button>
  );

  return (
    <aside className="oc-context-rail" aria-label="Side panel">
      <div className="oc-rail-group">
        {btn('context', 'Context', <PieChart size={16} strokeWidth={1.75} />)}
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

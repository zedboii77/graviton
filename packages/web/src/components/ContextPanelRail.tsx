import React, { memo } from 'react';
import {
  BookMarked,
  FileCode2,
  Keyboard,
  Network,
  PieChart,
  Server,
  Terminal,
} from 'lucide-react';

export type ContextSurfaceId = 'context' | 'swarm' | 'files' | 'terminal' | 'notes' | 'ssh';

export interface ContextPanelRailProps {
  activeSurface: ContextSurfaceId | null;
  onToggleSurface: (surface: ContextSurfaceId) => void;
  onOpenShortcuts: () => void;
  onOpenSettings?: () => void;
  /** Number of running swarm workers for the active session (live badge). */
  activeSwarmCount?: number;
  /** True when the active session has a swarm board worth opening, even if idle. */
  hasSwarmActivity?: boolean;
  /** Live context-window occupancy percentage (0–100) for the active session. */
  contextUsedPct?: number;
  /** True while a turn is running, so the context badge reads as live. */
  contextLive?: boolean;
  /** Number of saved VM SSH hosts. */
  sshHostCount?: number;
}

function ContextBadge({ pct, live }: { pct: number; live: boolean }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  const clamped = Math.min(100, Math.max(0, pct));
  const offset = c * (1 - clamped / 100);
  const tone = clamped >= 90 ? 'danger' : clamped >= 75 ? 'warn' : 'ok';
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 18 18"
      className={`oc-rail-context ${live ? 'live' : ''}`}
      role="img"
      aria-label={`Context window ${clamped.toFixed(0)}% used`}
    >
      <circle cx="9" cy="9" r={r} fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="2" />
      <circle
        cx="9"
        cy="9"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeDasharray={c}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform="rotate(-90 9 9)"
        className={`tone-${tone}`}
      />
    </svg>
  );
}

export const ContextPanelRail = memo(function ContextPanelRail({
  activeSurface,
  onToggleSurface,
  onOpenShortcuts,
  activeSwarmCount = 0,
  hasSwarmActivity = false,
  contextUsedPct = 0,
  contextLive = false,
  sshHostCount = 0,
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
        {btn(
          'context',
          contextLive
            ? `Context — ${contextUsedPct.toFixed(0)}% used (live)`
            : `Context — ${contextUsedPct.toFixed(0)}% used`,
          <ContextBadge pct={contextUsedPct} live={contextLive} />,
          contextLive ? <span className="oc-rail-live-pip" aria-hidden="true" /> : undefined,
        )}
        {btn('swarm', 'Swarm', <Network size={16} strokeWidth={1.75} />, swarmBadge)}
        {btn('files', 'Files', <FileCode2 size={16} strokeWidth={1.75} />)}
        {btn('terminal', 'Terminal', <Terminal size={16} strokeWidth={1.75} />)}
        {btn('notes', 'Notes', <BookMarked size={16} strokeWidth={1.75} />)}
        {btn(
          'ssh',
          sshHostCount > 0 ? `SSH VMs (${sshHostCount})` : 'SSH VMs',
          <Server size={16} strokeWidth={1.75} />,
        )}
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
});

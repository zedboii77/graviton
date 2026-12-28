import { memo, type KeyboardEvent, type ReactNode } from 'react';

export type ContextSurfaceId =
  | 'changes'
  | 'files'
  | 'terminal'
  | 'swarm'
  | 'context'
  | 'notes'
  | 'ssh';

export const SURFACE_LABELS: Record<ContextSurfaceId, string> = {
  changes: 'Changes',
  files: 'Files',
  terminal: 'Terminal',
  swarm: 'Swarm',
  context: 'Context',
  notes: 'Notes',
  ssh: 'SSH',
};

export const SURFACE_IDS = Object.keys(SURFACE_LABELS) as ContextSurfaceId[];

/*
 * One family: 20px grid, 1.5px line, a light tint for solid shapes, and a single accent ball,
 * the same ball that stands for a session in the gravity well.
 */
const Glyph = ({ children }: { children: ReactNode }) => (
  <svg className="panel-glyph" width={21} height={21} viewBox="0 0 20 20" aria-hidden="true">
    {children}
  </svg>
);

/** A gauge that shows how full the context window is right now. */
function ContextGlyph({ pct }: { pct: number }) {
  const used = Math.min(100, Math.max(0, pct));
  const arc = 'M3.94 15A7 7 0 1 1 16.06 15';
  const tone = used >= 90 ? 'is-danger' : used >= 75 ? 'is-warn' : '';
  return (
    <Glyph>
      <path className="glyph-track" d={arc} />
      {used >= 1 && (
        <path className={`glyph-value ${tone}`} d={arc} pathLength={100} strokeDasharray={`${used} 200`} />
      )}
      <path d="M10 11.5h4.6" transform={`rotate(${150 + used * 2.4} 10 11.5)`} />
      <circle className="glyph-ball" cx="10" cy="11.5" r="1.8" />
    </Glyph>
  );
}

const GLYPHS: Record<Exclude<ContextSurfaceId, 'context'>, ReactNode> = {
  // Plus over minus
  changes: (
    <Glyph>
      <path d="M4 7.25h9M8.5 2.75v9M4 16h9" />
      <circle className="glyph-ball" cx="16.1" cy="16" r="1.7" />
    </Glyph>
  ),
  files: (
    <Glyph>
      <path
        className="glyph-tint"
        d="M2.75 6.25c0-1.1.9-2 2-2h2.9c.5 0 1 .2 1.4.55l1.2 1.1c.37.35.86.55 1.37.55h3.63c1.1 0 2 .9 2 2v5.3c0 1.1-.9 2-2 2H4.75c-1.1 0-2-.9-2-2z"
      />
      <circle className="glyph-ball" cx="13.9" cy="12.4" r="1.6" />
    </Glyph>
  ),
  // The ball is the cursor
  terminal: (
    <Glyph>
      <rect className="glyph-tint" x="2.75" y="3.75" width="14.5" height="12.5" rx="3" />
      <path d="m6 7.8 2.4 2.2L6 12.2" />
      <circle className="glyph-ball" cx="12.3" cy="12.2" r="1.6" />
    </Glyph>
  ),
  // Workers orbiting the session that started them
  swarm: (
    <Glyph>
      <circle cx="10" cy="10" r="6.5" strokeDasharray="7.61 6" strokeDashoffset="-6.4" />
      <circle className="glyph-tint" cx="10" cy="3.5" r="1.75" />
      <circle className="glyph-tint" cx="15.63" cy="13.25" r="1.75" />
      <circle className="glyph-tint" cx="4.37" cy="13.25" r="1.75" />
      <circle className="glyph-ball" cx="10" cy="10" r="2.1" />
    </Glyph>
  ),
  notes: (
    <Glyph>
      <path
        className="glyph-tint"
        d="M5.75 3.25h8.5a2.5 2.5 0 0 1 2.5 2.5v6l-5 5h-6a2.5 2.5 0 0 1-2.5-2.5v-8.5a2.5 2.5 0 0 1 2.5-2.5z"
      />
      <path d="M11.75 16.5v-2.25a2.5 2.5 0 0 1 2.5-2.5h2.25M10 7.4h3.4M6.6 11.2h2" />
      <circle className="glyph-ball" cx="7.2" cy="7.4" r="1.5" />
    </Glyph>
  ),
  ssh: (
    <Glyph>
      <rect className="glyph-tint" x="2.75" y="3.25" width="14.5" height="5.75" rx="2.2" />
      <rect className="glyph-tint" x="2.75" y="11" width="14.5" height="5.75" rx="2.2" />
      <path d="M10.5 6.12h3.4M10.5 13.88h3.4M6.2 13.88h.01" />
      <circle className="glyph-ball" cx="6.2" cy="6.12" r="1.5" />
    </Glyph>
  ),
};

export interface PanelStripProps {
  activeSurface: ContextSurfaceId | null;
  onSelect: (surface: ContextSurfaceId) => void;
  /** Running swarm workers in the open session. */
  activeSwarmCount: number;
  /** True when the open session has a swarm board worth opening, even if idle. */
  hasSwarmActivity: boolean;
  /** How full the context window is, 0 to 100. */
  contextUsedPct: number;
  sshHostCount: number;
}

/** Icons for the side panel. They stay in place whether the panel is open or closed. */
export const PanelStrip = memo(function PanelStrip({
  activeSurface,
  onSelect,
  activeSwarmCount,
  hasSwarmActivity,
  contextUsedPct,
  sshHostCount,
}: PanelStripProps) {
  const details: Partial<Record<ContextSurfaceId, string>> = {
    swarm: activeSwarmCount > 0 ? `${activeSwarmCount} active` : undefined,
    context: `${contextUsedPct > 0 && contextUsedPct < 1 ? '<1' : Math.round(contextUsedPct)}% used`,
    ssh: sshHostCount > 0 ? `${sshHostCount} saved` : undefined,
  };
  const tabStop = activeSurface ?? SURFACE_IDS[0];

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const buttons = [...e.currentTarget.querySelectorAll('button')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(index + step + buttons.length) % buttons.length]?.focus();
  };

  return (
    <div
      className="panel-strip"
      role="toolbar"
      aria-label="Side panel"
      aria-orientation="vertical"
      onKeyDown={onKeyDown}
    >
      {SURFACE_IDS.map((id) => {
        const label = details[id] ? `${SURFACE_LABELS[id]}, ${details[id]}` : SURFACE_LABELS[id];
        const active = activeSurface === id;
        return (
          <button
            key={id}
            type="button"
            data-surface={id}
            className={`panel-strip-btn ${active ? 'is-active' : ''}`}
            aria-label={label}
            aria-pressed={active}
            tabIndex={id === tabStop ? 0 : -1}
            onClick={() => onSelect(id)}
          >
            {id === 'context' ? <ContextGlyph pct={contextUsedPct} /> : GLYPHS[id]}
            {id === 'swarm' && activeSwarmCount > 0 && (
              <span className="panel-strip-badge" aria-hidden="true">
                {activeSwarmCount > 9 ? '9+' : activeSwarmCount}
              </span>
            )}
            {id === 'swarm' && activeSwarmCount === 0 && hasSwarmActivity && (
              <span className="panel-strip-dot" aria-hidden="true" />
            )}
            <span className="panel-strip-tip" aria-hidden="true">
              {label}
            </span>
          </button>
        );
      })}
    </div>
  );
});

import { useMemo, useState, type ReactNode } from 'react';
import { BarChart3, RefreshCw } from 'lucide-react';
import type { WorkspaceProject, WorkspaceStats } from '@graviton/shared';
import { formatTokens } from '../lib/format';
import { EmptyState, PageHeader } from './PageKit';
import { ModelIcon } from './ModelIcon';

export interface StatsViewProps {
  stats: WorkspaceStats | null;
  workspaces?: WorkspaceProject[];
  loading: boolean;
  onRefresh: () => void;
}

function formatShortDate(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length === 3) {
    return `${parts[1]}/${parts[2]}`;
  }
  return isoDate;
}

export function StatsView({ stats, workspaces = [], loading, onRefresh }: StatsViewProps) {
  const [hoveredDay, setHoveredDay] = useState<string | null>(null);

  const workspaceNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workspaces) {
      map.set(ws.id, ws.name);
    }
    return map;
  }, [workspaces]);

  const maxDayTokens = useMemo(() => {
    if (!stats || stats.byDay.length === 0) return 1;
    return Math.max(1, ...stats.byDay.map((d) => d.tokens));
  }, [stats]);

  const maxModelTokens = useMemo(() => {
    if (!stats || stats.byModel.length === 0) return 1;
    return Math.max(1, ...stats.byModel.map((m) => m.tokens));
  }, [stats]);

  const sortedModels = useMemo(() => {
    if (!stats) return [];
    return [...stats.byModel].sort((a, b) => b.tokens - a.tokens);
  }, [stats]);

  const sortedProjects = useMemo(() => {
    if (!stats?.byWorkspace) return [];
    return [...stats.byWorkspace].sort(
      (a, b) => b.tokens - a.tokens || b.sessions - a.sessions,
    );
  }, [stats]);

  const maxProjectTokens = useMemo(() => {
    if (sortedProjects.length === 0) return 1;
    return Math.max(1, ...sortedProjects.map((p) => p.tokens));
  }, [sortedProjects]);

  const composition = useMemo(() => {
    if (!stats) {
      return {
        total: 0,
        segments: [
          { key: 'input', label: 'Input', value: 0, pct: 0, className: 'seg-input' },
          { key: 'output', label: 'Output', value: 0, pct: 0, className: 'seg-output' },
          { key: 'thinking', label: 'Reasoning', value: 0, pct: 0, className: 'seg-thinking' },
          { key: 'cache', label: 'Cache', value: 0, pct: 0, className: 'seg-cache' },
        ],
      };
    }
    const sum =
      stats.inputTokens +
      stats.outputTokens +
      stats.thinkingTokens +
      stats.cacheReadTokens;
    const denom = sum > 0 ? sum : 1;
    return {
      total: sum,
      segments: [
        {
          key: 'input',
          label: 'Input',
          value: stats.inputTokens,
          pct: (stats.inputTokens / denom) * 100,
          className: 'seg-input',
        },
        {
          key: 'output',
          label: 'Output',
          value: stats.outputTokens,
          pct: (stats.outputTokens / denom) * 100,
          className: 'seg-output',
        },
        {
          key: 'thinking',
          label: 'Reasoning',
          value: stats.thinkingTokens,
          pct: (stats.thinkingTokens / denom) * 100,
          className: 'seg-thinking',
        },
        {
          key: 'cache',
          label: 'Cache',
          value: stats.cacheReadTokens,
          pct: (stats.cacheReadTokens / denom) * 100,
          className: 'seg-cache',
        },
      ],
    };
  }, [stats]);

  const cacheHitPercent = useMemo(() => {
    if (!stats) return '0%';
    const pct = stats.cacheHitRate <= 1 ? stats.cacheHitRate * 100 : stats.cacheHitRate;
    return `${Math.round(pct)}%`;
  }, [stats]);

  const tiles: Array<{ label: string; value: ReactNode }> = stats
    ? [
        { label: 'Projects', value: Math.max(sortedProjects.length, workspaces.length) },
        { label: 'Sessions', value: stats.totalSessions },
        {
          label: stats.deletedSessions ? 'Active / archived / deleted' : 'Active / archived',
          value: (
            <>
              {stats.activeSessions} <span className="stat-kpi-sep">/</span> {stats.archivedSessions}
              {stats.deletedSessions ? (
                <>
                  {' '}
                  <span className="stat-kpi-sep">/</span> {stats.deletedSessions}
                </>
              ) : null}
            </>
          ),
        },
        { label: 'Prompts', value: stats.totalTurns },
        { label: 'Tokens', value: formatTokens(stats.totalTokens) },
        { label: 'Cache hit', value: cacheHitPercent },
        { label: 'Tool calls', value: stats.totalToolCalls },
      ]
    : [];

  return (
    <div className="workspace-page stats-page">
      <PageHeader
        title="Stats"
        description="Overall sessions, token usage, and activity across all projects."
        actions={
          <button type="button" className="btn btn-ghost" onClick={onRefresh} disabled={loading} aria-label="Refresh">
            <RefreshCw size={16} strokeWidth={1.75} className={loading ? 'spin' : ''} />
            <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        }
      />

      {!stats ? (
        <EmptyState
          icon={<BarChart3 size={22} strokeWidth={1.75} />}
          title={loading ? 'Loading stats...' : 'No activity yet'}
        >
          <p>Stats appear once you start a conversation.</p>
        </EmptyState>
      ) : (
        <div className="stats-content">
          <section className="oc-stat-grid" aria-label="Summary">
            {tiles.map((t) => (
              <div key={t.label} className="stat-kpi-box">
                <div className="stat-kpi-label">{t.label}</div>
                <div className="stat-kpi-value">{t.value}</div>
              </div>
            ))}
          </section>

          <section className="stats-chart-card">
            <div className="stats-card-header">
              <div>
                <h3>Daily activity</h3>
                <p>Tokens per day, recent days</p>
              </div>
              {hoveredDay && <span className="badge">{hoveredDay}</span>}
            </div>

            {stats.byDay.length === 0 ? (
              <div className="stats-empty-sub">No daily activity yet.</div>
            ) : (
              <div className="stats-bar-chart" role="img" aria-label="Daily token activity bar chart">
                {stats.byDay.map((day) => {
                  const heightPct = Math.max(4, Math.round((day.tokens / maxDayTokens) * 100));
                  const isHovered = hoveredDay === day.date;
                  return (
                    <div
                      key={day.date}
                      className={`stats-bar-col${isHovered ? ' hovered' : ''}`}
                      onMouseEnter={() => setHoveredDay(day.date)}
                      onMouseLeave={() => setHoveredDay(null)}
                    >
                      {isHovered && (
                        <div className="stats-bar-tooltip">
                          <strong>{day.date}</strong>
                          <span>{day.turns} turns</span>
                          <span>{formatTokens(day.tokens)} tokens</span>
                        </div>
                      )}
                      <div className="stats-bar-track">
                        <div className="stats-bar-fill" style={{ height: `${heightPct}%` }} />
                      </div>
                      <span className="stats-bar-label">{formatShortDate(day.date)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div className="stats-lower-grid">
            <section className="stats-panel-card">
              <div className="stats-card-header">
                <div>
                  <h3>Token mix</h3>
                  <p>{formatTokens(composition.total)} tokens in total</p>
                </div>
              </div>

              <div className="token-comp-bar" aria-label="Token composition bar">
                {composition.segments.map((seg) =>
                  seg.pct > 0 ? (
                    <div
                      key={seg.key}
                      className={`token-comp-seg ${seg.className}`}
                      style={{ width: `${Math.max(seg.pct, 1.5)}%` }}
                      title={`${seg.label}: ${formatTokens(seg.value)} (${seg.pct.toFixed(1)}%)`}
                    />
                  ) : null
                )}
              </div>

              <ul className="token-comp-legend">
                {composition.segments.map((seg) => (
                  <li key={seg.key} className="token-comp-legend-item">
                    <span className="token-comp-legend-left">
                      <span className={`token-comp-swatch ${seg.className}`} />
                      <span>{seg.label}</span>
                    </span>
                    <span className="token-comp-legend-val">
                      <strong>{formatTokens(seg.value)}</strong>
                      <small>{seg.pct.toFixed(1)}%</small>
                    </span>
                  </li>
                ))}
              </ul>
            </section>

            <section className="stats-panel-card">
              <div className="stats-card-header">
                <div>
                  <h3>Models</h3>
                  <p>Ranked by tokens used across all projects</p>
                </div>
              </div>

              {sortedModels.length === 0 ? (
                <div className="stats-empty-sub">No model usage yet.</div>
              ) : (
                <ul className="model-usage-list">
                  {sortedModels.map((entry) => {
                    const widthPct = Math.max(4, Math.round((entry.tokens / maxModelTokens) * 100));
                    return (
                      <li key={entry.model} className="model-usage-row">
                        <div className="model-usage-top">
                          <span className="model-usage-name">
                            <ModelIcon model={entry.model} size={13} />
                            {entry.model}
                          </span>
                          <span className="model-usage-meta">
                            {formatTokens(entry.tokens)} · {entry.turns} turns · {entry.sessions} sessions
                          </span>
                        </div>
                        <div className="progress-track">
                          <div className="progress-fill" style={{ width: `${widthPct}%` }} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>

          {sortedProjects.length > 0 && (
            <section className="stats-panel-card">
              <div className="stats-card-header">
                <div>
                  <h3>Usage by project</h3>
                  <p>Overall breakdown across {sortedProjects.length} {sortedProjects.length === 1 ? 'project' : 'projects'}</p>
                </div>
              </div>
              <ul className="model-usage-list">
                {sortedProjects.map((entry) => {
                  const widthPct = Math.max(4, Math.round((entry.tokens / maxProjectTokens) * 100));
                  const projectName = workspaceNames.get(entry.workspaceId) ?? entry.workspaceId;
                  return (
                    <li key={entry.workspaceId} className="model-usage-row">
                      <div className="model-usage-top">
                        <span className="model-usage-name">{projectName}</span>
                        <span className="model-usage-meta">
                          {formatTokens(entry.tokens)} · {entry.turns} turns · {entry.sessions} {entry.sessions === 1 ? 'session' : 'sessions'}
                        </span>
                      </div>
                      <div className="progress-track">
                        <div className="progress-fill" style={{ width: `${widthPct}%` }} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

import { memo, useEffect } from 'react';
import {
  ArrowLeft,
  Loader2,
  Menu,
  PanelRight,
  Plus,
  Search,
  X,
} from 'lucide-react';
import {
  estimateSessionContextUsage,
  findModelDescriptor,
  type ModelDescriptor,
  type Session,
  type SessionSummary,
} from '@graviton/shared';
import type { ActivePage } from './Sidebar';
import { formatTokens } from '../lib/format';

export interface TopBarProps {
  activePage: ActivePage;
  onBackToChat: () => void;
  openTabIds: string[];
  sessions: SessionSummary[];
  activeSession: Session | null;
  onSelectSession: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewSession: () => void;
  models: ModelDescriptor[];
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
  onOpenSidebar: () => void;
  onOpenCommandPalette: () => void;
}

function ContextRing({ pct }: { pct: number }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - Math.min(100, Math.max(0, pct)) / 100);
  const tone = pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : 'ok';
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" className={`oc-context-ring tone-${tone}`}>
      <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.75" />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeDasharray={c}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

export const TopBar = memo(function TopBar({
  activePage,
  onBackToChat,
  openTabIds,
  sessions,
  activeSession,
  onSelectSession,
  onCloseTab,
  onNewSession,
  models,
  rightPanelOpen,
  onToggleRightPanel,
  onOpenSidebar,
  onOpenCommandPalette,
}: TopBarProps) {
  const modelMeta = findModelDescriptor(models, activeSession?.model);
  const { used: usedTokens, size: ctxWindow } = estimateSessionContextUsage(
    activeSession,
    modelMeta?.contextWindow ?? 1_000_000,
  );
  const ctxPct = Math.min(100, (usedTokens / ctxWindow) * 100);

  const activeId = activeSession?.id;
  useEffect(() => {
    document
      .querySelector('.oc-session-tab.active')
      ?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [activeId, openTabIds.length]);

  const openTabs = openTabIds
    .map((id) => sessions.find((s) => s.id === id))
    .filter((s): s is SessionSummary => Boolean(s));

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn mobile-only"
          aria-label="Open navigation"
          onClick={onOpenSidebar}
        >
          <Menu size={16} strokeWidth={1.75} />
        </button>

        {activePage !== 'chat' ? (
          <div className="topbar-page-header">
            <button type="button" className="btn btn-ghost topbar-back" onClick={onBackToChat}>
              <ArrowLeft size={16} strokeWidth={1.75} />
              <span>Chat</span>
            </button>
          </div>
        ) : (
          <div className="oc-tabs-strip" role="tablist" aria-label="Open sessions">
            {openTabs.map((tab) => {
              const isActive = tab.id === activeSession?.id;
              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={0}
                  className={`oc-session-tab ${isActive ? 'active' : ''}`}
                  onClick={() => onSelectSession(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectSession(tab.id);
                    }
                  }}
                >
                  {tab.status === 'running' ? (
                    <Loader2 size={12} className="spin tab-run-icon" aria-label="Running" />
                  ) : tab.status === 'waiting_permission' ? (
                    <span className="status-dot status-waiting_permission" aria-label="Needs approval" />
                  ) : null}
                  <span className="oc-session-tab-title">{tab.title}</span>
                  {openTabs.length > 1 && (
                    <button
                      type="button"
                      className="oc-session-tab-close"
                      aria-label={`Close ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              );
            })}
            <button
              type="button"
              className="icon-btn xs oc-tabs-add"
              title="New session tab"
              aria-label="New session tab"
              onClick={onNewSession}
            >
              <Plus size={16} strokeWidth={1.75} />
            </button>
          </div>
        )}
      </div>

      <div className="topbar-right">
        {activeSession && (
          <button
            type="button"
            className="context-ring-pill"
            onClick={onToggleRightPanel}
            title={`Context used: ${formatTokens(usedTokens)} of ${formatTokens(ctxWindow)} (${ctxPct.toFixed(1)}%)`}
            aria-label={`Context used ${ctxPct.toFixed(0)} percent`}
          >
            <ContextRing pct={ctxPct} />
            <span>{ctxPct < 10 ? ctxPct.toFixed(1) : Math.round(ctxPct)}%</span>
          </button>
        )}

        <button
          type="button"
          className="icon-btn"
          title="Search and commands (Ctrl/Cmd K)"
          aria-label="Open command palette"
          onClick={onOpenCommandPalette}
        >
          <Search size={16} strokeWidth={1.75} />
        </button>

        <button
          type="button"
          className={`icon-btn ${rightPanelOpen ? 'active' : ''}`}
          title={rightPanelOpen ? 'Hide side panel' : 'Show side panel'}
          aria-label="Toggle side panel"
          aria-pressed={rightPanelOpen}
          onClick={onToggleRightPanel}
        >
          <PanelRight size={16} strokeWidth={1.75} />
        </button>
      </div>
    </header>
  );
});

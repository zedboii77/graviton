import { memo, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Loader2,
  Menu,
  PanelRight,
  Pencil,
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
  onRenameSession?: (id: string, title: string) => void;
  renameTriggerNonce?: number;
  showSessionTabs?: boolean;
  showContextUsage?: boolean;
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
  onRenameSession,
  renameTriggerNonce = 0,
  showSessionTabs = true,
  showContextUsage = true,
  models,
  rightPanelOpen,
  onToggleRightPanel,
  onOpenSidebar,
  onOpenCommandPalette,
}: TopBarProps) {
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');

  const modelMeta = findModelDescriptor(models, activeSession?.model);
  const {
    used: usedTokens,
    size: ctxWindow,
    estimated: ctxEstimated,
  } = estimateSessionContextUsage(
    activeSession,
    modelMeta?.contextWindow ?? 1_000_000,
  );
  const ctxPct = Math.min(100, (usedTokens / ctxWindow) * 100);
  const ctxLive =
    activeSession?.status === 'running' || activeSession?.status === 'waiting_permission';

  const activeId = activeSession?.id;
  useEffect(() => {
    setRenaming(false);
  }, [activeId, activePage]);

  useEffect(() => {
    if (renameTriggerNonce > 0 && activeSession && activePage === 'chat' && onRenameSession) {
      setRenameDraft(activeSession.title);
      setRenaming(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renameTriggerNonce]);

  useEffect(() => {
    if (!showSessionTabs) return;
    document
      .querySelector('.oc-session-tab.active')
      ?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [activeId, openTabIds.length, showSessionTabs]);

  const startActiveRename = () => {
    if (!activeSession || !onRenameSession) return;
    setRenameDraft(activeSession.title);
    setRenaming(true);
  };

  const commitActiveRename = () => {
    if (!activeSession || !onRenameSession) {
      setRenaming(false);
      return;
    }
    const clean = renameDraft.replace(/\s+/g, ' ').trim();
    setRenaming(false);
    if (clean && clean !== activeSession.title) {
      onRenameSession(activeSession.id, clean);
    }
  };

  const cancelActiveRename = () => {
    setRenaming(false);
    setRenameDraft('');
  };

  const openTabs = openTabIds
    .map((id) => sessions.find((s) => s.id === id))
    .filter((s): s is SessionSummary => Boolean(s));

  const renderInlineRenameForm = (className: string) => (
    <form
      className={className}
      onClick={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        commitActiveRename();
      }}
    >
      <input
        type="text"
        className="topbar-rename-input"
        aria-label="Rename session"
        value={renameDraft}
        maxLength={120}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setRenameDraft(e.target.value)}
        onBlur={commitActiveRename}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelActiveRename();
          }
        }}
      />
      <button
        type="submit"
        className="icon-btn xs"
        title="Save name"
        aria-label="Save session name"
        onMouseDown={(e) => e.preventDefault()}
      >
        <Check size={13} />
      </button>
      <button
        type="button"
        className="icon-btn xs"
        title="Cancel rename"
        aria-label="Cancel rename"
        onMouseDown={(e) => e.preventDefault()}
        onClick={cancelActiveRename}
      >
        <X size={13} />
      </button>
    </form>
  );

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
        ) : showSessionTabs ? (
          <div className="oc-tabs-strip" role="tablist" aria-label="Open sessions">
            {openTabs.map((tab) => {
              const isActive = tab.id === activeSession?.id;
              const isEditingThis = isActive && renaming;
              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isEditingThis ? -1 : 0}
                  className={`oc-session-tab ${isActive ? 'active' : ''} ${isEditingThis ? 'editing' : ''}`}
                  onClick={() => {
                    if (!isEditingThis) onSelectSession(tab.id);
                  }}
                  onKeyDown={(e) => {
                    if (isEditingThis || e.target !== e.currentTarget) return;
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
                  {isEditingThis ? (
                    renderInlineRenameForm('topbar-tab-rename-form')
                  ) : (
                    <>
                      <span
                        className="oc-session-tab-title"
                        title={isActive && onRenameSession ? `${tab.title} (double-click to rename)` : tab.title}
                        onDoubleClick={(e) => {
                          if (!isActive || !onRenameSession) return;
                          e.stopPropagation();
                          startActiveRename();
                        }}
                      >
                        {tab.title}
                      </span>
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
                    </>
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
        ) : (
          <div className="topbar-session-header">
            {activeSession ? (
              <>
                {activeSession.status === 'running' ? (
                  <Loader2 size={13} className="spin tab-run-icon" aria-label="Running" />
                ) : activeSession.status === 'waiting_permission' ? (
                  <span className="status-dot status-waiting_permission" aria-label="Needs approval" />
                ) : null}
                {renaming ? (
                  renderInlineRenameForm('topbar-header-rename-form')
                ) : (
                  <>
                    <span
                      className="topbar-session-title"
                      title={onRenameSession ? `${activeSession.title} (double-click to rename)` : activeSession.title}
                      onDoubleClick={startActiveRename}
                    >
                      {activeSession.title}
                    </span>
                    {onRenameSession && (
                      <button
                        type="button"
                        className="icon-btn xs topbar-session-rename-btn"
                        title="Rename session"
                        aria-label="Rename session"
                        onClick={startActiveRename}
                      >
                        <Pencil size={13} />
                      </button>
                    )}
                  </>
                )}
              </>
            ) : (
              <span className="topbar-session-title">New session</span>
            )}
            <button
              type="button"
              className="icon-btn xs oc-tabs-add"
              title="New session"
              aria-label="New session"
              onClick={onNewSession}
            >
              <Plus size={16} strokeWidth={1.75} />
            </button>
          </div>
        )}
      </div>

      <div className="topbar-right">
        {activeSession && showContextUsage && (
          <button
            type="button"
            className="context-ring-pill"
            onClick={onToggleRightPanel}
            title={`Context used: ${formatTokens(usedTokens)} of ${formatTokens(ctxWindow)} (${ctxPct.toFixed(1)}%)${ctxLive ? (ctxEstimated ? ' — live estimate' : ' — live') : ''}`}
            aria-label={`Context used ${ctxPct.toFixed(0)} percent${ctxLive ? ' (live)' : ''}`}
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

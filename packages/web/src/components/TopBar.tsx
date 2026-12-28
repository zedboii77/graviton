import { memo, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Folder,
  Loader2,
  Menu,
  PanelRight,
  Pencil,
  Plus,
  Search,
  X,
} from 'lucide-react';
import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  computeEffectiveCompactionBudget,
  estimateSessionContextUsage,
  findModelDescriptor,
  type ModelDescriptor,
  type RuntimeStatus,
  type Session,
  type SessionSummary,
} from '@graviton/shared';
import type { ActivePage } from './Sidebar';
import { formatTokens } from '../lib/format';

export interface TopBarProps {
  activePage: ActivePage;
  /** True while the home screen (an empty session) is showing. */
  isHome?: boolean;
  workspaceName?: string;
  onBackToChat: () => void;
  openTabIds: string[];
  sessions: SessionSummary[];
  activeSession: Session | null;
  activeSessionId?: string | null;
  loadingSessionId?: string | null;
  onSelectSession: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewSession: () => void;
  onRenameSession?: (id: string, title: string) => void;
  renameTriggerNonce?: number;
  showSessionTabs?: boolean;
  showContextUsage?: boolean;
  models: ModelDescriptor[];
  runtime?: RuntimeStatus | null;
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
  onOpenContext: () => void;
  onOpenSidebar: () => void;
  onOpenCommandPalette: () => void;
}

function ContextRing({ pct, thresholdPct = 80 }: { pct: number; thresholdPct?: number }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - Math.min(100, Math.max(0, pct)) / 100);
  const warnStart = Math.max(50, thresholdPct - 10);
  const tone = pct >= Math.max(90, thresholdPct + 5) ? 'danger' : pct >= warnStart ? 'warn' : 'ok';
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
  isHome = false,
  workspaceName,
  onBackToChat,
  openTabIds,
  sessions,
  activeSession,
  activeSessionId,
  loadingSessionId,
  onSelectSession,
  onCloseTab,
  onNewSession,
  onRenameSession,
  renameTriggerNonce = 0,
  showSessionTabs = true,
  showContextUsage = true,
  models,
  runtime,
  rightPanelOpen,
  onToggleRightPanel,
  onOpenContext,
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
  const ctxCompacting = activeSession?.status === 'compacting';
  const ctxLive =
    activeSession?.status === 'running' ||
    activeSession?.status === 'compacting' ||
    activeSession?.status === 'waiting_permission';
  const compactSettings = runtime?.autoCompaction ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
  const compactBudget = computeEffectiveCompactionBudget({
    contextWindow: ctxWindow,
    settings: compactSettings,
    isOpenAiModel: modelMeta?.provider === 'openai-compatible',
    sessionThresholdPercent: activeSession?.autoCompactionThresholdPercent,
  });
  const autoCompactActive =
    activeSession?.autoCompaction === 'on' ||
    (activeSession?.autoCompaction !== 'off' && compactSettings.enabled);

  const activeId = activeSession?.id ?? activeSessionId ?? undefined;
  const activeSummary = activeId ? sessions.find((s) => s.id === activeId) : undefined;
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
        ) : isHome && !showSessionTabs ? null : showSessionTabs ? (
          <div className="oc-tabs-strip" role="tablist" aria-label="Open sessions">
            {openTabs.map((tab) => {
              const isActive = tab.id === activeId;
              const isEditingThis = isActive && renaming;
              const isLoadingTab = tab.id === loadingSessionId && activeSession?.id !== tab.id;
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
                  {isLoadingTab || tab.status === 'running' || tab.status === 'compacting' ? (
                    <Loader2
                      size={12}
                      className="spin tab-run-icon"
                      aria-label={
                        isLoadingTab
                          ? 'Loading'
                          : tab.status === 'compacting'
                            ? 'Compacting'
                            : 'Running'
                      }
                    />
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
                {activeSession.status === 'running' || activeSession.status === 'compacting' ? (
                  <Loader2
                    size={13}
                    className="spin tab-run-icon"
                    aria-label={activeSession.status === 'compacting' ? 'Compacting' : 'Running'}
                  />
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
            ) : activeSummary ? (
              <>
                {loadingSessionId === activeSummary.id && (
                  <Loader2 size={13} className="spin tab-run-icon" aria-label="Loading" />
                )}
                <span className="topbar-session-title" title={activeSummary.title}>
                  {activeSummary.title}
                </span>
              </>
            ) : (
              <span className="topbar-session-title">New session</span>
            )}
            {workspaceName && (
              <span className="topbar-workspace hide-sm">
                <Folder size={14} strokeWidth={1.75} aria-hidden="true" />
                {workspaceName}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="topbar-right">
        {activeSession && !isHome && showContextUsage && (
          <button
            type="button"
            className={`context-ring-pill${ctxCompacting ? ' is-compacting' : ''}`}
            onClick={onOpenContext}
            title={
              ctxCompacting
                ? `Compacting conversation context (${formatTokens(usedTokens)} / ${formatTokens(ctxWindow)})…`
                : `Context used: ${formatTokens(usedTokens)} of ${formatTokens(ctxWindow)} (${ctxPct.toFixed(1)}%)${ctxLive ? (ctxEstimated ? ' — live estimate' : ' — live') : ''}${autoCompactActive ? ` · Auto-compact at ${compactBudget.effectiveThresholdPercent}% (${formatTokens(compactBudget.thresholdTokens)})` : ''}`
            }
            aria-label={
              ctxCompacting
                ? 'Compacting context'
                : `Context used ${ctxPct.toFixed(0)} percent${ctxLive ? ' (live)' : ''}`
            }
          >
            {ctxCompacting ? (
              <>
                <Loader2 size={13} className="spin" aria-hidden="true" />
                <span>Compacting…</span>
              </>
            ) : (
              <>
                <ContextRing pct={ctxPct} thresholdPct={compactBudget.effectiveThresholdPercent} />
                <span>
                  {ctxPct < 10 ? ctxPct.toFixed(1) : Math.round(ctxPct)}%
                  <span className="hide-sm"> context</span>
                </span>
              </>
            )}
          </button>
        )}

        <button
          type="button"
          className="icon-btn topbar-search"
          title="Search and commands (Ctrl/Cmd K)"
          aria-label="Open command palette"
          onClick={onOpenCommandPalette}
        >
          <Search size={16} strokeWidth={1.75} />
        </button>

        <button
          type="button"
          className={`icon-btn topbar-panel-toggle ${rightPanelOpen ? 'active' : ''}`}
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
}, (prev, next) => {
  const ps = prev.activeSession;
  const ns = next.activeSession;
  const sessionSame =
    ps === ns ||
    (ps !== null &&
      ns !== null &&
      ps.id === ns.id &&
      ps.title === ns.title &&
      ps.status === ns.status &&
      ps.model === ns.model &&
      ps.contextUsage === ns.contextUsage &&
      ps.liveContextUsage === ns.liveContextUsage &&
      ps.autoCompaction === ns.autoCompaction &&
      ps.autoCompactionThresholdPercent === ns.autoCompactionThresholdPercent &&
      ps.turns.length === ns.turns.length);
  return (
    sessionSame &&
    prev.activePage === next.activePage &&
    prev.isHome === next.isHome &&
    prev.workspaceName === next.workspaceName &&
    prev.onOpenContext === next.onOpenContext &&
    prev.openTabIds === next.openTabIds &&
    prev.sessions === next.sessions &&
    prev.renameTriggerNonce === next.renameTriggerNonce &&
    prev.showSessionTabs === next.showSessionTabs &&
    prev.showContextUsage === next.showContextUsage &&
    prev.models === next.models &&
    prev.runtime === next.runtime &&
    prev.rightPanelOpen === next.rightPanelOpen &&
    prev.onBackToChat === next.onBackToChat &&
    prev.onSelectSession === next.onSelectSession &&
    prev.onCloseTab === next.onCloseTab &&
    prev.onNewSession === next.onNewSession &&
    prev.onRenameSession === next.onRenameSession &&
    prev.onToggleRightPanel === next.onToggleRightPanel &&
    prev.onOpenSidebar === next.onOpenSidebar &&
    prev.onOpenCommandPalette === next.onOpenCommandPalette
  );
});

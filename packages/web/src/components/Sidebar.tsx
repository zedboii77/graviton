import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  GitFork,
  Loader2,
  LogOut,
  MoreHorizontal,
  Palette,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  THEME_PRESETS,
  type AccountQuotaSnapshot,
  type RuntimeStatus,
  type SessionSummary,
  type SystemResourcesSnapshot,
  type ThemePalette,
  type WorkspaceProject,
} from '@graviton/shared';
import { formatRelativeTime } from '../lib/format';
import { Logo } from './Logo';
import { SidebarQuota } from './SidebarQuota';
import { SidebarResources } from './SidebarResources';

export type ActivePage =
  | 'chat'
  | 'archive'
  | 'stats'
  | 'skills';

export interface SidebarProps {
  open: boolean;
  onClose: () => void;
  activePage: ActivePage;
  onSelectPage: (page: ActivePage) => void;
  workspaces: WorkspaceProject[];
  activeWorkspaceId: string;
  onSelectWorkspace: (id: string) => void;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onNewSession: (workspaceId?: string) => void;
  onRenameSession: (id: string, title: string) => void;
  onPinSession: (id: string, pinned: boolean) => void;
  onArchiveSession: (id: string) => void;
  onForkSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onAddProject: () => void;
  onOpenSettings: () => void;
  onOpenCommandPalette: () => void;
  runtime: RuntimeStatus | null;
  quota: AccountQuotaSnapshot | null;
  quotaLoading: boolean;
  activeModelId?: string;
  switchingProfile?: boolean;
  onSwitchProfile?: (profileId: string) => void;
  onRefreshQuota: () => void;
  systemResources?: SystemResourcesSnapshot | null;
  wsConnected: boolean;
  themeId: string;
  themes?: ThemePalette[];
  onSelectTheme: (id: string) => void;
  archivedCount: number;
  showQuota?: boolean;
  showResources?: boolean;
  showThemeButton?: boolean;
  showTimestamps?: boolean;
  onLogout?: () => void;
  syncNonce?: number;
}

export const Sidebar = memo(function Sidebar({
  open,
  onClose,
  activePage,
  onSelectPage,
  workspaces,
  activeWorkspaceId,
  onSelectWorkspace,
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  onRenameSession,
  onPinSession,
  onArchiveSession,
  onForkSession,
  onDeleteSession,
  onAddProject,
  onOpenSettings,
  runtime,
  quota,
  quotaLoading,
  activeModelId,
  switchingProfile,
  onSwitchProfile,
  onRefreshQuota,
  systemResources = null,
  wsConnected,
  themeId,
  themes: themesProp,
  onSelectTheme,
  archivedCount,
  showQuota = true,
  showResources = true,
  showThemeButton = true,
  showTimestamps = true,
  onLogout,
  syncNonce,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');

  // Close the row menu on outside interaction, scroll or Escape.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  useEffect(() => {
    if (!themeMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setThemeMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [themeMenuOpen]);

  const visibleSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions
      .filter((s) => {
        if (s.archived) return false;
        if (!q) return true;
        return (
          (s.title ?? '').toLowerCase().includes(q) ||
          (s.model ?? '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }, [sessions, query]);

  const toggleProject = (id: string) => {
    setCollapsedProjects((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleQuotaOpenSettings = useCallback(() => {
    onOpenSettings();
    onClose();
  }, [onOpenSettings, onClose]);

  const menuSession = menu ? sessions.find((s) => s.id === menu.id) : undefined;

  const openRowMenu = (e: React.MouseEvent<HTMLButtonElement>, id: string) => {
    e.stopPropagation();
    if (menu?.id === id) {
      setMenu(null);
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    const menuH = 216;
    const y = r.bottom + 4 + menuH > window.innerHeight ? Math.max(8, r.top - menuH - 4) : r.bottom + 4;
    setMenu({ id, x: Math.max(8, Math.min(r.right - 188, window.innerWidth - 196)), y });
  };

  const startRename = (s: SessionSummary) => {
    setMenu(null);
    setEditingId(s.id);
    setEditingTitle(s.title);
  };

  const commitRename = (s: SessionSummary) => {
    const clean = editingTitle.replace(/\s+/g, ' ').trim();
    setEditingId(null);
    if (clean && clean !== s.title) {
      onRenameSession(s.id, clean);
    }
  };

  const cancelRename = () => {
    setEditingId(null);
    setEditingTitle('');
  };

  const renderSessionRow = (s: SessionSummary) => {
    const active = activePage === 'chat' && s.id === activeSessionId;
    const isEditing = editingId === s.id;
    const choose = () => {
      if (isEditing) return;
      onSelectSession(s.id);
      onClose();
    };
    return (
      <div
        key={s.id}
        className={`oc-session-row ${active ? 'active' : ''} ${menu?.id === s.id ? 'menu-open' : ''} ${isEditing ? 'editing' : ''}`}
        role="button"
        tabIndex={isEditing ? -1 : 0}
        onClick={choose}
        onKeyDown={(e) => {
          if (isEditing || e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            choose();
          }
        }}
      >
        {s.status === 'running' || s.status === 'compacting' ? (
          <Loader2
            size={12}
            className="spin session-run-icon"
            aria-label={s.status === 'compacting' ? 'Compacting' : 'Running'}
          />
        ) : s.status === 'waiting_permission' ? (
          <span
            className="status-dot status-waiting_permission"
            title="Waiting for your approval"
            aria-label="Waiting for your approval"
          />
        ) : null}
        {isEditing ? (
          <form
            className="oc-session-rename-form"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              commitRename(s);
            }}
          >
            <input
              type="text"
              className="oc-session-rename-input"
              aria-label="Rename session"
              value={editingTitle}
              maxLength={120}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setEditingTitle(e.target.value)}
              onBlur={() => commitRename(s)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelRename();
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
              onClick={cancelRename}
            >
              <X size={13} />
            </button>
          </form>
        ) : (
          <>
            <span
              className="oc-session-row-title"
              onDoubleClick={(e) => {
                e.stopPropagation();
                startRename(s);
              }}
              title={s.title}
            >
              {s.title}
            </span>
            {s.pinned && <Pin size={11} className="session-pin-mark" aria-label="Pinned" />}
            {showTimestamps && (
              <span className="oc-session-row-time">{formatRelativeTime(s.updatedAt)}</span>
            )}

            <div className="oc-session-row-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="icon-btn xs"
                title="Rename"
                aria-label="Rename session"
                onClick={() => startRename(s)}
              >
                <Pencil size={13} />
              </button>
              <button
                type="button"
                className="icon-btn xs"
                title={s.pinned ? 'Unpin' : 'Pin'}
                aria-label={s.pinned ? 'Unpin session' : 'Pin session'}
                onClick={() => onPinSession(s.id, !s.pinned)}
              >
                {s.pinned ? <PinOff size={13} /> : <Pin size={13} />}
              </button>
              <button
                type="button"
                className="icon-btn xs"
                title="Fork"
                aria-label="Fork session"
                onClick={() => onForkSession(s.id)}
              >
                <GitFork size={13} />
              </button>
              <button
                type="button"
                className="icon-btn xs"
                title="Archive"
                aria-label="Archive session"
                onClick={() => onArchiveSession(s.id)}
              >
                <Archive size={13} />
              </button>
              <button
                type="button"
                className="icon-btn xs danger"
                title="Delete"
                aria-label="Delete session"
                onClick={() => onDeleteSession(s.id)}
              >
                <Trash2 size={13} />
              </button>
            </div>
            <button
              type="button"
              className="icon-btn xs oc-session-more"
              aria-label="Session actions"
              aria-haspopup="menu"
              aria-expanded={menu?.id === s.id}
              onClick={(e) => openRowMenu(e, s.id)}
            >
              <MoreHorizontal size={16} />
            </button>
          </>
        )}
      </div>
    );
  };

  const pageButton = (
    page: Exclude<ActivePage, 'chat'>,
    label: string,
    icon: React.ReactNode,
    badge?: number,
  ) => (
    <button
      type="button"
      className={`icon-btn sidebar-foot-btn ${activePage === page ? 'active' : ''}`}
      title={label}
      aria-label={label}
      aria-current={activePage === page ? 'page' : undefined}
      onClick={() => {
        onSelectPage(page);
        onClose();
      }}
    >
      {icon}
      {badge ? <span className="foot-badge">{badge > 99 ? '99+' : badge}</span> : null}
    </button>
  );

  const statusTitle = !wsConnected
    ? 'Disconnected from the server'
    : runtime && !runtime.agyInstalled
      ? 'Antigravity CLI not found. Click to set up.'
      : 'Antigravity CLI connected';

  return (
    <>
    <aside className={`sidebar ${open ? 'open' : ''}`} aria-label="Sessions and projects">
      <div className="sidebar-brand">
        <div className="brand-mark">
          <Logo size={22} className="brand-logo" />
          <span className="brand-name">Graviton</span>
        </div>
        <button
          type="button"
          className="icon-btn mobile-only"
          aria-label="Close sidebar"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>

      <div className="sidebar-top">
        <button
          type="button"
          className="new-session-btn"
          onClick={() => {
            onNewSession(activeWorkspaceId);
            onClose();
          }}
        >
          <Plus size={16} />
          <span>New session</span>
        </button>

        <div className="sidebar-search">
          <Search size={14} className="sidebar-search-icon" />
          <input
            type="search"
            className="field-input sidebar-search-input"
            placeholder="Search sessions"
            aria-label="Search sessions"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="sidebar-scroll">
        <div className="oc-nav-section">
          <div className="oc-nav-heading-row">
            <span className="oc-nav-heading">Projects</span>
            <button
              type="button"
              className="icon-btn xs"
              title="Add project folder"
              aria-label="Add project folder"
              onClick={() => {
                onAddProject();
                onClose();
              }}
            >
              <Plus size={14} />
            </button>
          </div>

          {workspaces.map((ws) => {
            const wsSessions = visibleSessions.filter((s) => s.workspaceId === ws.id);
            const isCollapsed = Boolean(collapsedProjects[ws.id]);
            const isActiveWs = ws.id === activeWorkspaceId;
            if (query.trim() && wsSessions.length === 0) return null;
            return (
              <div key={ws.id} className="oc-project-group">
                <div className={`oc-project-header ${isActiveWs ? 'active' : ''}`}>
                  <button
                    type="button"
                    className="oc-project-toggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => {
                      onSelectWorkspace(ws.id);
                      toggleProject(ws.id);
                    }}
                  >
                    {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    <Folder size={14} className="oc-project-icon" />
                    <span className="oc-project-name">{ws.name}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn xs oc-project-add"
                    title={`New session in ${ws.name}`}
                    aria-label={`New session in ${ws.name}`}
                    onClick={() => {
                      onSelectWorkspace(ws.id);
                      onNewSession(ws.id);
                      onClose();
                    }}
                  >
                    <Plus size={14} />
                  </button>
                </div>

                {!isCollapsed && (
                  <div className="oc-project-sessions">
                    {wsSessions.length === 0 ? (
                      <div className="sidebar-empty">No sessions yet</div>
                    ) : (
                      wsSessions.map((s) => renderSessionRow(s))
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {query.trim() && visibleSessions.length === 0 && (
            <div className="sidebar-empty">No matching sessions</div>
          )}
        </div>
      </div>

      {showQuota && (
        <SidebarQuota
          quota={quota}
          loading={quotaLoading}
          activeModelId={activeModelId}
          profiles={runtime?.profiles}
          activeProfileId={runtime?.activeProfileId}
          showProfileSwitcher={runtime?.authMethod === 'oauth-personal'}
          switchingProfile={switchingProfile}
          onSwitchProfile={onSwitchProfile}
          onRefresh={onRefreshQuota}
          onOpenSettings={handleQuotaOpenSettings}
          syncNonce={syncNonce}
        />
      )}

      {showResources && (
        <SidebarResources resources={systemResources} connected={wsConnected} />
      )}

      <div className="sidebar-footer">
        {pageButton('archive', 'Archive', <Archive size={16} strokeWidth={1.75} />, archivedCount)}
        {pageButton('stats', 'Stats', <BarChart3 size={16} strokeWidth={1.75} />)}
        {pageButton('skills', 'Skills and MCP', <Sparkles size={16} strokeWidth={1.75} />)}
        <span className="sidebar-foot-sep" aria-hidden="true" />
        <button
          type="button"
          className="icon-btn sidebar-foot-btn"
          title="Settings"
          aria-label="Open settings"
          onClick={() => {
            onOpenSettings();
            onClose();
          }}
        >
          <Settings size={16} strokeWidth={1.75} />
        </button>

        {showThemeButton && (
          <div className="theme-menu-anchor">
            <button
              type="button"
              className={`icon-btn sidebar-foot-btn ${themeMenuOpen ? 'active' : ''}`}
              title="Theme"
              aria-label="Switch theme"
              aria-haspopup="menu"
              aria-expanded={themeMenuOpen}
              onClick={() => setThemeMenuOpen((o) => !o)}
            >
              <Palette size={16} strokeWidth={1.75} />
            </button>
            {themeMenuOpen && (
              <>
                <div className="popover-scrim" onClick={() => setThemeMenuOpen(false)} />
                <div className="oc-popover theme-popover" role="menu">
                  <div className="oc-popover-header">Theme</div>
                  {(themesProp ?? THEME_PRESETS).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={t.id === themeId}
                      className={`oc-popover-item ${t.id === themeId ? 'selected' : ''}`}
                      onClick={() => {
                        onSelectTheme(t.id);
                        setThemeMenuOpen(false);
                      }}
                    >
                      <span
                        className="theme-swatch"
                        style={{ background: t.bgCanvas, borderColor: t.primary }}
                      >
                        <span style={{ background: t.primary }} />
                      </span>
                      <span className="theme-item-name">{t.name}</span>
                      <span className="theme-item-variant">{t.variant}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {onLogout && (
          <button
            type="button"
            className="icon-btn sidebar-foot-btn"
            title="Lock / Sign out"
            aria-label="Lock and sign out"
            onClick={() => {
              onClose();
              onLogout();
            }}
          >
            <LogOut size={16} strokeWidth={1.75} />
          </button>
        )}

        <button
          type="button"
          className="driver-pill"
          onClick={onOpenSettings}
          title={statusTitle}
          aria-label={statusTitle}
        >
          <span
            className={`conn-dot ${
              !wsConnected ? 'offline' : runtime && !runtime.agyInstalled ? 'warn' : 'online'
            }`}
          />
          <span>agy</span>
        </button>
      </div>

    </aside>
      {menu && menuSession && createPortal(
        <>
          <div className="popover-scrim row-menu-scrim" onClick={() => setMenu(null)} />
          <div
            className="row-menu"
            role="menu"
            style={{ '--mx': `${menu.x}px`, '--my': `${menu.y}px` } as React.CSSProperties}
          >
            <div className="row-menu-title">{menuSession.title}</div>
            <button
              type="button"
              role="menuitem"
              className="row-menu-item"
              onClick={() => startRename(menuSession)}
            >
              <Pencil size={16} />
              Rename
            </button>
            <button
              type="button"
              role="menuitem"
              className="row-menu-item"
              onClick={() => {
                onPinSession(menuSession.id, !menuSession.pinned);
                setMenu(null);
              }}
            >
              {menuSession.pinned ? <PinOff size={16} /> : <Pin size={16} />}
              {menuSession.pinned ? 'Unpin' : 'Pin'}
            </button>
            <button
              type="button"
              role="menuitem"
              className="row-menu-item"
              onClick={() => {
                onForkSession(menuSession.id);
                setMenu(null);
                onClose();
              }}
            >
              <GitFork size={16} />
              Fork
            </button>
            <button
              type="button"
              role="menuitem"
              className="row-menu-item"
              onClick={() => {
                onArchiveSession(menuSession.id);
                setMenu(null);
              }}
            >
              <Archive size={16} />
              Archive
            </button>
            <button
              type="button"
              role="menuitem"
              className="row-menu-item danger"
              onClick={() => {
                onDeleteSession(menuSession.id);
                setMenu(null);
              }}
            >
              <Trash2 size={16} />
              Delete
            </button>
          </div>
        </>,
        document.body,
      )}
    </>
  );
});

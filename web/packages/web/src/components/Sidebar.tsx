import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  Archive,
  BarChart3,
  ChevronRight,
  GitFork,
  Moon,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Sparkles,
  Sun,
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
import {
  capSessions,
  groupSessions,
  isWorking,
  ORPHAN_GROUP_ID,
  type ProjectGroup,
} from '../lib/sidebar-groups';
import { getOppositeThemeId } from '../lib/theme';
import { Logo } from './Logo';
import { AccountCard } from './sidebar/AccountCard';
import { Menu, MenuItem, moveFocus, type MenuAnchor } from './sidebar/Menu';
import { SessionBall, SessionRow } from './sidebar/SessionRow';

export type ActivePage = 'chat' | 'archive' | 'stats' | 'skills';

const ROWS_PER_PROJECT = 5;
const ROWS_WORKING = 5;
const RAIL_SESSIONS = 7;

const MIN_WIDTH = 228;
const MAX_WIDTH = 400;
const DEFAULT_WIDTH = 272;
const WIDTH_KEY = 'graviton-sidebar-width';
const CLOSED_PROJECTS_KEY = 'graviton-sidebar-closed-projects';

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? '⌘' : 'Ctrl ';

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage may be full or blocked; the choice just will not persist.
  }
}

const clampWidth = (n: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, n)));

function useSidebarWidth() {
  const [width, setWidth] = useState(() => {
    const saved = readJson<unknown>(WIDTH_KEY, DEFAULT_WIDTH);
    return typeof saved === 'number' && Number.isFinite(saved) ? clampWidth(saved) : DEFAULT_WIDTH;
  });
  const save = useCallback((next: number) => {
    const clean = clampWidth(next);
    setWidth(clean);
    writeJson(WIDTH_KEY, clean);
  }, []);
  return [width, save] as const;
}

/** Sessions that finished while the user was looking at something else. */
function useFreshSessions(sessions: SessionSummary[], openId: string | null): Set<string> {
  const lastStatus = useRef(new Map<string, SessionSummary['status']>());
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const previous = lastStatus.current;
    const finished = sessions.filter((s) => {
      const before = previous.get(s.id);
      return (
        s.id !== openId &&
        s.status === 'idle' &&
        (before === 'running' || before === 'waiting_permission')
      );
    });
    lastStatus.current = new Map(sessions.map((s) => [s.id, s.status]));
    setFresh((current) => {
      const next = new Set([...current, ...finished.map((s) => s.id)]);
      if (openId) next.delete(openId);
      for (const s of sessions) if (s.status !== 'idle') next.delete(s.id);
      const same = next.size === current.size && [...next].every((id) => current.has(id));
      return same ? current : next;
    });
  }, [sessions, openId]);

  return fresh;
}

export interface SidebarProps {
  open: boolean;
  onClose: () => void;
  /** Desktop only: show the narrow icon rail instead of the full list. */
  collapsed?: boolean;
  onToggleCollapsed: () => void;
  activePage: ActivePage;
  /** True while the home screen (an empty session) is showing. */
  homeActive?: boolean;
  onSelectPage: (page: ActivePage) => void;
  workspaces: WorkspaceProject[];
  activeWorkspaceId: string;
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
  onOpenShortcuts: () => void;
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
}

export const Sidebar = memo(function Sidebar({
  open,
  onClose,
  collapsed = false,
  onToggleCollapsed,
  activePage,
  homeActive = false,
  onSelectPage,
  workspaces,
  activeWorkspaceId,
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
  onOpenShortcuts,
  onOpenCommandPalette,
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
}: SidebarProps) {
  const asideRef = useRef<HTMLElement>(null);
  const [width, saveWidth] = useSidebarWidth();
  const [closedProjects, setClosedProjects] = useState<string[]>(() => {
    const saved = readJson<unknown>(CLOSED_PROJECTS_KEY, []);
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
  });
  const [expandedLists, setExpandedLists] = useState<string[]>([]);
  const [menu, setMenu] = useState<{ id: string; anchor: MenuAnchor } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tip, setTip] = useState<{ text: string; top: number } | null>(null);

  // The unused session behind the home screen is "New session" in the nav, not a list entry.
  // Its summary says so before the session itself has loaded.
  const active = sessions.find((s) => s.id === activeSessionId);
  const activeUnused = Boolean(
    active && active.numTurns === 0 && active.status === 'idle' && active.title === 'New session',
  );
  const hiddenId = homeActive || activeUnused ? activeSessionId : null;
  const openId = activePage === 'chat' && !hiddenId ? activeSessionId : null;
  const fresh = useFreshSessions(sessions, openId);
  const { needsYou, working, projects } = useMemo(
    () => groupSessions(sessions, workspaces, hiddenId),
    [sessions, workspaces, hiddenId],
  );
  const projectNames = useMemo(
    () => new Map(workspaces.length > 1 ? workspaces.map((w) => [w.id, w.name]) : []),
    [workspaces],
  );

  const themes = themesProp ?? THEME_PRESETS;
  const theme = themes.find((t) => t.id === themeId) ?? themes[0];
  const isDark = theme.variant === 'dark';
  const toggleTheme = () => onSelectTheme(getOppositeThemeId(theme));

  useEffect(() => {
    if (!collapsed) setTip(null);
    setMenu(null);
    setEditingId(null);
  }, [collapsed]);

  const openSession = useCallback(
    (id: string) => {
      onSelectSession(id);
      onClose();
    },
    [onSelectSession, onClose],
  );
  const openMenu = useCallback((id: string, anchor: MenuAnchor) => setMenu({ id, anchor }), []);
  const startRename = useCallback((id: string) => {
    setMenu(null);
    setEditingId(id);
  }, []);
  const finishRename = useCallback(
    (id: string, title: string | null) => {
      setEditingId(null);
      if (title) onRenameSession(id, title);
    },
    [onRenameSession],
  );

  const toggle = (list: string[], id: string) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  const toggleProject = (id: string) => {
    const next = toggle(closedProjects, id);
    setClosedProjects(next);
    writeJson(CLOSED_PROJECTS_KEY, next);
  };

  const go = (action: () => void) => () => {
    action();
    onClose();
  };
  const newSession = go(() => onNewSession(activeWorkspaceId));

  const renderRow = (s: SessionSummary, mixed: boolean) => (
    <SessionRow
      key={s.id}
      session={s}
      active={s.id === openId}
      fresh={fresh.has(s.id)}
      menuOpen={menu?.id === s.id}
      editing={editingId === s.id}
      projectName={mixed ? projectNames.get(s.workspaceId) : undefined}
      showTime={showTimestamps && s.status !== 'waiting_permission'}
      onOpen={openSession}
      onOpenMenu={openMenu}
      onStartRename={startRename}
      onFinishRename={finishRename}
    />
  );

  const renderList = (id: string, all: SessionSummary[], limit: number, mixed: boolean) => {
    const expanded = expandedLists.includes(id);
    const shown = expanded ? all : capSessions(all, limit, openId);
    const canCollapse = expanded && capSessions(all, limit, openId).length < all.length;
    return (
      <>
        {shown.map((s) => renderRow(s, mixed))}
        {(shown.length < all.length || canCollapse) && (
          <button
            type="button"
            className="side-more"
            aria-expanded={expanded}
            onClick={() => setExpandedLists((lists) => toggle(lists, id))}
          >
            {expanded ? 'Show fewer' : `Show ${all.length - shown.length} more`}
          </button>
        )}
      </>
    );
  };

  const renderProject = (p: ProjectGroup) => {
    const isClosed = closedProjects.includes(p.id);
    const isOrphans = p.id === ORPHAN_GROUP_ID;
    return (
      <section key={p.id} className="side-group" aria-label={p.name}>
        <div className="side-head">
          <button
            type="button"
            className="side-head-toggle"
            aria-expanded={!isClosed}
            title={p.path}
            onClick={() => toggleProject(p.id)}
          >
            <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
            <span dir="auto">{p.name}</span>
            {isClosed && p.sessions.length > 0 && (
              <span className="side-count">{p.sessions.length}</span>
            )}
          </button>
          {!isOrphans && (
            <button
              type="button"
              className="side-head-add"
              title={`New session in ${p.name}`}
              aria-label={`New session in ${p.name}`}
              onClick={go(() => onNewSession(p.id))}
            >
              <Plus size={15} />
            </button>
          )}
        </div>
        {!isClosed && p.sessions.length > 0 && renderList(p.id, p.sessions, ROWS_PER_PROJECT, false)}
        {!isClosed && p.total === 0 && <p className="side-empty">No sessions yet</p>}
      </section>
    );
  };

  const pages: Array<{ id: ActivePage; label: string; name: string; icon: typeof Archive }> = [
    { id: 'skills', label: 'Skills', name: 'Skills and MCP', icon: Sparkles },
    { id: 'stats', label: 'Stats', name: 'Stats', icon: BarChart3 },
    {
      id: 'archive',
      label: 'Archive',
      name: archivedCount > 0 ? `Archive (${archivedCount})` : 'Archive',
      icon: Archive,
    },
  ];

  const account = (
    <AccountCard
      compact={collapsed}
      runtime={runtime}
      wsConnected={wsConnected}
      quota={quota}
      quotaLoading={quotaLoading}
      activeModelId={activeModelId}
      switchingProfile={switchingProfile}
      onSwitchProfile={onSwitchProfile}
      onRefreshQuota={onRefreshQuota}
      resources={systemResources}
      showQuota={showQuota}
      showResources={showResources}
      isDark={isDark}
      onToggleTheme={toggleTheme}
      onOpenSettings={go(onOpenSettings)}
      onOpenShortcuts={go(onOpenShortcuts)}
      onLogout={onLogout ? go(onLogout) : undefined}
    />
  );

  const railButton = (
    key: string,
    label: string,
    icon: ReactNode,
    onClick: () => void,
    current = false,
  ) => {
    const showTip = (el: HTMLElement) => {
      const box = el.getBoundingClientRect();
      const top = asideRef.current?.getBoundingClientRect().top ?? 0;
      setTip({ text: label, top: box.top - top + box.height / 2 });
    };
    return (
      <button
        key={key}
        type="button"
        className={`rail-btn ${current ? 'is-active' : ''}`}
        aria-label={label}
        aria-current={current ? 'page' : undefined}
        onClick={() => {
          setTip(null);
          onClick();
        }}
        onMouseEnter={(e) => showTip(e.currentTarget)}
        onMouseLeave={() => setTip(null)}
        onFocus={(e) => showTip(e.currentTarget)}
        onBlur={() => setTip(null)}
      >
        {icon}
      </button>
    );
  };

  if (collapsed) {
    const live = [...needsYou, ...working];
    return (
      <aside ref={asideRef} className="sidebar is-rail" aria-label="Sidebar, collapsed">
        {railButton('expand', `Expand sidebar (${MOD}B)`, <PanelLeft size={18} strokeWidth={1.6} />, onToggleCollapsed)}
        {railButton('new', 'New session', <Plus size={18} strokeWidth={1.8} />, newSession, homeActive)}
        {railButton('search', `Search (${MOD}K)`, <Search size={18} strokeWidth={1.6} />, onOpenCommandPalette)}
        {pages.map(({ id, name, icon: Icon }) =>
          railButton(id, name, <Icon size={18} strokeWidth={1.6} />, () => onSelectPage(id), activePage === id),
        )}
        <div className="rail-sessions" role="group" aria-label="Sessions that need you or are working">
          {live.slice(0, RAIL_SESSIONS).map((s) =>
            railButton(
              s.id,
              `${s.title}, ${isWorking(s) ? 'working' : 'needs you'}`,
              <SessionBall status={s.status} />,
              () => openSession(s.id),
              s.id === openId,
            ),
          )}
          {live.length > RAIL_SESSIONS &&
            railButton(
              'more',
              `${live.length - RAIL_SESSIONS} more, expand to see them`,
              <span className="rail-more">+{live.length - RAIL_SESSIONS}</span>,
              onToggleCollapsed,
            )}
        </div>
        {account}
        {tip && (
          <span className="rail-tip" style={{ top: tip.top }} aria-hidden="true">
            {tip.text}
          </span>
        )}
      </aside>
    );
  }

  const menuSession = menu ? sessions.find((s) => s.id === menu.id) : undefined;
  const choose = (action: () => void) => () => {
    setMenu(null);
    action();
  };

  return (
    <>
      <aside
        ref={asideRef}
        className={`sidebar ${open ? 'open' : ''}`}
        style={{ '--sidebar-w': `${width}px` } as CSSProperties}
        aria-label="Sessions and projects"
      >
        <div className="sidebar-brand">
          <div className="brand-mark">
            <Logo size={22} className="brand-logo" />
            <span className="brand-name">Graviton</span>
          </div>
          {showThemeButton && (
            <button
              type="button"
              className="icon-btn"
              title={isDark ? 'Switch to light' : 'Switch to dark'}
              aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
              onClick={toggleTheme}
            >
              {isDark ? <Sun size={16} strokeWidth={1.6} /> : <Moon size={16} strokeWidth={1.6} />}
            </button>
          )}
          <button
            type="button"
            className="icon-btn hide-sm"
            title={`Collapse sidebar (${MOD}B)`}
            aria-label="Collapse sidebar"
            onClick={onToggleCollapsed}
          >
            <PanelLeft size={16} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            className="icon-btn mobile-only"
            aria-label="Close sidebar"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <nav className="side-nav" aria-label="Main">
          <button
            type="button"
            className={`side-nav-btn ${homeActive ? 'is-active' : ''}`}
            aria-current={homeActive ? 'page' : undefined}
            onClick={newSession}
          >
            <Plus size={17} strokeWidth={1.8} />
            New session
          </button>
          <button type="button" className="side-nav-btn" onClick={go(onOpenCommandPalette)}>
            <Search size={17} strokeWidth={1.6} />
            Search
            <kbd>{MOD}K</kbd>
          </button>
          <div className="side-pages">
            {pages.map(({ id, label, name, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className={activePage === id ? 'is-active' : ''}
                aria-current={activePage === id ? 'page' : undefined}
                aria-label={name}
                title={name}
                onClick={go(() => onSelectPage(id))}
              >
                <Icon size={15} strokeWidth={1.6} />
                {label}
              </button>
            ))}
          </div>
        </nav>

        <div
          className="side-scroll"
          onKeyDown={(e) => {
            if ((e.target as HTMLElement).tagName !== 'INPUT') {
              moveFocus(e, '.srow-main, .side-head-toggle, .side-more, .side-add');
            }
          }}
          onScroll={() => menu && setMenu(null)}
        >
          {needsYou.length > 0 && (
            <section className="side-group" aria-label="Needs you">
              <h2 className="side-title is-attention">
                Needs you <span className="side-count">{needsYou.length}</span>
              </h2>
              {needsYou.map((s) => renderRow(s, true))}
            </section>
          )}
          {working.length > 0 && (
            <section className="side-group" aria-label="Working">
              <h2 className="side-title">
                Working <span className="side-count">{working.length}</span>
              </h2>
              {renderList('working', working, ROWS_WORKING, true)}
            </section>
          )}
          {projects.map(renderProject)}
          <button type="button" className="side-add" onClick={go(onAddProject)}>
            <Plus size={14} />
            Add project
          </button>
        </div>

        {account}
        <ResizeHandle width={width} asideRef={asideRef} onResize={saveWidth} />
      </aside>

      {menu && menuSession && (
        <Menu anchor={menu.anchor} title={menuSession.title} onClose={() => setMenu(null)}>
          <MenuItem icon={<Pencil size={16} />} onSelect={() => startRename(menuSession.id)}>
            Rename
          </MenuItem>
          <MenuItem
            icon={menuSession.pinned ? <PinOff size={16} /> : <Pin size={16} />}
            onSelect={choose(() => onPinSession(menuSession.id, !menuSession.pinned))}
          >
            {menuSession.pinned ? 'Unpin' : 'Pin'}
          </MenuItem>
          <MenuItem
            icon={<GitFork size={16} />}
            onSelect={choose(go(() => onForkSession(menuSession.id)))}
          >
            Fork
          </MenuItem>
          <MenuItem
            icon={<Archive size={16} />}
            onSelect={choose(() => onArchiveSession(menuSession.id))}
          >
            Archive
          </MenuItem>
          <MenuItem
            danger
            icon={<Trash2 size={16} />}
            onSelect={choose(() => onDeleteSession(menuSession.id))}
          >
            Delete
          </MenuItem>
        </Menu>
      )}
    </>
  );
});

/** Drag, use the arrow keys, or double-click to reset. */
function ResizeHandle({
  width,
  asideRef,
  onResize,
}: {
  width: number;
  asideRef: React.RefObject<HTMLElement | null>;
  onResize: (width: number) => void;
}) {
  const drag = useRef<{ startX: number; startWidth: number; latest: number } | null>(null);
  const finish = () => {
    if (!drag.current) return;
    const { latest, startWidth } = drag.current;
    drag.current = null;
    if (latest !== startWidth) onResize(latest);
  };
  return (
    <div
      className="side-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        // Narrow windows cap the saved width, so start from what is on screen.
        const drawn = asideRef.current?.offsetWidth ?? width;
        drag.current = { startX: e.clientX, startWidth: drawn, latest: drawn };
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        drag.current.latest = clampWidth(drag.current.startWidth + e.clientX - drag.current.startX);
        // Write the width straight to the element so dragging does not re-render the list.
        asideRef.current?.style.setProperty('--sidebar-w', `${drag.current.latest}px`);
      }}
      onPointerUp={finish}
      onLostPointerCapture={finish}
      onDoubleClick={() => onResize(DEFAULT_WIDTH)}
      onKeyDown={(e) => {
        const step = e.key === 'ArrowLeft' ? -16 : e.key === 'ArrowRight' ? 16 : 0;
        if (!step) return;
        e.preventDefault();
        onResize((asideRef.current?.offsetWidth ?? width) + step);
      }}
    />
  );
}

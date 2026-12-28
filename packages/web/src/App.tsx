import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DEFAULT_MODELS,
  estimateSessionContextUsage,
  findModelDescriptor,
  type AccountQuotaSnapshot,
  type AntigravityAuthMethod,
  type AntigravityCliSettings,
  type ChatWidth,
  type ContextUsage,
  type ElicitationAnswerPayload,
  type ExecutionMode,
  type ImageAttachment,
  type McpServerDescriptor,
  type MessageTurn,
  type PendingSecretRequest,
  type QuoteContext,
  type ReasoningEffort,
  type RuntimeStatus,
  type SecretAnswerPayload,
  type ServerEvent,
  type Session,
  type SessionAutoCompactionOverride,
  type SessionStatus,
  type SessionSummary,
  type SkillDescriptor,
  type SshHost,
  type SteeredMessage,
  type SwarmSnapshot,
  type SystemResourcesSnapshot,
  type ThinkingBlock,
  type TokenUsage,
  type ToolCallDetails,
  type ThemePalette,
  type ToolCallItem,
  type UpdatesStatus,
  type WorkspaceProject,
  type WorkspaceStats,
} from '@graviton/shared';
import {
  Maximize2,
  Minimize2,
  X,
} from 'lucide-react';
import { api, HarnessSocket, subscribeUnauthorized } from './lib/api';
import { useAppResume } from './lib/page-lifecycle';
import {
  clearComposerDraft,
  clearInFlightDrafts,
  commitInFlightDraft,
  consumeRecoveredInFlightDraftIfMatches,
  draftKeyForSession,
  getComposerDraft,
  hasInFlightDraft,
  moveInFlightDraft,
  restoreInFlightDraft,
  stashInFlightDraft,
} from './lib/composer-drafts';
import { clearTimelineSessionState } from './lib/timeline-ui-state';
import {
  applyThemePalette,
  createCustomTheme,
  getAllThemes,
  getDefaultThemeId,
  isBuiltinPreset,
  loadThemeStore,
  saveThemeStore,
  type ThemeStoreState,
} from './lib/theme';
import { resolveProjectPath } from './lib/files-api';
import { collectChanges } from './lib/session-changes';
import {
  DEFAULT_UI_PREFS,
  applyUiPreferencesToDom,
  loadUiPreferences,
  saveUiPreferences,
  type UiPreferences,
} from './lib/ui-prefs';
import { Sidebar, type ActivePage } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { ChangesPanel } from './components/ChangesPanel';
import { HomeHero, HomeStarters } from './components/HomeHero';
import {
  PanelStrip,
  SURFACE_IDS,
  SURFACE_LABELS,
  type ContextSurfaceId,
} from './components/PanelStrip';
import { ChatTimeline } from './components/ChatTimeline';
import { Composer, type ExternalDraftPayload } from './components/Composer';
import { ContextInspector } from './components/ContextInspector';
import { RuntimeNotice } from './components/RuntimeNotice';
import { AgentWorkingBar } from './components/AgentWorkingBar';
import { Logo } from './components/Logo';
import { ErrorBoundary } from './components/ErrorBoundary';
import type { SettingsTab } from './components/SettingsModal';
import { lazyWithRetry } from './lib/lazy-retry';
import type { TerminalShellEntry } from './components/TerminalPanel';

const FileExplorer = lazyWithRetry(() =>
  import('./components/FileExplorer').then((m) => ({ default: m.FileExplorer })),
);
const TerminalPanel = lazyWithRetry(() =>
  import('./components/TerminalPanel').then((m) => ({ default: m.TerminalPanel })),
);
const NotesPanel = lazyWithRetry(() =>
  import('./components/NotesPanel').then((m) => ({ default: m.NotesPanel })),
);
const SshHostsPanel = lazyWithRetry(() =>
  import('./components/SshHostsPanel').then((m) => ({ default: m.SshHostsPanel })),
);
const SwarmBoardPanel = lazyWithRetry(() =>
  import('./components/SwarmBoardPanel').then((m) => ({ default: m.SwarmBoardPanel })),
);
const ShortcutsModal = lazyWithRetry(() =>
  import('./components/ShortcutsModal').then((m) => ({ default: m.ShortcutsModal })),
);
const SettingsModal = lazyWithRetry(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const FolderPickerModal = lazyWithRetry(() =>
  import('./components/FolderPickerModal').then((m) => ({ default: m.FolderPickerModal })),
);
const CommandPalette = lazyWithRetry(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
const StatsView = lazyWithRetry(() =>
  import('./components/StatsView').then((m) => ({ default: m.StatsView })),
);
const ArchiveView = lazyWithRetry(() =>
  import('./components/ArchiveView').then((m) => ({ default: m.ArchiveView })),
);
const SkillsMcpView = lazyWithRetry(() =>
  import('./components/SkillsMcpView').then((m) => ({ default: m.SkillsMcpView })),
);

interface ToastItem {
  id: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

interface PendingOptimisticSend {
  optUserId: string;
  optAssistantId: string;
  prompt: string;
}

interface BufferedThinkingChunk {
  blockId?: string;
  startedAt?: number;
  delta: string;
}

interface BufferedTurnDelta {
  sessionId: string;
  turnId: string;
  textDelta: string;
  thinkingDeltas: BufferedThinkingChunk[];
}

const OPT_TURN_PREFIX = '__optimistic__';
const OPT_STEER_PREFIX = '__opt_steer__';

function upsertSteeredMessage(
  list: SteeredMessage[] | undefined,
  incoming: SteeredMessage,
): SteeredMessage[] {
  const prev = list ?? [];
  const byId = prev.findIndex((m) => m.id === incoming.id);
  if (byId >= 0) {
    const copy = [...prev];
    copy[byId] = incoming;
    return copy;
  }
  const optIdx = prev.findIndex(
    (m) => m.id.startsWith(OPT_STEER_PREFIX) && m.content === incoming.content,
  );
  if (optIdx >= 0) {
    const copy = [...prev];
    copy[optIdx] = incoming;
    return copy;
  }
  return [...prev, incoming];
}

function mergeSteeredMessages(
  prevList: SteeredMessage[] | undefined,
  nextList: SteeredMessage[] | undefined,
): SteeredMessage[] | undefined {
  if (!prevList?.length && !nextList?.length) return nextList;
  const serverList = nextList ?? [];
  const serverIds = new Set(serverList.map((m) => m.id));
  const serverContents = new Map<string, number>();
  for (const m of serverList) {
    serverContents.set(m.content, (serverContents.get(m.content) ?? 0) + 1);
  }
  const survivingOpts: SteeredMessage[] = [];
  for (const m of prevList ?? []) {
    if (!m.id.startsWith(OPT_STEER_PREFIX) || serverIds.has(m.id)) continue;
    const rem = serverContents.get(m.content) ?? 0;
    if (rem > 0) {
      serverContents.set(m.content, rem - 1);
      continue;
    }
    survivingOpts.push(m);
  }
  const merged = survivingOpts.length > 0 ? [...serverList, ...survivingOpts] : serverList;
  if (
    prevList &&
    prevList.length === merged.length &&
    prevList.every((p, idx) => {
      const n = merged[idx];
      return (
        n !== undefined &&
        p.id === n.id &&
        p.status === n.status &&
        p.deliveredAt === n.deliveredAt &&
        p.content === n.content
      );
    })
  ) {
    return prevList;
  }
  return merged.length > 0 ? merged : undefined;
}
const MOBILE_QUERY = '(max-width: 860px)';

function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(MOBILE_QUERY).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(MOBILE_QUERY);
    const onChange = () => setIsMobile(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isMobile;
}

const PANEL_OPEN_KEY = 'graviton-panel-open';
const PANEL_SURFACE_KEY = 'graviton-panel-surface';
const SIDEBAR_COLLAPSED_KEY = 'graviton-sidebar-collapsed';
const PANEL_MIN_WIDTH = 300;
const PANEL_MAX_WIDTH = 840;
const PANEL_DEFAULT_WIDTH = 440;

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable (private mode); the choice just will not persist */
  }
}

function readLastSurface(): ContextSurfaceId {
  const saved = readStored(PANEL_SURFACE_KEY);
  return SURFACE_IDS.includes(saved as ContextSurfaceId) ? (saved as ContextSurfaceId) : 'changes';
}

function parseFileTarget(raw: string, explicitLine?: number): { path: string; line?: number } {
  let clean = raw.trim();
  if (/^file:\/\//i.test(clean)) {
    try {
      const u = new URL(clean);
      const hash = u.hash || '';
      let p = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
      clean = p + hash;
    } catch {
      clean = clean.replace(/^file:\/\//i, '');
    }
  }
  let line = explicitLine;
  const hashMatch = clean.match(/^(.*?)#L(\d+)(?:-L?\d+)?$/i);
  if (hashMatch) {
    clean = hashMatch[1];
    if (line === undefined) line = Number.parseInt(hashMatch[2], 10);
  }
  const colonMatch = clean.match(/^(.*?):(\d+)(?:-\d+)?$/);
  if (colonMatch) {
    clean = colonMatch[1];
    if (line === undefined) line = Number.parseInt(colonMatch[2], 10);
  }
  clean = clean.replace(/^\.\//, '');
  return { path: clean, line };
}

function deriveOptimisticTitle(prompt: string): string {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  if (!clean) return 'New session';
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean;
}

function sameUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.thinkingTokens === b.thinkingTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.totalTokens === b.totalTokens
  );
}

function sameContextUsage(a: ContextUsage | undefined, b: ContextUsage | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.used === b.used && a.size === b.size && Boolean(a.estimated) === Boolean(b.estimated);
}

function sessionToSummary(s: Session): SessionSummary {
  return {
    id: s.id,
    workspaceId: s.workspaceId,
    cwd: s.cwd,
    title: s.title,
    pinned: s.pinned,
    archived: s.archived,
    model: s.model,
    effort: s.effort,
    mode: s.mode,
    status: s.status,
    numTurns: s.numTurns,
    pendingPermissionCount: s.pendingPermissions.filter((p) => !p.resolved).length,
    totalTokens: s.cumulativeUsage.totalTokens,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function applySummaryPatch(summary: SessionSummary, patch: Partial<Session>): SessionSummary {
  return {
    ...summary,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.numTurns !== undefined ? { numTurns: patch.numTurns } : {}),
    ...(patch.pendingPermissions !== undefined
      ? { pendingPermissionCount: patch.pendingPermissions.filter((p) => !p.resolved).length }
      : {}),
    ...(patch.cumulativeUsage !== undefined
      ? { totalTokens: patch.cumulativeUsage.totalTokens }
      : {}),
    ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {}),
  };
}

function mergeSingleToolCall(
  sessionId: string,
  turnId: string,
  existing: ToolCallItem,
  incoming: ToolCallItem,
  loadedKeys: Set<string>,
): ToolCallItem {
  const isLoaded = loadedKeys.has(`${sessionId}\0${turnId}\0${incoming.id}`);
  const keepOutput = incoming.output === undefined && existing.output !== undefined;
  const keepDiff = incoming.diff === undefined && existing.diff !== undefined;
  const keepError = incoming.error === undefined && existing.error !== undefined;
  const keepParams =
    existing.parameters !== undefined && (incoming.parameters === undefined || isLoaded);

  const output = keepOutput ? existing.output : incoming.output;
  const diff = keepDiff ? existing.diff : incoming.diff;
  const parameters = keepParams ? existing.parameters : incoming.parameters;
  const error = keepError ? existing.error : incoming.error;

  if (
    existing.status === incoming.status &&
    existing.title === incoming.title &&
    existing.finishedAt === incoming.finishedAt &&
    existing.durationSeconds === incoming.durationSeconds &&
    existing.hasOutput === incoming.hasOutput &&
    existing.hasDiff === incoming.hasDiff &&
    existing.hasParameters === incoming.hasParameters &&
    existing.diffStats?.add === incoming.diffStats?.add &&
    existing.diffStats?.del === incoming.diffStats?.del &&
    existing.output === output &&
    existing.diff === diff &&
    existing.error === error &&
    existing.parameters === parameters
  ) {
    return existing;
  }

  return {
    ...existing,
    ...incoming,
    output,
    diff,
    parameters,
    error,
  };
}

function mergeToolCallsPreservingDetails(
  sessionId: string,
  turnId: string,
  prevTcs: ToolCallItem[],
  nextTcs: ToolCallItem[],
  loadedKeys: Set<string>,
): ToolCallItem[] {
  if (nextTcs.length === 0 && prevTcs.length === 0) return prevTcs;
  const prevById = new Map(prevTcs.map((tc) => [tc.id, tc]));
  let anyChanged = prevTcs.length !== nextTcs.length;

  const merged = nextTcs.map((ntc, idx) => {
    const ptc = prevById.get(ntc.id);
    if (!ptc) {
      anyChanged = true;
      return ntc;
    }
    const mergedTc = mergeSingleToolCall(sessionId, turnId, ptc, ntc, loadedKeys);
    if (prevTcs[idx] !== mergedTc) anyChanged = true;
    return mergedTc;
  });

  return anyChanged ? merged : prevTcs;
}

const EMPTY_ATTACHMENTS: string[] = [];
const EMPTY_IMAGES: ImageAttachment[] = [];
const EMPTY_QUOTES: QuoteContext[] = [];
const MAX_CACHED_BROWSER_SESSIONS = 6;
const MAX_TERMINAL_LINES = 400;
const MAX_TERMINAL_CHARS = 256_000;

function trimTerminalLines(
  lines: Array<{ id: string; stream: 'stdout' | 'stderr' | 'system'; data: string }>,
): Array<{ id: string; stream: 'stdout' | 'stderr' | 'system'; data: string }> {
  const trimmedByCount =
    lines.length > MAX_TERMINAL_LINES ? lines.slice(lines.length - MAX_TERMINAL_LINES) : lines;
  let totalChars = 0;
  let startIdx = trimmedByCount.length;
  while (startIdx > 0) {
    const len = trimmedByCount[startIdx - 1]!.data.length;
    if (totalChars + len > MAX_TERMINAL_CHARS && startIdx < trimmedByCount.length) {
      break;
    }
    totalChars += len;
    startIdx -= 1;
  }
  const result = startIdx > 0 ? trimmedByCount.slice(startIdx) : trimmedByCount;
  if (result.length === 1 && result[0]!.data.length > MAX_TERMINAL_CHARS) {
    return [{ ...result[0]!, data: result[0]!.data.slice(-MAX_TERMINAL_CHARS) }];
  }
  return result;
}

const ACTIVE_SESSION_STORAGE_KEY = 'graviton-active-session-id';

function safeSessionStorageGet(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSessionStorageSet(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // Ignore quota / privacy mode storage errors
  }
}

function safeSessionStorageRemove(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

function safeLocalStorageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore quota / privacy mode storage errors
  }
}

export function App() {
  const [themeId, setThemeId] = useState<string>(() => {
    return safeLocalStorageGet('graviton-theme-id') || getDefaultThemeId();
  });
  const [themeStore, setThemeStore] = useState<ThemeStoreState>(loadThemeStore);
  const allThemes = useMemo(() => getAllThemes(themeStore), [themeStore]);
  const [chatWidth, setChatWidth] = useState<ChatWidth>(() => {
    const saved = safeLocalStorageGet('graviton-chat-width');
    return saved === 'wider' || saved === 'full' ? saved : 'standard';
  });
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(() => {
    const saved = Number(safeLocalStorageGet('graviton-right-width'));
    return Number.isFinite(saved) && saved >= PANEL_MIN_WIDTH && saved <= PANEL_MAX_WIDTH
      ? saved
      : PANEL_DEFAULT_WIDTH;
  });
  const [uiPrefs, setUiPrefs] = useState<UiPreferences>(loadUiPreferences);
  const [renameTriggerNonce, setRenameTriggerNonce] = useState(0);

  const [authState, setAuthState] = useState<{
    checked: boolean;
    required: boolean;
    authed: boolean;
    loadError: string;
  }>({
    checked: false,
    required: false,
    authed: false,
    loadError: '',
  });
  const [passwordInput, setPasswordInput] = useState('');
  const [authError, setAuthError] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [wsConnected, setWsConnected] = useState(false);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [quota, setQuota] = useState<AccountQuotaSnapshot | null>(null);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [systemResources, setSystemResources] = useState<SystemResourcesSnapshot | null>(null);
  const [switchingProfile, setSwitchingProfile] = useState(false);
  const [hasGeminiApiKey, setHasGeminiApiKey] = useState(false);
  const [authMethod, setAuthMethod] = useState<AntigravityAuthMethod>('oauth-personal');
  const [gcp, setGcp] = useState<{ project: string; location: string }>({ project: '', location: '' });
  const [cliSettings, setCliSettings] = useState<AntigravityCliSettings>({});
  const [workspaces, setWorkspaces] = useState<WorkspaceProject[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>('');
  const [sessionSummaries, setSessionSummaries] = useState<SessionSummary[]>([]);
  const [sessionsById, setSessionsById] = useState<Record<string, Session>>({});
  const [openTabIds, setOpenTabIds] = useState<string[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);
  const [sessionLoadError, setSessionLoadError] = useState<{
    sessionId: string;
    message: string;
  } | null>(null);

  // OpenChamber parity pages & surfaces
  const [activePage, setActivePage] = useState<ActivePage>('chat');
  const isMobile = useIsMobile();
  // The side panel starts closed; the open/closed choice and last surface are remembered (desktop).
  const [lastSurface, setLastSurface] = useState<ContextSurfaceId>(readLastSurface);
  const [rightSurface, setRightSurface] = useState<ContextSurfaceId | null>(() =>
    typeof window !== 'undefined' &&
    !window.matchMedia(MOBILE_QUERY).matches &&
    readStored(PANEL_OPEN_KEY) === '1'
      ? readLastSurface()
      : null,
  );
  const [rightExpanded, setRightExpanded] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => readStored(SIDEBAR_COLLAPSED_KEY) === '1',
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | undefined>(undefined);
  const [updatesStatus, setUpdatesStatus] = useState<UpdatesStatus | null>(null);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const [stats, setStats] = useState<WorkspaceStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [skills, setSkills] = useState<SkillDescriptor[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerDescriptor[]>([]);
  const [sshHosts, setSshHosts] = useState<SshHost[]>([]);
  const [sshHostsLoading, setSshHostsLoading] = useState(false);

  // Interactive Swarm Board (side panel surface)
  const [swarmBySession, setSwarmBySession] = useState<Record<string, SwarmSnapshot>>({});
  const [swarmLoading, setSwarmLoading] = useState(false);
  const [selectedSwarmWorkerId, setSelectedSwarmWorkerId] = useState<string | null>(null);

  const [externalDraft, setExternalDraft] = useState<ExternalDraftPayload | null>(null);
  const externalDraftNonceRef = useRef(1);
  const [attachmentsByKey, setAttachmentsByKey] = useState<Record<string, string[]>>({});
  const [imagesByKey, setImagesByKey] = useState<Record<string, ImageAttachment[]>>({});
  const [quotesByKey, setQuotesByKey] = useState<Record<string, QuoteContext[]>>({});
  const [pendingDeleteSession, setPendingDeleteSession] = useState<{
    id: string;
    title: string;
    archived?: boolean;
  } | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);
  const [pendingSecrets, setPendingSecrets] = useState<PendingSecretRequest[]>([]);

  const activeDraftKey = draftKeyForSession(activeSessionId);
  const activeDraftKeyRef = useRef(activeDraftKey);
  activeDraftKeyRef.current = activeDraftKey;
  const attachments = attachmentsByKey[activeDraftKey] ?? EMPTY_ATTACHMENTS;
  const images = imagesByKey[activeDraftKey] ?? EMPTY_IMAGES;
  const quotes = quotesByKey[activeDraftKey] ?? EMPTY_QUOTES;

  const [targetFile, setTargetFile] = useState<{ path: string; line?: number; external?: boolean; nonce: number } | null>(null);

  // Multi-shell terminal state
  const [shells, setShells] = useState<TerminalShellEntry[]>([
    { id: 'shell-1', name: 'Shell 1', lines: [], running: false },
  ]);
  const [activeShellId, setActiveShellId] = useState<string>('shell-1');
  const nextShellNumRef = useRef(2);
  const socketRef = useRef<HarnessSocket | null>(null);

  // Per-workspace Notes scratchpad
  const [noteContent, setNoteContent] = useState('');
  const [noteUpdatedAt, setNoteUpdatedAt] = useState<number | null>(null);
  const [noteSaving, setNoteSaving] = useState(false);
  const noteSaveTimerRef = useRef<number | null>(null);
  const [resumeSyncNonce, setResumeSyncNonce] = useState(0);

  // Non-blocking toast notifications
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const pushToast = useCallback(
    (text: string, kind: ToastItem['kind'] = 'info') => {
      const id = `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-3), { id, kind, text }]);
      const durationMs = kind === 'error' ? 8000 : kind === 'warning' ? 6000 : 3600;
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, durationMs);
    },
    [],
  );

  // Apply OpenChamber theme palette & chat width
  useEffect(() => {
    applyThemePalette(themeId, themeStore);
    safeLocalStorageSet('graviton-theme-id', themeId);
  }, [themeId, themeStore]);

  useEffect(() => {
    saveThemeStore(themeStore);
  }, [themeStore]);

  const handleUpdateTheme = useCallback((updated: ThemePalette) => {
    setThemeStore((prev) => {
      if (isBuiltinPreset(updated.id)) {
        return {
          ...prev,
          presetOverrides: {
            ...prev.presetOverrides,
            [updated.id]: updated,
          },
        };
      }
      const idx = prev.customThemes.findIndex((t) => t.id === updated.id);
      if (idx === -1) {
        return { ...prev, customThemes: [...prev.customThemes, updated] };
      }
      const nextCustom = [...prev.customThemes];
      nextCustom[idx] = updated;
      return { ...prev, customThemes: nextCustom };
    });
  }, []);

  const themeStoreRef = useRef(themeStore);
  themeStoreRef.current = themeStore;

  const handleDuplicateTheme = useCallback((base: ThemePalette, nameOverride?: string) => {
    const existingIds = new Set(getAllThemes(themeStoreRef.current).map((t) => t.id));
    const created = createCustomTheme(base, existingIds, nameOverride);
    setThemeStore((prev) => ({
      ...prev,
      customThemes: [...prev.customThemes, created],
    }));
    setThemeId(created.id);
  }, []);

  const handleResetPreset = useCallback((presetId: string) => {
    setThemeStore((prev) => {
      if (!prev.presetOverrides[presetId]) return prev;
      const nextOverrides = { ...prev.presetOverrides };
      delete nextOverrides[presetId];
      return {
        ...prev,
        presetOverrides: nextOverrides,
      };
    });
  }, []);

  const handleDeleteCustomTheme = useCallback((targetId: string) => {
    setThemeStore((prev) => ({
      ...prev,
      customThemes: prev.customThemes.filter((t) => t.id !== targetId),
    }));
    setThemeId((curr) => (curr === targetId ? getDefaultThemeId() : curr));
  }, []);

  const handleImportTheme = useCallback((imported: ThemePalette) => {
    setThemeStore((prev) => ({
      ...prev,
      customThemes: [...prev.customThemes, imported],
    }));
    setThemeId(imported.id);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-chat-width', chatWidth);
    safeLocalStorageSet('graviton-chat-width', chatWidth);
  }, [chatWidth]);

  useEffect(() => {
    safeLocalStorageSet('graviton-right-width', String(rightPanelWidth));
  }, [rightPanelWidth]);

  useEffect(() => {
    applyUiPreferencesToDom(uiPrefs);
    saveUiPreferences(uiPrefs);
  }, [uiPrefs]);

  const handleChangeUiPrefs = useCallback((patch: Partial<UiPreferences>) => {
    setUiPrefs((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleResetUiPrefs = useCallback(() => {
    setUiPrefs({ ...DEFAULT_UI_PREFS });
    setChatWidth('standard');
  }, []);

  useEffect(() => {
    if (rightSurface) {
      setLastSurface(rightSurface);
      writeStored(PANEL_SURFACE_KEY, rightSurface);
    }
  }, [rightSurface]);

  useEffect(() => {
    // Only remember the desktop choice; on phones the panel is a transient sheet.
    if (!isMobile) writeStored(PANEL_OPEN_KEY, rightSurface ? '1' : '0');
  }, [rightSurface, isMobile]);

  useEffect(() => {
    writeStored(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? '1' : '0');
  }, [sidebarCollapsed]);
  const handleToggleSidebarCollapsed = useCallback(() => setSidebarCollapsed((c) => !c), []);

  // Global shortcuts: ⌘K (palette), ⌘B (sidebar), ⌘\ (right panel), ? (shortcuts)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        Boolean(target?.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        // Phones open the drawer; wider screens switch between the full sidebar and the rail.
        if (isMobile) setSidebarOpen((prev) => !prev);
        else setSidebarCollapsed((prev) => !prev);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        setRightSurface((prev) => (prev ? null : lastSurface));
        return;
      }
      if (!inEditable && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '?') {
        e.preventDefault();
        setShortcutsOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lastSurface, isMobile]);

  // Mobile: the sidebar drawer and the context sheet are mutually exclusive.
  useEffect(() => {
    if (isMobile && rightSurface) setSidebarOpen(false);
  }, [isMobile, rightSurface]);

  const openSidebar = useCallback(() => {
    if (isMobile) {
      setRightSurface(null);
      setRightExpanded(false);
    }
    setSidebarOpen(true);
  }, [isMobile]);

  // Escape closes the mobile drawer / sheet (unless a modal is on top of it).
  const modalOpen = paletteOpen || settingsOpen || folderPickerOpen || shortcutsOpen;
  useEffect(() => {
    if (!isMobile || modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (sidebarOpen) {
        setSidebarOpen(false);
      } else if (rightSurface) {
        setRightSurface(null);
        setRightExpanded(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isMobile, modalOpen, sidebarOpen, rightSurface]);

  // Keep the layout height in sync with the visual viewport (iOS keyboard).
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    const sync = () => {
      if (window.matchMedia(MOBILE_QUERY).matches) {
        root.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
        if (vv.offsetTop > 0) window.scrollTo(0, 0);
      } else {
        root.style.removeProperty('--app-height');
      }
    };
    sync();
    vv.addEventListener('resize', sync);
    window.addEventListener('resize', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      window.removeEventListener('resize', sync);
      root.style.removeProperty('--app-height');
    };
  }, []);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0],
    [workspaces, activeWorkspaceId],
  );
  const activeSession = activeSessionId ? sessionsById[activeSessionId] ?? null : null;
  const activeCwd = activeSession?.cwd ?? activeWorkspace?.path ?? '';
  const activeShell = shells.find((s) => s.id === activeShellId) ?? shells[0];

  // Swarm Board derived state for the active session (rail badge + panel)
  const activeSwarmSnapshot = activeSessionId ? swarmBySession[activeSessionId] ?? null : null;
  const { activeSwarmCount, hasSwarmActivity } = useMemo(() => {
    const turns = activeSession?.turns;
    let runningFallback = 0;
    let anySubagent = false;
    if (turns) {
      for (const t of turns) {
        if (t.subagents.length > 0) {
          anySubagent = true;
          if (!activeSwarmSnapshot) {
            for (const s of t.subagents) {
              if (s.status === 'running') runningFallback += 1;
            }
          }
        }
      }
    }
    return {
      activeSwarmCount: activeSwarmSnapshot ? activeSwarmSnapshot.runningCount : runningFallback,
      hasSwarmActivity: Boolean(
        (activeSwarmSnapshot &&
          (activeSwarmSnapshot.totalWorkers > 0 || activeSwarmSnapshot.messages.length > 0)) ||
          anySubagent,
      ),
    };
  }, [activeSwarmSnapshot, activeSession?.turns]);

  // Live refs for stable callbacks & optimistic/WS reconciliation
  const sessionsRef = useRef(sessionsById);
  sessionsRef.current = sessionsById;
  const sessionSummariesRef = useRef(sessionSummaries);
  sessionSummariesRef.current = sessionSummaries;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const rightSurfaceRef = useRef(rightSurface);
  rightSurfaceRef.current = rightSurface;
  const swarmBySessionRef = useRef(swarmBySession);
  swarmBySessionRef.current = swarmBySession;
  const swarmReqSeqRef = useRef<Record<string, number>>({});
  const swarmFallbackAtRef = useRef<Record<string, number>>({});
  const prevSwarmSessionRef = useRef<string | null>(null);
  const activeWorkspaceRef = useRef<WorkspaceProject | undefined>(activeWorkspace);
  activeWorkspaceRef.current = activeWorkspace;
  const activeCwdRef = useRef(activeCwd);
  activeCwdRef.current = activeCwd;
  const shellsRef = useRef(shells);
  shellsRef.current = shells;
  const activeShellRef = useRef(activeShell);
  activeShellRef.current = activeShell;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const attachmentsByKeyRef = useRef(attachmentsByKey);
  attachmentsByKeyRef.current = attachmentsByKey;
  const imagesByKeyRef = useRef(imagesByKey);
  imagesByKeyRef.current = imagesByKey;
  const quotesByKeyRef = useRef(quotesByKey);
  quotesByKeyRef.current = quotesByKey;
  const noteContentRef = useRef(noteContent);
  noteContentRef.current = noteContent;
  const noteUpdatedAtRef = useRef(noteUpdatedAt);
  noteUpdatedAtRef.current = noteUpdatedAt;
  const noteSavingRef = useRef(noteSaving);
  noteSavingRef.current = noteSaving;
  const authStateRef = useRef(authState);
  authStateRef.current = authState;
  const activePageRef = useRef(activePage);
  activePageRef.current = activePage;
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const openTabIdsRef = useRef(openTabIds);
  openTabIdsRef.current = openTabIds;

  const discardingSessionsRef = useRef<Set<string>>(new Set());
  const pendingOptimisticRef = useRef<Record<string, PendingOptimisticSend[]>>({});
  const optimisticSeqRef = useRef(1);
  const lastServerUpdatedAtRef = useRef<Record<string, number>>({});
  const configReqSeqRef = useRef<Record<string, number>>({});
  const loadedToolDetailsRef = useRef<Set<string>>(new Set());
  const inFlightToolDetailsRef = useRef<Map<string, Promise<ToolCallDetails | null>>>(new Map());
  const activeSessionFetchRef = useRef<{
    sessionId: string;
    controller: AbortController;
    promise: Promise<Session | null>;
  } | null>(null);
  const flushDeltaBufferRef = useRef<() => void>(() => {});
  const deltaBufferRef = useRef<Map<string, BufferedTurnDelta>>(new Map());
  const deltaRafRef = useRef<number | null>(null);
  const deltaFallbackTimerRef = useRef<number | null>(null);
  const terminalBufferRef = useRef<
    Map<string, Array<{ stream: 'stdout' | 'stderr' | 'system'; data: string }>>
  >(new Map());
  const terminalRafRef = useRef<number | null>(null);
  const sessionLruRef = useRef<string[]>([]);
  const rightPanelRef = useRef<HTMLElement | null>(null);
  const workspaceColumnRef = useRef<HTMLDivElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const activeWorkspaceNameRef = useRef('');
  const switchingProfileRef = useRef(switchingProfile);
  switchingProfileRef.current = switchingProfile;
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const activeShellIdRef = useRef(activeShell?.id ?? 'shell-1');
  activeShellIdRef.current = activeShell?.id ?? 'shell-1';

  const pruneLoadedToolDetailsForSession = useCallback((sessionId: string) => {
    const prefix = `${sessionId}:`;
    for (const key of loadedToolDetailsRef.current) {
      if (key.startsWith(prefix)) {
        loadedToolDetailsRef.current.delete(key);
      }
    }
  }, []);

  /** Keeps full hydrated sessions in browser RAM bounded via LRU eviction of inactive closed tabs. */
  const touchAndEvictBrowserSessions = useCallback(
    (keepSessionId?: string | null) => {
      if (keepSessionId) {
        sessionLruRef.current = [
          ...sessionLruRef.current.filter((id) => id !== keepSessionId),
          keepSessionId,
        ];
      }
      const openSet = new Set(openTabIdsRef.current);
      const currentActive = activeSessionIdRef.current;
      const curSessions = sessionsRef.current;
      const allCachedIds = Object.keys(curSessions);
      if (allCachedIds.length <= MAX_CACHED_BROWSER_SESSIONS) return;

      const lruOrder = [
        ...allCachedIds.filter((id) => !sessionLruRef.current.includes(id)),
        ...sessionLruRef.current.filter((id) => id in curSessions),
      ];
      const toEvict: string[] = [];
      let remaining = allCachedIds.length;
      for (const id of lruOrder) {
        if (remaining <= MAX_CACHED_BROWSER_SESSIONS) break;
        if (id === keepSessionId || id === currentActive || openSet.has(id)) continue;
        const s = curSessions[id];
        if (
          s &&
          (s.status === 'running' ||
            s.status === 'compacting' ||
            s.status === 'waiting_permission' ||
            s.pendingPermissions.some((p) => !p.resolved))
        ) {
          continue;
        }
        toEvict.push(id);
        remaining -= 1;
      }
      if (toEvict.length === 0) return;

      const evictSet = new Set(toEvict);
      sessionLruRef.current = sessionLruRef.current.filter((id) => !evictSet.has(id));
      for (const id of toEvict) {
        pruneLoadedToolDetailsForSession(id);
      }
      setSessionsById((prev) => {
        let changed = false;
        const copy = { ...prev };
        for (const id of toEvict) {
          if (id in copy) {
            delete copy[id];
            changed = true;
          }
        }
        return changed ? copy : prev;
      });
      setSwarmBySession((prev) => {
        let changed = false;
        const copy = { ...prev };
        for (const id of toEvict) {
          if (id in copy) {
            delete copy[id];
            changed = true;
          }
        }
        return changed ? copy : prev;
      });
    },
    [pruneLoadedToolDetailsForSession],
  );
  const resyncInFlightRef = useRef(false);
  const resyncQueuedRef = useRef(false);
  const resyncRetryTimerRef = useRef<number | null>(null);
  const lastResyncCompletedAtRef = useRef(0);
  const syncAppStateRef = useRef<(opts?: { force?: boolean; isRetry?: boolean }) => Promise<void>>(
    async () => {},
  );

  const refreshStats = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setStatsLoading(true);
    try {
      setStats(await api.getStats());
    } catch {
      // ignore
    } finally {
      if (!opts?.silent) setStatsLoading(false);
    }
  }, []);

  const refreshQuota = useCallback(async (force = false, opts?: { silent?: boolean }) => {
    if (!opts?.silent) setQuotaLoading(true);
    try {
      setQuota(await api.getQuota(force));
    } catch {
      // keep last known quota snapshot on transient errors
    } finally {
      if (!opts?.silent) setQuotaLoading(false);
    }
  }, []);

  const refreshExtensions = useCallback(async (cwd?: string) => {
    try {
      const [sk, mcp] = await Promise.all([api.listSkills(cwd), api.listMcpServers(cwd)]);
      setSkills(sk);
      setMcpServers(mcp);
    } catch {
      // ignore
    }
  }, []);

  /**
   * Load the unified Swarm Board snapshot for a session.
   * Stale responses are dropped per session, so rapid session switches never clobber
   * the active board with an older response.
   */
  const refreshSwarm = useCallback(async (sessionId: string, opts?: { silent?: boolean }) => {
    if (!sessionId) return;
    const seq = (swarmReqSeqRef.current[sessionId] ?? 0) + 1;
    swarmReqSeqRef.current[sessionId] = seq;
    const stillCurrent = () => swarmReqSeqRef.current[sessionId] === seq;
    const isActive = () => activeSessionIdRef.current === sessionId;
    if (!opts?.silent && isActive()) setSwarmLoading(true);
    try {
      const snapshot = await api.getSessionSwarm(sessionId);
      if (!stillCurrent()) return;
      const existing = swarmBySessionRef.current[sessionId];
      // Never roll the board back to an older snapshot.
      if (existing && snapshot.updatedAt > 0 && existing.updatedAt > snapshot.updatedAt) return;
      setSwarmBySession((prev) => ({ ...prev, [sessionId]: snapshot }));
    } catch {
      // The board stays on its last snapshot; the panel offers a manual refresh.
    } finally {
      if (!opts?.silent && stillCurrent() && isActive()) setSwarmLoading(false);
    }
  }, []);

  const syncSummaryFromSession = useCallback((s: Session) => {
    const summary = sessionToSummary(s);
    setSessionSummaries((prev) => {
      const rest = prev.filter((item) => item.id !== s.id);
      return [summary, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
    });
  }, []);

  const openSessionTab = useCallback((id: string) => {
    setOpenTabIds((prev) => (prev.includes(id) ? prev : [...prev.slice(-7), id]));
  }, []);

  const reconcileSessionFromServer = useCallback(
    (next: Session, consumedOptIds?: Set<string>) => {
      const lastTs = lastServerUpdatedAtRef.current[next.id] ?? 0;
      if (next.updatedAt < lastTs) {
        return;
      }
      lastServerUpdatedAtRef.current[next.id] = next.updatedAt;

      // If an optimistic send landed on the server while backgrounded (so WS `turn:added` was
      // missed), consume its placeholder pair outside setSessionsById so the updater stays pure.
      let effectiveConsumed = consumedOptIds;
      const existingSnapshot = sessionsRef.current[next.id];
      const pendingList = pendingOptimisticRef.current[next.id];
      if (existingSnapshot && pendingList && pendingList.length > 0) {
        const existingRealIds = new Set(
          existingSnapshot.turns.filter((t) => !t.id.startsWith(OPT_TURN_PREFIX)).map((t) => t.id),
        );
        const newlyArrivedUserTurns = next.turns.filter(
          (t) => t.role === 'user' && !existingRealIds.has(t.id),
        );
        if (newlyArrivedUserTurns.length > 0) {
          const matchedIndices = new Set<number>();
          const extraConsumed = new Set<string>(consumedOptIds);
          for (const ut of newlyArrivedUserTurns) {
            const idx = pendingList.findIndex(
              (p, i) => !matchedIndices.has(i) && p.prompt === ut.content,
            );
            if (idx >= 0) {
              matchedIndices.add(idx);
              extraConsumed.add(pendingList[idx].optUserId);
              extraConsumed.add(pendingList[idx].optAssistantId);
            }
          }
          if (matchedIndices.size > 0) {
            const remaining = pendingList.filter((_, i) => !matchedIndices.has(i));
            if (remaining.length > 0) {
              pendingOptimisticRef.current[next.id] = remaining;
            } else {
              delete pendingOptimisticRef.current[next.id];
            }
            effectiveConsumed = extraConsumed;
          }
        }
      }

      setSessionsById((prev) => {
        const existing = prev[next.id];
        if (!existing) {
          return { ...prev, [next.id]: next };
        }

        const existingRealTurns = existing.turns.filter((t) => !t.id.startsWith(OPT_TURN_PREFIX));
        if (next.updatedAt === lastTs && next.turns.length < existingRealTurns.length) {
          return prev;
        }

        const existingTurnById = new Map<string, MessageTurn>();
        for (const t of existingRealTurns) {
          existingTurnById.set(t.id, t);
        }

        const mergedTurns: MessageTurn[] = next.turns.map((nt) => {
          const pt = existingTurnById.get(nt.id);
          if (!pt) return nt;

          // A completed/errored/canceled turn from the server always supersedes a stale local
          // streaming copy (even if finalized content was trimmed).
          const ntFinishedWhilePtStreaming = pt.status === 'streaming' && nt.status !== 'streaming';
          const ptAhead =
            !ntFinishedWhilePtStreaming &&
            ((pt.status !== 'streaming' && nt.status === 'streaming') ||
              pt.content.length > nt.content.length ||
              (pt.thinking?.length ?? 0) > (nt.thinking?.length ?? 0) ||
              (pt.thinkingBlocks?.length ?? 0) > (nt.thinkingBlocks?.length ?? 0) ||
              pt.toolCalls.length > nt.toolCalls.length);

          const mergedToolCalls = mergeToolCallsPreservingDetails(
            next.id,
            nt.id,
            pt.toolCalls,
            nt.toolCalls,
            loadedToolDetailsRef.current,
          );
          const mergedSteeredMessages = mergeSteeredMessages(
            pt.steeredMessages,
            nt.steeredMessages,
          );

          if (ptAhead) {
            if (mergedToolCalls === pt.toolCalls && mergedSteeredMessages === pt.steeredMessages) {
              return pt;
            }
            return {
              ...pt,
              toolCalls: mergedToolCalls,
              ...(mergedSteeredMessages ? { steeredMessages: mergedSteeredMessages } : {}),
            };
          }

          const sameThinkingBlocks =
            (pt.thinkingBlocks?.length ?? 0) === (nt.thinkingBlocks?.length ?? 0) &&
            (pt.thinkingBlocks ?? []).every((pb, idx) => {
              const nb = nt.thinkingBlocks?.[idx];
              return (
                nb !== undefined &&
                pb.id === nb.id &&
                pb.content === nb.content &&
                pb.finishedAt === nb.finishedAt
              );
            });

          if (
            pt.status === nt.status &&
            pt.content === nt.content &&
            pt.thinking === nt.thinking &&
            sameThinkingBlocks &&
            pt.compaction === nt.compaction &&
            pt.error === nt.error &&
            pt.finishedAt === nt.finishedAt &&
            pt.plan === nt.plan &&
            mergedSteeredMessages === pt.steeredMessages &&
            pt.subagents.length === nt.subagents.length &&
            pt.subagents.every((psa, idx) => {
              const nsa = nt.subagents[idx];
              return (
                Boolean(nsa) &&
                psa.id === nsa.id &&
                psa.status === nsa.status &&
                psa.currentStep === nsa.currentStep &&
                psa.summary === nsa.summary &&
                psa.error === nsa.error &&
                psa.hasTranscript === nsa.hasTranscript &&
                psa.toolCallCount === nsa.toolCallCount &&
                psa.finishedAt === nsa.finishedAt &&
                psa.worktreeBranch === nsa.worktreeBranch &&
                psa.usage?.totalTokens === nsa.usage?.totalTokens
              );
            }) &&
            mergedToolCalls === pt.toolCalls
          ) {
            return pt;
          }

          return {
            ...nt,
            toolCalls: mergedToolCalls,
            ...(mergedSteeredMessages ? { steeredMessages: mergedSteeredMessages } : {}),
          };
        });

        const remainingOptTurns = existing.turns.filter(
          (t) => t.id.startsWith(OPT_TURN_PREFIX) && !effectiveConsumed?.has(t.id),
        );
        const finalTurns =
          remainingOptTurns.length > 0 ? [...mergedTurns, ...remainingOptTurns] : mergedTurns;

        return {
          ...prev,
          [next.id]: {
            ...next,
            turns: finalTurns,
            status: remainingOptTurns.length > 0 ? 'running' : next.status,
            numTurns: Math.max(next.numTurns, finalTurns.filter((t) => t.role === 'user').length),
          },
        };
      });

      syncSummaryFromSession(next);
    },
    [syncSummaryFromSession],
  );

  const bootstrappedRef = useRef(false);
  useEffect(() => {
    if (!bootstrappedRef.current) return;
    if (activeSessionId) {
      safeSessionStorageSet(ACTIVE_SESSION_STORAGE_KEY, activeSessionId);
    } else {
      safeSessionStorageRemove(ACTIVE_SESSION_STORAGE_KEY);
    }
  }, [activeSessionId]);

  const loadSessionForView = useCallback(
    (id: string, opts?: { silent?: boolean; force?: boolean }): Promise<Session | null> => {
      const existing = activeSessionFetchRef.current;
      if (existing && existing.sessionId === id && !existing.controller.signal.aborted && !opts?.force) {
        return existing.promise;
      }
      if (existing && !existing.controller.signal.aborted) {
        existing.controller.abort();
      }

      const controller = new AbortController();
      const hasCached = Boolean(sessionsRef.current[id]);
      if (!hasCached) {
        setLoadingSessionId(id);
      }
      setSessionLoadError((prev) => (prev && prev.sessionId === id ? null : prev));

      const promise = (async (): Promise<Session | null> => {
        try {
          const full = await api.getSession(id, { signal: controller.signal });
          if (controller.signal.aborted) return null;
          const lastUserTurn = [...full.turns].reverse().find((t) => t.role === 'user');
          consumeRecoveredInFlightDraftIfMatches(full.id, lastUserTurn?.content);
          flushDeltaBufferRef.current();
          reconcileSessionFromServer(full);
          setSessionLoadError((prev) => (prev && prev.sessionId === id ? null : prev));
          if (activeSessionIdRef.current === id && full.workspaceId) {
            setActiveWorkspaceId(full.workspaceId);
          }
          return full;
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
            return null;
          }
          const msg = err instanceof Error ? err.message : 'Failed to load session';
          if (!sessionsRef.current[id]) {
            if (activeSessionIdRef.current === id) {
              setSessionLoadError({ sessionId: id, message: msg });
            }
            if (!opts?.silent) {
              pushToast(msg, 'error');
            }
          }
          return null;
        } finally {
          if (activeSessionFetchRef.current?.controller === controller) {
            activeSessionFetchRef.current = null;
          }
          setLoadingSessionId((cur) => (cur === id ? null : cur));
        }
      })();

      activeSessionFetchRef.current = { sessionId: id, controller, promise };
      return promise;
    },
    [pushToast, reconcileSessionFromServer],
  );

  useEffect(() => {
    return () => {
      activeSessionFetchRef.current?.controller.abort();
      activeSessionFetchRef.current = null;
    };
  }, []);

  const bootstrapData = useCallback(async () => {
    const [rt, rtEnv, wsList, settings, secretsPending] = await Promise.all([
      api.getRuntime(),
      api.getRuntimeEnv().catch(() => ({ hasGeminiApiKey: false, authMethod: undefined, gcpProject: '', gcpLocation: '' })),
      api.listWorkspaces(),
      api.getCliSettings(),
      api.listPendingSecrets().catch(() => [] as PendingSecretRequest[]),
    ]);
    setRuntime(rt);
    setPendingSecrets(secretsPending);
    setHasGeminiApiKey(rtEnv.hasGeminiApiKey);
    if (rtEnv.authMethod) setAuthMethod(rtEnv.authMethod);
    else if (rt.authMethod) setAuthMethod(rt.authMethod);
    setGcp({ project: rtEnv.gcpProject ?? '', location: rtEnv.gcpLocation ?? '' });
    setWorkspaces(wsList);
    setCliSettings(settings);

    const firstWs = wsList[0];
    if (firstWs) {
      setActiveWorkspaceId((prev) => (prev && wsList.some((w) => w.id === prev) ? prev : firstWs.id));
    }

    const summaries = await api.listSessions();
    setSessionSummaries(summaries);

    const activeOnes = summaries.filter((s) => !s.archived);
    const savedActiveId = safeSessionStorageGet(ACTIVE_SESSION_STORAGE_KEY);
    // A reload returns to the session that was open; otherwise start on the home screen,
    // reusing an unused session if one is around.
    const initialSummary =
      (savedActiveId ? activeOnes.find((s) => s.id === savedActiveId) : undefined) ??
      activeOnes.find((s) => s.numTurns === 0 && s.status === 'idle');
    const homeWs = wsList.find((w) => w.id === activeOnes[0]?.workspaceId) ?? firstWs;
    const initialCwd = initialSummary?.cwd || homeWs?.path;

    // Kick off secondary surfaces immediately without waiting for the initial session payload.
    void refreshStats();
    void refreshQuota(false);
    void api.getSystemResources().then(setSystemResources).catch(() => {});
    void refreshExtensions(initialCwd);

    if (initialSummary) {
      // Respect a session the user already clicked while bootstrap was in flight.
      if (!activeSessionIdRef.current) {
        setActiveSessionId(initialSummary.id);
        safeSessionStorageSet(ACTIVE_SESSION_STORAGE_KEY, initialSummary.id);
        if (initialSummary.workspaceId && wsList.some((w) => w.id === initialSummary.workspaceId)) {
          setActiveWorkspaceId(initialSummary.workspaceId);
        }
        const initialTabs = [
          initialSummary.id,
          ...activeOnes.filter((s) => s.id !== initialSummary.id).slice(0, 3).map((s) => s.id),
        ];
        setOpenTabIds((prev) => (prev.length > 0 ? prev : initialTabs));
        void loadSessionForView(initialSummary.id);
      }
    } else if (homeWs && !activeSessionIdRef.current) {
      const created = await api.createSession({ workspaceId: homeWs.id, cwd: homeWs.path });
      lastServerUpdatedAtRef.current[created.id] = created.updatedAt;
      setSessionsById((prev) => ({ ...prev, [created.id]: created }));
      syncSummaryFromSession(created);
      if (!activeSessionIdRef.current) {
        setActiveSessionId(created.id);
        safeSessionStorageSet(ACTIVE_SESSION_STORAGE_KEY, created.id);
        setActiveWorkspaceId(homeWs.id);
        const initialTabs = [created.id, ...activeOnes.slice(0, 3).map((s) => s.id)];
        setOpenTabIds((prev) => (prev.length > 0 ? prev : initialTabs));
      }
    }
    bootstrappedRef.current = true;
  }, [syncSummaryFromSession, refreshStats, refreshQuota, refreshExtensions, loadSessionForView]);

  const checkAuthStatus = useCallback(async () => {
    setAuthState((prev) => (prev.loadError ? { ...prev, loadError: '' } : prev));
    try {
      const st = await api.authStatus();
      setAuthState({
        checked: true,
        required: st.required,
        authed: st.authenticated,
        loadError: '',
      });
      if (st.authenticated) {
        try {
          await bootstrapData();
        } catch (err) {
          pushToast(err instanceof Error ? err.message : 'Failed to load workspace data', 'error');
        }
      }
    } catch (err) {
      setAuthState({
        checked: false,
        required: false,
        authed: false,
        loadError: err instanceof Error ? err.message : 'Unable to reach Graviton server',
      });
    }
  }, [bootstrapData, pushToast]);

  useEffect(() => {
    void checkAuthStatus();
  }, [checkAuthStatus]);

  useEffect(() => {
    return subscribeUnauthorized(() => {
      activeSessionFetchRef.current?.controller.abort();
      activeSessionFetchRef.current = null;
      setLoadingSessionId(null);
      setSessionLoadError(null);
      setPasswordInput('');
      setAuthError('Session expired. Please sign in again.');
      setAuthState({ checked: true, required: true, authed: false, loadError: '' });
    });
  }, []);

  // Cancel any pending debounced note save if the active workspace changes
  useEffect(() => {
    return () => {
      if (noteSaveTimerRef.current) {
        window.clearTimeout(noteSaveTimerRef.current);
        noteSaveTimerRef.current = null;
      }
    };
  }, [activeWorkspaceId]);

  // Load saved SSH VM hosts on auth & resume so Composer `@` mentions and the SSH rail badge stay fresh
  useEffect(() => {
    if (!authState.authed) {
      setSshHosts([]);
      return;
    }
    let cancelled = false;
    setSshHostsLoading(true);
    void api
      .listSshHosts()
      .then((list) => {
        if (!cancelled) setSshHosts(list);
      })
      .catch(() => {
        /* ignore transient load errors */
      })
      .finally(() => {
        if (!cancelled) setSshHostsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authState.authed, resumeSyncNonce]);

  // Load workspace notes whenever activeWorkspaceId changes or the Notes panel is opened
  const notesPanelOpen = rightSurface === 'notes';
  useEffect(() => {
    if (!activeWorkspaceId || !authState.authed || !notesPanelOpen) return;
    let cancelled = false;
    void api
      .getNote(activeWorkspaceId)
      .then((res) => {
        if (cancelled) return;
        setNoteContent(res.content);
        setNoteUpdatedAt(res.updatedAt);
      })
      .catch(() => {
        if (cancelled) return;
        setNoteContent('');
        setNoteUpdatedAt(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId, authState.authed, notesPanelOpen]);

  // Swarm Board hydration: keep the rail badge accurate in the background, and load
  // eagerly whenever the Swarm surface is open for the active session.
  const swarmSurfaceOpen = rightSurface === 'swarm';
  useEffect(() => {
    const sessionId = activeSessionId;
    if (!sessionId) {
      prevSwarmSessionRef.current = null;
      setSelectedSwarmWorkerId(null);
      setSwarmLoading(false);
      return;
    }
    const switched = prevSwarmSessionRef.current !== sessionId;
    prevSwarmSessionRef.current = sessionId;
    // Switching sessions drops the drilled-in worker selection; opening the board for the
    // current session keeps whatever worker the caller asked to focus.
    if (switched) setSelectedSwarmWorkerId(null);
    if (swarmSurfaceOpen) {
      // The panel is open: show its loading state and always take a fresh snapshot.
      void refreshSwarm(sessionId);
      return;
    }
    if (switched) setSwarmLoading(false);

    // Background hydration keeps the rail badge truthful: on first open, and whenever the
    // session already has subagents but no swarm snapshot yet.
    const session = sessionsRef.current[sessionId];
    const hasSubagents = Boolean(session?.turns.some((t) => t.subagents.length > 0));
    const known = Boolean(swarmBySessionRef.current[sessionId]);
    if (switched || (hasSubagents && !known)) {
      void refreshSwarm(sessionId, { silent: true });
    }
  }, [activeSessionId, swarmSurfaceOpen, refreshSwarm]);

  const saveNoteNow = useCallback(
    async (contentOverride?: string) => {
      if (!activeWorkspaceId) return;
      if (noteSaveTimerRef.current) {
        window.clearTimeout(noteSaveTimerRef.current);
        noteSaveTimerRef.current = null;
      }
      setNoteSaving(true);
      try {
        const res = await api.saveNote(activeWorkspaceId, contentOverride ?? noteContentRef.current);
        setNoteUpdatedAt(res.updatedAt);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Failed to save notes', 'error');
      } finally {
        setNoteSaving(false);
      }
    },
    [activeWorkspaceId, pushToast],
  );

  const handleNoteChange = useCallback(
    (next: string) => {
      setNoteContent(next);
      if (noteSaveTimerRef.current) window.clearTimeout(noteSaveTimerRef.current);
      noteSaveTimerRef.current = window.setTimeout(() => {
        void saveNoteNow(next);
      }, 650);
    },
    [saveNoteNow],
  );

  const flushDeltaBuffer = useCallback(() => {
    if (deltaRafRef.current !== null) {
      window.cancelAnimationFrame(deltaRafRef.current);
      deltaRafRef.current = null;
    }
    if (deltaFallbackTimerRef.current !== null) {
      window.clearTimeout(deltaFallbackTimerRef.current);
      deltaFallbackTimerRef.current = null;
    }
    const buf = deltaBufferRef.current;
    if (buf.size === 0) return;
    const entries = Array.from(buf.values());
    buf.clear();

    setSessionsById((prev) => {
      let next: Record<string, Session> | null = null;
      for (const entry of entries) {
        const currentMap = next ?? prev;
        const s = currentMap[entry.sessionId];
        if (!s) continue;
        let turnChanged = false;
        const turns = s.turns.map((t) => {
          if (t.id !== entry.turnId) return t;
          turnChanged = true;
          let nextThinking = t.thinking;
          let nextThinkingBlocks = t.thinkingBlocks;
          if (entry.thinkingDeltas.length > 0) {
            const addedThinking = entry.thinkingDeltas.map((c) => c.delta).join('');
            nextThinking = (t.thinking ?? '') + addedThinking;
            const blocks: ThinkingBlock[] = t.thinkingBlocks ? [...t.thinkingBlocks] : [];
            for (const chunk of entry.thinkingDeltas) {
              if (!chunk.delta) continue;
              if (chunk.blockId) {
                const idx = blocks.findIndex((b) => b.id === chunk.blockId);
                if (idx >= 0) {
                  blocks[idx] = { ...blocks[idx], content: blocks[idx].content + chunk.delta };
                } else {
                  blocks.push({
                    id: chunk.blockId,
                    content: chunk.delta,
                    startedAt: chunk.startedAt ?? Date.now(),
                  });
                }
              } else if (blocks.length > 0) {
                const lastIdx = blocks.length - 1;
                blocks[lastIdx] = {
                  ...blocks[lastIdx],
                  content: blocks[lastIdx].content + chunk.delta,
                };
              } else {
                blocks.push({
                  id: `${t.id}-thinking-0`,
                  content: chunk.delta,
                  startedAt: chunk.startedAt ?? Date.now(),
                });
              }
            }
            nextThinkingBlocks = blocks;
          }
          return {
            ...t,
            content: entry.textDelta ? t.content + entry.textDelta : t.content,
            thinking: nextThinking,
            ...(nextThinkingBlocks !== undefined ? { thinkingBlocks: nextThinkingBlocks } : {}),
          };
        });
        if (!turnChanged) continue;
        if (!next) next = { ...prev };
        next[s.id] = { ...s, turns };
      }
      return next ?? prev;
    });
  }, []);
  flushDeltaBufferRef.current = flushDeltaBuffer;

  // WebSocket live event stream
  useEffect(() => {
    if (!authState.checked || !authState.authed) return;

    const handleEvent = (evt: ServerEvent) => {
      switch (evt.type) {
        case 'connected':
          setRuntime(evt.runtime);
          if (evt.runtime.authMethod) setAuthMethod(evt.runtime.authMethod);
          break;
        case 'updates:status':
          setUpdatesStatus(evt.updates);
          break;
        case 'system:resources':
          setSystemResources(evt.resources);
          break;
        case 'compaction:settings':
          setRuntime((prev) => (prev ? { ...prev, autoCompaction: evt.settings } : prev));
          break;
        case 'compaction:notice':
          if (evt.sessionId === activeSessionIdRef.current) {
            pushToast(
              evt.message,
              evt.level === 'error' ? 'error' : 'info',
            );
          }
          break;
        case 'session:updated': {
          flushDeltaBuffer();
          const prevStatus = sessionsRef.current[evt.session.id]?.status;
          reconcileSessionFromServer(evt.session);
          if (
            (prevStatus === 'running' || prevStatus === 'waiting_permission') &&
            evt.session.status === 'idle'
          ) {
            void refreshQuota(true);
          }
          break;
        }
        case 'session:patch': {
          const prevStatus = sessionsRef.current[evt.sessionId]?.status;
          if (evt.patch.updatedAt !== undefined) {
            lastServerUpdatedAtRef.current[evt.sessionId] = Math.max(
              lastServerUpdatedAtRef.current[evt.sessionId] ?? 0,
              evt.patch.updatedAt,
            );
          }
          const hasPendingOpt = Boolean(pendingOptimisticRef.current[evt.sessionId]?.length);
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            const patchedStatus =
              hasPendingOpt && evt.patch.status === 'idle' ? s.status : evt.patch.status;
            return {
              ...prev,
              [s.id]: {
                ...s,
                ...evt.patch,
                ...(patchedStatus !== undefined ? { status: patchedStatus } : {}),
                // Leaving the running state (e.g. cancel) drops any stale live telemetry.
                ...(patchedStatus === 'idle' || patchedStatus === 'error'
                  ? {
                      liveUsage: undefined,
                      liveUsageEstimated: undefined,
                      liveContextUsage: undefined,
                    }
                  : {}),
              },
            };
          });
          setSessionSummaries((prev) => {
            let changed = false;
            const mapped = prev.map((sum) => {
              if (sum.id !== evt.sessionId) return sum;
              changed = true;
              return applySummaryPatch(sum, evt.patch);
            });
            if (!changed) return prev;
            return evt.patch.updatedAt !== undefined
              ? mapped.sort((a, b) => b.updatedAt - a.updatedAt)
              : mapped;
          });
          if (
            (prevStatus === 'running' || prevStatus === 'waiting_permission') &&
            evt.patch.status === 'idle'
          ) {
            void refreshQuota(true);
          }
          break;
        }
        case 'session:usage': {
          // Throttled mid-turn usage tick (≤ 4/s): keeps the context panel live while streaming.
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            const liveUsage = evt.liveUsage;
            const liveContextUsage = evt.liveContextUsage;
            const contextUsage = evt.contextUsage;
            const nextUsage = liveUsage ?? s.liveUsage;
            const nextLiveCtx = liveContextUsage ?? s.liveContextUsage;
            const nextCtx = contextUsage ?? s.contextUsage;
            if (
              sameUsage(nextUsage, s.liveUsage) &&
              sameContextUsage(nextLiveCtx, s.liveContextUsage) &&
              sameContextUsage(nextCtx, s.contextUsage) &&
              (evt.liveUsageEstimated ?? false) === (s.liveUsageEstimated ?? false)
            ) {
              return prev;
            }
            return {
              ...prev,
              [s.id]: {
                ...s,
                ...(nextUsage ? { liveUsage: nextUsage } : {}),
                ...(evt.liveUsageEstimated ? { liveUsageEstimated: true } : {}),
                ...(nextLiveCtx ? { liveContextUsage: nextLiveCtx } : {}),
                ...(nextCtx ? { contextUsage: nextCtx } : {}),
              },
            };
          });
          break;
        }
        case 'turn:added': {
          lastServerUpdatedAtRef.current[evt.sessionId] = Math.max(
            lastServerUpdatedAtRef.current[evt.sessionId] ?? 0,
            evt.updatedAt,
          );

          // Pop matching optimistic placeholder outside setSessionsById so updater stays pure under StrictMode
          let matchedPending: PendingOptimisticSend | undefined;
          const pendingList = pendingOptimisticRef.current[evt.sessionId];
          if (pendingList && pendingList.length > 0) {
            const addedUser = evt.turns.find((t) => t.role === 'user');
            const idx = addedUser
              ? pendingList.findIndex((p) => p.prompt === addedUser.content)
              : 0;
            if (idx >= 0) {
              matchedPending = pendingList[idx];
              const remaining = pendingList.filter((_, i) => i !== idx);
              if (remaining.length > 0) {
                pendingOptimisticRef.current[evt.sessionId] = remaining;
              } else {
                delete pendingOptimisticRef.current[evt.sessionId];
              }
            }
          }

          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            const existingIds = new Set(s.turns.map((t) => t.id));
            const brandNewTurns = evt.turns.filter((t) => !existingIds.has(t.id));

            let nextTurns = s.turns;
            if (brandNewTurns.length > 0) {
              if (matchedPending) {
                const rebuilt: MessageTurn[] = [];
                let inserted = false;
                for (const t of s.turns) {
                  if (t.id === matchedPending.optUserId) {
                    rebuilt.push(...brandNewTurns);
                    inserted = true;
                  } else if (t.id === matchedPending.optAssistantId) {
                    // drop optimistic streaming placeholder
                  } else {
                    rebuilt.push(t);
                  }
                }
                if (!inserted) {
                  rebuilt.push(...brandNewTurns);
                }
                nextTurns = rebuilt;
              } else {
                const firstOptIdx = s.turns.findIndex((t) => t.id.startsWith(OPT_TURN_PREFIX));
                if (firstOptIdx >= 0) {
                  nextTurns = [
                    ...s.turns.slice(0, firstOptIdx),
                    ...brandNewTurns,
                    ...s.turns.slice(firstOptIdx),
                  ];
                } else {
                  nextTurns = [...s.turns, ...brandNewTurns];
                }
              }
            } else if (matchedPending) {
              nextTurns = s.turns.filter(
                (t) => t.id !== matchedPending.optUserId && t.id !== matchedPending.optAssistantId,
              );
            }

            return {
              ...prev,
              [s.id]: {
                ...s,
                turns: nextTurns,
                status: evt.status,
                numTurns: Math.max(evt.numTurns, s.numTurns),
                // A new turn supersedes any live telemetry from the previous one.
                liveUsage: undefined,
                liveUsageEstimated: undefined,
                liveContextUsage: undefined,
                ...(evt.title ? { title: evt.title } : {}),
                updatedAt: evt.updatedAt,
              },
            };
          });

          setSessionSummaries((prev) => {
            let changed = false;
            const mapped = prev.map((sum) => {
              if (sum.id !== evt.sessionId) return sum;
              changed = true;
              return {
                ...sum,
                status: evt.status,
                numTurns: Math.max(evt.numTurns, sum.numTurns),
                ...(evt.title ? { title: evt.title } : {}),
                updatedAt: evt.updatedAt,
              };
            });
            return changed ? mapped.sort((a, b) => b.updatedAt - a.updatedAt) : prev;
          });
          break;
        }
        case 'turn:finished': {
          // Drop any buffered deltas for this finished turn since evt.turn carries the authoritative final content.
          deltaBufferRef.current.delete(`${evt.sessionId}\0${evt.turn.id}`);
          if (deltaBufferRef.current.size > 0) {
            flushDeltaBuffer();
          }
          const prevStatus = sessionsRef.current[evt.sessionId]?.status;
          lastServerUpdatedAtRef.current[evt.sessionId] = Math.max(
            lastServerUpdatedAtRef.current[evt.sessionId] ?? 0,
            evt.updatedAt,
          );
          const hasPendingOpt = Boolean(pendingOptimisticRef.current[evt.sessionId]?.length);

          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            let found = false;
            const turns = s.turns.map((t) => {
              if (t.id !== evt.turn.id) return t;
              found = true;
              const mergedToolCalls = mergeToolCallsPreservingDetails(
                s.id,
                t.id,
                t.toolCalls,
                evt.turn.toolCalls,
                loadedToolDetailsRef.current,
              );
              return mergedToolCalls === evt.turn.toolCalls
                ? evt.turn
                : { ...evt.turn, toolCalls: mergedToolCalls };
            });
            if (!found) {
              turns.push(evt.turn);
            }
            return {
              ...prev,
              [s.id]: {
                ...s,
                turns,
                status: hasPendingOpt && evt.status === 'idle' ? s.status : evt.status,
                cumulativeUsage: evt.cumulativeUsage,
                ...(evt.contextUsage !== undefined ? { contextUsage: evt.contextUsage } : {}),
                // Final reconciliation: live mid-turn numbers are folded into the turn + totals.
                liveUsage: undefined,
                liveUsageEstimated: undefined,
                liveContextUsage: undefined,
                updatedAt: evt.updatedAt,
              },
            };
          });

          setSessionSummaries((prev) => {
            let changed = false;
            const mapped = prev.map((sum) => {
              if (sum.id !== evt.sessionId) return sum;
              changed = true;
              return {
                ...sum,
                status: evt.status,
                totalTokens: evt.cumulativeUsage.totalTokens,
                updatedAt: evt.updatedAt,
              };
            });
            return changed ? mapped.sort((a, b) => b.updatedAt - a.updatedAt) : prev;
          });

          if (
            (prevStatus === 'running' ||
              prevStatus === 'compacting' ||
              prevStatus === 'waiting_permission') &&
            evt.status === 'idle'
          ) {
            void refreshQuota(true);
            if (evt.turn.compaction && evt.sessionId === activeSessionIdRef.current) {
              const trigger = evt.turn.compaction.trigger;
              const toastText =
                trigger === 'auto_overflow'
                  ? 'Recovered from context limit via compaction checkpoint.'
                  : trigger === 'auto_post_turn' || trigger === 'auto_pre_turn'
                    ? 'Context automatically compacted into a checkpoint.'
                    : 'Conversation compacted into a context checkpoint.';
              pushToast(toastText, 'success');
            }
          }
          break;
        }
        case 'turn:plan': {
          lastServerUpdatedAtRef.current[evt.sessionId] = Math.max(
            lastServerUpdatedAtRef.current[evt.sessionId] ?? 0,
            evt.updatedAt,
          );
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            let changed = false;
            const turns = s.turns.map((t) => {
              if (t.id !== evt.turnId) return t;
              changed = true;
              return { ...t, plan: evt.plan };
            });
            return changed ? { ...prev, [s.id]: { ...s, turns, updatedAt: evt.updatedAt } } : prev;
          });
          break;
        }
        case 'turn:steered': {
          lastServerUpdatedAtRef.current[evt.sessionId] = Math.max(
            lastServerUpdatedAtRef.current[evt.sessionId] ?? 0,
            evt.updatedAt,
          );
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            let changed = false;
            const turns = s.turns.map((t) => {
              if (t.id !== evt.turnId) return t;
              changed = true;
              return {
                ...t,
                steeredMessages: upsertSteeredMessage(t.steeredMessages, evt.steeredMessage),
              };
            });
            return changed ? { ...prev, [s.id]: { ...s, turns, updatedAt: evt.updatedAt } } : prev;
          });
          break;
        }
        case 'session:deleted': {
          delete pendingOptimisticRef.current[evt.sessionId];
          delete lastServerUpdatedAtRef.current[evt.sessionId];
          delete swarmReqSeqRef.current[evt.sessionId];
          delete swarmFallbackAtRef.current[evt.sessionId];
          clearComposerDraft(evt.sessionId);
          clearInFlightDrafts(evt.sessionId);
          clearTimelineSessionState(evt.sessionId);
          setSwarmBySession((prev) => {
            if (!(evt.sessionId in prev)) return prev;
            const copy = { ...prev };
            delete copy[evt.sessionId];
            return copy;
          });
          setAttachmentsByKey((prev) => {
            if (!(evt.sessionId in prev)) return prev;
            const copy = { ...prev };
            delete copy[evt.sessionId];
            return copy;
          });
          setImagesByKey((prev) => {
            if (!(evt.sessionId in prev)) return prev;
            const copy = { ...prev };
            delete copy[evt.sessionId];
            return copy;
          });
          setQuotesByKey((prev) => {
            if (!(evt.sessionId in prev)) return prev;
            const copy = { ...prev };
            delete copy[evt.sessionId];
            return copy;
          });
          for (const key of deltaBufferRef.current.keys()) {
            if (key.startsWith(`${evt.sessionId}\0`)) {
              deltaBufferRef.current.delete(key);
            }
          }
          setSessionSummaries((prev) => prev.filter((s) => s.id !== evt.sessionId));
          setOpenTabIds((prev) => prev.filter((id) => id !== evt.sessionId));
          setSessionsById((prev) => {
            if (!(evt.sessionId in prev)) return prev;
            const copy = { ...prev };
            delete copy[evt.sessionId];
            return copy;
          });
          setActiveSessionId((prev) => (prev === evt.sessionId ? null : prev));
          setPendingSecrets((prev) => prev.filter((r) => r.sessionId !== evt.sessionId));
          break;
        }
        case 'secret:requested': {
          setPendingSecrets((prev) =>
            prev.some((r) => r.id === evt.request.id)
              ? prev.map((r) => (r.id === evt.request.id ? evt.request : r))
              : [...prev, evt.request],
          );
          break;
        }
        case 'secret:updated': {
          setPendingSecrets((prev) =>
            prev.map((r) => (r.id === evt.request.id ? evt.request : r)),
          );
          break;
        }
        case 'secret:resolved': {
          setPendingSecrets((prev) => prev.filter((r) => r.id !== evt.requestId));
          break;
        }
        case 'ssh:hosts': {
          setSshHosts(evt.hosts);
          break;
        }
        case 'turn:delta': {
          const key = `${evt.sessionId}\0${evt.turnId}`;
          const buf = deltaBufferRef.current;
          let existing = buf.get(key);
          if (!existing) {
            existing = {
              sessionId: evt.sessionId,
              turnId: evt.turnId,
              textDelta: '',
              thinkingDeltas: [],
            };
            buf.set(key, existing);
          }
          if (evt.textDelta) existing.textDelta += evt.textDelta;
          if (evt.thinkingDelta) {
            const last = existing.thinkingDeltas[existing.thinkingDeltas.length - 1];
            if (last && last.blockId === evt.thinkingBlockId) {
              last.delta += evt.thinkingDelta;
            } else {
              existing.thinkingDeltas.push({
                blockId: evt.thinkingBlockId,
                startedAt: evt.thinkingBlockStartedAt,
                delta: evt.thinkingDelta,
              });
            }
          }
          if (deltaRafRef.current === null) {
            deltaRafRef.current = window.requestAnimationFrame(() => {
              flushDeltaBuffer();
            });
          }
          // When the tab is backgrounded, rAF pauses; flush via low-frequency timer so buffer never grows unbounded.
          if (
            typeof document !== 'undefined' &&
            document.visibilityState === 'hidden' &&
            deltaFallbackTimerRef.current === null
          ) {
            deltaFallbackTimerRef.current = window.setTimeout(() => {
              flushDeltaBuffer();
            }, 400);
          }
          break;
        }
        case 'tool:update': {
          flushDeltaBuffer();
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            let changed = false;
            const turns = s.turns.map((t) => {
              if (t.id !== evt.turnId) return t;
              changed = true;
              const exists = t.toolCalls.some((tc) => tc.id === evt.toolCall.id);
              const toolCalls = exists
                ? t.toolCalls.map((tc) =>
                    tc.id === evt.toolCall.id
                      ? mergeSingleToolCall(
                          s.id,
                          t.id,
                          tc,
                          evt.toolCall,
                          loadedToolDetailsRef.current,
                        )
                      : tc,
                  )
                : [...t.toolCalls, evt.toolCall];
              return { ...t, toolCalls };
            });
            return changed ? { ...prev, [s.id]: { ...s, turns } } : prev;
          });
          break;
        }
        case 'subagent:update': {
          flushDeltaBuffer();
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            let changed = false;
            const turns = s.turns.map((t) => {
              if (t.id !== evt.turnId) return t;
              changed = true;
              const exists = t.subagents.some((sa) => sa.id === evt.subagent.id);
              const subagents = exists
                ? t.subagents.map((sa) => (sa.id === evt.subagent.id ? evt.subagent : sa))
                : [...t.subagents, evt.subagent];
              return { ...t, subagents };
            });
            return changed ? { ...prev, [s.id]: { ...s, turns } } : prev;
          });
          // The server emits `swarm:updated` alongside worker progress; only fall back to a
          // throttled refresh when the board is open and no snapshot has arrived recently.
          if (
            evt.sessionId === activeSessionIdRef.current &&
            rightSurfaceRef.current === 'swarm'
          ) {
            const last = swarmFallbackAtRef.current[evt.sessionId] ?? 0;
            const now = Date.now();
            if (now - last > 4000) {
              swarmFallbackAtRef.current[evt.sessionId] = now;
              void refreshSwarm(evt.sessionId, { silent: true });
            }
          }
          break;
        }
        case 'subagent:board': {
          if (evt.sessionId === activeSessionIdRef.current) {
            void refreshSwarm(evt.sessionId, { silent: true });
          }
          break;
        }
        case 'swarm:updated': {
          if (evt.sessionId === activeSessionIdRef.current) setSwarmLoading(false);
          setSwarmBySession((prev) => {
            const cur = prev[evt.sessionId];
            // Ignore out-of-order snapshots so a slow response never rolls the board back.
            if (cur && cur.updatedAt > evt.snapshot.updatedAt) return prev;
            return { ...prev, [evt.sessionId]: evt.snapshot };
          });
          break;
        }
        case 'permission:requested': {
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s || s.pendingPermissions.some((p) => p.id === evt.permission.id)) return prev;
            return {
              ...prev,
              [s.id]: {
                ...s,
                status: 'waiting_permission',
                pendingPermissions: [...s.pendingPermissions, evt.permission],
              },
            };
          });
          break;
        }
        case 'permission:resolved': {
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            const idx = s.pendingPermissions.findIndex((p) => p.id === evt.permissionId);
            if (idx < 0 || s.pendingPermissions[idx].resolved) return prev;
            const opt = s.pendingPermissions[idx].options.find((o) => o.optionId === evt.optionId);
            const pendingPermissions = s.pendingPermissions.map((p) =>
              p.id === evt.permissionId
                ? {
                    ...p,
                    resolved: {
                      optionId: evt.optionId,
                      kind: opt?.kind ?? 'allow_once',
                      resolvedAt: Date.now(),
                    },
                  }
                : p,
            );
            const stillWaiting =
              pendingPermissions.some((p) => !p.resolved) ||
              (s.pendingElicitations ?? []).some((e) => !e.resolved);
            return {
              ...prev,
              [s.id]: {
                ...s,
                pendingPermissions,
                status: stillWaiting ? 'waiting_permission' : 'running',
              },
            };
          });
          break;
        }
        case 'elicitation:requested': {
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            const existing = s?.pendingElicitations ?? [];
            if (!s || existing.some((e) => e.id === evt.elicitation.id)) return prev;
            return {
              ...prev,
              [s.id]: {
                ...s,
                status: 'waiting_permission',
                pendingElicitations: [...existing, evt.elicitation],
              },
            };
          });
          break;
        }
        case 'elicitation:resolved': {
          setSessionsById((prev) => {
            const s = prev[evt.sessionId];
            if (!s) return prev;
            const list = s.pendingElicitations ?? [];
            const idx = list.findIndex((e) => e.id === evt.elicitationId);
            if (idx < 0 || list[idx].resolved) return prev;
            const pendingElicitations = list.map((e) =>
              e.id === evt.elicitationId
                ? {
                    ...e,
                    resolved: {
                      action: evt.action,
                      resolvedAt: Date.now(),
                    },
                  }
                : e,
            );
            const stillWaiting =
              s.pendingPermissions.some((p) => !p.resolved) ||
              pendingElicitations.some((e) => !e.resolved);
            return {
              ...prev,
              [s.id]: {
                ...s,
                pendingElicitations,
                status: stillWaiting ? 'waiting_permission' : 'running',
              },
            };
          });
          break;
        }
        case 'terminal:output': {
          const queue = terminalBufferRef.current;
          let chunks = queue.get(evt.terminalId);
          if (!chunks) {
            chunks = [];
            queue.set(evt.terminalId, chunks);
          }
          const lastChunk = chunks[chunks.length - 1];
          if (lastChunk && lastChunk.stream === evt.stream) {
            const combined = lastChunk.data + evt.data;
            lastChunk.data =
              combined.length > MAX_TERMINAL_CHARS
                ? combined.slice(-MAX_TERMINAL_CHARS)
                : combined;
          } else {
            chunks.push({
              stream: evt.stream,
              data:
                evt.data.length > MAX_TERMINAL_CHARS
                  ? evt.data.slice(-MAX_TERMINAL_CHARS)
                  : evt.data,
            });
            if (chunks.length > MAX_TERMINAL_LINES) {
              chunks.splice(0, chunks.length - MAX_TERMINAL_LINES);
            }
          }
          if (terminalRafRef.current === null) {
            terminalRafRef.current = window.requestAnimationFrame(() => {
              terminalRafRef.current = null;
              const pending = terminalBufferRef.current;
              if (pending.size === 0) return;
              const drained = Array.from(pending.entries());
              pending.clear();
              setShells((prev) =>
                prev.map((sh) => {
                  const match = drained.find(([id]) => id === sh.id);
                  if (!match) return sh;
                  const incoming = match[1];
                  const nextLines = sh.lines.slice();
                  for (const chunk of incoming) {
                    nextLines.push({
                      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                      stream: chunk.stream,
                      data: chunk.data,
                    });
                  }
                  return {
                    ...sh,
                    lines: trimTerminalLines(nextLines),
                  };
                }),
              );
            });
          }
          break;
        }
        case 'terminal:exit': {
          const pendingForTerm = terminalBufferRef.current.get(evt.terminalId);
          if (pendingForTerm) terminalBufferRef.current.delete(evt.terminalId);
          setShells((prev) =>
            prev.map((sh) =>
              sh.id === evt.terminalId
                ? {
                    ...sh,
                    running: false,
                    lines: trimTerminalLines([
                      ...sh.lines,
                      ...(pendingForTerm ?? []).map((c) => ({
                        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                        stream: c.stream,
                        data: c.data,
                      })),
                      {
                        id: `${Date.now()}-exit`,
                        stream: 'system' as const,
                        data: `[process exited with code ${evt.code ?? 0}]\n`,
                      },
                    ]),
                  }
                : sh,
            ),
          );
          break;
        }
      }
    };

    const socket = new HarnessSocket(
      handleEvent,
      setWsConnected,
      () => {
        setPasswordInput('');
        setAuthError('Session expired. Please sign in again.');
        setAuthState({ checked: true, required: true, authed: false, loadError: '' });
      },
      () => {
        // Any interactive shell stream was tied to the dropped socket; clear stuck spinners.
        setShells((prev) =>
          prev.some((sh) => sh.running)
            ? prev.map((sh) =>
                sh.running
                  ? {
                      ...sh,
                      running: false,
                      lines: [
                        ...sh.lines,
                        {
                          id: `${Date.now()}-reconnect`,
                          stream: 'system',
                          data: '[connection restored — previous shell stream ended]\n',
                        },
                      ],
                    }
                  : sh,
              )
            : prev,
        );
        void syncAppStateRef.current({ force: true });
      },
    );
    socketRef.current = socket;
    socket.connect();
    return () => {
      if (deltaRafRef.current !== null) {
        window.cancelAnimationFrame(deltaRafRef.current);
        deltaRafRef.current = null;
      }
      if (deltaFallbackTimerRef.current !== null) {
        window.clearTimeout(deltaFallbackTimerRef.current);
        deltaFallbackTimerRef.current = null;
      }
      if (terminalRafRef.current !== null) {
        window.cancelAnimationFrame(terminalRafRef.current);
        terminalRafRef.current = null;
      }
      deltaBufferRef.current.clear();
      terminalBufferRef.current.clear();
      socket.dispose();
    };
  }, [
    authState.checked,
    authState.authed,
    flushDeltaBuffer,
    reconcileSessionFromServer,
    refreshQuota,
    refreshSwarm,
  ]);

  // Silent full-state reconciliation for background/foreground resume, tab refocus,
  // bfcache restoration, network recovery, and WebSocket reconnects.
  const syncAppState = useCallback(
    async (opts?: { force?: boolean; isRetry?: boolean }) => {
      const force = Boolean(opts?.force);
      const isRetry = Boolean(opts?.isRetry);

      if (resyncRetryTimerRef.current !== null) {
        window.clearTimeout(resyncRetryTimerRef.current);
        resyncRetryTimerRef.current = null;
      }

      if (resyncInFlightRef.current) {
        if (force) resyncQueuedRef.current = true;
        return;
      }

      if (!force && Date.now() - lastResyncCompletedAtRef.current < 1_000) {
        return;
      }

      const auth = authStateRef.current;
      if (!auth.checked) {
        await checkAuthStatus();
        return;
      }

      if (auth.required && !auth.authed) {
        // Silently check whether the user signed in from another tab without disturbing password input.
        try {
          const st = await api.authStatus();
          if (st.authenticated) {
            setAuthError('');
            setPasswordInput('');
            setAuthState({ checked: true, required: st.required, authed: true, loadError: '' });
            await bootstrapData();
          }
        } catch {
          // stay on auth screen
        }
        return;
      }

      resyncInFlightRef.current = true;
      let coreFailed = false;
      let turnCompletedWhileAway = false;

      try {
        const targetSessionId = activeSessionIdRef.current;
        const prevActiveStatus = targetSessionId
          ? sessionsRef.current[targetSessionId]?.status
          : undefined;

        const [rtRes, wsRes, summariesRes, secretsRes] = await Promise.allSettled([
          api.getRuntime(),
          api.listWorkspaces(),
          api.listSessions(),
          api.listPendingSecrets(),
        ]);

        if (rtRes.status === 'fulfilled') {
          setRuntime(rtRes.value);
          if (rtRes.value.authMethod) setAuthMethod(rtRes.value.authMethod);
        } else {
          coreFailed = true;
        }

        if (wsRes.status === 'fulfilled') {
          const wsList = wsRes.value;
          setWorkspaces(wsList);
          if (wsList.length > 0) {
            setActiveWorkspaceId((prev) =>
              prev && wsList.some((w) => w.id === prev) ? prev : wsList[0].id,
            );
          }
        }

        if (secretsRes.status === 'fulfilled') {
          setPendingSecrets(secretsRes.value);
        }

        let liveIds: Set<string> | null = null;
        let serverSummaries: SessionSummary[] | null = null;
        let resolvedActiveId = targetSessionId;

        if (summariesRes.status === 'fulfilled') {
          serverSummaries = summariesRes.value;
          liveIds = new Set(serverSummaries.map((s) => s.id));

          // Preserve optimistic `running` status for any in-flight prompt send not yet on server.
          const mergedSummaries = serverSummaries.map((sum) => {
            if (sum.status === 'idle' && pendingOptimisticRef.current[sum.id]?.length) {
              return { ...sum, status: 'running' as const };
            }
            return sum;
          });
          setSessionSummaries(mergedSummaries);

          // Prune sessions deleted on the server while this tab was backgrounded.
          const staleIds = new Set<string>();
          for (const id of Object.keys(sessionsRef.current)) {
            if (!liveIds.has(id) && !discardingSessionsRef.current.has(id)) {
              staleIds.add(id);
            }
          }
          for (const id of openTabIdsRef.current) {
            if (!liveIds.has(id) && !discardingSessionsRef.current.has(id)) {
              staleIds.add(id);
            }
          }

          if (staleIds.size > 0) {
            for (const id of staleIds) {
              delete pendingOptimisticRef.current[id];
              delete lastServerUpdatedAtRef.current[id];
              delete configReqSeqRef.current[id];
              delete swarmReqSeqRef.current[id];
              delete swarmFallbackAtRef.current[id];
              pruneLoadedToolDetailsForSession(id);
              clearComposerDraft(id);
              clearInFlightDrafts(id);
              clearTimelineSessionState(id);
              for (const key of deltaBufferRef.current.keys()) {
                if (key.startsWith(`${id}\0`)) {
                  deltaBufferRef.current.delete(key);
                }
              }
            }
            const pruneByKey = <T,>(prev: Record<string, T>): Record<string, T> => {
              let changed = false;
              const copy = { ...prev };
              for (const id of staleIds) {
                if (id in copy) {
                  delete copy[id];
                  changed = true;
                }
              }
              return changed ? copy : prev;
            };
            setAttachmentsByKey(pruneByKey);
            setImagesByKey(pruneByKey);
            setQuotesByKey(pruneByKey);
            sessionLruRef.current = sessionLruRef.current.filter((id) => !staleIds.has(id));
            setSessionsById((prev) => {
              let changed = false;
              const copy = { ...prev };
              for (const id of staleIds) {
                if (id in copy) {
                  delete copy[id];
                  changed = true;
                }
              }
              return changed ? copy : prev;
            });
            setSwarmBySession((prev) => {
              let changed = false;
              const copy = { ...prev };
              for (const id of staleIds) {
                if (id in copy) {
                  delete copy[id];
                  changed = true;
                }
              }
              return changed ? copy : prev;
            });
            setOpenTabIds((prev) => prev.filter((id) => !staleIds.has(id)));
          }

          const currentActive = activeSessionIdRef.current;
          if (currentActive && staleIds.has(currentActive)) {
            const fallbackId =
              openTabIdsRef.current.find((id) => !staleIds.has(id) && liveIds!.has(id)) ??
              serverSummaries.find((s) => !s.archived)?.id ??
              null;
            resolvedActiveId = fallbackId;
            setActiveSessionId(fallbackId);
            if (fallbackId) {
              openSessionTab(fallbackId);
            }
          } else if (
            !currentActive &&
            openTabIdsRef.current.length === 0 &&
            Object.keys(sessionsRef.current).length === 0
          ) {
            // Recover gracefully if initial bootstrap was interrupted while offline.
            const firstActive = serverSummaries.find((s) => !s.archived);
            if (firstActive) {
              resolvedActiveId = firstActive.id;
              setActiveSessionId(firstActive.id);
              setOpenTabIds(serverSummaries.filter((s) => !s.archived).slice(0, 4).map((s) => s.id));
            }
          }
        } else {
          coreFailed = true;
        }

        // Only re-fetch the active session if it isn't cached, is active/streaming, or its summary changed.
        let freshActiveSession: Session | null = null;
        if (resolvedActiveId) {
          const stillExists = liveIds === null || liveIds.has(resolvedActiveId);
          if (stillExists && !discardingSessionsRef.current.has(resolvedActiveId)) {
            const cached = sessionsRef.current[resolvedActiveId];
            const summary = serverSummaries?.find((s) => s.id === resolvedActiveId);
            const cachedPendingCount = cached
              ? cached.pendingPermissions.filter((p) => !p.resolved).length
              : 0;
            const activeNeedsFetch =
              !cached ||
              cached.status === 'running' ||
              cached.status === 'compacting' ||
              cached.status === 'waiting_permission' ||
              !summary ||
              summary.updatedAt > cached.updatedAt ||
              summary.status !== cached.status ||
              summary.numTurns !== cached.numTurns ||
              summary.totalTokens !== cached.cumulativeUsage.totalTokens ||
              summary.pendingPermissionCount !== cachedPendingCount ||
              summary.title !== cached.title;

            if (activeNeedsFetch && activeSessionIdRef.current === resolvedActiveId) {
              const fresh = await loadSessionForView(resolvedActiveId, { silent: Boolean(cached) });
              if (fresh) {
                freshActiveSession = fresh;
                if (
                  resolvedActiveId === targetSessionId &&
                  (prevActiveStatus === 'running' || prevActiveStatus === 'waiting_permission') &&
                  fresh.status === 'idle'
                ) {
                  turnCompletedWhileAway = true;
                }
              } else if (!cached && activeSessionIdRef.current === resolvedActiveId) {
                coreFailed = true;
              }
            }
          }
        }

        // Refresh contextual surfaces silently without interrupting edits or showing spinners.
        void refreshQuota(turnCompletedWhileAway, { silent: true });

        if (resolvedActiveId) {
          const activeSess =
            (freshActiveSession?.id === resolvedActiveId ? freshActiveSession : undefined) ??
            sessionsRef.current[resolvedActiveId];
          const shouldSyncSwarm =
            rightSurfaceRef.current === 'swarm' ||
            Boolean(swarmBySessionRef.current[resolvedActiveId]) ||
            Boolean(activeSess?.turns.some((t) => t.subagents.length > 0));
          if (shouldSyncSwarm) {
            void refreshSwarm(resolvedActiveId, { silent: true });
          }
        }

        if (activePageRef.current === 'stats') {
          void refreshStats({ silent: true });
        }
        if (activePageRef.current === 'skills' && activeCwdRef.current) {
          void refreshExtensions(activeCwdRef.current);
        }

        if (
          rightSurfaceRef.current === 'notes' &&
          activeWorkspaceRef.current?.id &&
          noteSaveTimerRef.current === null &&
          !noteSavingRef.current
        ) {
          const wsId = activeWorkspaceRef.current.id;
          void api
            .getNote(wsId)
            .then((res) => {
              if (
                activeWorkspaceRef.current?.id === wsId &&
                noteSaveTimerRef.current === null &&
                !noteSavingRef.current &&
                res.updatedAt !== noteUpdatedAtRef.current
              ) {
                setNoteContent(res.content);
                setNoteUpdatedAt(res.updatedAt);
              }
            })
            .catch(() => {});
        }

        if (settingsOpenRef.current) {
          void api.getCliSettings().then(setCliSettings).catch(() => {});
          void api.getUpdatesStatus().then(setUpdatesStatus).catch(() => {});
        }

        setResumeSyncNonce((n) => n + 1);

        if (!coreFailed) {
          lastResyncCompletedAtRef.current = Date.now();
        } else if (
          !isRetry &&
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible' &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          // Mobile radios often finish waking 0.5-1.5s after `visibilitychange`; retry once.
          resyncRetryTimerRef.current = window.setTimeout(() => {
            resyncRetryTimerRef.current = null;
            if (document.visibilityState === 'visible') {
              void syncAppStateRef.current({ force: true, isRetry: true });
            }
          }, 1_500);
        }
      } finally {
        resyncInFlightRef.current = false;
        if (resyncQueuedRef.current) {
          resyncQueuedRef.current = false;
          void syncAppStateRef.current({ force: true });
        }
      }
    },
    [
      bootstrapData,
      checkAuthStatus,
      loadSessionForView,
      openSessionTab,
      pruneLoadedToolDetailsForSession,
      refreshExtensions,
      refreshQuota,
      refreshStats,
      refreshSwarm,
    ],
  );
  syncAppStateRef.current = syncAppState;

  // Cancel any pending mobile-wake retry timer when hidden again or unmounted.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden' && resyncRetryTimerRef.current !== null) {
        window.clearTimeout(resyncRetryTimerRef.current);
        resyncRetryTimerRef.current = null;
      }
    };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      if (resyncRetryTimerRef.current !== null) {
        window.clearTimeout(resyncRetryTimerRef.current);
        resyncRetryTimerRef.current = null;
      }
    };
  }, []);

  // Auto-update app state & verify WebSocket liveness whenever the tab/app returns from
  // background, refocuses, restores from bfcache, unfreezes, or regains connectivity.
  useAppResume((evt) => {
    // Re-sync mobile visual viewport height (iOS keyboard may have dismissed while backgrounded).
    const vv = window.visualViewport;
    if (vv && window.matchMedia(MOBILE_QUERY).matches) {
      document.documentElement.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
      if (vv.offsetTop > 0) window.scrollTo(0, 0);
    }

    if (authStateRef.current.checked && authStateRef.current.authed) {
      socketRef.current?.verifyOrReconnect({ forceProbe: evt.strong });
    }
    void syncAppStateRef.current({ force: evt.strong });
  });

  useEffect(() => {
    if (!activeCwd) return;
    void refreshExtensions(activeCwd);
  }, [activeCwd, refreshExtensions]);

  // Refresh page data when navigating
  useEffect(() => {
    if (activePage === 'stats') void refreshStats();
    if (activePage === 'skills') void refreshExtensions(activeCwd);
  }, [activePage, activeCwd, refreshStats, refreshExtensions]);

  const isDiscardableEmptySession = useCallback((sessionId: string | null | undefined): boolean => {
    if (!sessionId) return false;
    if (discardingSessionsRef.current.has(sessionId)) return false;
    if (pendingOptimisticRef.current[sessionId]?.length) return false;

    const session = sessionsRef.current[sessionId];
    const summary = sessionSummariesRef.current.find((s) => s.id === sessionId);
    if (!session && !summary) return false;

    const numTurns = session
      ? Math.max(session.numTurns, session.turns.length)
      : (summary?.numTurns ?? 0);
    if (numTurns > 0) return false;

    const status = session?.status ?? summary?.status ?? 'idle';
    if (status !== 'idle') return false;

    if (session?.queuedPrompts && session.queuedPrompts.length > 0) return false;
    if (session?.pinned || summary?.pinned) return false;
    if (session?.archived || summary?.archived) return false;
    if (session?.parentSessionId) return false;

    const title = (session?.title ?? summary?.title ?? '').trim();
    if (title && title !== 'New session') return false;

    if (getComposerDraft(sessionId).trim().length > 0) return false;
    if (hasInFlightDraft(sessionId)) return false;
    if ((attachmentsByKeyRef.current[sessionId]?.length ?? 0) > 0) return false;
    if ((imagesByKeyRef.current[sessionId]?.length ?? 0) > 0) return false;
    if ((quotesByKeyRef.current[sessionId]?.length ?? 0) > 0) return false;

    return true;
  }, []);

  const discardEmptySession = useCallback(
    (sessionId: string) => {
      if (!isDiscardableEmptySession(sessionId)) return;
      discardingSessionsRef.current.add(sessionId);

      delete pendingOptimisticRef.current[sessionId];
      delete lastServerUpdatedAtRef.current[sessionId];
      delete configReqSeqRef.current[sessionId];
      delete swarmReqSeqRef.current[sessionId];
      delete swarmFallbackAtRef.current[sessionId];
      pruneLoadedToolDetailsForSession(sessionId);
      sessionLruRef.current = sessionLruRef.current.filter((id) => id !== sessionId);
      clearComposerDraft(sessionId);
      clearInFlightDrafts(sessionId);
      clearTimelineSessionState(sessionId);
      setSessionSummaries((prev) => prev.filter((s) => s.id !== sessionId));
      setOpenTabIds((prev) => prev.filter((id) => id !== sessionId));
      setSessionsById((prev) => {
        if (!(sessionId in prev)) return prev;
        const copy = { ...prev };
        delete copy[sessionId];
        return copy;
      });
      setSwarmBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const copy = { ...prev };
        delete copy[sessionId];
        return copy;
      });
      setActiveSessionId((prev) => (prev === sessionId ? null : prev));

      void api
        .deleteSession(sessionId)
        .catch(() => {
          // Ignore if already deleted on server
        })
        .finally(() => {
          discardingSessionsRef.current.delete(sessionId);
        });
    },
    [isDiscardableEmptySession],
  );

  // Auto-discard untouched empty new sessions when switching away to another session or leaving chat
  const prevActiveSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    const prevId = prevActiveSessionIdRef.current;
    prevActiveSessionIdRef.current = activeSessionId;
    if (prevId && prevId !== activeSessionId) {
      discardEmptySession(prevId);
    }
  }, [activeSessionId, discardEmptySession]);

  const prevActivePageRef = useRef<ActivePage>(activePage);
  useEffect(() => {
    const prevPage = prevActivePageRef.current;
    prevActivePageRef.current = activePage;
    if (prevPage === 'chat' && activePage !== 'chat' && activeSessionIdRef.current) {
      discardEmptySession(activeSessionIdRef.current);
    }
  }, [activePage, discardEmptySession]);

  const handleSelectSession = useCallback(
    async (id: string) => {
      const cached = sessionsRef.current[id];
      const summary = sessionSummariesRef.current.find((s) => s.id === id);

      setActiveSessionId(id);
      setActivePage('chat');
      const wsId = cached?.workspaceId ?? summary?.workspaceId;
      if (wsId) setActiveWorkspaceId(wsId);
      openSessionTab(id);
      touchAndEvictBrowserSessions(id);

      const cachedPendingCount = cached
        ? cached.pendingPermissions.filter((p) => !p.resolved).length
        : 0;
      const needsRefresh =
        !cached ||
        cached.status === 'running' ||
        cached.status === 'compacting' ||
        cached.status === 'waiting_permission' ||
        Boolean(
          summary &&
            (summary.updatedAt > cached.updatedAt ||
              summary.status !== cached.status ||
              summary.numTurns !== cached.numTurns ||
              summary.totalTokens !== cached.cumulativeUsage.totalTokens ||
              summary.pendingPermissionCount !== cachedPendingCount ||
              summary.title !== cached.title),
        );

      if (needsRefresh) {
        await loadSessionForView(id);
      } else {
        if (activeSessionFetchRef.current && activeSessionFetchRef.current.sessionId !== id) {
          activeSessionFetchRef.current.controller.abort();
        }
        setLoadingSessionId(null);
        setSessionLoadError((prev) => (prev && prev.sessionId === id ? null : prev));
      }
    },
    [loadSessionForView, openSessionTab, touchAndEvictBrowserSessions],
  );

  const handleRetryLoadSession = useCallback(() => {
    const id = activeSessionIdRef.current;
    if (id) {
      void loadSessionForView(id, { force: true });
    }
  }, [loadSessionForView]);

  const handleNewSession = useCallback(
    async (workspaceIdOverride?: string) => {
      const curSession = activeSessionIdRef.current
        ? sessionsRef.current[activeSessionIdRef.current]
        : undefined;
      const ws =
        workspaces.find((w) => w.id === workspaceIdOverride) ??
        activeWorkspaceRef.current ??
        workspaces[0];

      // Reuse the current untouched empty session if it is already in the target workspace
      if (
        curSession &&
        (!ws?.id || curSession.workspaceId === ws.id) &&
        isDiscardableEmptySession(curSession.id)
      ) {
        openSessionTab(curSession.id);
        setActivePage('chat');
        setSidebarOpen(false);
        window.requestAnimationFrame(() => {
          document.getElementById('prompt-composer')?.focus();
        });
        return;
      }

      const created = await api.createSession({
        workspaceId: ws?.id,
        cwd: ws?.path,
        model: curSession?.model,
        effort: curSession?.effort,
        mode: curSession?.mode,
      });
      lastServerUpdatedAtRef.current[created.id] = created.updatedAt;
      setSessionsById((prev) => ({ ...prev, [created.id]: created }));
      syncSummaryFromSession(created);
      setActiveSessionId(created.id);
      openSessionTab(created.id);
      setActivePage('chat');
      setSidebarOpen(false);
    },
    [workspaces, openSessionTab, syncSummaryFromSession, isDiscardableEmptySession],
  );

  const handleCloseTab = useCallback(
    (id: string) => {
      const nextTabs = openTabIdsRef.current.filter((t) => t !== id);
      setOpenTabIds(nextTabs);
      const closingActive = activeSessionIdRef.current === id;
      const nextActiveId = closingActive
        ? nextTabs[nextTabs.length - 1] ?? null
        : activeSessionIdRef.current;
      if (closingActive) {
        setActiveSessionId(nextActiveId);
        if (nextActiveId && !sessionsRef.current[nextActiveId]) {
          void loadSessionForView(nextActiveId);
        } else if (!nextActiveId) {
          activeSessionFetchRef.current?.controller.abort();
          setLoadingSessionId(null);
          setSessionLoadError(null);
        }
      }
      discardEmptySession(id);
      touchAndEvictBrowserSessions(nextActiveId);
    },
    [discardEmptySession, loadSessionForView, touchAndEvictBrowserSessions],
  );

  const ensureActiveSession = useCallback(async (): Promise<Session> => {
    const curId = activeSessionIdRef.current;
    if (curId && sessionsRef.current[curId]) {
      return sessionsRef.current[curId];
    }
    if (curId && sessionSummariesRef.current.some((s) => s.id === curId)) {
      const loaded = await loadSessionForView(curId);
      if (loaded) return loaded;
      if (sessionsRef.current[curId]) return sessionsRef.current[curId];
      throw new Error('Selected session failed to load. Please retry opening it.');
    }
    const ws = activeWorkspaceRef.current;
    const created = await api.createSession({ workspaceId: ws?.id, cwd: ws?.path });
    lastServerUpdatedAtRef.current[created.id] = created.updatedAt;
    setSessionsById((prev) => ({ ...prev, [created.id]: created }));
    syncSummaryFromSession(created);
    setActiveSessionId(created.id);
    safeSessionStorageSet(ACTIVE_SESSION_STORAGE_KEY, created.id);
    openSessionTab(created.id);
    return created;
  }, [loadSessionForView, openSessionTab, syncSummaryFromSession]);

  const sendTextPrompt = useCallback(
    async (text: string, attachedFiles?: string[], attachedImages?: ImageAttachment[]) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const target = await ensureActiveSession();
      const updated = await api.sendPrompt(target.id, trimmed, attachedFiles, attachedImages);
      reconcileSessionFromServer(updated);
    },
    [ensureActiveSession, reconcileSessionFromServer],
  );

  const handleSendComposer = useCallback(
    async (behavior: 'send' | 'queue' | 'steer' = 'send', text = '') => {
      const trimmedText = text.trim();
      const attached = [...attachmentsRef.current];
      const attachedImgs = [...imagesRef.current];
      const attachedQuotes = [...quotesRef.current];
      if (!trimmedText && attachedImgs.length === 0 && attachedQuotes.length === 0) return;

      const effectivePrompt =
        trimmedText ||
        (attachedImgs.length > 0 && attachedQuotes.length === 0
          ? 'Please inspect the attached image(s).'
          : attachedQuotes.length > 0 && attachedImgs.length === 0
            ? 'Please review the attached file(s).'
            : 'Please inspect the attached file(s).');
      const sentDraftKey = activeDraftKeyRef.current;
      let inFlightKey = sentDraftKey;
      const inFlightToken = stashInFlightDraft(sentDraftKey, text);
      setAttachmentsByKey((prev) => {
        if (!(sentDraftKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[sentDraftKey];
        return copy;
      });
      setImagesByKey((prev) => {
        if (!(sentDraftKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[sentDraftKey];
        return copy;
      });
      setQuotesByKey((prev) => {
        if (!(sentDraftKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[sentDraftKey];
        return copy;
      });

      const restoreFailedSend = (restoreKey: string) => {
        const restoredText = restoreInFlightDraft(restoreKey, inFlightToken, text);
        if (restoredText) {
          setExternalDraft({
            text: restoredText,
            mode: 'replace',
            nonce: externalDraftNonceRef.current++,
            targetDraftKey: restoreKey,
            onlyIfEmpty: true,
          });
        }
        if (attached.length > 0) {
          setAttachmentsByKey((prev) => {
            const cur = prev[restoreKey] ?? [];
            return {
              ...prev,
              [restoreKey]: [...attached, ...cur.filter((p) => !attached.includes(p))],
            };
          });
        }
        if (attachedImgs.length > 0) {
          setImagesByKey((prev) => {
            const cur = prev[restoreKey] ?? [];
            const ids = new Set(attachedImgs.map((i) => i.id));
            return {
              ...prev,
              [restoreKey]: [...attachedImgs, ...cur.filter((i) => !ids.has(i.id))],
            };
          });
        }
        if (attachedQuotes.length > 0) {
          setQuotesByKey((prev) => {
            const cur = prev[restoreKey] ?? [];
            const ids = new Set(attachedQuotes.map((q) => q.id));
            return {
              ...prev,
              [restoreKey]: [...attachedQuotes, ...cur.filter((q) => !ids.has(q.id))],
            };
          });
        }
      };

      let targetSession = activeSessionIdRef.current
        ? sessionsRef.current[activeSessionIdRef.current]
        : undefined;
      if (!targetSession) {
        try {
          targetSession = await ensureActiveSession();
        } catch (err) {
          restoreFailedSend(sentDraftKey);
          pushToast(err instanceof Error ? err.message : 'Failed to create session', 'error');
          return;
        }
      }
      const targetId = targetSession.id;
      if (inFlightKey !== targetId) {
        moveInFlightDraft(inFlightKey, targetId, inFlightToken);
        inFlightKey = targetId;
      }

      if (behavior === 'queue') {
        try {
          const updated = await api.enqueuePrompt(
            targetId,
            effectivePrompt,
            attached,
            attachedImgs,
            attachedQuotes,
          );
          commitInFlightDraft(inFlightKey, inFlightToken);
          pushToast('Message queued — will send automatically when the current turn finishes.', 'info');
          reconcileSessionFromServer(updated);
        } catch (err) {
          restoreFailedSend(targetId);
          pushToast(err instanceof Error ? err.message : 'Failed to queue message', 'error');
        }
        return;
      }

      // Non-interrupting inline soft steer on an active streaming assistant turn:
      // keep the current turn alive and attach an optimistic steered directive inline.
      if (behavior === 'steer') {
        const activeStreamingTurn = [...targetSession.turns]
          .reverse()
          .find((t) => t.role === 'assistant' && t.status === 'streaming');
        if (
          activeStreamingTurn &&
          (targetSession.status === 'running' || targetSession.status === 'waiting_permission')
        ) {
          const optSteerId = `${OPT_STEER_PREFIX}${optimisticSeqRef.current++}`;
          const now = Date.now();
          const waitingPerm = targetSession.status === 'waiting_permission';
          const optSteer: SteeredMessage = {
            id: optSteerId,
            content: effectivePrompt,
            ...(attached.length > 0 ? { attachments: attached } : {}),
            ...(attachedImgs.length > 0 ? { images: attachedImgs } : {}),
            ...(attachedQuotes.length > 0 ? { quotes: attachedQuotes } : {}),
            createdAt: now,
            status: waitingPerm ? 'pending_permission' : 'delivered',
            ...(!waitingPerm ? { deliveredAt: now } : {}),
          };

          setSessionsById((prev) => {
            const cur = prev[targetId];
            if (!cur) return prev;
            return {
              ...prev,
              [targetId]: {
                ...cur,
                turns: cur.turns.map((t) =>
                  t.id === activeStreamingTurn.id
                    ? { ...t, steeredMessages: [...(t.steeredMessages ?? []), optSteer] }
                    : t,
                ),
              },
            };
          });

          pushToast(
            waitingPerm
              ? 'Steering message queued — will be delivered as soon as you answer the prompt.'
              : 'Steering message delivered — agent will read it at the next step without interrupting.',
            'info',
          );

          try {
            const updated = await api.steerPrompt(
              targetId,
              effectivePrompt,
              attached,
              attachedImgs,
              attachedQuotes,
            );
            commitInFlightDraft(inFlightKey, inFlightToken);
            // Strip our optimistic steer marker before reconciling so server-authoritative entries take over cleanly.
            setSessionsById((prev) => {
              const cur = prev[targetId];
              if (!cur) return prev;
              return {
                ...prev,
                [targetId]: {
                  ...cur,
                  turns: cur.turns.map((t) =>
                    t.id === activeStreamingTurn.id && t.steeredMessages?.some((m) => m.id === optSteerId)
                      ? { ...t, steeredMessages: t.steeredMessages.filter((m) => m.id !== optSteerId) }
                      : t,
                  ),
                },
              };
            });
            reconcileSessionFromServer(updated);
          } catch (err) {
            restoreFailedSend(targetId);
            setSessionsById((prev) => {
              const cur = prev[targetId];
              if (!cur) return prev;
              return {
                ...prev,
                [targetId]: {
                  ...cur,
                  turns: cur.turns.map((t) =>
                    t.id === activeStreamingTurn.id && t.steeredMessages?.some((m) => m.id === optSteerId)
                      ? { ...t, steeredMessages: t.steeredMessages.filter((m) => m.id !== optSteerId) }
                      : t,
                  ),
                },
              };
            });
            pushToast(err instanceof Error ? err.message : 'Failed to steer turn', 'error');
          }
          return;
        }
      }

      // Immediate optimistic user turn + streaming assistant placeholder for 'send' (or fallback 'steer' when idle)
      const seq = optimisticSeqRef.current++;
      const optUserId = `${OPT_TURN_PREFIX}user_${seq}`;
      const optAssistantId = `${OPT_TURN_PREFIX}assistant_${seq}`;
      const now = Date.now();
      const prevStatus: SessionStatus = targetSession.status;

      const optUserTurn: MessageTurn = {
        id: optUserId,
        role: 'user',
        content: effectivePrompt,
        toolCalls: [],
        subagents: [],
        ...(attached.length > 0 ? { attachments: attached } : {}),
        ...(attachedImgs.length > 0 ? { images: attachedImgs } : {}),
        ...(attachedQuotes.length > 0 ? { quotes: attachedQuotes } : {}),
        model: targetSession.model,
        effort: targetSession.effort,
        mode: targetSession.mode,
        status: 'done',
        createdAt: now,
        finishedAt: now,
      };
      const optAssistantTurn: MessageTurn = {
        id: optAssistantId,
        role: 'assistant',
        content: '',
        thinking: '',
        toolCalls: [],
        subagents: [],
        model: targetSession.model,
        effort: targetSession.effort,
        mode: targetSession.mode,
        status: 'streaming',
        createdAt: now,
      };

      const pendingEntry: PendingOptimisticSend = {
        optUserId,
        optAssistantId,
        prompt: effectivePrompt,
      };
      pendingOptimisticRef.current[targetId] = [
        ...(pendingOptimisticRef.current[targetId] ?? []),
        pendingEntry,
      ];

      const prevTitle = targetSession.title;
      const optimisticTitle =
        targetSession.numTurns === 0 &&
        (prevTitle === 'New session' || !prevTitle)
          ? deriveOptimisticTitle(effectivePrompt)
          : prevTitle;

      setSessionsById((prev) => {
        const cur = prev[targetId];
        if (!cur) return prev;
        return {
          ...prev,
          [targetId]: {
            ...cur,
            title: optimisticTitle,
            status: 'running',
            numTurns: cur.numTurns + 1,
            turns: [...cur.turns, optUserTurn, optAssistantTurn],
          },
        };
      });
      setSessionSummaries((prev) =>
        prev.map((sum) =>
          sum.id === targetId
            ? { ...sum, title: optimisticTitle, status: 'running', numTurns: sum.numTurns + 1 }
            : sum,
        ),
      );

      if (behavior === 'steer') {
        pushToast('Steering active turn with new instruction.', 'info');
      }

      try {
        const updated =
          behavior === 'steer'
            ? await api.steerPrompt(targetId, effectivePrompt, attached, attachedImgs, attachedQuotes)
            : await api.sendPrompt(targetId, effectivePrompt, attached, attachedImgs, attachedQuotes);

        commitInFlightDraft(inFlightKey, inFlightToken);

        // If WS turn:added hasn't consumed this optimistic pair yet, consume it now for HTTP reconciliation
        const currentPending = pendingOptimisticRef.current[targetId];
        let consumed: Set<string> | undefined;
        if (currentPending?.some((p) => p.optUserId === optUserId)) {
          const rest = currentPending.filter((p) => p.optUserId !== optUserId);
          if (rest.length > 0) {
            pendingOptimisticRef.current[targetId] = rest;
          } else {
            delete pendingOptimisticRef.current[targetId];
          }
          consumed = new Set([optUserId, optAssistantId]);
        }
        reconcileSessionFromServer(updated, consumed);
      } catch (err) {
        restoreFailedSend(targetId);
        const currentPending = pendingOptimisticRef.current[targetId];
        if (currentPending) {
          const rest = currentPending.filter((p) => p.optUserId !== optUserId);
          if (rest.length > 0) {
            pendingOptimisticRef.current[targetId] = rest;
          } else {
            delete pendingOptimisticRef.current[targetId];
          }
        }
        setSessionsById((prev) => {
          const cur = prev[targetId];
          if (!cur) return prev;
          const remainingTurns = cur.turns.filter(
            (t) => t.id !== optUserId && t.id !== optAssistantId,
          );
          const hasOtherRunning = remainingTurns.some((t) => t.status === 'streaming');
          return {
            ...prev,
            [targetId]: {
              ...cur,
              ...(cur.title === optimisticTitle ? { title: prevTitle } : {}),
              turns: remainingTurns,
              numTurns: Math.max(0, cur.numTurns - 1),
              status: hasOtherRunning ? 'running' : prevStatus === 'running' ? 'idle' : prevStatus,
            },
          };
        });
        setSessionSummaries((prev) =>
          prev.map((sum) =>
            sum.id === targetId
              ? {
                  ...sum,
                  ...(sum.title === optimisticTitle ? { title: prevTitle } : {}),
                  numTurns: Math.max(0, sum.numTurns - 1),
                  status: prevStatus === 'running' ? 'idle' : prevStatus,
                }
              : sum,
          ),
        );
        pushToast(err instanceof Error ? err.message : 'Failed to send message', 'error');
      }
    },
    [ensureActiveSession, pushToast, reconcileSessionFromServer],
  );

  const handleExportActiveSession = useCallback(async () => {
    const id = activeSessionIdRef.current;
    if (!id) return;
    try {
      const res = await api.exportSession(id);
      const blob = new Blob([res.markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || `session-${id.slice(0, 8)}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      pushToast(`Exported ${res.filename}`, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Export failed', 'error');
    }
  }, [pushToast]);

  const handleOpenFileTarget = useCallback((rawPath: string, explicitLine?: number) => {
    const parsed = parseFileTarget(rawPath, explicitLine);
    if (!parsed.path) return;
    const target = resolveProjectPath(parsed.path, activeCwdRef.current || '');
    if (!target) return;
    setActivePage('chat');
    setRightSurface('files');
    setTargetFile({ ...target, line: parsed.line, nonce: Date.now() });
  }, []);

  const handleRunShellCommand = useCallback((cmd: string) => {
    const shellId = activeShellRef.current?.id ?? 'shell-1';
    setActivePage('chat');
    setRightSurface('terminal');
    setShells((prev) =>
      prev.map((sh) =>
        sh.id === shellId
          ? {
              ...sh,
              running: true,
              lines: [...sh.lines, { id: `${Date.now()}-cmd`, stream: 'system', data: `$ ${cmd}\n` }],
            }
          : sh,
      ),
    );
    socketRef.current?.send({
      type: 'terminal:exec',
      terminalId: shellId,
      cwd: activeCwdRef.current,
      command: cmd,
    });
  }, []);

  const handleAddShell = useCallback(() => {
    const num = nextShellNumRef.current++;
    const id = `shell-${num}`;
    setShells((prev) => [...prev, { id, name: `Shell ${num}`, lines: [], running: false }]);
    setActiveShellId(id);
  }, []);

  const handleCloseShell = useCallback((id: string) => {
    const current = shellsRef.current;
    if (current.length <= 1) return;
    socketRef.current?.send({ type: 'terminal:kill', terminalId: id });
    const next = current.filter((s) => s.id !== id);
    setShells(next);
    setActiveShellId((cur) => (cur === id && next[0] ? next[0].id : cur));
  }, []);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const handleStartResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      resizeCleanupRef.current?.();
      const startX = e.clientX;
      // Start from the drawn width: narrow windows cap the saved one.
      const startWidth = rightPanelRef.current?.offsetWidth ?? rightPanelWidth;
      let latestWidth = startWidth;
      const onMove = (ev: MouseEvent) => {
        const delta = startX - ev.clientX;
        latestWidth = Math.max(
          PANEL_MIN_WIDTH,
          Math.min(PANEL_MAX_WIDTH, window.innerWidth * 0.42, startWidth + delta),
        );
        // Mutate CSS custom property directly on DOM node to avoid 60fps React re-renders & localStorage writes during drag
        // (set on the column so the top bar beside the panel moves with it).
        workspaceColumnRef.current?.style.setProperty('--panel-w', `${latestWidth}px`);
      };
      const finish = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', finish);
        window.removeEventListener('blur', finish);
        resizeCleanupRef.current = null;
        if (latestWidth !== startWidth) {
          setRightPanelWidth(latestWidth);
        }
      };
      resizeCleanupRef.current = finish;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', finish);
      window.addEventListener('blur', finish);
    },
    [rightPanelWidth],
  );

  const handleUpdateSessionConfig = useCallback(
    async (patch: {
      model?: string;
      effort?: ReasoningEffort;
      mode?: ExecutionMode;
      injectUiGuidance?: boolean;
      autoCompaction?: SessionAutoCompactionOverride;
      autoCompactionThresholdPercent?: number | null;
    }) => {
      const targetId = activeSessionIdRef.current;
      if (!targetId) return;
      const prevSession = sessionsRef.current[targetId];
      if (!prevSession) return;

      const seq = (configReqSeqRef.current[targetId] ?? 0) + 1;
      configReqSeqRef.current[targetId] = seq;

      const prevMode = prevSession.mode;
      const optimisticSession: Session = {
        ...prevSession,
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(patch.injectUiGuidance !== undefined
          ? { injectUiGuidance: patch.injectUiGuidance }
          : {}),
        ...(patch.autoCompaction !== undefined ? { autoCompaction: patch.autoCompaction } : {}),
        ...(patch.autoCompactionThresholdPercent !== undefined
          ? {
              autoCompactionThresholdPercent:
                patch.autoCompactionThresholdPercent === null
                  ? undefined
                  : patch.autoCompactionThresholdPercent,
            }
          : {}),
      };

      setSessionsById((prev) => {
        const cur = prev[targetId];
        if (!cur) return prev;
        return {
          ...prev,
          [targetId]: {
            ...cur,
            ...(patch.model !== undefined ? { model: patch.model } : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
            ...(patch.injectUiGuidance !== undefined
              ? { injectUiGuidance: patch.injectUiGuidance }
              : {}),
          },
        };
      });
      syncSummaryFromSession(optimisticSession);

      try {
        const updated = await api.updateSession(targetId, patch);
        if (configReqSeqRef.current[targetId] !== seq) return;
        lastServerUpdatedAtRef.current[targetId] = Math.max(
          lastServerUpdatedAtRef.current[targetId] ?? 0,
          updated.updatedAt,
        );
        const hasPendingOpt = Boolean(pendingOptimisticRef.current[targetId]?.length);
        setSessionsById((prev) => {
          const cur = prev[targetId];
          if (!cur) return { ...prev, [updated.id]: updated };
          return {
            ...prev,
            [targetId]: {
              ...cur,
              model: updated.model,
              effort: updated.effort,
              mode: updated.mode,
              injectUiGuidance: updated.injectUiGuidance,
              pendingPermissions: updated.pendingPermissions,
              status: hasPendingOpt ? cur.status : updated.status,
              updatedAt: Math.max(cur.updatedAt, updated.updatedAt),
            },
          };
        });
        setSessionSummaries((prev) =>
          prev
            .map((sum) =>
              sum.id === targetId
                ? applySummaryPatch(sum, {
                    model: updated.model,
                    effort: updated.effort,
                    mode: updated.mode,
                    pendingPermissions: updated.pendingPermissions,
                    ...(hasPendingOpt ? {} : { status: updated.status }),
                    updatedAt: updated.updatedAt,
                  })
                : sum,
            )
            .sort((a, b) => b.updatedAt - a.updatedAt),
        );
        if (patch.mode && (patch.mode === 'turbo' || prevMode === 'turbo')) {
          void api.getCliSettings().then(setCliSettings).catch(() => {});
        }
      } catch (err) {
        if (configReqSeqRef.current[targetId] === seq) {
          setSessionsById((prev) => {
            const cur = prev[targetId];
            if (!cur) return prev;
            return {
              ...prev,
              [targetId]: {
                ...cur,
                ...(patch.model !== undefined ? { model: prevSession.model } : {}),
                ...(patch.effort !== undefined ? { effort: prevSession.effort } : {}),
                ...(patch.mode !== undefined ? { mode: prevSession.mode } : {}),
                ...(patch.injectUiGuidance !== undefined
                  ? { injectUiGuidance: prevSession.injectUiGuidance }
                  : {}),
              },
            };
          });
          syncSummaryFromSession(prevSession);
        }
        pushToast(err instanceof Error ? err.message : 'Failed to update session', 'error');
      }
    },
    [pushToast, syncSummaryFromSession],
  );

  // Lazy load full output/diff/parameters when a user expands a compact tool call
  const handleLoadToolDetails = useCallback(
    async (sessionId: string, turnId: string, toolId: string): Promise<ToolCallDetails | null> => {
      const key = `${sessionId}\0${turnId}\0${toolId}`;
      if (loadedToolDetailsRef.current.has(key)) {
        const cachedTc = sessionsRef.current[sessionId]?.turns
          .find((t) => t.id === turnId)
          ?.toolCalls.find((tc) => tc.id === toolId);
        if (cachedTc && cachedTc.status !== 'running' && cachedTc.status !== 'waiting_permission') {
          return {
            id: cachedTc.id,
            ...(cachedTc.output !== undefined ? { output: cachedTc.output } : {}),
            ...(cachedTc.diff !== undefined ? { diff: cachedTc.diff } : {}),
            ...(cachedTc.parameters !== undefined ? { parameters: cachedTc.parameters } : {}),
            ...(cachedTc.error !== undefined ? { error: cachedTc.error } : {}),
          };
        }
      }
      const existingPromise = inFlightToolDetailsRef.current.get(key);
      if (existingPromise) return existingPromise;

      const promise = api
        .getToolDetails(sessionId, turnId, toolId)
        .then((details) => {
          loadedToolDetailsRef.current.add(key);
          setSessionsById((prev) => {
            const s = prev[sessionId];
            if (!s) return prev;
            let changed = false;
            const turns = s.turns.map((t) => {
              if (t.id !== turnId) return t;
              let tcChanged = false;
              const toolCalls = t.toolCalls.map((tc) => {
                if (tc.id !== toolId) return tc;
                tcChanged = true;
                return {
                  ...tc,
                  ...(details.output !== undefined ? { output: details.output } : {}),
                  ...(details.diff !== undefined ? { diff: details.diff } : {}),
                  ...(details.parameters !== undefined ? { parameters: details.parameters } : {}),
                  ...(details.error !== undefined ? { error: details.error } : {}),
                };
              });
              if (!tcChanged) return t;
              changed = true;
              return { ...t, toolCalls };
            });
            if (!changed) return prev;
            return { ...prev, [sessionId]: { ...s, turns } };
          });
          return details;
        })
        .catch(() => null)
        .finally(() => {
          inFlightToolDetailsRef.current.delete(key);
        });

      inFlightToolDetailsRef.current.set(key, promise);
      return promise;
    },
    [],
  );

  // When live account models arrive, align an untouched session if its model is unavailable on this account.
  useEffect(() => {
    if (runtime?.modelsSource !== 'account' || !runtime.availableModels.length) return;
    if (!activeSession || activeSession.numTurns > 0) return;
    if (findModelDescriptor(runtime.availableModels, activeSession.model)) return;
    const fallbackModel = runtime.defaultModelId ?? runtime.availableModels[0]?.id;
    const fallbackEffort = runtime.defaultEffort ?? runtime.availableModels[0]?.defaultEffort;
    if (!fallbackModel) return;
    void api
      .updateSession(activeSession.id, { model: fallbackModel, effort: fallbackEffort })
      .then((updated) => {
        reconcileSessionFromServer(updated);
      })
      .catch(() => {});
  }, [runtime, activeSession, reconcileSessionFromServer]);

  // Memoized UI callbacks & derived props
  const models = useMemo(
    () => (runtime?.availableModels?.length ? runtime.availableModels : DEFAULT_MODELS),
    [runtime?.availableModels],
  );

  // Context gauge in the panel icons (updates mid-turn from `session:usage`).
  const contextUsedPct = useMemo(() => {
    if (!activeSession) return 0;
    const modelMeta = findModelDescriptor(models, activeSession.model);
    const ctx = estimateSessionContextUsage(activeSession, modelMeta?.contextWindow ?? 1_000_000);
    return ctx.size > 0 ? Math.min(100, (ctx.used / ctx.size) * 100) : 0;
  }, [activeSession, models]);
  const archivedSessions = useMemo(
    () => sessionSummaries.filter((s) => s.archived),
    [sessionSummaries],
  );
  const activeWorkspaceName = activeWorkspace?.name ?? 'Workspace';
  activeWorkspaceNameRef.current = activeWorkspaceName;

  const handleSwitchProfile = useCallback(
    async (profileId: string) => {
      if (switchingProfileRef.current || profileId === runtimeRef.current?.activeProfileId) return;
      setSwitchingProfile(true);
      try {
        const res = await api.activateProfile(profileId);
        setRuntime(res.runtime);
        if (res.runtime.authMethod) setAuthMethod(res.runtime.authMethod);
        void api.getCliSettings().then(setCliSettings).catch(() => undefined);
        void refreshExtensions(activeCwdRef.current);
        void refreshQuota(true);
        const target = res.profiles.find((p) => p.id === profileId);
        if (target) pushToast(`Switched account to ${target.name}`, 'info');
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Failed to switch account', 'error');
      } finally {
        setSwitchingProfile(false);
      }
    },
    [pushToast, refreshExtensions, refreshQuota],
  );

  const handleSwarmRefresh = useCallback(() => {
    const id = activeSessionIdRef.current;
    if (id) void refreshSwarm(id);
  }, [refreshSwarm]);

  const handleSwarmSnapshotUpdate = useCallback((snap: SwarmSnapshot) => {
    setSwarmBySession((prev) => ({ ...prev, [snap.sessionId]: snap }));
  }, []);

  const handleSwarmPrefillComposer = useCallback((text: string) => {
    setActivePage('chat');
    if (isMobileRef.current) setRightSurface(null);
    setRightExpanded(false);
    setExternalDraft({
      text,
      mode: 'replace',
      nonce: externalDraftNonceRef.current++,
    });
  }, []);

  const handleKillTerminalCommand = useCallback(() => {
    const shellId = activeShellIdRef.current;
    socketRef.current?.send({
      type: 'terminal:kill',
      terminalId: shellId,
    });
    setShells((prev) =>
      prev.map((sh) => (sh.id === shellId ? { ...sh, running: false } : sh)),
    );
  }, []);

  const handleClearTerminal = useCallback(() => {
    const shellId = activeShellIdRef.current;
    setShells((prev) =>
      prev.map((sh) => (sh.id === shellId ? { ...sh, lines: [] } : sh)),
    );
  }, []);

  const handleSaveNoteNowClick = useCallback(() => {
    void saveNoteNow();
  }, [saveNoteNow]);

  const toggleSurface = useCallback(
    (surface: ContextSurfaceId) => {
      setActivePage('chat');
      if (activePage === 'chat' && rightSurface === surface) {
        setRightSurface(null);
        setRightExpanded(false);
      } else {
        setRightSurface(surface);
      }
    },
    [activePage, rightSurface],
  );

  const handleCloseSidebar = useCallback(() => setSidebarOpen(false), []);
  const handleSelectPage = useCallback((p: ActivePage) => {
    if (p !== 'chat') setExternalDraft(null);
    setActivePage(p);
  }, []);
  const handleBackToChat = useCallback(() => setActivePage('chat'), []);
  const handleRenameSession = useCallback(
    (id: string, title: string) => {
      const clean = title.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!clean) return;
      const prevTitle =
        sessionsRef.current[id]?.title ??
        sessionSummariesRef.current.find((s) => s.id === id)?.title;
      if (prevTitle === clean) return;

      setSessionsById((prev) =>
        prev[id] ? { ...prev, [id]: { ...prev[id], title: clean } } : prev,
      );
      setSessionSummaries((prev) =>
        prev.map((s) => (s.id === id ? { ...s, title: clean } : s)),
      );

      void api
        .updateSession(id, { title: clean })
        .then((s) => {
          reconcileSessionFromServer(s);
        })
        .catch((err) => {
          if (prevTitle !== undefined) {
            setSessionsById((prev) =>
              prev[id] ? { ...prev, [id]: { ...prev[id], title: prevTitle } } : prev,
            );
            setSessionSummaries((prev) =>
              prev.map((s) => (s.id === id ? { ...s, title: prevTitle } : s)),
            );
          }
          pushToast(err instanceof Error ? err.message : 'Failed to rename session', 'error');
        });
    },
    [pushToast, reconcileSessionFromServer],
  );
  const handleTriggerRenameActiveSession = useCallback(() => {
    if (!activeSessionIdRef.current) return;
    setActivePage('chat');
    setRenameTriggerNonce((n) => n + 1);
  }, []);
  const handlePinSession = useCallback(
    (id: string, pinned: boolean) => {
      void api.updateSession(id, { pinned }).then((s) => {
        reconcileSessionFromServer(s);
      });
    },
    [reconcileSessionFromServer],
  );
  const handleArchiveSession = useCallback(
    (id: string) => {
      void api.updateSession(id, { archived: true }).then((s) => {
        reconcileSessionFromServer(s);
        handleCloseTab(id);
      });
    },
    [handleCloseTab, reconcileSessionFromServer],
  );
  const handleForkSession = useCallback(
    (id: string) => {
      void api.forkSession(id).then((forked) => {
        lastServerUpdatedAtRef.current[forked.id] = forked.updatedAt;
        setSessionsById((prev) => ({ ...prev, [forked.id]: forked }));
        syncSummaryFromSession(forked);
        setActiveSessionId(forked.id);
        openSessionTab(forked.id);
        setActivePage('chat');
      });
    },
    [openSessionTab, syncSummaryFromSession],
  );
  const handleDeleteSession = useCallback((id: string) => {
    const summary = sessionSummariesRef.current.find((s) => s.id === id);
    const full = sessionsRef.current[id];
    setPendingDeleteSession({
      id,
      title: summary?.title || full?.title || 'Untitled session',
      archived: summary?.archived ?? full?.archived,
    });
  }, []);

  const handleCancelDeleteSession = useCallback(() => {
    if (deletingSession) return;
    setPendingDeleteSession(null);
  }, [deletingSession]);

  const handleConfirmDeleteSession = useCallback(async () => {
    if (!pendingDeleteSession || deletingSession) return;
    const { id } = pendingDeleteSession;
    setDeletingSession(true);
    try {
      await api.deleteSession(id);
      clearComposerDraft(id);
      clearInFlightDrafts(id);
      clearTimelineSessionState(id);
      setAttachmentsByKey((prev) => {
        if (!(id in prev)) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      setImagesByKey((prev) => {
        if (!(id in prev)) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      setQuotesByKey((prev) => {
        if (!(id in prev)) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      setPendingDeleteSession(null);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to delete session', 'error');
    } finally {
      setDeletingSession(false);
    }
  }, [pendingDeleteSession, deletingSession, pushToast]);

  useEffect(() => {
    if (!pendingDeleteSession) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deletingSession) {
        setPendingDeleteSession(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pendingDeleteSession, deletingSession]);
  const handleOpenSettings = useCallback((tab?: SettingsTab) => {
    setSettingsTab(typeof tab === 'string' ? tab : undefined);
    setSettingsOpen(true);
    void api.getCliSettings().then(setCliSettings).catch(() => undefined);
  }, []);
  const handleCloseSettings = useCallback(() => setSettingsOpen(false), []);
  const handleOpenFolderPicker = useCallback(() => setFolderPickerOpen(true), []);
  const handleCloseFolderPicker = useCallback(() => setFolderPickerOpen(false), []);
  const handleAddWorkspace = useCallback(
    async (dirPath: string, name?: string) => {
      const added = await api.addWorkspace(dirPath, name);
      setWorkspaces((prev) => (prev.some((w) => w.id === added.id) ? prev : [...prev, added]));
      setActiveWorkspaceId(added.id);
      pushToast(`Added project "${added.name}"`, 'success');
    },
    [pushToast],
  );
  const handleOpenCommandPalette = useCallback(() => setPaletteOpen(true), []);
  const handleClosePalette = useCallback(() => setPaletteOpen(false), []);

  /** Open the Swarm Board side panel, optionally drilling into one worker. */
  const handleOpenSwarmBoard = useCallback(
    (workerId?: string) => {
      setActivePage('chat');
      setRightSurface('swarm');
      setSelectedSwarmWorkerId(workerId ?? null);
      const id = activeSessionIdRef.current;
      if (id) void refreshSwarm(id);
    },
    [refreshSwarm],
  );
  const handleOpenShortcuts = useCallback(() => setShortcutsOpen(true), []);
  const handleCloseShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const handleRefreshQuota = useCallback(() => void refreshQuota(true), [refreshQuota]);
  const handleNewSessionDefault = useCallback(() => void handleNewSession(), [handleNewSession]);
  const handleToggleRightPanel = useCallback(
    () => toggleSurface(rightSurface ?? lastSurface),
    [toggleSurface, rightSurface, lastSurface],
  );

  const handleForkFromTurn = useCallback(
    (turnId: string) => {
      const id = activeSessionIdRef.current;
      if (!id) return;
      void api.forkSession(id, turnId).then((forked) => {
        lastServerUpdatedAtRef.current[forked.id] = forked.updatedAt;
        setSessionsById((prev) => ({ ...prev, [forked.id]: forked }));
        syncSummaryFromSession(forked);
        setActiveSessionId(forked.id);
        openSessionTab(forked.id);
      });
    },
    [openSessionTab, syncSummaryFromSession],
  );

  const handleRewindToTurn = useCallback(
    (turnId: string) => {
      const id = activeSessionIdRef.current;
      if (!id) return;
      void api.rewindSession(id, turnId).then((rewound) => {
        delete pendingOptimisticRef.current[rewound.id];
        lastServerUpdatedAtRef.current[rewound.id] = rewound.updatedAt;
        for (const key of deltaBufferRef.current.keys()) {
          if (key.startsWith(`${rewound.id}\0`)) {
            deltaBufferRef.current.delete(key);
          }
        }
        setSessionsById((prev) => ({ ...prev, [rewound.id]: rewound }));
        syncSummaryFromSession(rewound);
      });
    },
    [syncSummaryFromSession],
  );

  const handleSubmitUiAnswer = useCallback(
    (summary: string) => {
      void sendTextPrompt(summary);
    },
    [sendTextPrompt],
  );

  const handlePickStarter = useCallback((prompt: string) => {
    setExternalDraft({
      text: prompt,
      mode: 'replace',
      nonce: externalDraftNonceRef.current++,
    });
  }, []);

  const handleConsumeExternalDraft = useCallback(() => {
    setExternalDraft(null);
  }, []);

  const handleAddAttachment = useCallback((filePath: string) => {
    const key = activeDraftKeyRef.current;
    setAttachmentsByKey((prev) => {
      const cur = prev[key] ?? [];
      if (cur.includes(filePath)) return prev;
      return { ...prev, [key]: [...cur, filePath] };
    });
  }, []);
  const handleRemoveAttachment = useCallback((filePath: string) => {
    const key = activeDraftKeyRef.current;
    setAttachmentsByKey((prev) => {
      const cur = prev[key];
      if (!cur) return prev;
      const next = cur.filter((p) => p !== filePath);
      if (next.length === 0) {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  }, []);
  const handleAddImage = useCallback((img: ImageAttachment) => {
    const key = activeDraftKeyRef.current;
    setImagesByKey((prev) => ({ ...prev, [key]: [...(prev[key] ?? []), img] }));
  }, []);
  const handleRemoveImage = useCallback((id: string) => {
    const key = activeDraftKeyRef.current;
    setImagesByKey((prev) => {
      const cur = prev[key];
      if (!cur) return prev;
      const next = cur.filter((i) => i.id !== id);
      if (next.length === 0) {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  }, []);
  const handleAddQuote = useCallback((quote: QuoteContext) => {
    const key = activeDraftKeyRef.current;
    setQuotesByKey((prev) => ({ ...prev, [key]: [...(prev[key] ?? []), quote] }));
  }, []);
  const handleRemoveQuote = useCallback((id: string) => {
    const key = activeDraftKeyRef.current;
    setQuotesByKey((prev) => {
      const cur = prev[key];
      if (!cur) return prev;
      const next = cur.filter((q) => q.id !== id);
      if (next.length === 0) {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  }, []);

  const handleRefreshModels = useCallback(async () => {
    try {
      const next = await api.refreshRuntime();
      setRuntime(next);
      pushToast(
        next.modelsSource === 'account'
          ? `Loaded ${next.availableModels.length} models for this account.`
          : 'Sign in to load account models — showing default list.',
        next.modelsSource === 'account' ? 'success' : 'warning',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to refresh models', 'error');
    }
  }, [pushToast]);

  const handleSearchFiles = useCallback((q: string) => {
    const cwd = activeCwdRef.current;
    return cwd ? api.searchFiles(cwd, q) : Promise.resolve([]);
  }, []);

  const handleComposerSend = useCallback(
    (behavior: 'send' | 'queue' | 'steer', text: string) => {
      void handleSendComposer(behavior, text);
    },
    [handleSendComposer],
  );

  const handleRemoveQueuedPrompt = useCallback(
    (queueId: string) => {
      const id = activeSessionIdRef.current;
      if (!id) return;
      void api.removeQueuedPrompt(id, queueId).then((s) => {
        reconcileSessionFromServer(s);
      });
    },
    [reconcileSessionFromServer],
  );

  const handleSendQueuedNow = useCallback(
    (
      queueId: string,
      prompt: string,
      qAttachments?: string[],
      qImages?: ImageAttachment[],
      qQuotes?: QuoteContext[],
    ) => {
      const id = activeSessionIdRef.current;
      if (!id) return;
      void api
        .removeQueuedPrompt(id, queueId)
        .then(() => api.steerPrompt(id, prompt, qAttachments, qImages, qQuotes))
        .then((s) => {
          reconcileSessionFromServer(s);
        })
        .catch((err) => pushToast(err instanceof Error ? err.message : 'Failed to steer', 'error'));
    },
    [pushToast, reconcileSessionFromServer],
  );

  const handleCancelTurn = useCallback(() => {
    const id = activeSessionIdRef.current;
    if (id) void api.cancelTurn(id);
  }, []);

  const handleResolvePermission = useCallback((permissionId: string, optionId: string) => {
    const id = activeSessionIdRef.current;
    if (!id) return;
    void api.resolvePermission(id, permissionId, optionId);
  }, []);

  const handleResolveElicitation = useCallback(
    async (elicitationId: string, payload: ElicitationAnswerPayload) => {
      const id = activeSessionIdRef.current;
      if (!id) return;
      await api.resolveElicitation(id, elicitationId, payload);
    },
    [],
  );

  const handleAnswerSecret = useCallback(
    async (requestId: string, payload: SecretAnswerPayload) => {
      await api.answerSecretRequest(requestId, payload);
      setPendingSecrets((prev) => prev.filter((r) => r.id !== requestId));
    },
    [],
  );

  const handleForgetSavedSecret = useCallback(async (requestId: string, env: string) => {
    const updated = await api.forgetSavedSecret(requestId, env);
    setPendingSecrets((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  }, []);

  const activePendingSecrets = useMemo(
    () => (activeSessionId ? pendingSecrets.filter((r) => r.sessionId === activeSessionId) : []),
    [pendingSecrets, activeSessionId],
  );

  const handleUpdateConfigFromComposer = useCallback(
    (patch: { model?: string; effort?: ReasoningEffort; mode?: ExecutionMode }) => {
      void handleUpdateSessionConfig(patch);
    },
    [handleUpdateSessionConfig],
  );

  const handleToggleUiGuidance = useCallback(
    (enabled: boolean) => {
      void handleUpdateSessionConfig({ injectUiGuidance: enabled });
    },
    [handleUpdateSessionConfig],
  );

  const handleCompactNow = useCallback(async () => {
    const id = activeSessionIdRef.current;
    if (!id) return;
    try {
      const updated = await api.compactSession(id);
      reconcileSessionFromServer(updated);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not compact session', 'error');
    }
  }, [reconcileSessionFromServer, pushToast]);

  const handleChangeAutoCompaction = useCallback(
    (mode: SessionAutoCompactionOverride) => {
      void handleUpdateSessionConfig({ autoCompaction: mode });
    },
    [handleUpdateSessionConfig],
  );

  const handleResetCompactionBreaker = useCallback(async () => {
    const id = activeSessionIdRef.current;
    if (!id) return;
    try {
      const updated = await api.resetCompactionBreaker(id);
      reconcileSessionFromServer(updated);
      pushToast('Auto-compaction resumed for this session.', 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not resume auto-compaction', 'error');
    }
  }, [reconcileSessionFromServer, pushToast]);

  const handleSendQuickPrompt = useCallback(
    (text: string) => {
      void handleComposerSend('send', text);
    },
    [handleComposerSend],
  );

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (authSubmitting) return;
    setAuthError('');
    setAuthSubmitting(true);
    try {
      await api.login(passwordInput);
      setPasswordInput('');
      setAuthState({ checked: true, required: true, authed: true, loadError: '' });
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Login failed');
      setAuthSubmitting(false);
      return;
    }
    setAuthSubmitting(false);
    try {
      await bootstrapData();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to load workspace data', 'error');
    }
  };

  const handleLogout = useCallback(async () => {
    activeSessionFetchRef.current?.controller.abort();
    activeSessionFetchRef.current = null;
    setLoadingSessionId(null);
    setSessionLoadError(null);
    try {
      await api.logout();
    } catch {
      // Clear local session state even if network call fails
    }
    setPasswordInput('');
    setAuthError('');
    setAuthState({ checked: true, required: true, authed: false, loadError: '' });
  }, []);

  const handleLogoutClick = useCallback(() => {
    void handleLogout();
  }, [handleLogout]);

  const handleOpenRuntimeSettings = useCallback(() => {
    handleOpenSettings('runtime');
  }, [handleOpenSettings]);

  const handleOpenSubagentSettings = useCallback(() => {
    handleOpenSettings('subagents');
  }, [handleOpenSettings]);

  const handleCompactNowClick = useCallback(() => {
    void handleCompactNow();
  }, [handleCompactNow]);

  const handleResetCompactionBreakerClick = useCallback(() => {
    void handleResetCompactionBreaker();
  }, [handleResetCompactionBreaker]);

  const handleMentionFileFromExplorer = useCallback(
    (relPath: string) => {
      handleAddAttachment(relPath);
      setRightExpanded(false);
    },
    [handleAddAttachment],
  );

  const handleQuoteSelectionFromExplorer = useCallback(
    (q: { filePath: string; lineRange?: string; text: string }) => {
      handleAddQuote({
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        source: q.filePath,
        filePath: q.filePath,
        lineRange: q.lineRange,
        text: q.text,
        kind: 'quote',
      });
      setRightExpanded(false);
      pushToast(`Quoted ${q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}`, 'info');
    },
    [handleAddQuote, pushToast],
  );

  const handleAttachNoteToPrompt = useCallback(
    (text: string) => {
      handleAddQuote({
        id: `note-${Date.now()}`,
        source: `${activeWorkspaceNameRef.current} Notes`,
        text,
        kind: 'note',
        mimeType: 'text/markdown',
      });
      setRightExpanded(false);
      pushToast('Attached workspace notes to prompt', 'info');
    },
    [handleAddQuote, pushToast],
  );

  const handleMentionSshHost = useCallback(
    (host: SshHost) => {
      setActivePage('chat');
      setRightExpanded(false);
      if (isMobile) setRightSurface(null);
      setExternalDraft({
        text: `@vm:${host.name} `,
        mode: 'append',
        nonce: externalDraftNonceRef.current++,
      });
    },
    [isMobile],
  );

  const handleConnectSshHost = useCallback(
    (host: SshHost) => {
      setActivePage('chat');
      setRightExpanded(false);
      if (isMobile) setRightSurface(null);
      setExternalDraft({
        text: `Connect to ${host.name} `,
        mode: 'append',
        nonce: externalDraftNonceRef.current++,
      });
    },
    [isMobile],
  );

  const handleOpenContext = useCallback(() => {
    setActivePage('chat');
    setRightSurface('context');
  }, []);
  const handleOpenHomeSession = useCallback(
    (id: string) => void handleSelectSession(id),
    [handleSelectSession],
  );
  const handleChooseHomeWorkspace = useCallback(
    (id: string) => void handleNewSession(id),
    [handleNewSession],
  );
  const handleLoadHomeSession = useCallback(
    (id: string, signal: AbortSignal) => api.getSession(id, { signal }),
    [],
  );

  // Home is the empty state: no session selected, or one that has not been used yet.
  const isHome =
    activePage === 'chat' && (activeSession ? activeSession.turns.length === 0 : !activeSessionId);
  // Plain strings, so the file list only re-renders when an edit lands, not on every token.
  const fileChanges = useMemo(
    () =>
      rightSurface === 'files'
        ? JSON.stringify(collectChanges(activeSession).map((f) => [f.path, f.add, f.del]))
        : '[]',
    [rightSurface, activeSession],
  );
  const fileActivity = useMemo(() => {
    if (rightSurface !== 'files' || !activeSession) return '';
    const finished = activeSession.turns.reduce(
      (n, t) => n + t.toolCalls.filter((c) => c.status !== 'running').length,
      0,
    );
    return `${activeSession.id}:${finished}:${activeSession.status === 'idle'}`;
  }, [rightSurface, activeSession]);
  // A docked panel runs the full height of the surface, beside the top bar.
  const panelBesideTopBar =
    activePage === 'chat' && rightSurface !== null && !rightExpanded;
  // Phones have no room for icons beside the chat, so there they live inside the open panel.
  const stripPinned = !isMobile && uiPrefs.showPanelIcons;
  const stripVisible = stripPinned || (!isMobile && activePage === 'chat' && rightSurface !== null);
  const panelStrip = (onSelect: (surface: ContextSurfaceId) => void) => (
    <PanelStrip
      activeSurface={activePage === 'chat' ? rightSurface : null}
      onSelect={onSelect}
      activeSwarmCount={activeSwarmCount}
      hasSwarmActivity={hasSwarmActivity}
      contextUsedPct={contextUsedPct}
      sshHostCount={sshHosts.length}
    />
  );

  if (!authState.checked) {
    return (
      <main className="auth-screen">
        <div className="auth-card">
          <div className="brand-mark">
            <Logo size={24} className="brand-logo" />
            <span className="brand-name">Graviton</span>
          </div>
          {authState.loadError ? (
            <>
              <div className="auth-error">{authState.loadError}</div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void checkAuthStatus()}
              >
                Retry
              </button>
            </>
          ) : (
            <p className="auth-desc">Connecting to workspace…</p>
          )}
        </div>
      </main>
    );
  }

  if (authState.required && !authState.authed) {
    return (
      <main className="auth-screen">
        <form className="auth-card" onSubmit={handleLogin}>
          <div className="brand-mark">
            <Logo size={24} className="brand-logo" />
            <span className="brand-name">Graviton</span>
          </div>
          <p className="auth-desc">Enter the configured UI password to unlock this workspace.</p>
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            className="field-input"
            placeholder="Password"
            value={passwordInput}
            onChange={(e) => setPasswordInput(e.target.value)}
            disabled={authSubmitting}
            autoFocus
          />
          {authError && <div className="auth-error">{authError}</div>}
          <button type="submit" className="btn btn-primary" disabled={authSubmitting}>
            {authSubmitting ? 'Unlocking…' : 'Unlock'}
          </button>
        </form>
      </main>
    );
  }

  return (
    <div className="app-shell">
      {sidebarOpen && <div className="mobile-backdrop" onClick={handleCloseSidebar} />}
      {isMobile && activePage === 'chat' && rightSurface && (
        <div
          className="mobile-backdrop sheet-backdrop"
          onClick={() => {
            setRightSurface(null);
            setRightExpanded(false);
          }}
        />
      )}

      <Sidebar
        open={sidebarOpen}
        onClose={handleCloseSidebar}
        collapsed={sidebarCollapsed && !isMobile}
        onToggleCollapsed={handleToggleSidebarCollapsed}
        activePage={activePage}
        homeActive={isHome}
        onSelectPage={handleSelectPage}
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        sessions={sessionSummaries}
        activeSessionId={activeSessionId}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        onRenameSession={handleRenameSession}
        onPinSession={handlePinSession}
        onArchiveSession={handleArchiveSession}
        onForkSession={handleForkSession}
        onDeleteSession={handleDeleteSession}
        onAddProject={handleOpenFolderPicker}
        onOpenSettings={handleOpenSettings}
        onOpenShortcuts={handleOpenShortcuts}
        onOpenCommandPalette={handleOpenCommandPalette}
        runtime={runtime}
        quota={quota}
        quotaLoading={quotaLoading}
        switchingProfile={switchingProfile}
        onSwitchProfile={handleSwitchProfile}
        activeModelId={activeSession?.model}
        onRefreshQuota={handleRefreshQuota}
        systemResources={systemResources}
        wsConnected={wsConnected}
        themeId={themeId}
        themes={allThemes}
        onSelectTheme={setThemeId}
        archivedCount={archivedSessions.length}
        showQuota={uiPrefs.showSidebarQuota}
        showResources={uiPrefs.showSidebarResources}
        showThemeButton={uiPrefs.showSidebarThemeButton}
        showTimestamps={uiPrefs.showSidebarTimestamps}
        onLogout={authState.required ? handleLogoutClick : undefined}
      />

      <div
        className={`workspace-column ${panelBesideTopBar ? 'has-side-panel' : ''} ${stripVisible ? 'has-strip' : ''} ${stripPinned ? 'is-strip-pinned' : ''}`}
        ref={workspaceColumnRef}
        style={{ '--panel-w': `${rightPanelWidth}px` } as React.CSSProperties}
      >
        <TopBar
          activePage={activePage}
          isHome={isHome}
          workspaceName={activeWorkspaceName}
          onBackToChat={handleBackToChat}
          openTabIds={openTabIds}
          sessions={sessionSummaries}
          activeSession={activeSession}
          activeSessionId={activeSessionId}
          loadingSessionId={loadingSessionId}
          onSelectSession={handleSelectSession}
          onCloseTab={handleCloseTab}
          onNewSession={handleNewSessionDefault}
          onRenameSession={handleRenameSession}
          renameTriggerNonce={renameTriggerNonce}
          showSessionTabs={uiPrefs.showSessionTabs}
          showContextUsage={uiPrefs.showContextUsage}
          models={models}
          runtime={runtime}
          rightPanelOpen={rightSurface !== null}
          onToggleRightPanel={handleToggleRightPanel}
          onOpenContext={handleOpenContext}
          onOpenSidebar={openSidebar}
          onOpenCommandPalette={handleOpenCommandPalette}
        />

        <div className="workspace-body">
          <div className="workspace-split">
            {/* Main Chat or Full-Area Surface Page */}
            <main className={`main-stage ${isHome ? 'is-home' : ''} ${rightSurface && rightExpanded && activePage === 'chat' ? 'hidden-by-expand' : ''}`}>
              {activePage === 'chat' && (
                <>
                  <ErrorBoundary variant="panel" title="Chat timeline" resetKeys={[activeSessionId]}>
                    {isHome ? (
                      <HomeHero
                        sessions={sessionSummaries}
                        workspaces={workspaces}
                        activeWorkspaceId={activeWorkspaceId}
                        onChooseWorkspace={handleChooseHomeWorkspace}
                        onOpenSession={handleOpenHomeSession}
                        onLoadSession={handleLoadHomeSession}
                        onResolvePermission={api.resolvePermission}
                      />
                    ) : (
                      <ChatTimeline
                        session={activeSession}
                        sessionLoading={Boolean(
                          activeSessionId &&
                            !activeSession &&
                            sessionLoadError?.sessionId !== activeSessionId,
                        )}
                        loadingSessionTitle={
                          activeSessionId && !activeSession
                            ? sessionSummaries.find((s) => s.id === activeSessionId)?.title
                            : undefined
                        }
                        sessionLoadError={
                          activeSessionId &&
                          !activeSession &&
                          sessionLoadError?.sessionId === activeSessionId
                            ? sessionLoadError.message
                            : undefined
                        }
                        onRetryLoadSession={handleRetryLoadSession}
                        models={models}
                        onForkFromTurn={handleForkFromTurn}
                        onRewindToTurn={handleRewindToTurn}
                        onSubmitUiAnswer={handleSubmitUiAnswer}
                        onRunShellCommand={handleRunShellCommand}
                        onOpenFile={handleOpenFileTarget}
                        onLoadToolDetails={handleLoadToolDetails}
                        onOpenInSwarmBoard={handleOpenSwarmBoard}
                        onCancelCompaction={handleCancelTurn}
                        onSendQuickPrompt={handleSendQuickPrompt}
                        autoExpandActivity={uiPrefs.autoExpandActivity}
                        autoExpandReasoning={uiPrefs.autoExpandReasoning}
                      />
                    )}
                  </ErrorBoundary>

                  <RuntimeNotice runtime={runtime} onOpenSettings={handleOpenRuntimeSettings} />

                  <AgentWorkingBar
                    session={activeSession}
                    models={models}
                    pendingSecrets={activePendingSecrets}
                    playful={uiPrefs.playfulWorkingStatus}
                  />

                  <Composer
                    session={activeSession}
                    runtime={runtime}
                    externalDraft={externalDraft}
                    onConsumeExternalDraft={handleConsumeExternalDraft}
                    onNotify={pushToast}
                    attachments={attachments}
                    onAddAttachment={handleAddAttachment}
                    onRemoveAttachment={handleRemoveAttachment}
                    images={images}
                    onAddImage={handleAddImage}
                    onRemoveImage={handleRemoveImage}
                    quotes={quotes}
                    onAddQuote={handleAddQuote}
                    onRemoveQuote={handleRemoveQuote}
                    models={models}
                    skills={skills}
                    sshHosts={sshHosts}
                    onRefreshModels={handleRefreshModels}
                    onOpenSettings={handleOpenSettings}
                    onSearchFiles={handleSearchFiles}
                    onSend={handleComposerSend}
                    onRemoveQueuedPrompt={handleRemoveQueuedPrompt}
                    onSendQueuedNow={handleSendQueuedNow}
                    onCancel={handleCancelTurn}
                    onResolvePermission={handleResolvePermission}
                    onResolveElicitation={handleResolveElicitation}
                    pendingSecrets={activePendingSecrets}
                    onAnswerSecret={handleAnswerSecret}
                    onForgetSavedSecret={handleForgetSavedSecret}
                    chatWidth={chatWidth}
                    onChatWidthChange={setChatWidth}
                    onUpdateSessionConfig={handleUpdateConfigFromComposer}
                  />

                  {isHome && <HomeStarters onPick={handlePickStarter} />}
                </>
              )}

              {activePage === 'archive' && (
                <ErrorBoundary variant="panel" title="Archive" resetKeys={[activePage]}>
                  <Suspense fallback={null}>
                    <ArchiveView
                      sessions={archivedSessions}
                      workspaces={workspaces}
                      onRestoreSession={async (id) => {
                        const restored = await api.updateSession(id, { archived: false });
                        reconcileSessionFromServer(restored);
                      }}
                      onDeleteSession={handleDeleteSession}
                      onOpenSession={(id) => void handleSelectSession(id)}
                    />
                  </Suspense>
                </ErrorBoundary>
              )}

              {activePage === 'stats' && (
                <ErrorBoundary variant="panel" title="Stats" resetKeys={[activePage]}>
                  <Suspense fallback={null}>
                    <StatsView
                      stats={stats}
                      workspaces={workspaces}
                      loading={statsLoading}
                      onRefresh={() => void refreshStats()}
                    />
                  </Suspense>
                </ErrorBoundary>
              )}

              {activePage === 'skills' && (
                <ErrorBoundary variant="panel" title="Skills & MCP" resetKeys={[activePage]}>
                  <Suspense fallback={null}>
                    <SkillsMcpView
                      skills={skills}
                      mcpServers={mcpServers}
                      mcpConfigPath={runtime?.mcpConfigPath}
                      onRefresh={() => void refreshExtensions(activeCwd)}
                      onUseSkill={(name) => {
                        setExternalDraft({
                          text: `/${name} `,
                          mode: 'append',
                          nonce: externalDraftNonceRef.current++,
                        });
                        setActivePage('chat');
                      }}
                      onOpenCliSettings={() => handleOpenSettings('cli')}
                    />
                  </Suspense>
                </ErrorBoundary>
              )}
            </main>

            {/* Docked, resizable side panel */}
            {activePage === 'chat' && rightSurface && (
              <section
                ref={rightPanelRef}
                className={`oc-context-panel surface-${rightSurface} ${rightExpanded ? 'expanded' : ''}`}
                aria-label={SURFACE_LABELS[rightSurface]}
              >
                {!rightExpanded && (
                  <div
                    className="oc-resize-handle"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize panel"
                    aria-valuenow={rightPanelWidth}
                    aria-valuemin={PANEL_MIN_WIDTH}
                    aria-valuemax={PANEL_MAX_WIDTH}
                    tabIndex={0}
                    onMouseDown={handleStartResize}
                    onDoubleClick={() => setRightPanelWidth(PANEL_DEFAULT_WIDTH)}
                    onKeyDown={(e) => {
                      const step = e.key === 'ArrowLeft' ? 16 : e.key === 'ArrowRight' ? -16 : 0;
                      if (!step) return;
                      e.preventDefault();
                      const from = rightPanelRef.current?.offsetWidth ?? rightPanelWidth;
                      setRightPanelWidth(
                        Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, from + step)),
                      );
                    }}
                  />
                )}

                <div className="oc-context-panel-head">
                  <span className="oc-context-panel-title">{SURFACE_LABELS[rightSurface]}</span>
                  <div className="oc-context-panel-actions">
                    <button
                      type="button"
                      className="icon-btn xs hide-sm"
                      title={rightExpanded ? 'Restore split view' : 'Expand panel'}
                      onClick={() => setRightExpanded((e) => !e)}
                    >
                      {rightExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                    </button>
                    <button
                      type="button"
                      className="icon-btn xs oc-panel-close"
                      aria-label="Close panel"
                      title="Close panel"
                      onClick={() => {
                        setRightSurface(null);
                        setRightExpanded(false);
                      }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>

                {isMobile && panelStrip(setRightSurface)}

                <div className="oc-context-panel-body">
                  <ErrorBoundary
                    variant="panel"
                    title={SURFACE_LABELS[rightSurface]}
                    resetKeys={[rightSurface, activeCwd]}
                  >
                    {rightSurface === 'changes' && (
                      <ChangesPanel
                        session={activeSession}
                        onLoadToolDetails={handleLoadToolDetails}
                        onOpenFile={handleOpenFileTarget}
                      />
                    )}

                    {rightSurface === 'context' && (
                      <ContextInspector
                        key={activeSession?.id}
                        session={activeSession}
                        runtime={runtime}
                        models={models}
                        onToggleUiGuidance={handleToggleUiGuidance}
                        onCompactNow={handleCompactNowClick}
                        onChangeAutoCompaction={handleChangeAutoCompaction}
                        onResetCompactionBreaker={handleResetCompactionBreakerClick}
                        onOpenSwarmBoard={handleOpenSwarmBoard}
                      />
                    )}

                    {rightSurface === 'swarm' && (
                      <Suspense fallback={null}>
                        <SwarmBoardPanel
                          sessionId={activeSessionId}
                          snapshot={activeSwarmSnapshot}
                          loading={swarmLoading}
                          selectedWorkerId={selectedSwarmWorkerId}
                          onSelectWorker={setSelectedSwarmWorkerId}
                          onRefresh={handleSwarmRefresh}
                          onSnapshotUpdate={handleSwarmSnapshotUpdate}
                          onOpenFile={handleOpenFileTarget}
                          onPrefillComposer={handleSwarmPrefillComposer}
                          onOpenSubagentSettings={handleOpenSubagentSettings}
                          isExpanded={rightExpanded}
                          syncNonce={resumeSyncNonce}
                          autoExpandReasoning={uiPrefs.autoExpandReasoning}
                          models={models}
                          playfulWorkingStatus={uiPrefs.playfulWorkingStatus}
                        />
                      </Suspense>
                    )}

                    {rightSurface === 'files' && (
                      <Suspense fallback={null}>
                        <FileExplorer
                          key={activeCwd}
                          cwd={activeCwd}
                          changes={fileChanges}
                          activity={fileActivity}
                          targetFile={targetFile}
                          syncNonce={resumeSyncNonce}
                          onMentionFile={handleMentionFileFromExplorer}
                          onQuoteSelection={handleQuoteSelectionFromExplorer}
                        />
                      </Suspense>
                    )}

                    {rightSurface === 'terminal' && (
                      <Suspense fallback={null}>
                        <TerminalPanel
                          cwd={activeCwd}
                          terminalOutput={activeShell?.lines ?? []}
                          running={activeShell?.running ?? false}
                          shells={shells}
                          activeShellId={activeShell?.id ?? 'shell-1'}
                          onSelectShell={setActiveShellId}
                          onAddShell={handleAddShell}
                          onCloseShell={handleCloseShell}
                          onRunCommand={handleRunShellCommand}
                          onKillCommand={handleKillTerminalCommand}
                          onClearTerminal={handleClearTerminal}
                        />
                      </Suspense>
                    )}

                    {rightSurface === 'notes' && (
                      <Suspense fallback={null}>
                        <NotesPanel
                          workspaceName={activeWorkspaceName}
                          content={noteContent}
                          updatedAt={noteUpdatedAt}
                          saving={noteSaving}
                          onChangeContent={handleNoteChange}
                          onSaveNow={handleSaveNoteNowClick}
                          onAttachNoteToPrompt={handleAttachNoteToPrompt}
                        />
                      </Suspense>
                    )}

                    {rightSurface === 'ssh' && (
                      <Suspense fallback={null}>
                        <SshHostsPanel
                          hosts={sshHosts}
                          loading={sshHostsLoading}
                          onHostsChange={setSshHosts}
                          onMentionHost={handleMentionSshHost}
                          onConnectHost={handleConnectSshHost}
                          onNotify={pushToast}
                        />
                      </Suspense>
                    )}
                  </ErrorBoundary>
                </div>
              </section>
            )}
          </div>
        </div>

        {stripVisible && panelStrip(toggleSurface)}
      </div>

      {/* Command Palette (⌘K) */}
      {paletteOpen && (
        <ErrorBoundary
          variant="modal"
          title="Command palette"
          onClose={handleClosePalette}
          resetKeys={[paletteOpen]}
        >
          <Suspense fallback={null}>
            <CommandPalette
              open={paletteOpen}
              onClose={handleClosePalette}
              sessions={sessionSummaries}
              workspaces={workspaces}
              models={models}
              activeThemeId={themeId}
              themes={allThemes}
              onSelectSession={(id) => void handleSelectSession(id)}
              onNewSession={() => void handleNewSession()}
              onNavigatePage={(page) => {
                if (page === 'swarm' || page === 'files' || page === 'terminal') {
                  setActivePage('chat');
                  setRightSurface(page);
                } else {
                  handleSelectPage(page);
                }
              }}
              onSelectModel={(modelId) => {
                const picked = findModelDescriptor(models, modelId);
                void handleUpdateSessionConfig({ model: modelId, effort: picked?.defaultEffort });
              }}
              onSelectTheme={setThemeId}
              onOpenSettings={handleOpenSettings}
              onSearchFiles={(q) => (activeCwd ? api.searchFiles(activeCwd, q) : Promise.resolve([]))}
              onOpenFile={handleOpenFileTarget}
              onSearchMessages={(q) => api.searchMessages(q)}
              onExportSession={() => void handleExportActiveSession()}
              onRenameSession={activeSession ? handleTriggerRenameActiveSession : undefined}
              onOpenShortcuts={handleOpenShortcuts}
              onOpenNotes={() => {
                setActivePage('chat');
                setRightSurface('notes');
              }}
              onOpenSshHosts={() => {
                setActivePage('chat');
                setRightSurface('ssh');
              }}
              sshHosts={sshHosts}
              onMentionSshHost={handleMentionSshHost}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* Keyboard Shortcuts Reference Modal (?) */}
      {shortcutsOpen && (
        <ErrorBoundary
          variant="modal"
          title="Keyboard shortcuts"
          onClose={handleCloseShortcuts}
          resetKeys={[shortcutsOpen]}
        >
          <Suspense fallback={null}>
            <ShortcutsModal open={shortcutsOpen} onClose={handleCloseShortcuts} />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* Settings Modal */}
      {settingsOpen && (
        <ErrorBoundary
          variant="modal"
          title="Settings"
          onClose={handleCloseSettings}
          resetKeys={[settingsOpen]}
        >
          <Suspense fallback={null}>
            <SettingsModal
              open={settingsOpen}
              initialTab={settingsTab}
              onClose={handleCloseSettings}
              runtime={runtime}
              onRuntimeChange={setRuntime}
              updatesStatus={updatesStatus}
              onUpdatesStatusChange={setUpdatesStatus}
              cliSettings={cliSettings}
              workspaces={workspaces}
              hasGeminiApiKey={hasGeminiApiKey}
              authMethod={authMethod}
              gcpProject={gcp.project}
              gcpLocation={gcp.location}
              openaiProvider={runtime?.openaiProvider}
              onSaveGeminiApiKey={async (apiKey) => {
                const res = await api.saveRuntimeEnv({ geminiApiKey: apiKey });
                setHasGeminiApiKey(res.hasGeminiApiKey);
                if (res.authMethod) setAuthMethod(res.authMethod);
                if (res.runtime) setRuntime(res.runtime);
              }}
              onSelectAuthMethod={async (method) => {
                const res = await api.saveRuntimeEnv({ authMethod: method });
                setHasGeminiApiKey(res.hasGeminiApiKey);
                if (res.authMethod) setAuthMethod(res.authMethod);
                if (res.runtime) setRuntime(res.runtime);
                void refreshQuota(true);
              }}
              onSaveGcp={async (project, location) => {
                const res = await api.saveRuntimeEnv({ gcpProject: project, gcpLocation: location });
                setGcp({ project: res.gcpProject ?? '', location: res.gcpLocation ?? '' });
                if (res.runtime) setRuntime(res.runtime);
                void refreshQuota(true);
              }}
              onSaveOpenAiProvider={async (payload) => {
                const res = await api.saveOpenAiProvider(payload);
                setRuntime(res.runtime);
                if (res.runtime.authMethod) setAuthMethod(res.runtime.authMethod);
                void refreshQuota(true);
                return res.openaiProvider;
              }}
              onSaveAgyBin={async (agyBin) => {
                const next = await api.saveAgyBin(agyBin);
                setRuntime(next);
                if (next.authMethod) setAuthMethod(next.authMethod);
                void refreshQuota(true);
              }}
              onSignedIn={async () => {
                const next = await api.getRuntime();
                setRuntime(next);
                if (next.authMethod) setAuthMethod(next.authMethod);
                void refreshQuota(true);
              }}
              onCreateProfile={async (name) => {
                const res = await api.createProfile(name);
                setRuntime(res.runtime);
                return res.profile;
              }}
              onActivateProfile={async (profileId) => {
                const res = await api.activateProfile(profileId);
                setRuntime(res.runtime);
                if (res.runtime.authMethod) setAuthMethod(res.runtime.authMethod);
                void api.getCliSettings().then(setCliSettings).catch(() => undefined);
                void refreshExtensions(activeCwd);
                void refreshQuota(true);
              }}
              onLogoutProfile={async (profileId) => {
                const res = await api.logoutProfile(profileId);
                setRuntime(res.runtime);
                if (res.runtime.authMethod) setAuthMethod(res.runtime.authMethod);
                void api.getCliSettings().then(setCliSettings).catch(() => undefined);
                void refreshExtensions(activeCwd);
                void refreshQuota(true);
              }}
              onRenameProfile={async (profileId, name) => {
                const res = await api.renameProfile(profileId, name);
                setRuntime(res.runtime);
              }}
              onDeleteProfile={async (profileId) => {
                const res = await api.deleteProfile(profileId);
                setRuntime(res.runtime);
                if (res.runtime.authMethod) setAuthMethod(res.runtime.authMethod);
                void api.getCliSettings().then(setCliSettings).catch(() => undefined);
                void refreshExtensions(activeCwd);
                void refreshQuota(true);
              }}
              onSaveCliSettings={async (settings) => {
                setCliSettings(await api.saveCliSettings(settings));
                void refreshExtensions(activeCwd);
              }}
              onAddWorkspace={handleAddWorkspace}
              onBrowseWorkspace={handleOpenFolderPicker}
              onRemoveWorkspace={async (id) => {
                await api.removeWorkspace(id);
                const list = await api.listWorkspaces();
                setWorkspaces(list);
                if (activeWorkspaceId === id && list[0]) setActiveWorkspaceId(list[0].id);
              }}
              themeId={themeId}
              themes={allThemes}
              themeStore={themeStore}
              onSelectTheme={setThemeId}
              onUpdateTheme={handleUpdateTheme}
              onDuplicateTheme={handleDuplicateTheme}
              onResetPreset={handleResetPreset}
              onDeleteCustomTheme={handleDeleteCustomTheme}
              onImportTheme={handleImportTheme}
              chatWidth={chatWidth}
              onChatWidthChange={setChatWidth}
              uiPrefs={uiPrefs}
              onChangeUiPrefs={handleChangeUiPrefs}
              onResetUiPrefs={handleResetUiPrefs}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* Folder Picker Modal */}
      {folderPickerOpen && (
        <ErrorBoundary
          variant="modal"
          title="Folder picker"
          onClose={handleCloseFolderPicker}
          resetKeys={[folderPickerOpen]}
        >
          <Suspense fallback={null}>
            <FolderPickerModal
              open={folderPickerOpen}
              onClose={handleCloseFolderPicker}
              initialPath={activeWorkspace?.path}
              onSelectFolder={handleAddWorkspace}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* Delete Session Confirmation Modal */}
      {pendingDeleteSession && (
        <div
          className="confirm-dialog-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) handleCancelDeleteSession();
          }}
        >
          <div
            className="confirm-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-session-dialog-title"
          >
            <h3 id="delete-session-dialog-title" className="confirm-dialog-title">
              Delete session?
            </h3>
            <p className="confirm-dialog-body">
              Permanently delete{' '}
              <strong className="confirm-dialog-name">“{pendingDeleteSession.title}”</strong>? This
              conversation and its history cannot be recovered.
            </p>
            <div className="confirm-dialog-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={deletingSession}
                onClick={handleCancelDeleteSession}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={deletingSession}
                autoFocus
                onClick={() => void handleConfirmDeleteSession()}
              >
                {deletingSession ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Non-blocking Toast Notifications */}
      {toasts.length > 0 && (
        <div className="toast-stack" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast-item toast-${t.kind}`}>
              <span>{t.text}</span>
              <button
                type="button"
                className="icon-btn xs"
                aria-label="Dismiss"
                onClick={() => setToasts((prev) => prev.filter((item) => item.id !== t.id))}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

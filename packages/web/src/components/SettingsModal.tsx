import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Asterisk, Bot, Cpu, FolderOpen, Layers2, Palette, Search, Settings2, ShieldCheck, UserRound, X } from 'lucide-react';
import type {
  AntigravityCliSettings,
  OpenAiProviderPublicConfig,
  OpenAiSystemPromptConfig,
  TelemetryStatus,
  UpdatesStatus,
} from '@graviton/shared';
import { api } from '../lib/api';
import { ConfirmDialog } from './files/ConfirmDialog';
import { mergeDiscoveredCatalog } from './OpenAiModelManager';
import {
  CustomProviderPanel,
  buildOpenAiDraftFromSaved,
  isSameServer,
  serializeOpenAiDraftSnapshot,
  serializeSavedOpenAiSnapshot,
  type CustomProviderSubTab,
  type OpenAiConnectionTestResult,
  type OpenAiDraftState,
} from './CustomProviderPanel';
import { SubagentSettingsPanel, type SubagentDraftState } from './SubagentSettingsPanel';
import {
  AutoCompactionSettingsCard,
  type CompactionDraftState,
} from './AutoCompactionSettingsCard';
import { AccountTab } from './settings/AccountTab';
import { ClaudeTab } from './settings/ClaudeTab';
import { CliToolsTab, EMPTY_CLI_TOOLS_UI_STATE, isCliToolsUiPending, type CliToolsUiState } from './settings/CliToolsTab';
import { WorkspacesTab } from './settings/WorkspacesTab';
import { AppearanceTab } from './settings/AppearanceTab';
import { bareVersion, RuntimeTab } from './settings/RuntimeTab';
import { rebaseSettings } from './settings/rebase-settings';
import { searchSettings, type SettingEntry } from './settings/settings-search';
import {
  SETTINGS_TAB_LABELS,
  type OpenAiProviderDraftPayload,
  type SettingsFeedback,
  type SettingsModalProps,
  type SettingsTab,
} from './settings/types';

export type { SettingsTab, OpenAiProviderDraftPayload, SettingsModalProps };

const NAV: Array<Array<[SettingsTab, typeof Bot]>> = [
  [
    ['account', UserRound],
    ['claude', Asterisk],
    ['providers', Cpu],
  ],
  [
    ['cli', ShieldCheck],
    ['compaction', Layers2],
    ['subagents', Bot],
    ['workspaces', FolderOpen],
  ],
  [
    ['customization', Palette],
    ['runtime', Settings2],
  ],
];

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

export function SettingsModal({
  open,
  initialTab,
  onClose,
  runtime,
  onRuntimeChange,
  updatesStatus: externalUpdatesStatus,
  onUpdatesStatusChange,
  cliSettings,
  workspaces,
  hasGeminiApiKey,
  authMethod,
  gcpProject,
  gcpLocation,
  openaiProvider,
  onSaveGeminiApiKey,
  onSelectAuthMethod,
  onSaveGcp,
  onSaveOpenAiProvider,
  onSaveAgyBin,
  onSignedIn,
  onCreateProfile,
  onActivateProfile,
  onLogoutProfile,
  onRenameProfile,
  onDeleteProfile,
  onSaveCliSettings,
  onAddWorkspace,
  onRemoveWorkspace,
  onBrowseWorkspace,
  themeId,
  themes,
  themeStore,
  onSelectTheme,
  onUpdateTheme,
  onDuplicateTheme,
  onResetPreset,
  onDeleteCustomTheme,
  onImportTheme,
  chatWidth,
  onChatWidthChange,
  uiPrefs,
  onChangeUiPrefs,
  onResetUiPrefs,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab ?? 'account');
  const [query, setQuery] = useState('');
  /** On a phone the list of pages and a page take turns. */
  const [listShown, setListShown] = useState(true);
  /** Setting to scroll to and point out, after choosing it in the search. */
  const [target, setTarget] = useState<SettingEntry | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [confirmingClose, setConfirmingClose] = useState(false);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);

  // Shared feedback banner pinned above the scroll body so it is always visible.
  const [feedback, setFeedback] = useState<SettingsFeedback | null>(null);

  // Runtime / CLI & Updates / Telemetry state
  const [agyBin, setAgyBin] = useState(runtime?.agyPath ?? '');
  const [localUpdates, setLocalUpdates] = useState<UpdatesStatus | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryStatus | null>(null);
  const [telemetryLoading, setTelemetryLoading] = useState(false);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);
  const updates = externalUpdatesStatus ?? localUpdates;

  const applyUpdates = useCallback(
    (next: UpdatesStatus) => {
      setLocalUpdates(next);
      onUpdatesStatusChange?.(next);
    },
    [onUpdatesStatusChange],
  );

  const loadTelemetry = useCallback(() => {
    setTelemetryLoading(true);
    setTelemetryError(null);
    api
      .getTelemetryStatus()
      .then((st) => {
        setTelemetry(st);
        setTelemetryError(null);
      })
      .catch((err) => {
        setTelemetryError(err instanceof Error ? err.message : 'Request failed');
      })
      .finally(() => {
        setTelemetryLoading(false);
      });
  }, []);

  // Account & Auth state
  const [gcpProjectInput, setGcpProjectInput] = useState(gcpProject ?? '');
  const [gcpLocationInput, setGcpLocationInput] = useState(gcpLocation ?? '');
  const [signInProfileId, setSignInProfileId] = useState<string>(
    runtime?.activeProfileId ?? 'default',
  );
  const [signInPanelOpen, setSignInPanelOpen] = useState(false);
  const [signInFlowActive, setSignInFlowActive] = useState(false);

  // Custom OpenAI-compatible provider state
  const effectiveOpenAi = openaiProvider ?? runtime?.openaiProvider;
  const [oaiDraft, setOaiDraft] = useState<OpenAiDraftState>(() =>
    buildOpenAiDraftFromSaved(effectiveOpenAi),
  );
  const [oaiSubTab, setOaiSubTab] = useState<CustomProviderSubTab>('connection');
  const [oaiBusy, setOaiBusy] = useState(false);
  const [oaiFetching, setOaiFetching] = useState(false);
  const [oaiConnTest, setOaiConnTest] = useState<OpenAiConnectionTestResult | null>(null);

  // CLI Settings state
  const [draftSettings, setDraftSettings] = useState<AntigravityCliSettings>(cliSettings);
  const [rawJsonMode, setRawJsonMode] = useState(false);
  const [rawJsonText, setRawJsonText] = useState(() => JSON.stringify(cliSettings, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [cliUi, setCliUi] = useState<CliToolsUiState>(EMPTY_CLI_TOOLS_UI_STATE);

  // Bumped after a successful agy path save so the field adopts the resolved path.
  const [agyAdoptTick, setAgyAdoptTick] = useState(0);

  // Persisted drafts & dirty flags for child-managed tabs (Compaction + Subagents)
  const [compactionDraft, setCompactionDraft] = useState<CompactionDraftState | null>(null);
  const [compactionDirty, setCompactionDirty] = useState(false);
  const [subagentDraft, setSubagentDraft] = useState<SubagentDraftState | null>(null);
  const [subagentsDirty, setSubagentsDirty] = useState(false);

  const savedOaiSnapshot = useMemo(
    () => serializeSavedOpenAiSnapshot(effectiveOpenAi),
    [effectiveOpenAi],
  );
  const savedCliSnapshot = useMemo(
    () => JSON.stringify(cliSettings, null, 2),
    [cliSettings],
  );

  const oaiDirty = useMemo(() => {
    if (oaiDraft.apiKey.trim() || oaiDraft.webSearchApiKey.trim()) return true;
    return serializeOpenAiDraftSnapshot(oaiDraft) !== savedOaiSnapshot;
  }, [oaiDraft, savedOaiSnapshot]);

  const cliDirty = useMemo(() => {
    if (!rawJsonMode && isCliToolsUiPending(cliUi)) return true;
    if (rawJsonMode) return rawJsonText !== savedCliSnapshot;
    return JSON.stringify(draftSettings, null, 2) !== savedCliSnapshot;
  }, [savedCliSnapshot, draftSettings, rawJsonMode, rawJsonText, cliUi]);

  const currentAuth = authMethod ?? runtime?.authMethod ?? 'oauth-personal';
  // GCP inputs are only shown (and discardable) for these auth methods.
  const gcpFieldsVisible = currentAuth === 'oauth-business' || currentAuth === 'agent-platform';
  const gcpDirty =
    gcpFieldsVisible &&
    (gcpProjectInput.trim() !== (gcpProject ?? '') ||
      gcpLocationInput.trim() !== (gcpLocation ?? ''));

  const agyBinDirty = agyBin.trim() !== (runtime?.agyPath ?? '').trim();

  const dirtyTabs = useMemo(() => {
    const list: SettingsTab[] = [];
    if (gcpDirty || apiKeyDraft.trim()) list.push('account');
    if (oaiDirty) list.push('providers');
    if (cliDirty) list.push('cli');
    if (compactionDirty) list.push('compaction');
    if (subagentsDirty) list.push('subagents');
    if (agyBinDirty) list.push('runtime');
    return list;
  }, [gcpDirty, apiKeyDraft, oaiDirty, cliDirty, compactionDirty, subagentsDirty, agyBinDirty]);

  const dirtyTabsRef = useRef(dirtyTabs);
  dirtyTabsRef.current = dirtyTabs;

  // Live refs so background runtime/CLI refreshes never clobber unsaved edits.
  const oaiDraftRef = useRef(oaiDraft);
  oaiDraftRef.current = oaiDraft;
  const oaiDirtyRef = useRef(oaiDirty);
  oaiDirtyRef.current = oaiDirty;
  const rawJsonTextRef = useRef(rawJsonText);
  rawJsonTextRef.current = rawJsonText;
  const gcpInputsRef = useRef('');
  gcpInputsRef.current = `${gcpProjectInput.trim()}\0${gcpLocationInput.trim()}`;
  const agyBinRef = useRef(agyBin);
  agyBinRef.current = agyBin;

  const wasOpenRef = useRef(false);
  const lastSyncedOaiSnapRef = useRef(savedOaiSnapshot);
  const lastSyncedCliSnapRef = useRef(savedCliSnapshot);
  /** The saved settings the current edits started from. */
  const cliBaseRef = useRef(cliSettings);
  const lastSyncedGcpKeyRef = useRef(`${gcpProject ?? ''}\0${gcpLocation ?? ''}`);
  const lastSyncedAgyBinRef = useRef(runtime?.agyPath ?? '');

  const syncOpenAiDraftFromSaved = useCallback((curOai?: OpenAiProviderPublicConfig) => {
    const nextSnap = serializeSavedOpenAiSnapshot(curOai);
    lastSyncedOaiSnapRef.current = nextSnap;
    setOaiDraft(buildOpenAiDraftFromSaved(curOai));
    setOaiConnTest(null);
  }, []);

  const handleRequestClose = useCallback(() => {
    if (dirtyTabsRef.current.length > 0) {
      setConfirmingClose(true);
      return;
    }
    onClose();
  }, [onClose]);

  // Removing the row that had keyboard focus would drop it out of the window.
  useEffect(() => {
    if (open && document.activeElement === document.body) modalRef.current?.focus({ preventScroll: true });
  });

  // Reloading or closing the browser tab would lose the edits as well.
  const hasEdits = open && dirtyTabs.length > 0;
  useEffect(() => {
    if (!hasEdits) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasEdits]);

  // Good news goes away by itself; problems stay until they are dealt with.
  useEffect(() => {
    if (feedback?.kind !== 'ok') return;
    const id = window.setTimeout(() => setFeedback(null), 5000);
    return () => window.clearTimeout(id);
  }, [feedback]);

  // Bring a setting chosen in the search into view once its page is there.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!target || !body) return;
    let row: HTMLElement | null = null;
    let timer = 0;
    const show = () => {
      const el = body.querySelector<HTMLElement>(`[data-setting="${CSS.escape(target.label)}"]`);
      row = el?.closest<HTMLElement>('.settings-row, .settings-group') ?? el;
      if (!row) return false;
      row.scrollIntoView({ block: 'center' });
      row.classList.add('is-found');
      row.querySelector<HTMLElement>('input, select, textarea, button')?.focus({ preventScroll: true });
      window.clearTimeout(timer);
      timer = window.setTimeout(() => row?.classList.remove('is-found'), 1800);
      return true;
    };
    // Some pages load their settings first, so give the row a moment to appear.
    const waiting = new MutationObserver(() => show() && waiting.disconnect());
    if (!show()) {
      waiting.observe(body, { childList: true, subtree: true });
      timer = window.setTimeout(() => waiting.disconnect(), 5000);
    }
    return () => {
      waiting.disconnect();
      window.clearTimeout(timer);
      row?.classList.remove('is-found');
    };
  }, [target]);

  // Pick initial tab on modal open and load current updates/telemetry/sign-in status
  useEffect(() => {
    if (!open) return;
    // Without a wish, come back to the page that was open last.
    if (initialTab) setActiveTab(initialTab);
    else if (runtime && !runtime.agyInstalled) setActiveTab('runtime');
    setListShown(!initialTab);
    setSignInPanelOpen(false);
    let alive = true;
    api
      .getUpdatesStatus()
      .then((st) => {
        if (alive) applyUpdates(st);
      })
      .catch(() => undefined);
    setTelemetryLoading(true);
    setTelemetryError(null);
    api
      .getTelemetryStatus()
      .then((st) => {
        if (alive) {
          setTelemetry(st);
          setTelemetryError(null);
        }
      })
      .catch((err) => {
        if (alive) setTelemetryError(err instanceof Error ? err.message : 'Request failed');
      })
      .finally(() => {
        if (alive) setTelemetryLoading(false);
      });
    api
      .googleSignInStatus()
      .then((st) => {
        if (!alive) return;
        const inProgress = ['starting', 'awaiting-code', 'verifying'].includes(st.phase);
        setSignInFlowActive(inProgress);
        if (inProgress) {
          setSignInPanelOpen(true);
          if (st.profileId) setSignInProfileId(st.profileId);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [open, initialTab, applyUpdates]);

  // Reset transient modal drafts ONLY on modal open transitions (false -> true).
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const nextAgyPath = runtime?.agyPath ?? '';
    setAgyBin(nextAgyPath);
    lastSyncedAgyBinRef.current = nextAgyPath;
    setGcpProjectInput(gcpProject ?? '');
    setGcpLocationInput(gcpLocation ?? '');
    lastSyncedGcpKeyRef.current = `${gcpProject ?? ''}\0${gcpLocation ?? ''}`;
    setDraftSettings(cliSettings);
    cliBaseRef.current = cliSettings;
    setRawJsonMode(false);
    setRawJsonText(savedCliSnapshot);
    lastSyncedCliSnapRef.current = savedCliSnapshot;
    setJsonError(null);
    setCliUi(EMPTY_CLI_TOOLS_UI_STATE);
    setFeedback(null);
    setQuery('');
    setTarget(null);
    setApiKeyDraft('');
    setConfirmingClose(false);
    setCompactionDraft(null);
    setCompactionDirty(false);
    setSubagentDraft(null);
    setSubagentsDirty(false);
    syncOpenAiDraftFromSaved(effectiveOpenAi);
    setSignInProfileId((prev) => {
      const list = runtime?.profiles ?? [];
      if (list.some((p) => p.id === prev)) return prev;
      return runtime?.activeProfileId ?? 'default';
    });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Dirty-aware background sync for Custom Provider.
  useEffect(() => {
    if (!open) return;
    if (savedOaiSnapshot === lastSyncedOaiSnapRef.current) {
      if (
        effectiveOpenAi?.lastFetchedAt &&
        effectiveOpenAi.lastFetchedAt !== oaiDraftRef.current.lastFetchedAt
      ) {
        setOaiDraft((prev) =>
          prev.lastFetchedAt === effectiveOpenAi.lastFetchedAt
            ? prev
            : { ...prev, lastFetchedAt: effectiveOpenAi.lastFetchedAt },
        );
      }
      return;
    }
    // Compare with what the draft came from. Against the new version it always looks edited.
    const mine = oaiDraftRef.current;
    const untouched =
      !mine.apiKey.trim() &&
      !mine.webSearchApiKey.trim() &&
      serializeOpenAiDraftSnapshot(mine) === lastSyncedOaiSnapRef.current;
    lastSyncedOaiSnapRef.current = savedOaiSnapshot;
    if (untouched) {
      setOaiDraft(buildOpenAiDraftFromSaved(effectiveOpenAi));
    }
  }, [open, savedOaiSnapshot, effectiveOpenAi]);

  // Dirty-aware background sync for CLI settings.
  useEffect(() => {
    if (!open) return;
    if (savedCliSnapshot === lastSyncedCliSnapRef.current) return;
    lastSyncedCliSnapRef.current = savedCliSnapshot;
    if (rawJsonMode) {
      // Left alone while it is being typed; edits are merged when they are saved.
      if (rawJsonTextRef.current === JSON.stringify(cliBaseRef.current, null, 2)) {
        setDraftSettings(cliSettings);
        setRawJsonText(savedCliSnapshot);
        cliBaseRef.current = cliSettings;
      }
    } else {
      // Something else changed the file: carry any edits over to the new version.
      const base = cliBaseRef.current;
      setDraftSettings((mine) => rebaseSettings(base, mine, cliSettings));
      cliBaseRef.current = cliSettings;
    }
  }, [open, savedCliSnapshot, cliSettings, rawJsonMode]);

  // Dirty-aware background sync for GCP project/location.
  useEffect(() => {
    if (!open) return;
    const nextKey = `${gcpProject ?? ''}\0${gcpLocation ?? ''}`;
    if (nextKey === lastSyncedGcpKeyRef.current) return;
    const untouched = `${gcpInputsRef.current}` === lastSyncedGcpKeyRef.current;
    lastSyncedGcpKeyRef.current = nextKey;
    if (untouched) {
      setGcpProjectInput(gcpProject ?? '');
      setGcpLocationInput(gcpLocation ?? '');
    }
  }, [open, gcpProject, gcpLocation]);

  // Dirty-aware background sync for agy binary path and valid sign-in target profile.
  const lastAgyAdoptTickRef = useRef(agyAdoptTick);
  useEffect(() => {
    if (!open) return;
    const nextAgyPath = runtime?.agyPath ?? '';
    if (agyAdoptTick !== lastAgyAdoptTickRef.current) {
      // Just saved: show the path the server actually resolved (e.g. `agy` -> /usr/bin/agy,
      // or blank -> the current binary) so the field does not stay falsely dirty.
      lastAgyAdoptTickRef.current = agyAdoptTick;
      setAgyBin(nextAgyPath);
      lastSyncedAgyBinRef.current = nextAgyPath;
    } else if (nextAgyPath !== lastSyncedAgyBinRef.current) {
      if (agyBinRef.current === lastSyncedAgyBinRef.current) {
        setAgyBin(nextAgyPath);
      }
      lastSyncedAgyBinRef.current = nextAgyPath;
    }
    setSignInProfileId((prev) => {
      const list = runtime?.profiles ?? [];
      if (list.some((p) => p.id === prev)) return prev;
      return runtime?.activeProfileId ?? 'default';
    });
  }, [open, runtime?.agyPath, runtime?.profiles, runtime?.activeProfileId, agyAdoptTick]);

  // Capture opener focus once on open and restore it on close.
  useEffect(() => {
    if (!open) return;
    prevFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = modalRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus();
    }
    return () => {
      const prev = prevFocusedRef.current;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open]);

  // Escape layering and Tab focus trap inside the modal dialog.
  useEffect(() => {
    if (!open) return;
    const dialog = modalRef.current;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.preventDefault();
        handleRequestClose();
        return;
      }

      if (e.key === 'Tab' && dialog) {
        const focusables = Array.from(
          dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || active === dialog || !dialog.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !dialog.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, handleRequestClose]);

  const results = useMemo(() => searchSettings(query), [query]);

  if (!open) {
    return null;
  }

  const switchTab = (next: SettingsTab) => {
    setActiveTab(next);
    setListShown(false);
    setTarget(null);
    setFeedback(null);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  };

  const openSetting = (entry: SettingEntry) => {
    switchTab(entry.tab);
    if (entry.part) setOaiSubTab(entry.part);
    // The form view holds the settings; raw JSON has nothing to point at.
    if (entry.tab === 'cli' && rawJsonMode && !cliDirty) setRawJsonMode(false);
    setTarget({ ...entry });
  };

  const handleSaveAgyBin = async (agyBinValue?: string) => {
    await onSaveAgyBin(agyBinValue);
    setAgyAdoptTick((t) => t + 1);
  };

  const handleRecheckRuntime = async () => {
    const next = await api.refreshRuntime();
    onRuntimeChange?.(next);
  };

  const claude = runtime?.claudeProvider;
  const accountNeedsAttention = Boolean(runtime?.authRequired || runtime?.authConfigIssue);
  const runtimeNeedsAttention = Boolean(
    runtime && (!runtime.agyInstalled || runtime.agyVersionWarning),
  );
  const updatesAvailableCount =
    (updates?.agy.updateAvailable ? 1 : 0) + (updates?.graviton.updateAvailable ? 1 : 0);

  const handleSaveOpenAi = async () => {
    if (!onSaveOpenAiProvider) return;
    setOaiBusy(true);
    setFeedback(null);
    try {
      const draft = oaiDraftRef.current;
      const visibleIds = draft.catalog.filter((m) => m.visible).map((m) => m.id);
      const draftModelId = draft.model.trim();
      const primaryModel =
        draft.catalog.length === 0
          ? ''
          : (draftModelId && visibleIds.includes(draftModelId)
              ? draftModelId
              : visibleIds[0] ||
                (draftModelId && draft.catalog.some((m) => m.id === draftModelId)
                  ? draftModelId
                  : draft.catalog[0]?.id) ||
                '');
      const maxTokNum = draft.maxTokens.trim() ? Number.parseInt(draft.maxTokens.trim(), 10) : null;
      const cleanedRules = draft.systemPromptRules
        .filter((r) => r.find.length > 0)
        .map((r) => ({
          find: r.find,
          replace: r.replace,
          ...(r.regex ? { regex: true } : {}),
          ...(r.enabled === false ? { enabled: false } : {}),
        }));
      const trimmedSysPrompt = draft.systemPromptText.trim();
      const systemPromptPayload: OpenAiSystemPromptConfig | null =
        draft.systemPromptMode === 'off' && !trimmedSysPrompt && cleanedRules.length === 0
          ? null
          : {
              mode: draft.systemPromptMode,
              ...(trimmedSysPrompt ? { text: trimmedSysPrompt } : {}),
              ...(cleanedRules.length > 0 ? { replacements: cleanedRules } : {}),
            };
      const saved = await onSaveOpenAiProvider({
        enabled: draft.enabled,
        name: draft.name.trim(),
        baseUrl: draft.baseUrl.trim(),
        model: primaryModel,
        models: visibleIds,
        modelCatalog: draft.catalog,
        autoFetchModels: draft.autoFetch,
        fastModel: draft.fastModel.trim(),
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        maxTokens: maxTokNum && Number.isFinite(maxTokNum) && maxTokNum > 0 ? maxTokNum : null,
        sendReasoningEffort: draft.sendEffort,
        systemPrompt: systemPromptPayload,
        webSearch: {
          provider: draft.webSearchProvider,
          baseUrl: draft.webSearchBaseUrl.trim(),
          ...(draft.webSearchApiKey.trim() ? { apiKey: draft.webSearchApiKey.trim() } : {}),
        },
        activate: currentAuth === 'openai-compatible',
      });
      if (saved) {
        syncOpenAiDraftFromSaved(saved);
      } else {
        setOaiDraft((prev) => ({
          ...prev,
          model: primaryModel,
          apiKey: '',
          webSearchApiKey: '',
        }));
      }
      setFeedback({
        kind: 'ok',
        text:
          currentAuth === 'openai-compatible' || draft.enabled
            ? `Saved. ${visibleIds.length} model${visibleIds.length === 1 ? '' : 's'} to choose from.`
            : 'Saved. Its models stay hidden while it is turned off.',
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save custom provider',
      });
    } finally {
      setOaiBusy(false);
    }
  };

  const handleToggleOpenAiEnabled = async (next: boolean) => {
    const canQuickToggle = !oaiDirtyRef.current && Boolean(effectiveOpenAi?.baseUrl?.trim());
    setOaiDraft((prev) => ({ ...prev, enabled: next }));
    if (!canQuickToggle || !onSaveOpenAiProvider) return;
    setOaiBusy(true);
    setFeedback(null);
    try {
      const saved = await onSaveOpenAiProvider({ enabled: next });
      if (saved) {
        lastSyncedOaiSnapRef.current = serializeSavedOpenAiSnapshot(saved);
        setOaiDraft(buildOpenAiDraftFromSaved(saved));
      }
      setFeedback({
        kind: 'ok',
        text: next
          ? 'Its models are now in the model picker.'
          : 'Its models are now hidden.',
      });
    } catch (err) {
      setOaiDraft((prev) => ({ ...prev, enabled: !next }));
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to update custom provider status',
      });
    } finally {
      setOaiBusy(false);
    }
  };

  const handleClearOpenAiApiKey = async () => {
    if (!onSaveOpenAiProvider) return;
    setOaiBusy(true);
    setFeedback(null);
    try {
      await onSaveOpenAiProvider({ apiKey: '' });
      setOaiDraft((prev) => ({ ...prev, apiKey: '' }));
      setFeedback({ kind: 'ok', text: 'Key removed.' });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to clear provider API key',
      });
    } finally {
      setOaiBusy(false);
    }
  };

  const handleClearOpenAiWebSearchApiKey = async () => {
    if (!onSaveOpenAiProvider) return;
    setOaiBusy(true);
    setFeedback(null);
    try {
      await onSaveOpenAiProvider({ webSearch: { apiKey: '' } });
      setOaiDraft((prev) => ({ ...prev, webSearchApiKey: '' }));
      setFeedback({ kind: 'ok', text: 'Search key removed.' });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to clear web search API key',
      });
    } finally {
      setOaiBusy(false);
    }
  };

  const handleFetchOpenAiModels = async (opts?: { fromConnectionTest?: boolean }) => {
    const draft = oaiDraftRef.current;
    const trimmedUrl = draft.baseUrl.trim();
    if (!trimmedUrl) return;
    setOaiFetching(true);
    if (opts?.fromConnectionTest) {
      setOaiConnTest(null);
    }
    setFeedback(null);
    try {
      const res = await api.discoverOpenAiModels({
        baseUrl: trimmedUrl,
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      });
      // The address may have been changed while this was on its way.
      if (oaiDraftRef.current.baseUrl.trim() !== trimmedUrl) return;
      // Another server has other models. Only keep the ones that were added by hand.
      const savedUrl = effectiveOpenAi?.baseUrl;
      const moved = Boolean(savedUrl) && !isSameServer(savedUrl!, trimmedUrl);
      const keep = (list: OpenAiDraftState['catalog']) => (moved ? list.filter((m) => m.source === 'manual') : list);
      const previewMerged = mergeDiscoveredCatalog(keep(oaiDraftRef.current.catalog), res.catalog);
      const addedCount = previewMerged.addedCount;
      const visibleAfter = previewMerged.merged.filter((m) => m.visible).length;
      setOaiDraft((prev) => {
        const mergedRes = mergeDiscoveredCatalog(keep(prev.catalog), res.catalog);
        const firstVisible = mergedRes.merged.find((m) => m.visible);
        const known = mergedRes.merged.some((m) => m.id === prev.model.trim());
        const nextModel = !known && firstVisible ? firstVisible.id : prev.model;
        return {
          ...prev,
          catalog: mergedRes.merged,
          model: nextModel,
          lastFetchedAt: res.fetchedAt,
        };
      });
      const total = res.catalog.length;
      const summaryText =
        total === 0
          ? 'It answers, but lists no models. Add one by its ID under Models.'
          : visibleAfter === 0
            ? `It works. Choose which of its ${total} models to show, then save.`
            : `It works: ${total} model${total === 1 ? '' : 's'}${addedCount > 0 && addedCount < total ? `, ${addedCount} new` : ''}.`;
      setOaiConnTest({
        kind: 'ok',
        text: summaryText,
        total: res.catalog.length,
        added: addedCount,
        testedUrl: trimmedUrl,
      });
      if (!opts?.fromConnectionTest) {
        setFeedback({ kind: 'ok', text: summaryText });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch models from provider';
      setOaiConnTest({
        kind: 'err',
        text: msg,
        testedUrl: trimmedUrl,
      });
      if (!opts?.fromConnectionTest) {
        setFeedback({ kind: 'err', text: msg });
      }
    } finally {
      setOaiFetching(false);
    }
  };

  const attention = (tab: SettingsTab): string | null => {
    if (dirtyTabs.includes(tab)) return 'Not saved yet';
    if (tab === 'account' && accountNeedsAttention) return 'Needs attention';
    if (tab === 'claude' && claude?.enabled && !claude.ready && !claude.checking) return 'Needs attention';
    if (tab === 'runtime' && runtimeNeedsAttention) return 'Needs attention';
    if (tab === 'runtime' && updatesAvailableCount > 0) return 'Update available';
    return null;
  };

  const versions = [
    updates?.graviton.currentVersion && `Graviton ${bareVersion(updates.graviton.currentVersion)}`,
    runtime?.agyVersion && `agy ${bareVersion(runtime.agyVersion)}`,
  ].filter(Boolean);

  // Appearance and projects do not depend on the server's settings.
  const needsRuntime = activeTab !== 'customization' && activeTab !== 'workspaces';

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleRequestClose();
      }}
    >
      <div
        ref={modalRef}
        className={`modal-card settings-modal${listShown ? ' shows-list' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        tabIndex={-1}
      >
        <nav className="settings-nav" aria-label="Settings pages">
          <h2 id="settings-modal-title">Settings</h2>
          <div className="panel-search">
            <Search size={15} strokeWidth={1.6} aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              role="searchbox"
              placeholder="Find a setting"
              aria-label="Find a setting"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query) {
                  // Clears the search first; pressing it again closes Settings.
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery('');
                } else if (e.key === 'Enter' && results[0]) {
                  e.preventDefault();
                  openSetting(results[0]);
                }
              }}
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                <X size={15} />
              </button>
            )}
          </div>

          {query.trim() ? (
            <ul className="settings-results" aria-label="Matching settings">
              {results.map((entry) => (
                <li key={`${entry.tab}:${entry.label}`}>
                  <button type="button" onClick={() => openSetting(entry)}>
                    {entry.label}
                    <small>{SETTINGS_TAB_LABELS[entry.tab]}</small>
                  </button>
                </li>
              ))}
              {results.length === 0 && <li className="panel-hint">No setting matches “{query.trim()}”.</li>}
            </ul>
          ) : (
            NAV.map((group, i) => (
              <ul key={i}>
                {group.map(([id, Icon]) => {
                  const note = attention(id);
                  return (
                    <li key={id}>
                      <button type="button" aria-current={activeTab === id ? 'page' : undefined} onClick={() => switchTab(id)}>
                        <Icon size={17} strokeWidth={1.6} aria-hidden="true" />
                        {SETTINGS_TAB_LABELS[id]}
                        {note && (
                          <span
                            className={`settings-dot${note === 'Not saved yet' ? ' is-edit' : ''}`}
                            role="img"
                            aria-label={note}
                            title={note}
                          />
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ))
          )}
          {versions.length > 0 && <footer>{versions.join(', ')}</footer>}
        </nav>

        <div className="settings-page">
          <div className="settings-top">
            <button type="button" className="icon-btn settings-back" aria-label="All settings" onClick={() => setListShown(true)}>
              <ArrowLeft size={18} />
            </button>
            {feedback && (
              <div role={feedback.kind === 'err' ? 'alert' : 'status'} className={`settings-feedback is-${feedback.kind}`}>
                <span>{feedback.text}</span>
                <button type="button" aria-label="Dismiss" onClick={() => setFeedback(null)}>
                  <X size={14} />
                </button>
              </div>
            )}
          </div>
          <button type="button" className="icon-btn settings-close" onClick={handleRequestClose} aria-label="Close settings" title="Close">
            <X size={17} strokeWidth={1.75} />
          </button>

          <div ref={bodyRef} className="modal-body settings-body">
            {needsRuntime && !runtime && (
              <div className="panel-empty">
                <strong>These settings are not here yet</strong>
                <span>Graviton is still starting, or this page has lost its connection to it.</span>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() =>
                    api.getRuntime().then(
                      (rt) => onRuntimeChange?.(rt),
                      (err) => setFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) }),
                    )
                  }
                >
                  Try again
                </button>
              </div>
            )}
            {activeTab === 'account' && runtime && (
              <AccountTab
                runtime={runtime}
                currentAuth={currentAuth}
                hasGeminiApiKey={hasGeminiApiKey}
                gcpProjectInput={gcpProjectInput}
                gcpLocationInput={gcpLocationInput}
                gcpDirty={gcpDirty}
                onChangeGcpProject={setGcpProjectInput}
                onChangeGcpLocation={setGcpLocationInput}
                onDiscardGcp={() => {
                  setGcpProjectInput(gcpProject ?? '');
                  setGcpLocationInput(gcpLocation ?? '');
                }}
                apiKeyDraft={apiKeyDraft}
                onChangeApiKeyDraft={setApiKeyDraft}
                signInProfileId={signInProfileId}
                onChangeSignInProfileId={setSignInProfileId}
                signInPanelOpen={signInPanelOpen}
                onChangeSignInPanelOpen={setSignInPanelOpen}
                signInFlowActive={signInFlowActive}
                onChangeSignInFlowActive={setSignInFlowActive}
                onSaveGeminiApiKey={onSaveGeminiApiKey}
                onSelectAuthMethod={onSelectAuthMethod}
                onSaveGcp={onSaveGcp}
                onSignedIn={onSignedIn}
                onCreateProfile={onCreateProfile}
                onActivateProfile={onActivateProfile}
                onLogoutProfile={onLogoutProfile}
                onRenameProfile={onRenameProfile}
                onDeleteProfile={onDeleteProfile}
                onSwitchTab={switchTab}
                onFeedback={setFeedback}
              />
            )}

            {activeTab === 'claude' && claude && <ClaudeTab claude={claude} onFeedback={setFeedback} />}

            {activeTab === 'providers' && runtime && (
              <CustomProviderPanel
                currentAuth={currentAuth}
                savedConfig={effectiveOpenAi}
                draft={oaiDraft}
                dirty={oaiDirty}
                busy={oaiBusy}
                fetching={oaiFetching}
                subTab={oaiSubTab}
                connectionTest={oaiConnTest}
                onChangeSubTab={(nextSub) => {
                  setOaiSubTab(nextSub);
                  if (bodyRef.current) bodyRef.current.scrollTop = 0;
                }}
                onChangeDraft={setOaiDraft}
                onToggleEnabled={handleToggleOpenAiEnabled}
                onSave={handleSaveOpenAi}
                onDiscard={() => syncOpenAiDraftFromSaved(effectiveOpenAi)}
                onClearApiKey={handleClearOpenAiApiKey}
                onClearWebSearchApiKey={handleClearOpenAiWebSearchApiKey}
                onFetchModels={handleFetchOpenAiModels}
                onOpenAccountTab={() => switchTab('account')}
              />
            )}

            {activeTab === 'cli' && runtime && (
              <CliToolsTab
                runtime={runtime}
                cliSettings={cliSettings}
                draftSettings={draftSettings}
                onChangeDraftSettings={setDraftSettings}
                rawJsonMode={rawJsonMode}
                onChangeRawJsonMode={setRawJsonMode}
                rawJsonText={rawJsonText}
                onChangeRawJsonText={setRawJsonText}
                jsonError={jsonError}
                onChangeJsonError={setJsonError}
                cliDirty={cliDirty}
                uiState={cliUi}
                onChangeUiState={setCliUi}
                settingsBase={cliBaseRef}
                onSaveCliSettings={onSaveCliSettings}
                onFeedback={setFeedback}
              />
            )}

            {activeTab === 'compaction' && runtime && (
              <AutoCompactionSettingsCard
                runtime={runtime}
                onRuntimeChange={onRuntimeChange}
                onFeedback={setFeedback}
                persistedDraft={compactionDraft}
                onPersistDraft={setCompactionDraft}
                onDirtyChange={setCompactionDirty}
              />
            )}

            {activeTab === 'subagents' && runtime && (
              <SubagentSettingsPanel
                runtime={runtime}
                onRuntimeChange={onRuntimeChange}
                onOpenProviders={() => switchTab('providers')}
                onOpenAccount={() => switchTab('account')}
                onFeedback={setFeedback}
                persistedDraft={subagentDraft}
                onPersistDraft={setSubagentDraft}
                onDirtyChange={setSubagentsDirty}
              />
            )}

            {activeTab === 'workspaces' && (
              <WorkspacesTab
                workspaces={workspaces}
                onAddWorkspace={onAddWorkspace}
                onRemoveWorkspace={onRemoveWorkspace}
                onBrowseWorkspace={onBrowseWorkspace}
                onFeedback={setFeedback}
              />
            )}

            {activeTab === 'customization' && (
              <AppearanceTab
                themeId={themeId}
                themes={themes}
                themeStore={themeStore}
                onSelectTheme={onSelectTheme}
                onUpdateTheme={onUpdateTheme}
                onDuplicateTheme={onDuplicateTheme}
                onResetPreset={onResetPreset}
                onDeleteCustomTheme={onDeleteCustomTheme}
                onImportTheme={onImportTheme}
                chatWidth={chatWidth}
                onChatWidthChange={onChatWidthChange}
                uiPrefs={uiPrefs}
                onChangeUiPrefs={onChangeUiPrefs}
                onResetUiPrefs={onResetUiPrefs}
                onFeedback={setFeedback}
              />
            )}

            {activeTab === 'runtime' && runtime && (
              <RuntimeTab
                runtime={runtime}
                updates={updates}
                onUpdatesChange={applyUpdates}
                telemetry={telemetry}
                telemetryError={telemetryError}
                telemetryLoading={telemetryLoading}
                onRetryTelemetry={loadTelemetry}
                onTelemetryChange={setTelemetry}
                agyBin={agyBin}
                agyBinDirty={agyBinDirty}
                onChangeAgyBin={setAgyBin}
                onDiscardAgyBin={() => setAgyBin(runtime?.agyPath ?? '')}
                onSaveAgyBin={handleSaveAgyBin}
                onRecheck={handleRecheckRuntime}
                onFeedback={setFeedback}
              />
            )}
          </div>
        </div>
      </div>

      {confirmingClose && (
        <ConfirmDialog
          title="Close without saving?"
          message={
            <p>
              Your changes to <strong>{dirtyTabs.map((t) => SETTINGS_TAB_LABELS[t]).join(', ')}</strong> are not saved yet.
            </p>
          }
          confirmLabel="Close without saving"
          cancelLabel="Keep editing"
          danger
          onCancel={() => {
            setConfirmingClose(false);
            // Lead to the edits if they are on another page.
            if (dirtyTabs[0] && !dirtyTabs.includes(activeTab)) switchTab(dirtyTabs[0]);
          }}
          onConfirm={() => {
            setConfirmingClose(false);
            onClose();
          }}
        />
      )}
    </div>
  );
}

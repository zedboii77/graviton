import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  Cpu,
  FolderOpen,
  Minimize2,
  Palette,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  X,
} from 'lucide-react';
import type {
  AntigravityCliSettings,
  OpenAiProviderPublicConfig,
  OpenAiSystemPromptConfig,
  SubagentBridgeConfig,
  TelemetryStatus,
  UpdatesStatus,
} from '@graviton/shared';
import { api } from '../lib/api';
import { mergeDiscoveredCatalog } from './OpenAiModelManager';
import {
  CustomProviderPanel,
  buildOpenAiDraftFromSaved,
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
import { CliToolsTab, EMPTY_CLI_TOOLS_UI_STATE, isCliToolsUiPending, type CliToolsUiState } from './settings/CliToolsTab';
import { WorkspacesTab } from './settings/WorkspacesTab';
import { AppearanceTab } from './settings/AppearanceTab';
import { RuntimeTab } from './settings/RuntimeTab';
import {
  SETTINGS_TAB_LABELS,
  type OpenAiProviderDraftPayload,
  type SettingsFeedback,
  type SettingsModalProps,
  type SettingsNavGroupMeta,
  type SettingsTab,
} from './settings/types';

export type { SettingsTab, OpenAiProviderDraftPayload, SettingsModalProps };

const NAV_GROUPS: SettingsNavGroupMeta[] = [
  {
    heading: 'Providers & Auth',
    items: [
      {
        id: 'account',
        label: 'Account',
        icon: <ShieldCheck size={15} strokeWidth={1.8} />,
        keywords: 'google oauth sign in login logout profile fallback gemini api key vertex gcp enterprise',
      },
      {
        id: 'providers',
        label: 'Custom Provider',
        icon: <Cpu size={15} strokeWidth={1.8} />,
        keywords: 'openai openrouter deepseek ollama lm studio base url model catalog web search tavily brave serper exa searxng system prompt reasoning',
      },
    ],
  },
  {
    heading: 'Agent & Workspace',
    items: [
      {
        id: 'cli',
        label: 'Agent & Tools',
        icon: <SlidersHorizontal size={15} strokeWidth={1.8} />,
        keywords: 'permissions tool approval turbo sandbox strict agent mode verbosity non-workspace credits allow deny rules mcp servers json',
      },
      {
        id: 'compaction',
        label: 'Auto-Compaction',
        icon: <Minimize2 size={15} strokeWidth={1.8} />,
        keywords: 'context window summary checkpoint threshold overflow recovery retry reserve headroom ceiling tokens instructions',
      },
      {
        id: 'subagents',
        label: 'Subagents',
        icon: <Bot size={15} strokeWidth={1.8} />,
        keywords: 'cswarm parallel workers presets coder researcher reviewer worktree concurrency timeout cleanup',
      },
      {
        id: 'workspaces',
        label: 'Workspaces',
        icon: <FolderOpen size={15} strokeWidth={1.8} />,
        keywords: 'project folder directory path browse register remove',
      },
    ],
  },
  {
    heading: 'Preferences & System',
    items: [
      {
        id: 'customization',
        label: 'Appearance',
        icon: <Palette size={15} strokeWidth={1.8} />,
        keywords: 'theme dark light palette color syntax editor font size chat width density sidebar top bar tabs quota resources timestamps playful status activity reasoning',
      },
      {
        id: 'runtime',
        label: 'CLI & Runtime',
        icon: <Terminal size={15} strokeWidth={1.8} />,
        keywords: 'agy binary path version acp update auto-update graviton telemetry privacy stats install command login command profile directory',
      },
    ],
  },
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
  const [navSearch, setNavSearch] = useState('');
  const [confirmingClose, setConfirmingClose] = useState(false);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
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
  const [renamingProfileId, setRenamingProfileId] = useState<string | null>(null);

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
    if (gcpDirty) list.push('account');
    if (oaiDirty) list.push('providers');
    if (cliDirty) list.push('cli');
    if (compactionDirty) list.push('compaction');
    if (subagentsDirty) list.push('subagents');
    if (agyBinDirty) list.push('runtime');
    return list;
  }, [gcpDirty, oaiDirty, cliDirty, compactionDirty, subagentsDirty, agyBinDirty]);

  const dirtyTabsRef = useRef(dirtyTabs);
  dirtyTabsRef.current = dirtyTabs;

  // Live refs so background runtime/CLI refreshes never clobber unsaved edits.
  const oaiDraftRef = useRef(oaiDraft);
  oaiDraftRef.current = oaiDraft;
  const oaiDirtyRef = useRef(oaiDirty);
  oaiDirtyRef.current = oaiDirty;
  const cliDirtyRef = useRef(cliDirty);
  cliDirtyRef.current = cliDirty;
  const gcpDirtyRef = useRef(gcpDirty);
  gcpDirtyRef.current = gcpDirty;
  const agyBinRef = useRef(agyBin);
  agyBinRef.current = agyBin;

  const wasOpenRef = useRef(false);
  const lastSyncedOaiSnapRef = useRef(savedOaiSnapshot);
  const lastSyncedCliSnapRef = useRef(savedCliSnapshot);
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

  // Clear confirm-close banner automatically if user saves or discards all dirty drafts.
  useEffect(() => {
    if (dirtyTabs.length === 0 && confirmingClose) {
      setConfirmingClose(false);
    }
  }, [dirtyTabs.length, confirmingClose]);

  // Pick initial tab on modal open and load current updates/telemetry/sign-in status
  useEffect(() => {
    if (!open) return;
    if (initialTab) {
      setActiveTab(initialTab);
    } else if (runtime && !runtime.agyInstalled) {
      setActiveTab('runtime');
    } else {
      setActiveTab('account');
    }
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
    setRawJsonText(savedCliSnapshot);
    lastSyncedCliSnapRef.current = savedCliSnapshot;
    setJsonError(null);
    setCliUi(EMPTY_CLI_TOOLS_UI_STATE);
    setFeedback(null);
    setNavSearch('');
    setConfirmingClose(false);
    setRenamingProfileId(null);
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
    lastSyncedOaiSnapRef.current = savedOaiSnapshot;
    if (!oaiDirtyRef.current) {
      setOaiDraft(buildOpenAiDraftFromSaved(effectiveOpenAi));
    }
  }, [open, savedOaiSnapshot, effectiveOpenAi]);

  // Dirty-aware background sync for CLI settings.
  useEffect(() => {
    if (!open) return;
    if (savedCliSnapshot === lastSyncedCliSnapRef.current) return;
    lastSyncedCliSnapRef.current = savedCliSnapshot;
    if (!cliDirtyRef.current) {
      setDraftSettings(cliSettings);
      setRawJsonText(savedCliSnapshot);
      setJsonError(null);
    }
  }, [open, savedCliSnapshot, cliSettings]);

  // Dirty-aware background sync for GCP project/location.
  useEffect(() => {
    if (!open) return;
    const nextKey = `${gcpProject ?? ''}\0${gcpLocation ?? ''}`;
    if (nextKey === lastSyncedGcpKeyRef.current) return;
    lastSyncedGcpKeyRef.current = nextKey;
    if (!gcpDirtyRef.current) {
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
        if (confirmingClose) {
          e.preventDefault();
          setConfirmingClose(false);
          return;
        }
        if (renamingProfileId) {
          e.preventDefault();
          setRenamingProfileId(null);
          return;
        }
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
  }, [open, confirmingClose, renamingProfileId, handleRequestClose]);

  const filteredNavGroups = useMemo(() => {
    const q = navSearch.trim().toLowerCase();
    if (!q) return NAV_GROUPS;
    return NAV_GROUPS.map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          group.heading.toLowerCase().includes(q) ||
          item.keywords.toLowerCase().includes(q),
      ),
    })).filter((group) => group.items.length > 0);
  }, [navSearch]);

  if (!open) {
    return null;
  }

  const switchTab = (next: SettingsTab) => {
    setActiveTab(next);
    setFeedback(null);
    setConfirmingClose(false);
    // The rename draft lives in the Account tab; drop an in-progress rename when leaving it.
    if (next !== 'account') setRenamingProfileId(null);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  };

  const handleSaveAgyBin = async (agyBinValue?: string) => {
    await onSaveAgyBin(agyBinValue);
    setAgyAdoptTick((t) => t + 1);
  };

  const handleRecheckRuntime = async () => {
    const next = await api.refreshRuntime();
    onRuntimeChange?.(next);
  };

  const visibleOaiCount = oaiDraft.catalog.filter((m) => m.visible).length;
  const oaiConfiguredAndOn = Boolean(
    (effectiveOpenAi?.baseUrl?.trim() || oaiDraft.baseUrl.trim()) &&
      (currentAuth === 'openai-compatible' || oaiDraft.enabled),
  );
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
          currentAuth === 'openai-compatible'
            ? `Custom provider saved (${visibleIds.length} visible model${visibleIds.length === 1 ? '' : 's'}).`
            : draft.enabled
              ? `Custom provider saved (${visibleIds.length} model${visibleIds.length === 1 ? '' : 's'} active alongside primary account).`
              : 'Custom provider saved and hidden from the model picker.',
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
          ? 'Custom provider enabled alongside primary account.'
          : 'Custom provider hidden from the model picker.',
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
      setFeedback({ kind: 'ok', text: 'Provider API key cleared.' });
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
      setFeedback({ kind: 'ok', text: 'Web search API key cleared.' });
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
      const previewMerged = mergeDiscoveredCatalog(oaiDraftRef.current.catalog, res.catalog);
      const addedCount = previewMerged.addedCount;
      const visibleAfter = previewMerged.merged.filter((m) => m.visible).length;
      setOaiDraft((prev) => {
        const mergedRes = mergeDiscoveredCatalog(prev.catalog, res.catalog);
        const firstVisible = mergedRes.merged.find((m) => m.visible);
        const nextModel =
          !prev.model.trim() && firstVisible ? firstVisible.id : prev.model;
        return {
          ...prev,
          catalog: mergedRes.merged,
          model: nextModel,
          lastFetchedAt: res.fetchedAt,
        };
      });
      const summaryText =
        res.catalog.length > 0
          ? visibleAfter === 0
            ? `Connected — fetched ${res.catalog.length} model${res.catalog.length === 1 ? '' : 's'}. Pick which ones to show in Models, then save.`
            : `Fetched ${res.catalog.length} model${res.catalog.length === 1 ? '' : 's'} from /models${addedCount > 0 ? ` (${addedCount} new)` : ''}. Save provider to apply.`
          : 'Connected, but /models returned an empty list. Add a model ID manually in Models.';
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

  const renderNavMeta = (tabId: SettingsTab) => {
    if (tabId === 'account') {
      if (gcpDirty) {
        return <span className="settings-nav-dot dirty" title="Unsaved changes" aria-hidden="true" />;
      }
      return (
        <span
          className={`settings-nav-dot ${accountNeedsAttention ? 'warn' : 'ok'}`}
          title={accountNeedsAttention ? 'Action required' : 'Connected'}
          aria-hidden="true"
        />
      );
    }
    if (tabId === 'providers') {
      if (oaiDirty) {
        return <span className="settings-nav-dot dirty" title="Unsaved changes" aria-hidden="true" />;
      }
      if (currentAuth === 'openai-compatible') {
        return <span className="settings-nav-pill ok">Sole</span>;
      }
      if (oaiConfiguredAndOn && visibleOaiCount > 0) {
        return <span className="settings-nav-pill">{visibleOaiCount}</span>;
      }
      return null;
    }
    if (tabId === 'cli' && cliDirty) {
      return <span className="settings-nav-dot dirty" title="Unsaved changes" aria-hidden="true" />;
    }
    if (tabId === 'compaction') {
      if (compactionDirty) {
        return <span className="settings-nav-dot dirty" title="Unsaved changes" aria-hidden="true" />;
      }
      const cfg = runtime?.autoCompaction;
      if (cfg) {
        return cfg.enabled ? (
          <span className="settings-nav-pill">{cfg.thresholdPercent}%</span>
        ) : (
          <span className="settings-nav-pill muted">Off</span>
        );
      }
      return null;
    }
    if (tabId === 'subagents') {
      if (subagentsDirty) {
        return <span className="settings-nav-dot dirty" title="Unsaved changes" aria-hidden="true" />;
      }
      const sb = runtime?.subagentBridge;
      if (sb?.enabled) {
        return (
          <span className="settings-nav-pill ok">
            {sb.presets.length > 0 ? sb.presets.length : 'On'}
          </span>
        );
      }
      return null;
    }
    if (tabId === 'workspaces' && workspaces.length > 0) {
      return <span className="settings-nav-pill">{workspaces.length}</span>;
    }
    if (tabId === 'runtime') {
      if (agyBinDirty) {
        return <span className="settings-nav-dot dirty" title="Unsaved changes" aria-hidden="true" />;
      }
      if (runtimeNeedsAttention) {
        return <span className="settings-nav-dot warn" title="Attention needed" aria-hidden="true" />;
      }
      if (updatesAvailableCount > 0) {
        return (
          <span
            className="settings-nav-pill info"
            title={`${updatesAvailableCount} update${updatesAvailableCount === 1 ? '' : 's'} available`}
          >
            {updatesAvailableCount}
          </span>
        );
      }
    }
    return null;
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleRequestClose();
      }}
    >
      <div
        ref={modalRef}
        className="modal-card settings-modal"
        tabIndex={-1}
      >
        <header className="modal-header settings-modal-header">
          <div className="modal-title-row">
            <h2 id="settings-modal-title">Settings</h2>
            {(updates?.graviton.currentVersion || runtime?.agyVersion) && (
              <span className="settings-header-meta">
                {[
                  updates?.graviton.currentVersion ? `v${updates.graviton.currentVersion}` : '',
                  runtime?.agyVersion ? `agy ${runtime.agyVersion}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={handleRequestClose}
            aria-label="Close settings"
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        </header>

        {confirmingClose && dirtyTabs.length > 0 && (
          <div className="settings-unsaved-bar" role="alertdialog" aria-label="Unsaved changes">
            <div className="settings-unsaved-bar-text">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                Unsaved changes in{' '}
                <strong>{dirtyTabs.map((t) => SETTINGS_TAB_LABELS[t]).join(', ')}</strong>.
                Close anyway and discard them?
              </span>
            </div>
            <div className="settings-unsaved-bar-actions">
              <button
                type="button"
                className="btn btn-ghost xs"
                onClick={() => setConfirmingClose(false)}
              >
                Keep editing
              </button>
              <button
                type="button"
                className="btn btn-danger xs"
                onClick={() => {
                  setConfirmingClose(false);
                  onClose();
                }}
              >
                Discard &amp; close
              </button>
            </div>
          </div>
        )}

        <div className="settings-layout">
          <nav className="settings-nav" aria-label="Settings sections">
            <div className="settings-nav-search">
              <Search size={13} className="settings-nav-search-ico" aria-hidden="true" />
              <input
                type="text"
                className="settings-nav-search-input"
                placeholder="Filter settings…"
                aria-label="Filter settings sections"
                value={navSearch}
                onChange={(e) => setNavSearch(e.target.value)}
              />
              {navSearch && (
                <button
                  type="button"
                  className="settings-nav-search-clear"
                  aria-label="Clear settings filter"
                  onClick={() => setNavSearch('')}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            {filteredNavGroups.length === 0 ? (
              <div className="settings-nav-empty">No sections match &ldquo;{navSearch}&rdquo;</div>
            ) : (
              filteredNavGroups.map((group) => (
                <div key={group.heading} className="settings-nav-group">
                  <div className="settings-nav-heading">{group.heading}</div>
                  {group.items.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      className={`settings-nav-item${activeTab === tab.id ? ' active' : ''}`}
                      aria-current={activeTab === tab.id ? 'page' : undefined}
                      onClick={() => switchTab(tab.id)}
                    >
                      <span className="settings-nav-ico">{tab.icon}</span>
                      <span className="settings-nav-label">{tab.label}</span>
                      {renderNavMeta(tab.id)}
                    </button>
                  ))}
                </div>
              ))
            )}
          </nav>

          <div className="settings-content-pane">
            {feedback && (
              <div className="settings-feedback-slot">
                <div
                  role={feedback.kind === 'err' ? 'alert' : 'status'}
                  className={`settings-feedback ${
                    feedback.kind === 'ok' ? 'settings-feedback-ok' : 'settings-feedback-err'
                  }`}
                >
                  <span className="settings-feedback-ico" aria-hidden="true">
                    {feedback.kind === 'ok' ? <Check size={14} /> : <AlertTriangle size={14} />}
                  </span>
                  <span className="settings-feedback-text">{feedback.text}</span>
                  <button
                    type="button"
                    className="icon-btn xs settings-feedback-close"
                    onClick={() => setFeedback(null)}
                    aria-label="Dismiss notification"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            )}

            <div ref={bodyRef} className="modal-body settings-body">
              {activeTab === 'account' && (
                <AccountTab
                  runtime={runtime}
                  currentAuth={currentAuth}
                  hasGeminiApiKey={hasGeminiApiKey}
                  gcpProject={gcpProject}
                  gcpLocation={gcpLocation}
                  gcpProjectInput={gcpProjectInput}
                  gcpLocationInput={gcpLocationInput}
                  gcpDirty={gcpDirty}
                  onChangeGcpProject={setGcpProjectInput}
                  onChangeGcpLocation={setGcpLocationInput}
                  onDiscardGcp={() => {
                    setGcpProjectInput(gcpProject ?? '');
                    setGcpLocationInput(gcpLocation ?? '');
                  }}
                  signInProfileId={signInProfileId}
                  onChangeSignInProfileId={setSignInProfileId}
                  signInPanelOpen={signInPanelOpen}
                  onChangeSignInPanelOpen={setSignInPanelOpen}
                  signInFlowActive={signInFlowActive}
                  onChangeSignInFlowActive={setSignInFlowActive}
                  renamingProfileId={renamingProfileId}
                  onChangeRenamingProfileId={setRenamingProfileId}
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

              {activeTab === 'providers' && (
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

              {activeTab === 'cli' && (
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
                  onSaveCliSettings={onSaveCliSettings}
                  onFeedback={setFeedback}
                />
              )}

              {activeTab === 'compaction' && (
                <AutoCompactionSettingsCard
                  runtime={runtime}
                  onRuntimeChange={onRuntimeChange}
                  onFeedback={setFeedback}
                  persistedDraft={compactionDraft}
                  onPersistDraft={setCompactionDraft}
                  onDirtyChange={setCompactionDirty}
                  standaloneTab
                />
              )}

              {activeTab === 'subagents' && (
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

              {activeTab === 'runtime' && (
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
      </div>
    </div>
  );
}

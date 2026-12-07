import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  ChevronRight,
  Code2,
  Copy,
  Cpu,
  Download,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  KeyRound,
  LogIn,
  LogOut,
  Palette,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Unplug,
  UserPlus,
  X,
} from 'lucide-react';
import {
  THEME_PRESETS,
  type AccountProfileSummary,
  type AntigravityAuthMethod,
  type AntigravityCliSettings,
  type ChatWidth,
  type OpenAiModelConfig,
  type OpenAiProviderPublicConfig,
  type OpenAiWebSearchProvider,
  type RuntimeStatus,
  type TelemetryStatus,
  type ToolPermissionPreset,
  type UpdatesStatus,
  type WorkspaceProject,
} from '@graviton/shared';
import { api } from '../lib/api';
import type { FontSizeScale, UiDensity, UiPreferences } from '../lib/ui-prefs';
import { GoogleSignIn } from './GoogleSignIn';
import { OpenAiModelManager } from './OpenAiModelManager';
import { ModelIcon } from './ModelIcon';
import { SubagentSettingsPanel } from './SubagentSettingsPanel';

export type SettingsTab =
  | 'account'
  | 'providers'
  | 'cli'
  | 'subagents'
  | 'workspaces'
  | 'customization'
  | 'runtime';

export interface OpenAiProviderDraftPayload {
  enabled?: boolean;
  name?: string;
  baseUrl: string;
  model: string;
  models: string[];
  modelCatalog?: OpenAiModelConfig[];
  autoFetchModels?: boolean;
  fastModel?: string;
  apiKey?: string;
  maxTokens?: number | null;
  sendReasoningEffort?: boolean;
  webSearch?: {
    provider?: OpenAiWebSearchProvider;
    baseUrl?: string;
    apiKey?: string;
  };
  activate?: boolean;
}

export interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  onClose: () => void;
  runtime: RuntimeStatus | null;
  onRuntimeChange?: (runtime: RuntimeStatus) => void;
  updatesStatus?: UpdatesStatus | null;
  onUpdatesStatusChange?: (status: UpdatesStatus) => void;
  cliSettings: AntigravityCliSettings;
  workspaces: WorkspaceProject[];
  hasGeminiApiKey?: boolean;
  authMethod?: AntigravityAuthMethod;
  gcpProject?: string;
  gcpLocation?: string;
  openaiProvider?: OpenAiProviderPublicConfig;
  onSaveGeminiApiKey?: (apiKey: string) => Promise<void>;
  onSelectAuthMethod?: (method: AntigravityAuthMethod) => Promise<void>;
  onSaveGcp?: (project: string, location: string) => Promise<void>;
  onSaveOpenAiProvider?: (payload: OpenAiProviderDraftPayload) => Promise<void>;
  onSaveAgyBin: (agyBin?: string) => Promise<void>;
  /** Called after a remote Google sign-in finishes so runtime status can be refreshed. */
  onSignedIn?: () => Promise<void> | void;
  onCreateProfile?: (name: string) => Promise<AccountProfileSummary>;
  onActivateProfile?: (profileId: string) => Promise<void>;
  onLogoutProfile?: (profileId: string) => Promise<void>;
  onRenameProfile?: (profileId: string, name: string) => Promise<void>;
  onDeleteProfile?: (profileId: string) => Promise<void>;
  onSaveCliSettings: (settings: AntigravityCliSettings) => Promise<void>;
  onAddWorkspace: (path: string, name?: string) => Promise<void>;
  onRemoveWorkspace: (id: string) => Promise<void>;
  onBrowseWorkspace?: () => void;
  themeId: string;
  onSelectTheme: (id: string) => void;
  chatWidth: ChatWidth;
  onChatWidthChange: (width: ChatWidth) => void;
  uiPrefs: UiPreferences;
  onChangeUiPrefs: (patch: Partial<UiPreferences>) => void;
  onResetUiPrefs: () => void;
}

const AUTH_METHOD_OPTIONS: Array<{
  id: AntigravityAuthMethod;
  label: string;
  desc: string;
  fullWidth?: boolean;
}> = [
  {
    id: 'oauth-personal',
    label: 'Google account',
    desc: 'Personal Google sign-in from any device with multi-profile support.',
  },
  {
    id: 'gemini-api-key',
    label: 'Gemini API key',
    desc: 'Direct Gemini API key kept in server memory only.',
  },
  {
    id: 'oauth-business',
    label: 'Gemini Enterprise',
    desc: 'Work or school account using a GCP project and location.',
  },
  {
    id: 'agent-platform',
    label: 'Agent Platform (Vertex AI)',
    desc: 'Connect via Vertex AI API key or GCP project & location.',
  },
  {
    id: 'openai-compatible',
    label: 'Custom OpenAI-compatible only (no Google sign-in)',
    desc: 'Use your custom OpenAI-compatible provider as the sole backend. To use both side-by-side, keep Google account selected and enable Custom Provider.',
    fullWidth: true,
  },
];

const OPENAI_PRESETS: Array<{ label: string; name: string; baseUrl: string; sampleModel: string }> = [
  { label: 'OpenRouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', sampleModel: 'anthropic/claude-sonnet-4.5' },
  { label: 'OpenAI', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', sampleModel: 'gpt-4.1' },
  { label: 'DeepSeek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', sampleModel: 'deepseek-chat' },
  { label: 'Ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', sampleModel: 'qwen2.5-coder:32b' },
  { label: 'LM Studio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', sampleModel: 'local-model' },
];

const OPENAI_WEB_SEARCH_OPTIONS: Array<{
  id: OpenAiWebSearchProvider;
  label: string;
  needsKey: boolean;
  optionalKey?: boolean;
  needsBaseUrl?: boolean;
  keyPlaceholder?: string;
  help: string;
}> = [
  {
    id: 'auto',
    label: 'Built-in auto (Exa + Bing RSS, no key needed)',
    needsKey: false,
    help: 'Searches the live web via Exa with automatic Bing RSS and DuckDuckGo/Wikipedia fallbacks so search_web works out of the box.',
  },
  {
    id: 'tavily',
    label: 'Tavily API',
    needsKey: true,
    keyPlaceholder: 'tvly-...',
    help: 'AI-focused search with synthesized answers and domain filtering. Falls back to built-in search if unavailable.',
  },
  {
    id: 'brave',
    label: 'Brave Search API',
    needsKey: true,
    keyPlaceholder: 'BSA...',
    help: 'Independent web index via Brave Search API (X-Subscription-Token). Falls back to built-in search if unavailable.',
  },
  {
    id: 'serper',
    label: 'Serper.dev (Google)',
    needsKey: true,
    keyPlaceholder: 'Serper API key',
    help: 'Google SERP and answer boxes via Serper.dev. Falls back to built-in search if unavailable.',
  },
  {
    id: 'exa',
    label: 'Exa Search API',
    needsKey: true,
    keyPlaceholder: 'Exa API key',
    help: 'Dedicated Exa Search API with highlights and domain filtering. Falls back to built-in search if unavailable.',
  },
  {
    id: 'searxng',
    label: 'SearXNG (self-hosted)',
    needsKey: false,
    optionalKey: true,
    needsBaseUrl: true,
    keyPlaceholder: 'Optional Bearer token',
    help: 'Queries your self-hosted SearXNG instance (/search?format=json). Falls back to built-in search if unreachable.',
  },
  {
    id: 'passthrough',
    label: 'Upstream provider passthrough',
    needsKey: false,
    help: 'Forwards search_web sub-requests directly to your OpenAI-compatible endpoint (for search-native providers like Perplexity).',
  },
];

function hydrateInitialCatalog(cfg?: OpenAiProviderPublicConfig): OpenAiModelConfig[] {
  if (!cfg) return [];
  if (Array.isArray(cfg.modelCatalog) && cfg.modelCatalog.length > 0) {
    return cfg.modelCatalog.map((m) => ({ ...m }));
  }
  const seen = new Set<string>();
  const out: OpenAiModelConfig[] = [];
  for (const raw of [cfg.model, ...(cfg.models ?? [])]) {
    const id = raw?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      visible: true,
      contextWindow: 128_000,
      contextWindowSource: 'estimated',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      capabilities: { tools: true, reasoning: true, vision: false },
      source: 'manual',
    });
  }
  return out;
}

const INSTALL_CMD = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

const PERMISSION_LABELS: Record<ToolPermissionPreset, string> = {
  'request-review': 'Ask for review',
  'proceed-in-sandbox': 'Proceed in sandbox',
  'always-proceed': 'Always proceed (Turbo)',
  strict: 'Strict',
};

const NAV_GROUPS: Array<{
  heading: string;
  items: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }>;
}> = [
  {
    heading: 'Providers & Auth',
    items: [
      { id: 'account', label: 'Account', icon: <ShieldCheck size={15} strokeWidth={1.8} /> },
      { id: 'providers', label: 'Custom Provider', icon: <Cpu size={15} strokeWidth={1.8} /> },
    ],
  },
  {
    heading: 'Agent & Workspace',
    items: [
      { id: 'cli', label: 'Agent & Tools', icon: <SlidersHorizontal size={15} strokeWidth={1.8} /> },
      { id: 'subagents', label: 'Subagents', icon: <Bot size={15} strokeWidth={1.8} /> },
      { id: 'workspaces', label: 'Workspaces', icon: <FolderOpen size={15} strokeWidth={1.8} /> },
    ],
  },
  {
    heading: 'Preferences & System',
    items: [
      { id: 'customization', label: 'Appearance', icon: <Palette size={15} strokeWidth={1.8} /> },
      { id: 'runtime', label: 'CLI & Runtime', icon: <Terminal size={15} strokeWidth={1.8} /> },
    ],
  },
];

function SettingsPageHeader({
  title,
  desc,
  action,
}: {
  title: string;
  desc?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <header className="settings-page-head">
      <div className="settings-page-head-text">
        <h3>{title}</h3>
        {desc && <p>{desc}</p>}
      </div>
      {action && <div className="settings-page-head-action">{action}</div>}
    </header>
  );
}

function SettingsGroup({
  title,
  desc,
  action,
  flush,
  children,
}: {
  title: string;
  desc?: React.ReactNode;
  action?: React.ReactNode;
  flush?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="settings-group">
      <header className="settings-group-head">
        <div>
          <h4>{title}</h4>
          {desc && <p>{desc}</p>}
        </div>
        {action}
      </header>
      <div className={`settings-group-body${flush ? ' flush' : ''}`}>{children}</div>
    </section>
  );
}

function SettingsRow({
  label,
  help,
  stacked,
  children,
}: {
  label: string;
  help?: React.ReactNode;
  stacked?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className={`settings-row${stacked ? ' stacked' : ''}`}>
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        {help && <div className="settings-row-help">{help}</div>}
      </div>
      {children !== undefined && <div className="settings-row-control">{children}</div>}
    </div>
  );
}

const TOOL_PERMISSION_PRESETS: ToolPermissionPreset[] = [
  'request-review',
  'proceed-in-sandbox',
  'always-proceed',
  'strict',
];

interface McpServerEntry {
  command?: string;
  args?: string[];
  url?: string;
  httpUrl?: string;
  serverUrl?: string;
  disabled?: boolean;
  enabled?: boolean;
  [key: string]: unknown;
}

function getMcpServerMap(settings: AntigravityCliSettings): Record<string, McpServerEntry> {
  const raw = settings.mcpServers;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, McpServerEntry>;
}

function splitShellArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}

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
  onSelectTheme,
  chatWidth,
  onChatWidthChange,
  uiPrefs,
  onChangeUiPrefs,
  onResetUiPrefs,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab ?? 'account');
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // Runtime / CLI & Updates state
  const [agyBin, setAgyBin] = useState(runtime?.agyPath ?? '');
  const [driverBusy, setDriverBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [localUpdates, setLocalUpdates] = useState<UpdatesStatus | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateSettingsBusy, setUpdateSettingsBusy] = useState(false);
  const [telemetry, setTelemetry] = useState<TelemetryStatus | null>(null);
  const [telemetryBusy, setTelemetryBusy] = useState(false);
  const updates = externalUpdatesStatus ?? localUpdates;

  const applyUpdates = (next: UpdatesStatus) => {
    setLocalUpdates(next);
    onUpdatesStatusChange?.(next);
  };

  // Account & Auth state
  const [gcpProjectInput, setGcpProjectInput] = useState(gcpProject ?? '');
  const [gcpLocationInput, setGcpLocationInput] = useState(gcpLocation ?? '');
  const [gcpBusy, setGcpBusy] = useState(false);
  const [geminiApiKeyInput, setGeminiApiKeyInput] = useState('');
  const [apiKeyBusy, setApiKeyBusy] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [profileBusy, setProfileBusy] = useState(false);
  const [signInProfileId, setSignInProfileId] = useState<string>(
    runtime?.activeProfileId ?? 'default',
  );
  const [signInPanelOpen, setSignInPanelOpen] = useState(false);
  const [signInFlowActive, setSignInFlowActive] = useState(false);
  const [renamingProfileId, setRenamingProfileId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // Custom OpenAI-compatible provider state
  const effectiveOpenAi = openaiProvider ?? runtime?.openaiProvider;
  const [oaiEnabled, setOaiEnabled] = useState(effectiveOpenAi?.enabled !== false);
  const [oaiName, setOaiName] = useState(effectiveOpenAi?.name ?? '');
  const [oaiBaseUrl, setOaiBaseUrl] = useState(effectiveOpenAi?.baseUrl ?? '');
  const [oaiModel, setOaiModel] = useState(effectiveOpenAi?.model ?? '');
  const [oaiCatalog, setOaiCatalog] = useState<OpenAiModelConfig[]>(() =>
    hydrateInitialCatalog(effectiveOpenAi),
  );
  const [oaiAutoFetch, setOaiAutoFetch] = useState(effectiveOpenAi?.autoFetchModels !== false);
  const [oaiLastFetchedAt, setOaiLastFetchedAt] = useState<number | undefined>(
    effectiveOpenAi?.lastFetchedAt,
  );
  const [oaiFastModel, setOaiFastModel] = useState(effectiveOpenAi?.fastModel ?? '');
  const [oaiApiKey, setOaiApiKey] = useState('');
  const [oaiMaxTokens, setOaiMaxTokens] = useState(
    effectiveOpenAi?.maxTokens ? String(effectiveOpenAi.maxTokens) : '',
  );
  const [oaiSendEffort, setOaiSendEffort] = useState(Boolean(effectiveOpenAi?.sendReasoningEffort));
  const [oaiWebSearchProvider, setOaiWebSearchProvider] = useState<OpenAiWebSearchProvider>(
    effectiveOpenAi?.webSearch?.provider ?? 'auto',
  );
  const [oaiWebSearchBaseUrl, setOaiWebSearchBaseUrl] = useState(
    effectiveOpenAi?.webSearch?.baseUrl ?? '',
  );
  const [oaiWebSearchApiKey, setOaiWebSearchApiKey] = useState('');
  const [oaiBusy, setOaiBusy] = useState(false);

  // CLI Settings state
  const [draftSettings, setDraftSettings] = useState<AntigravityCliSettings>(cliSettings);
  const [rawJsonMode, setRawJsonMode] = useState(false);
  const [rawJsonText, setRawJsonText] = useState(() => JSON.stringify(cliSettings, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [newAllowRule, setNewAllowRule] = useState('');
  const [newDenyRule, setNewDenyRule] = useState('');
  const [newMcpName, setNewMcpName] = useState('');
  const [newMcpTransport, setNewMcpTransport] = useState<'stdio' | 'http'>('stdio');
  const [newMcpCommandOrUrl, setNewMcpCommandOrUrl] = useState('');
  const [newMcpArgs, setNewMcpArgs] = useState('');
  const [cliBusy, setCliBusy] = useState(false);

  // Workspaces state
  const [newWsPath, setNewWsPath] = useState('');
  const [newWsName, setNewWsName] = useState('');
  const [wsBusy, setWsBusy] = useState(false);

  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const syncOpenAiDraftFromSaved = (curOai?: OpenAiProviderPublicConfig) => {
    setOaiEnabled(curOai?.enabled !== false);
    setOaiName(curOai?.name ?? '');
    setOaiBaseUrl(curOai?.baseUrl ?? '');
    setOaiModel(curOai?.model ?? '');
    setOaiCatalog(hydrateInitialCatalog(curOai));
    setOaiAutoFetch(curOai?.autoFetchModels !== false);
    setOaiLastFetchedAt(curOai?.lastFetchedAt);
    setOaiFastModel(curOai?.fastModel ?? '');
    setOaiApiKey('');
    setOaiMaxTokens(curOai?.maxTokens ? String(curOai.maxTokens) : '');
    setOaiSendEffort(Boolean(curOai?.sendReasoningEffort));
    setOaiWebSearchProvider(curOai?.webSearch?.provider ?? 'auto');
    setOaiWebSearchBaseUrl(curOai?.webSearch?.baseUrl ?? '');
    setOaiWebSearchApiKey('');
  };

  // Pick initial tab on modal open and load current updates/sign-in status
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
    api
      .getTelemetryStatus()
      .then((st) => {
        if (alive) setTelemetry(st);
      })
      .catch(() => undefined);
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
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    setAgyBin(runtime?.agyPath ?? '');
    setGcpProjectInput(gcpProject ?? '');
    setGcpLocationInput(gcpLocation ?? '');
    setGeminiApiKeyInput('');
    setDraftSettings(cliSettings);
    setRawJsonText(JSON.stringify(cliSettings, null, 2));
    setJsonError(null);
    setFeedback(null);
    setRenamingProfileId(null);
    setRenameDraft('');
    syncOpenAiDraftFromSaved(openaiProvider ?? runtime?.openaiProvider);
    setSignInProfileId((prev) => {
      const list = runtime?.profiles ?? [];
      if (list.some((p) => p.id === prev)) return prev;
      return runtime?.activeProfileId ?? 'default';
    });
  }, [open, runtime, cliSettings, gcpProject, gcpLocation, openaiProvider]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !renamingProfileId) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose, renamingProfileId]);

  const savedOaiSnapshot = useMemo(() => {
    const cur = effectiveOpenAi;
    return JSON.stringify({
      enabled: cur?.enabled !== false,
      name: cur?.name ?? '',
      baseUrl: cur?.baseUrl ?? '',
      model: cur?.model ?? '',
      catalog: hydrateInitialCatalog(cur),
      autoFetch: cur?.autoFetchModels !== false,
      fastModel: cur?.fastModel ?? '',
      maxTokens: cur?.maxTokens ? String(cur.maxTokens) : '',
      sendEffort: Boolean(cur?.sendReasoningEffort),
      wsProvider: cur?.webSearch?.provider ?? 'auto',
      wsBaseUrl: cur?.webSearch?.baseUrl ?? '',
    });
  }, [effectiveOpenAi]);

  const oaiDirty = useMemo(() => {
    if (oaiApiKey.trim() || oaiWebSearchApiKey.trim()) return true;
    const curSnap = JSON.stringify({
      enabled: oaiEnabled,
      name: oaiName.trim(),
      baseUrl: oaiBaseUrl.trim(),
      model: oaiModel.trim(),
      catalog: oaiCatalog,
      autoFetch: oaiAutoFetch,
      fastModel: oaiFastModel.trim(),
      maxTokens: oaiMaxTokens.trim(),
      sendEffort: oaiSendEffort,
      wsProvider: oaiWebSearchProvider,
      wsBaseUrl: oaiWebSearchBaseUrl.trim(),
    });
    return curSnap !== savedOaiSnapshot;
  }, [
    oaiApiKey,
    oaiWebSearchApiKey,
    oaiEnabled,
    oaiName,
    oaiBaseUrl,
    oaiModel,
    oaiCatalog,
    oaiAutoFetch,
    oaiFastModel,
    oaiMaxTokens,
    oaiSendEffort,
    oaiWebSearchProvider,
    oaiWebSearchBaseUrl,
    savedOaiSnapshot,
  ]);

  const cliDirty = useMemo(() => {
    const saved = JSON.stringify(cliSettings, null, 2);
    if (rawJsonMode) return rawJsonText !== saved;
    return JSON.stringify(draftSettings, null, 2) !== saved;
  }, [cliSettings, draftSettings, rawJsonMode, rawJsonText]);

  if (!open) {
    return null;
  }

  const switchTab = (next: SettingsTab) => {
    setActiveTab(next);
    setFeedback(null);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  };

  const copyText = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      setCopiedId(null);
    }
  };

  const handleSaveAgyBin = async (e: React.FormEvent) => {
    e.preventDefault();
    setDriverBusy(true);
    setFeedback(null);
    try {
      await onSaveAgyBin(agyBin.trim() || undefined);
      setFeedback({ kind: 'ok', text: 'Saved. Antigravity CLI status refreshed.' });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to check agy',
      });
    } finally {
      setDriverBusy(false);
    }
  };

  const handleSaveGcp = async () => {
    if (!onSaveGcp) return;
    setGcpBusy(true);
    setFeedback(null);
    try {
      await onSaveGcp(gcpProjectInput.trim(), gcpLocationInput.trim());
      setFeedback({ kind: 'ok', text: 'Google Cloud project and location saved.' });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save GCP settings',
      });
    } finally {
      setGcpBusy(false);
    }
  };

  const loginCmd = `agy acp --gemini-dir ${runtime?.profilePath ?? '<profile>'} --app-data-dir antigravity-acp --login`;

  const handleSaveApiKey = async (nextKey: string) => {
    if (!onSaveGeminiApiKey) return;
    setApiKeyBusy(true);
    setFeedback(null);
    try {
      await onSaveGeminiApiKey(nextKey);
      setGeminiApiKeyInput('');
      setFeedback({
        kind: 'ok',
        text: nextKey
          ? 'API key stored in server memory.'
          : 'API key cleared from server memory.',
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to update the API key',
      });
    } finally {
      setApiKeyBusy(false);
    }
  };

  const toggleRawMode = () => {
    if (!rawJsonMode) {
      setRawJsonText(JSON.stringify(draftSettings, null, 2));
      setJsonError(null);
      setRawJsonMode(true);
    } else {
      try {
        const parsed = JSON.parse(rawJsonText) as AntigravityCliSettings;
        setDraftSettings(parsed);
        setJsonError(null);
        setRawJsonMode(false);
      } catch (err) {
        setJsonError(err instanceof Error ? err.message : 'Invalid JSON');
      }
    }
  };

  const handleRawJsonChange = (value: string) => {
    setRawJsonText(value);
    try {
      const parsed = JSON.parse(value) as AntigravityCliSettings;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonError('Settings root must be a JSON object');
      } else {
        setJsonError(null);
      }
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : 'Invalid JSON syntax');
    }
  };

  const addPermissionRule = (kind: 'allow' | 'deny') => {
    const raw = (kind === 'allow' ? newAllowRule : newDenyRule).trim();
    if (!raw) return;
    setDraftSettings((prev) => {
      const existing = prev.permissions?.[kind] ?? [];
      if (existing.includes(raw)) return prev;
      return {
        ...prev,
        permissions: {
          ...prev.permissions,
          [kind]: [...existing, raw],
        },
      };
    });
    if (kind === 'allow') setNewAllowRule('');
    else setNewDenyRule('');
  };

  const removePermissionRule = (kind: 'allow' | 'deny', rule: string) => {
    setDraftSettings((prev) => ({
      ...prev,
      permissions: {
        ...prev.permissions,
        [kind]: (prev.permissions?.[kind] ?? []).filter((r) => r !== rule),
      },
    }));
  };

  const handleSaveCliSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    let payload: AntigravityCliSettings = draftSettings;
    if (rawJsonMode) {
      try {
        const parsed = JSON.parse(rawJsonText) as AntigravityCliSettings;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setJsonError('Settings root must be a JSON object');
          return;
        }
        payload = parsed;
        if (
          !Object.prototype.hasOwnProperty.call(parsed, 'mcpServers') &&
          Object.keys(getMcpServerMap(cliSettings)).length > 0
        ) {
          payload = { ...parsed, mcpServers: {} };
        }
      } catch (err) {
        setJsonError(err instanceof Error ? err.message : 'Invalid JSON syntax');
        return;
      }
    }

    setCliBusy(true);
    try {
      await onSaveCliSettings(payload);
      setDraftSettings(payload);
      setRawJsonText(JSON.stringify(payload, null, 2));
      setFeedback({ kind: 'ok', text: 'Agent & tool settings saved.' });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save CLI settings',
      });
    } finally {
      setCliBusy(false);
    }
  };

  const handleAddWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    const p = newWsPath.trim();
    if (!p) return;
    setWsBusy(true);
    setFeedback(null);
    try {
      await onAddWorkspace(p, newWsName.trim() || undefined);
      setNewWsPath('');
      setNewWsName('');
      setFeedback({ kind: 'ok', text: 'Workspace registered.' });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to add workspace',
      });
    } finally {
      setWsBusy(false);
    }
  };

  const handleRemoveWorkspace = async (id: string) => {
    setWsBusy(true);
    setFeedback(null);
    try {
      await onRemoveWorkspace(id);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to remove workspace',
      });
    } finally {
      setWsBusy(false);
    }
  };

  const currentAuth = authMethod ?? runtime?.authMethod ?? 'oauth-personal';
  const showKeyField = currentAuth === 'gemini-api-key' || currentAuth === 'agent-platform';
  const showGcpFields = currentAuth === 'oauth-business' || currentAuth === 'agent-platform';
  const gcpDirty =
    gcpProjectInput.trim() !== (gcpProject ?? '') || gcpLocationInput.trim() !== (gcpLocation ?? '');
  const profiles: AccountProfileSummary[] = runtime?.profiles?.length
    ? runtime.profiles
    : [
        {
          id: runtime?.activeProfileId ?? 'default',
          name: runtime?.activeProfileName ?? 'Primary',
          isPrimary: true,
          active: true,
          profilePath: runtime?.profilePath ?? '',
          ...(runtime?.accountTier ? { accountTier: runtime.accountTier } : {}),
          createdAt: 0,
        },
      ];
  const signInProfile =
    profiles.find((p) => p.id === signInProfileId) ??
    profiles.find((p) => p.active) ??
    profiles[0];
  const learnMore =
    'Graviton runs the official agy command (agy acp) in its own isolated profile (--gemini-dir) and sends your prompts untouched. Each Google account profile has its own directory and signs in via official agy acp --login. Switching profiles is strictly manual—Graviton never auto-rotates accounts, copies tokens, or polls inactive accounts.';

  const visibleOaiCount = oaiCatalog.filter((m) => m.visible).length;
  const oaiConfiguredAndOn = Boolean(
    (effectiveOpenAi?.baseUrl?.trim() || oaiBaseUrl.trim()) &&
      (currentAuth === 'openai-compatible' || effectiveOpenAi?.enabled !== false),
  );
  const accountNeedsAttention = Boolean(runtime?.authRequired || runtime?.authConfigIssue);
  const runtimeNeedsAttention = Boolean(
    runtime && (!runtime.agyInstalled || runtime.agyVersionWarning),
  );
  const updatesAvailableCount =
    (updates?.agy.updateAvailable ? 1 : 0) + (updates?.graviton.updateAvailable ? 1 : 0);

  const isProfileSignedIn = (p: AccountProfileSummary): boolean => {
    if (p.active && runtime?.authRequired) return false;
    return Boolean(p.lastSignedInAt || p.accountTier || (p.active && !runtime?.authRequired));
  };

  const showSignInPanel = Boolean(runtime?.authRequired) || signInPanelOpen || signInFlowActive;

  const handleCheckUpdates = async () => {
    setFeedback(null);
    setCheckingUpdates(true);
    try {
      const next = await api.checkForUpdates();
      applyUpdates(next);
      const avail =
        (next.agy.updateAvailable ? 1 : 0) + (next.graviton.updateAvailable ? 1 : 0);
      setFeedback({
        kind: 'ok',
        text:
          avail > 0
            ? `${avail} update${avail === 1 ? '' : 's'} available.`
            : 'Both Antigravity CLI and Graviton are up to date.',
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to check for updates',
      });
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleToggleAutoUpdate = async (patch: {
    autoUpdateAgy?: boolean;
    autoUpdateGraviton?: boolean;
  }) => {
    setUpdateSettingsBusy(true);
    setFeedback(null);
    try {
      const next = await api.saveUpdateSettings(patch);
      applyUpdates(next);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save auto-update preference',
      });
    } finally {
      setUpdateSettingsBusy(false);
    }
  };

  const handleToggleTelemetry = async (enabled: boolean) => {
    setTelemetryBusy(true);
    setFeedback(null);
    try {
      const next = await api.saveTelemetrySettings({ enabled });
      setTelemetry(next);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save telemetry preference',
      });
    } finally {
      setTelemetryBusy(false);
    }
  };

  const handleApplyUpdate = async (target: 'agy' | 'graviton') => {
    setFeedback(null);
    try {
      const next = await api.applyUpdate(target);
      applyUpdates(next);
      if (target === 'agy') {
        setFeedback({
          kind: 'ok',
          text: next.agy.currentVersion
            ? `Antigravity CLI updated to v${next.agy.currentVersion}.`
            : 'Antigravity CLI updated.',
        });
      } else {
        setFeedback({
          kind: 'ok',
          text: next.graviton.restarting
            ? 'Graviton updated and rebuilt. Restarting service in a few seconds…'
            : 'Graviton updated and rebuilt. Restart the server to load the new build.',
        });
      }
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : `Failed to update ${target}`,
      });
      void api
        .getUpdatesStatus()
        .then(applyUpdates)
        .catch(() => undefined);
    }
  };

  const handleCreateProfile = async () => {
    const trimmed = newProfileName.trim();
    if (!trimmed || !onCreateProfile) return;
    setProfileBusy(true);
    setFeedback(null);
    try {
      const created = await onCreateProfile(trimmed);
      setNewProfileName('');
      setSignInProfileId(created.id);
      setSignInPanelOpen(true);
      setFeedback({
        kind: 'ok',
        text: `Added isolated account profile "${created.name}". Sign in below to connect it.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to add account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleActivateProfile = async (profile: AccountProfileSummary) => {
    if (!onActivateProfile || profile.active) return;
    setProfileBusy(true);
    setFeedback(null);
    try {
      await onActivateProfile(profile.id);
      setSignInProfileId(profile.id);
      setFeedback({ kind: 'ok', text: `Switched active account profile to "${profile.name}".` });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to switch account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleCommitRename = async (profileId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed || !onRenameProfile) {
      setRenamingProfileId(null);
      return;
    }
    setProfileBusy(true);
    setFeedback(null);
    try {
      await onRenameProfile(profileId, trimmed);
      setRenamingProfileId(null);
      setRenameDraft('');
      setFeedback({ kind: 'ok', text: `Renamed account profile to "${trimmed}".` });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to rename account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleSaveOpenAi = async (
    clearKey = false,
    enabledOverride?: boolean,
    clearWebSearchKey = false,
  ) => {
    if (!onSaveOpenAiProvider) return;
    setOaiBusy(true);
    setFeedback(null);
    try {
      const nextEnabled = enabledOverride !== undefined ? enabledOverride : oaiEnabled;
      const visibleIds = oaiCatalog.filter((m) => m.visible).map((m) => m.id);
      const primaryModel =
        (oaiModel.trim() && oaiCatalog.some((m) => m.id === oaiModel.trim())
          ? oaiModel.trim()
          : visibleIds[0] || oaiCatalog[0]?.id || oaiModel.trim()) || '';
      const maxTokNum = oaiMaxTokens.trim() ? Number.parseInt(oaiMaxTokens.trim(), 10) : null;
      await onSaveOpenAiProvider({
        enabled: nextEnabled,
        name: oaiName.trim(),
        baseUrl: oaiBaseUrl.trim(),
        model: primaryModel,
        models: visibleIds,
        modelCatalog: oaiCatalog,
        autoFetchModels: oaiAutoFetch,
        fastModel: oaiFastModel.trim(),
        ...(clearKey ? { apiKey: '' } : oaiApiKey.trim() ? { apiKey: oaiApiKey.trim() } : {}),
        maxTokens: maxTokNum && Number.isFinite(maxTokNum) && maxTokNum > 0 ? maxTokNum : null,
        sendReasoningEffort: oaiSendEffort,
        webSearch: {
          provider: oaiWebSearchProvider,
          baseUrl: oaiWebSearchBaseUrl.trim(),
          ...(clearWebSearchKey
            ? { apiKey: '' }
            : oaiWebSearchApiKey.trim()
              ? { apiKey: oaiWebSearchApiKey.trim() }
              : {}),
        },
        activate: currentAuth === 'openai-compatible',
      });
      setOaiApiKey('');
      setOaiWebSearchApiKey('');
      setFeedback({
        kind: 'ok',
        text: clearWebSearchKey
          ? 'Web search API key cleared.'
          : clearKey
            ? 'Provider API key cleared.'
            : currentAuth === 'openai-compatible'
              ? `Custom provider saved (${visibleIds.length} visible model${visibleIds.length === 1 ? '' : 's'}).`
              : nextEnabled
                ? `Custom provider saved (${visibleIds.length} model${visibleIds.length === 1 ? '' : 's'} active alongside primary account).`
                : 'Custom provider hidden from the model picker.',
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

  const handleDeleteProfile = async (profile: AccountProfileSummary) => {
    if (!onDeleteProfile || profile.isPrimary) return;
    setProfileBusy(true);
    setFeedback(null);
    try {
      await onDeleteProfile(profile.id);
      if (signInProfileId === profile.id) {
        setSignInProfileId('default');
      }
      setFeedback({ kind: 'ok', text: `Removed account profile "${profile.name}".` });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to remove account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleLogoutProfile = async (profile: AccountProfileSummary) => {
    if (!onLogoutProfile) return;
    setProfileBusy(true);
    setFeedback(null);
    try {
      await onLogoutProfile(profile.id);
      setFeedback({ kind: 'ok', text: `Signed out of "${profile.name}".` });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to sign out of account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const selectAuth = async (id: AntigravityAuthMethod, label: string) => {
    if (!onSelectAuthMethod) return;
    setApiKeyBusy(true);
    setFeedback(null);
    try {
      await onSelectAuthMethod(id);
      setFeedback({ kind: 'ok', text: `Sign-in method changed to ${label}.` });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to update sign-in method',
      });
    } finally {
      setApiKeyBusy(false);
    }
  };

  const renderNavMeta = (tabId: SettingsTab) => {
    if (tabId === 'account') {
      return (
        <span
          className={`settings-nav-dot ${accountNeedsAttention ? 'warn' : 'ok'}`}
          title={accountNeedsAttention ? 'Action required' : 'Connected'}
          aria-hidden="true"
        />
      );
    }
    if (tabId === 'providers') {
      if (currentAuth === 'openai-compatible') {
        return <span className="settings-nav-pill ok">Sole</span>;
      }
      if (oaiConfiguredAndOn && visibleOaiCount > 0) {
        return <span className="settings-nav-pill">{visibleOaiCount}</span>;
      }
      return null;
    }
    if (tabId === 'workspaces' && workspaces.length > 0) {
      return <span className="settings-nav-pill">{workspaces.length}</span>;
    }
    if (tabId === 'runtime') {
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

  const renderRuleGroup = (kind: 'allow' | 'deny') => {
    const value = kind === 'allow' ? newAllowRule : newDenyRule;
    const setValue = kind === 'allow' ? setNewAllowRule : setNewDenyRule;
    const rules = draftSettings.permissions?.[kind] ?? [];
    return (
      <SettingsRow
        stacked
        label={kind === 'allow' ? 'Always allow' : 'Always block'}
        help={
          kind === 'allow'
            ? 'Commands that run without prompting for approval.'
            : 'Commands the agent is never allowed to run.'
        }
      >
        <div className="cli-rule-input-row">
          <input
            type="text"
            className="field-input"
            placeholder={kind === 'allow' ? 'e.g. Bash(npm test)' : 'e.g. Bash(rm -rf *)'}
            aria-label={kind === 'allow' ? 'Allow rule' : 'Block rule'}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addPermissionRule(kind);
              }
            }}
          />
          <button type="button" className="btn btn-ghost" onClick={() => addPermissionRule(kind)}>
            <Plus size={14} />
            <span>Add</span>
          </button>
        </div>
        {rules.length > 0 && (
          <ul className="cli-rule-list">
            {rules.map((rule) => (
              <li key={rule} className="cli-rule-item">
                <code>{rule}</code>
                <button
                  type="button"
                  className="icon-btn xs"
                  onClick={() => removePermissionRule(kind, rule)}
                  aria-label={`Remove ${kind} rule ${rule}`}
                >
                  <X size={13} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </SettingsRow>
    );
  };

  const mcpEntries = Object.entries(getMcpServerMap(draftSettings));
  const activeWsOpt =
    OPENAI_WEB_SEARCH_OPTIONS.find((o) => o.id === oaiWebSearchProvider) ??
    OPENAI_WEB_SEARCH_OPTIONS[0];

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card settings-modal">
        <header className="modal-header settings-modal-header">
          <div className="modal-title-row">
            <h2>Settings</h2>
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
            onClick={onClose}
            aria-label="Close settings"
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        </header>

        <div className="settings-layout">
          <nav className="settings-nav" aria-label="Settings sections">
            {NAV_GROUPS.map((group) => (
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
            ))}
          </nav>

          <div ref={bodyRef} className="modal-body settings-body">
            {feedback && (
              <div
                role="status"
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
            )}

            {/* ===================== ACCOUNT & AUTH ===================== */}
            {activeTab === 'account' && (
              <div className="settings-section">
                <SettingsPageHeader
                  title="Account & Sign-in"
                  desc="Choose how Antigravity authenticates and manage isolated Google account profiles."
                  action={
                    <span className={`badge ${accountNeedsAttention ? 'badge-warn' : 'badge-ok'}`}>
                      {accountNeedsAttention ? 'Setup needed' : 'Connected'}
                    </span>
                  }
                />

                {runtime?.authConfigIssue && (
                  <div className="settings-banner warn" role="alert">
                    <AlertTriangle size={15} />
                    <span>{runtime.authConfigIssue}</span>
                  </div>
                )}

                <SettingsGroup
                  title="Primary sign-in method"
                  desc="Changes take effect immediately for new turns."
                >
                  <div className="settings-auth-grid" role="radiogroup" aria-label="Sign-in method">
                    {AUTH_METHOD_OPTIONS.map((opt) => {
                      const active = currentAuth === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`settings-auth-tile${active ? ' active' : ''}${opt.fullWidth ? ' full' : ''}`}
                          disabled={!onSelectAuthMethod || apiKeyBusy}
                          onClick={() => void selectAuth(opt.id, opt.label)}
                        >
                          <span className="settings-choice-mark" aria-hidden="true" />
                          <span className="settings-choice-text">
                            <strong>{opt.label}</strong>
                            <span>{opt.desc}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </SettingsGroup>

                {currentAuth === 'openai-compatible' && (
                  <div className="settings-callout">
                    <div className="settings-callout-text">
                      <strong>Using Custom Provider as your sole backend</strong>
                      <span>
                        Configure your OpenAI-compatible base URL, API key, models, and live web search in Custom Provider.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => switchTab('providers')}
                    >
                      <span>Open Custom Provider</span>
                      <ArrowRight size={14} />
                    </button>
                  </div>
                )}

                {currentAuth === 'oauth-personal' && (
                  <>
                    <SettingsGroup
                      title="Google account profiles"
                      desc="Keep primary and optional fallback accounts in isolated agy directories. Switching is always manual."
                    >
                      <div className="settings-row stacked">
                        <ul className="profile-list" aria-label="Google account profiles">
                          {profiles.map((p) => {
                            const isRenaming = renamingProfileId === p.id;
                            const signedIn = isProfileSignedIn(p);
                            const needsSignInNow = p.active && Boolean(runtime?.authRequired);
                            const isSignInTarget = showSignInPanel && signInProfile?.id === p.id;
                            return (
                              <li
                                key={p.id}
                                className={`profile-row${p.active ? ' active' : ''}${isSignInTarget ? ' selected' : ''}`}
                              >
                                <div className="profile-row-main">
                                  {isRenaming ? (
                                    <div className="profile-rename-row">
                                      <input
                                        type="text"
                                        className="field-input"
                                        value={renameDraft}
                                        maxLength={48}
                                        aria-label="Profile name"
                                        onChange={(e) => setRenameDraft(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            e.preventDefault();
                                            void handleCommitRename(p.id);
                                          } else if (e.key === 'Escape') {
                                            e.preventDefault();
                                            setRenamingProfileId(null);
                                          }
                                        }}
                                      />
                                      <button
                                        type="button"
                                        className="btn btn-primary xs"
                                        disabled={profileBusy || !renameDraft.trim()}
                                        onClick={() => void handleCommitRename(p.id)}
                                      >
                                        <Check size={13} />
                                      </button>
                                      <button
                                        type="button"
                                        className="btn btn-ghost xs"
                                        disabled={profileBusy}
                                        onClick={() => setRenamingProfileId(null)}
                                      >
                                        <X size={13} />
                                      </button>
                                    </div>
                                  ) : (
                                    <div className="profile-row-top">
                                      <strong>{p.name}</strong>
                                      {p.active && <span className="badge badge-ok">Active</span>}
                                      {p.accountTier && <span className="badge">{p.accountTier}</span>}
                                      {!p.isPrimary && !p.active && (
                                        <span className="profile-meta-muted">Fallback</span>
                                      )}
                                    </div>
                                  )}
                                  <div className={`profile-row-sub${needsSignInNow ? ' warn' : ''}`}>
                                    {needsSignInNow
                                      ? 'Sign-in required'
                                      : p.lastSignedInAt
                                        ? `Signed in ${new Date(p.lastSignedInAt).toLocaleDateString()}`
                                        : signedIn
                                          ? 'Signed in'
                                          : 'Not signed in yet'}
                                  </div>
                                </div>

                                {!isRenaming && (
                                  <div className="profile-row-actions">
                                    {!p.active && onActivateProfile && (
                                      <button
                                        type="button"
                                        className="btn btn-ghost xs"
                                        disabled={profileBusy}
                                        onClick={() => void handleActivateProfile(p)}
                                      >
                                        Switch
                                      </button>
                                    )}
                                    {!signedIn ? (
                                      <button
                                        type="button"
                                        className={`btn xs ${needsSignInNow ? 'btn-primary' : 'btn-ghost'}`}
                                        disabled={profileBusy || !runtime?.agyInstalled}
                                        onClick={() => {
                                          setSignInProfileId(p.id);
                                          setSignInPanelOpen(true);
                                        }}
                                      >
                                        <LogIn size={13} />
                                        <span>Sign in</span>
                                      </button>
                                    ) : (
                                        <button
                                          type="button"
                                          className={`icon-btn xs${isSignInTarget ? ' active' : ''}`}
                                          title={`Re-authenticate ${p.name}`}
                                          aria-label={`Re-authenticate ${p.name}`}
                                          disabled={profileBusy || !runtime?.agyInstalled}
                                          onClick={() => {
                                            if (isSignInTarget && !runtime?.authRequired && !signInFlowActive) {
                                              setSignInPanelOpen(false);
                                            } else {
                                              setSignInProfileId(p.id);
                                              setSignInPanelOpen(true);
                                            }
                                          }}
                                        >
                                          <LogIn size={13} />
                                        </button>
                                      )}
                                      {signedIn && onLogoutProfile && (
                                        <button
                                          type="button"
                                          className="icon-btn xs"
                                          title={`Sign out of ${p.name}`}
                                          aria-label={`Sign out of ${p.name}`}
                                          disabled={profileBusy || !runtime?.agyInstalled}
                                          onClick={() => void handleLogoutProfile(p)}
                                        >
                                          <LogOut size={13} />
                                        </button>
                                      )}
                                    {onRenameProfile && (
                                      <button
                                        type="button"
                                        className="icon-btn xs"
                                        title={`Rename ${p.name}`}
                                        aria-label={`Rename ${p.name}`}
                                        disabled={profileBusy}
                                        onClick={() => {
                                          setRenamingProfileId(p.id);
                                          setRenameDraft(p.name);
                                        }}
                                      >
                                        <Pencil size={13} />
                                      </button>
                                    )}
                                    {!p.isPrimary && onDeleteProfile && (
                                      <button
                                        type="button"
                                        className="icon-btn xs danger"
                                        title={`Remove ${p.name}`}
                                        aria-label={`Remove ${p.name}`}
                                        disabled={profileBusy}
                                        onClick={() => void handleDeleteProfile(p)}
                                      >
                                        <Trash2 size={13} />
                                      </button>
                                    )}
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>

                        {onCreateProfile && (
                          <div className="profile-add-row">
                            <input
                              type="text"
                              className="field-input"
                              placeholder="Add fallback account label (e.g. Work, Backup)"
                              aria-label="Fallback account label"
                              maxLength={48}
                              value={newProfileName}
                              disabled={profileBusy}
                              onChange={(e) => setNewProfileName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleCreateProfile();
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="btn btn-ghost"
                              disabled={profileBusy || !newProfileName.trim()}
                              onClick={() => void handleCreateProfile()}
                            >
                              <UserPlus size={14} />
                              <span>Add profile</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </SettingsGroup>

                    {showSignInPanel && (
                      <SettingsGroup
                        title={
                          signInProfile
                            ? `Sign in "${signInProfile.name}" with Google`
                            : 'Remote Google sign-in'
                        }
                        desc="Open the link on any device, authorize Google, and paste the code back here."
                        action={
                          !runtime?.authRequired && !signInFlowActive ? (
                            <button
                              type="button"
                              className="icon-btn xs"
                              aria-label="Hide sign-in panel"
                              title="Hide"
                              onClick={() => setSignInPanelOpen(false)}
                            >
                              <X size={14} />
                            </button>
                          ) : undefined
                        }
                      >
                        <div className="settings-row stacked">
                          <GoogleSignIn
                            profileId={signInProfile?.id}
                            profileName={signInProfile?.name}
                            disabled={!runtime?.agyInstalled}
                            onPhaseChange={(phase) => {
                              setSignInFlowActive(
                                phase === 'starting' ||
                                  phase === 'awaiting-code' ||
                                  phase === 'verifying',
                              );
                            }}
                            onSignedIn={async () => {
                              await onSignedIn?.();
                              setSignInFlowActive(false);
                              setSignInPanelOpen(false);
                            }}
                          />
                        </div>
                      </SettingsGroup>
                    )}
                  </>
                )}

                {(showKeyField || showGcpFields) && (
                  <SettingsGroup
                    title="Credentials & project"
                    desc="Configure credentials for the selected sign-in method."
                  >
                    {showKeyField && (
                      <SettingsRow
                        stacked
                        label={
                          currentAuth === 'agent-platform' ? 'API key (optional)' : 'Gemini API key'
                        }
                        help={
                          hasGeminiApiKey
                            ? 'A key is stored in server memory only (never written to disk).'
                            : currentAuth === 'agent-platform'
                              ? 'Provide an API key or fill in your GCP project and location below.'
                              : 'Stored in server memory only and never written to disk.'
                        }
                      >
                        <div className="settings-auth-key-row">
                          <input
                            type="password"
                            className="field-input"
                            placeholder={hasGeminiApiKey ? '•••••••• (in server memory)' : 'Paste API key'}
                            value={geminiApiKeyInput}
                            onChange={(e) => setGeminiApiKeyInput(e.target.value)}
                            disabled={!onSaveGeminiApiKey || apiKeyBusy}
                            aria-label="API key"
                            autoComplete="off"
                          />
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={!onSaveGeminiApiKey || apiKeyBusy || !geminiApiKeyInput.trim()}
                            onClick={() => void handleSaveApiKey(geminiApiKeyInput.trim())}
                          >
                            <KeyRound size={14} />
                            <span>{apiKeyBusy ? 'Saving...' : 'Set key'}</span>
                          </button>
                          {hasGeminiApiKey && (
                            <button
                              type="button"
                              className="btn btn-ghost"
                              disabled={!onSaveGeminiApiKey || apiKeyBusy}
                              onClick={() => void handleSaveApiKey('')}
                            >
                              <X size={14} />
                              <span>Clear</span>
                            </button>
                          )}
                        </div>
                      </SettingsRow>
                    )}

                    {showGcpFields && (
                      <SettingsRow
                        stacked
                        label="Google Cloud project & location"
                        help={
                          currentAuth === 'oauth-business'
                            ? 'Required for Gemini Enterprise. Stored on the server (non-secret).'
                            : 'Required when not using an API key. Stored on the server (non-secret).'
                        }
                      >
                        <div className="settings-gcp-grid">
                          <input
                            type="text"
                            className="field-input"
                            placeholder="Project ID (e.g. my-project-123)"
                            aria-label="GCP project"
                            value={gcpProjectInput}
                            onChange={(e) => setGcpProjectInput(e.target.value)}
                            autoComplete="off"
                            autoCapitalize="none"
                            spellCheck={false}
                          />
                          <input
                            type="text"
                            className="field-input"
                            placeholder="Location (e.g. us-central1)"
                            aria-label="GCP location"
                            value={gcpLocationInput}
                            onChange={(e) => setGcpLocationInput(e.target.value)}
                            autoComplete="off"
                            autoCapitalize="none"
                            spellCheck={false}
                          />
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={!onSaveGcp || gcpBusy || !gcpDirty}
                            onClick={() => void handleSaveGcp()}
                          >
                            <Check size={14} />
                            <span>{gcpBusy ? 'Saving...' : 'Save'}</span>
                          </button>
                        </div>
                      </SettingsRow>
                    )}

                    {currentAuth === 'oauth-business' && (
                      <div className="settings-note">
                        <span>
                          Gemini Enterprise signs in from a server terminal.{' '}
                          <button
                            type="button"
                            className="settings-inline-link"
                            onClick={() => switchTab('runtime')}
                          >
                            View login command in CLI &amp; Runtime
                          </button>
                        </span>
                      </div>
                    )}
                  </SettingsGroup>
                )}

                <details className="settings-footnote">
                  <summary>
                    <ChevronRight size={14} className="ci-chev" aria-hidden="true" />
                    <span>How Graviton isolates profiles &amp; credentials</span>
                  </summary>
                  <p className="settings-more-text">{learnMore}</p>
                </details>
              </div>
            )}

            {/* ===================== CUSTOM PROVIDER ===================== */}
            {activeTab === 'providers' && (
              <form
                className="settings-section"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveOpenAi(false);
                }}
              >
                <SettingsPageHeader
                  title="Custom Provider"
                  desc={
                    currentAuth === 'openai-compatible'
                      ? 'Active as your sole model provider via Graviton’s localhost Gemini→OpenAI bridge.'
                      : 'Add OpenRouter, OpenAI, DeepSeek, Ollama, LM Studio, or any OpenAI-compatible endpoint alongside your primary account.'
                  }
                  action={
                    currentAuth === 'openai-compatible' ? (
                      <span className="badge badge-ok">Sole provider</span>
                    ) : (
                      <label className="oai-header-toggle">
                        <span>{oaiEnabled ? 'Enabled' : 'Disabled'}</span>
                        <input
                          type="checkbox"
                          className="gc-switch"
                          aria-label="Enable OpenAI-compatible provider alongside primary account"
                          checked={oaiEnabled}
                          disabled={oaiBusy}
                          onChange={(e) => {
                            const next = e.target.checked;
                            setOaiEnabled(next);
                            if (oaiBaseUrl.trim() && oaiCatalog.length > 0) {
                              void handleSaveOpenAi(false, next);
                            }
                          }}
                        />
                      </label>
                    )
                  }
                />

                <SettingsGroup
                  title="Endpoint & credentials"
                  desc="Choose a preset or enter any OpenAI-compatible /v1 API root."
                >
                  <SettingsRow stacked label="Quick presets">
                    <div className="oai-presets">
                      {OPENAI_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          className={`btn btn-ghost xs${oaiBaseUrl.trim() === preset.baseUrl ? ' active' : ''}`}
                          disabled={oaiBusy}
                          onClick={() => {
                            setOaiBaseUrl(preset.baseUrl);
                            if (!oaiName.trim()) setOaiName(preset.name);
                            if (oaiCatalog.length === 0 && !oaiModel.trim()) {
                              setOaiModel(preset.sampleModel);
                            }
                          }}
                        >
                          <ModelIcon model={preset.sampleModel} size={13} />
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    stacked
                    label="Display name & Base URL"
                    help="Display name labels this group in the model picker."
                  >
                    <div className="oai-conn-grid">
                      <div className="settings-model-field">
                        <ModelIcon
                          model={oaiModel}
                          label={oaiName}
                          provider={oaiBaseUrl}
                          size={14}
                        />
                        <input
                          type="text"
                          className="field-input"
                          placeholder="Label (e.g. OpenRouter)"
                          aria-label="OpenAI-compatible provider name"
                          maxLength={64}
                          value={oaiName}
                          onChange={(e) => setOaiName(e.target.value)}
                          autoComplete="off"
                        />
                      </div>
                      <input
                        type="url"
                        className="field-input"
                        placeholder="https://openrouter.ai/api/v1"
                        aria-label="OpenAI-compatible Base URL"
                        value={oaiBaseUrl}
                        onChange={(e) => setOaiBaseUrl(e.target.value)}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    stacked
                    label="API key (optional for local servers)"
                    help={
                      effectiveOpenAi?.hasApiKey
                        ? 'Saved privately on the server (0600, persists across restarts). Never sent to browsers or agy.'
                        : 'Leave blank for local Ollama / LM Studio / vLLM. Saved privately on the server (0600).'
                    }
                  >
                    <div className="settings-auth-key-row">
                      <input
                        type="password"
                        className="field-input"
                        placeholder={effectiveOpenAi?.hasApiKey ? '•••••••• (saved on server)' : 'sk-...'}
                        aria-label="OpenAI-compatible API key"
                        value={oaiApiKey}
                        onChange={(e) => setOaiApiKey(e.target.value)}
                        autoComplete="off"
                      />
                      {effectiveOpenAi?.hasApiKey && (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={oaiBusy}
                          onClick={() => void handleSaveOpenAi(true)}
                        >
                          <X size={14} />
                          <span>Clear key</span>
                        </button>
                      )}
                    </div>
                  </SettingsRow>

                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Auto-sync /models on startup</div>
                      <div className="settings-row-help">
                        Refreshes available models and context windows while keeping your visibility choices and custom overrides.
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        checked={oaiAutoFetch}
                        onChange={(e) => setOaiAutoFetch(e.target.checked)}
                      />
                    </div>
                  </label>
                </SettingsGroup>

                <SettingsGroup
                  title="Models"
                  desc="Fetch models from /models or add IDs manually, toggle picker visibility, and customize context windows."
                  flush
                >
                  <OpenAiModelManager
                    baseUrl={oaiBaseUrl}
                    apiKeyDraft={oaiApiKey}
                    catalog={oaiCatalog}
                    defaultModel={oaiModel}
                    fastModel={oaiFastModel}
                    lastFetchedAt={oaiLastFetchedAt}
                    busy={oaiBusy}
                    onChangeCatalog={setOaiCatalog}
                    onChangeDefaultModel={setOaiModel}
                    onChangeFastModel={setOaiFastModel}
                    onFetched={({ total, added, fetchedAt }) => {
                      setOaiLastFetchedAt(fetchedAt);
                      setFeedback({
                        kind: 'ok',
                        text:
                          total > 0
                            ? `Fetched ${total} model${total === 1 ? '' : 's'} from /models${added > 0 ? ` (${added} new)` : ''}. Save provider to apply.`
                            : 'Connected, but /models returned an empty list. Add a model ID manually.',
                      });
                    }}
                    onError={(msg) => setFeedback({ kind: 'err', text: msg })}
                  />
                </SettingsGroup>

                <SettingsGroup
                  title="Web search & bridge"
                  desc="Powers agy's search_web tool and request translation for custom provider models."
                  action={
                    <span className="badge">
                      <Globe size={11} />
                      <span>{oaiWebSearchProvider === 'auto' ? 'Auto' : oaiWebSearchProvider}</span>
                    </span>
                  }
                >
                  <SettingsRow
                    stacked
                    label="Web search backend (search_web)"
                    help={activeWsOpt.help}
                  >
                    <select
                      className="field-select"
                      aria-label="Web search backend for OpenAI-compatible models"
                      value={oaiWebSearchProvider}
                      onChange={(e) =>
                        setOaiWebSearchProvider(e.target.value as OpenAiWebSearchProvider)
                      }
                    >
                      {OPENAI_WEB_SEARCH_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </SettingsRow>

                  {activeWsOpt.needsBaseUrl && (
                    <SettingsRow
                      stacked
                      label="SearXNG Base URL"
                      help="Root URL of your SearXNG server (must enable format=json)."
                    >
                      <input
                        type="url"
                        className="field-input"
                        placeholder="https://search.example.com"
                        aria-label="SearXNG Base URL"
                        value={oaiWebSearchBaseUrl}
                        onChange={(e) => setOaiWebSearchBaseUrl(e.target.value)}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                    </SettingsRow>
                  )}

                  {(activeWsOpt.needsKey || activeWsOpt.optionalKey) && (
                    <SettingsRow
                      stacked
                      label={
                        activeWsOpt.optionalKey
                          ? 'Web search API key (optional)'
                          : `${activeWsOpt.label} key`
                      }
                      help={
                        effectiveOpenAi?.webSearch?.hasApiKey
                          ? 'Saved privately on the server (0600, persists across restarts).'
                          : 'Saved privately on the server (0600) and never returned to browsers.'
                      }
                    >
                      <div className="settings-auth-key-row">
                        <input
                          type="password"
                          className="field-input"
                          placeholder={
                            effectiveOpenAi?.webSearch?.hasApiKey
                              ? '•••••••• (saved on server)'
                              : activeWsOpt.keyPlaceholder ?? 'API key'
                          }
                          aria-label="Web search API key"
                          value={oaiWebSearchApiKey}
                          onChange={(e) => setOaiWebSearchApiKey(e.target.value)}
                          autoComplete="off"
                        />
                        {effectiveOpenAi?.webSearch?.hasApiKey && (
                          <button
                            type="button"
                            className="btn btn-ghost"
                            disabled={oaiBusy}
                            onClick={() => void handleSaveOpenAi(false, undefined, true)}
                          >
                            <X size={14} />
                            <span>Clear key</span>
                          </button>
                        )}
                      </div>
                    </SettingsRow>
                  )}

                  <details className="settings-more">
                    <summary>
                      <ChevronRight size={14} className="ci-chev" aria-hidden="true" />
                      <span>Advanced bridge options (fast title model, max tokens, reasoning effort)</span>
                    </summary>
                    <div className="oai-advanced">
                      <SettingsRow
                        stacked
                        label="Fast / title model (optional)"
                        help="Used for lightweight non-tool calls like conversation title generation."
                      >
                        <div className="settings-model-field">
                          <ModelIcon model={oaiFastModel} size={14} />
                          <input
                            type="text"
                            className="field-input"
                            placeholder="e.g. gpt-4.1-mini or openai/gpt-4o-mini"
                            aria-label="Fast model ID"
                            value={oaiFastModel}
                            onChange={(e) => setOaiFastModel(e.target.value)}
                            autoComplete="off"
                            spellCheck={false}
                          />
                        </div>
                      </SettingsRow>
                      <SettingsRow
                        label="Default max output tokens"
                        help="Fallback cap when a model has no per-model override. Blank omits max_tokens."
                      >
                        <input
                          type="number"
                          min={1}
                          max={10000000}
                          className="field-input"
                          placeholder="Provider default"
                          aria-label="Max output tokens"
                          value={oaiMaxTokens}
                          onChange={(e) => setOaiMaxTokens(e.target.value)}
                        />
                      </SettingsRow>
                      <label className="settings-row">
                        <div className="settings-row-text">
                          <div className="settings-row-label">Forward reasoning effort</div>
                          <div className="settings-row-help">
                            Sends <code>reasoning_effort</code> for o-series and reasoning models (auto-retries without if unsupported).
                          </div>
                        </div>
                        <div className="settings-row-control">
                          <input
                            type="checkbox"
                            className="gc-switch"
                            checked={oaiSendEffort}
                            onChange={(e) => setOaiSendEffort(e.target.checked)}
                          />
                        </div>
                      </label>
                    </div>
                  </details>
                </SettingsGroup>

                <div className="settings-actions">
                  {oaiDirty && (
                    <span className="settings-dirty-hint">
                      <span className="settings-dirty-dot" aria-hidden="true" />
                      Unsaved changes
                    </span>
                  )}
                  <div className="settings-actions-btns">
                    {oaiDirty && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={oaiBusy}
                        onClick={() => syncOpenAiDraftFromSaved(effectiveOpenAi)}
                      >
                        Discard
                      </button>
                    )}
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={oaiBusy || (!oaiBaseUrl.trim() && oaiEnabled)}
                    >
                      <Check size={14} />
                      <span>{oaiBusy ? 'Saving...' : 'Save provider'}</span>
                    </button>
                  </div>
                </div>
              </form>
            )}

            {/* ===================== AGENT & TOOLS ===================== */}
            {activeTab === 'cli' && (
              <form className="settings-section" onSubmit={handleSaveCliSettings}>
                <SettingsPageHeader
                  title="Agent & Tools"
                  desc={
                    <code className="settings-inline-code">
                      {runtime?.settingsPath ?? 'agy profile settings.json'}
                    </code>
                  }
                  action={
                    <button type="button" className="btn btn-ghost" onClick={toggleRawMode}>
                      <Code2 size={14} />
                      <span>{rawJsonMode ? 'Back to form' : 'Edit as JSON'}</span>
                    </button>
                  }
                />

                {rawJsonMode ? (
                  <div className="cli-raw-editor">
                    <textarea
                      className="field-input cli-raw-textarea"
                      rows={16}
                      value={rawJsonText}
                      onChange={(e) => handleRawJsonChange(e.target.value)}
                      spellCheck={false}
                      aria-label="Raw settings JSON"
                    />
                    {jsonError && <div className="cli-json-error">{jsonError}</div>}
                  </div>
                ) : (
                  <>
                    <SettingsGroup
                      title="Behavior & safety"
                      desc="Default permissions, reply detail, and workspace boundaries for new runs."
                    >
                      <SettingsRow
                        label="Tool permissions"
                        help="When the agent should ask before running tools."
                      >
                        <select
                          className="field-select"
                          aria-label="Tool permissions"
                          value={draftSettings.toolPermission ?? 'request-review'}
                          onChange={(e) =>
                            setDraftSettings((prev) => ({
                              ...prev,
                              toolPermission: e.target.value as ToolPermissionPreset,
                            }))
                          }
                        >
                          {TOOL_PERMISSION_PRESETS.map((preset) => (
                            <option key={preset} value={preset}>
                              {PERMISSION_LABELS[preset]}
                            </option>
                          ))}
                        </select>
                      </SettingsRow>
                      <SettingsRow
                        label="Default agent mode"
                        help="Default execution mode (`agentMode`) used by agy CLI/ACP when a session starts."
                      >
                        <select
                          className="field-select"
                          aria-label="Default agent mode"
                          value={draftSettings.agentMode ?? ''}
                          onChange={(e) => {
                            const nextVal = e.target.value as AntigravityCliSettings['agentMode'];
                            setDraftSettings((prev) => {
                              const next = { ...prev };
                              if (nextVal) next.agentMode = nextVal;
                              else delete next.agentMode;
                              return next;
                            });
                          }}
                        >
                          <option value="">CLI default</option>
                          <option value="default">Ask (default)</option>
                          <option value="accept-edits">Accept edits</option>
                          <option value="auto">Auto</option>
                          <option value="plan">Plan</option>
                        </select>
                      </SettingsRow>
                      <SettingsRow
                        label="Verbosity"
                        help="How much detail agent responses include."
                      >
                        <select
                          className="field-select"
                          aria-label="Verbosity"
                          value={draftSettings.verbosity ?? 'medium'}
                          onChange={(e) =>
                            setDraftSettings((prev) => ({
                              ...prev,
                              verbosity: e.target.value as 'low' | 'medium' | 'high',
                            }))
                          }
                        >
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                        </select>
                      </SettingsRow>
                      <label className="settings-row">
                        <div className="settings-row-text">
                          <div className="settings-row-label">Access files outside workspace</div>
                          <div className="settings-row-help">
                            Off by default. Enable when tasks need files outside the workspace root (agy 1.5.16+ still applies permission checks and also supports per-session <code>additionalDirectories</code>).
                          </div>
                        </div>
                        <div className="settings-row-control">
                          <input
                            type="checkbox"
                            className="gc-switch"
                            checked={Boolean(draftSettings.allowNonWorkspaceAccess)}
                            onChange={(e) =>
                              setDraftSettings((prev) => ({
                                ...prev,
                                allowNonWorkspaceAccess: e.target.checked,
                              }))
                            }
                          />
                        </div>
                      </label>
                      <label className="settings-row">
                        <div className="settings-row-text">
                          <div className="settings-row-label">Use AI credits for quota overages</div>
                          <div className="settings-row-help">
                            Official Antigravity fallback (<code>useG1Credits</code>) for personal accounts after plan quota is exhausted.
                          </div>
                        </div>
                        <div className="settings-row-control">
                          <input
                            type="checkbox"
                            className="gc-switch"
                            checked={Boolean(draftSettings.useG1Credits)}
                            onChange={(e) =>
                              setDraftSettings((prev) => ({
                                ...prev,
                                useG1Credits: e.target.checked,
                              }))
                            }
                          />
                        </div>
                      </label>
                    </SettingsGroup>

                    <SettingsGroup
                      title="Command permission rules"
                      desc="Override approval prompts for specific tool patterns."
                    >
                      {renderRuleGroup('allow')}
                      {renderRuleGroup('deny')}
                    </SettingsGroup>

                    <SettingsGroup
                      title="MCP servers"
                      desc={
                        <>
                          Stored in{' '}
                          <code className="settings-inline-code">
                            {runtime?.mcpConfigPath ?? 'config/mcp_config.json'}
                          </code>
                          . Changes apply to new and idle sessions.
                        </>
                      }
                      action={<span className="badge">{mcpEntries.length} configured</span>}
                    >
                      <div className="cli-mcp-add-row">
                        <input
                          type="text"
                          className="field-input"
                          placeholder="Name (e.g. github)"
                          value={newMcpName}
                          onChange={(e) => setNewMcpName(e.target.value)}
                          aria-label="MCP server name"
                        />
                        <select
                          className="field-select cli-mcp-transport"
                          value={newMcpTransport}
                          onChange={(e) => setNewMcpTransport(e.target.value as 'stdio' | 'http')}
                          aria-label="MCP transport"
                        >
                          <option value="stdio">stdio</option>
                          <option value="http">http</option>
                        </select>
                        <input
                          type="text"
                          className="field-input cli-mcp-target"
                          placeholder={
                            newMcpTransport === 'http'
                              ? 'https://mcp.example.com/mcp'
                              : 'Command (e.g. npx)'
                          }
                          value={newMcpCommandOrUrl}
                          onChange={(e) => setNewMcpCommandOrUrl(e.target.value)}
                          aria-label={newMcpTransport === 'http' ? 'MCP server URL' : 'MCP command'}
                        />
                        {newMcpTransport === 'stdio' && (
                          <input
                            type="text"
                            className="field-input cli-mcp-args"
                            placeholder="Arguments (e.g. -y @modelcontextprotocol/server-github)"
                            value={newMcpArgs}
                            onChange={(e) => setNewMcpArgs(e.target.value)}
                            aria-label="MCP arguments"
                          />
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={!newMcpName.trim() || !newMcpCommandOrUrl.trim()}
                          onClick={() => {
                            const name = newMcpName.trim();
                            const target = newMcpCommandOrUrl.trim();
                            if (!name || !target) return;
                            const nextEntry: McpServerEntry =
                              newMcpTransport === 'http'
                                ? { url: target }
                                : { command: target, args: splitShellArgs(newMcpArgs) };
                            setDraftSettings((prev) => ({
                              ...prev,
                              mcpServers: { ...getMcpServerMap(prev), [name]: nextEntry },
                            }));
                            setNewMcpName('');
                            setNewMcpCommandOrUrl('');
                            setNewMcpArgs('');
                          }}
                        >
                          <Plus size={14} />
                          <span>Add server</span>
                        </button>
                      </div>

                      {mcpEntries.length === 0 ? (
                        <div className="settings-empty">
                          <Unplug size={16} strokeWidth={1.75} />
                          <span>No MCP servers configured yet.</span>
                        </div>
                      ) : (
                        <ul className="cli-mcp-list">
                          {mcpEntries.map(([name, entry]) => {
                            const url =
                              typeof entry.url === 'string'
                                ? entry.url
                                : typeof entry.httpUrl === 'string'
                                  ? entry.httpUrl
                                  : typeof entry.serverUrl === 'string'
                                    ? entry.serverUrl
                                    : undefined;
                            const transport = url ? 'http' : 'stdio';
                            const commandOrUrl =
                              url ??
                              [
                                typeof entry.command === 'string' ? entry.command : '',
                                ...(Array.isArray(entry.args)
                                  ? entry.args.filter((a): a is string => typeof a === 'string')
                                  : []),
                              ]
                                .filter(Boolean)
                                .join(' ');
                            const disabled = entry.disabled === true || entry.enabled === false;
                            return (
                              <li key={name} className="cli-mcp-item">
                                <div className="cli-mcp-item-main">
                                  <div className="cli-mcp-item-top">
                                    <strong>{name}</strong>
                                    <span className="badge">{transport}</span>
                                    {disabled && <span className="badge badge-warn">Disabled</span>}
                                  </div>
                                  <code className="cli-mcp-item-cmd">{commandOrUrl || '—'}</code>
                                </div>
                                <div className="cli-mcp-item-actions">
                                  <input
                                    type="checkbox"
                                    className="gc-switch"
                                    checked={!disabled}
                                    aria-label={`Enable MCP server ${name}`}
                                    title={disabled ? 'Enable server' : 'Disable server'}
                                    onChange={(e) => {
                                      const nextEnabled = e.target.checked;
                                      setDraftSettings((prev) => {
                                        const nextMap = { ...getMcpServerMap(prev) };
                                        const cur = { ...(nextMap[name] ?? {}) };
                                        delete cur.enabled;
                                        if (nextEnabled) {
                                          delete cur.disabled;
                                        } else {
                                          cur.disabled = true;
                                        }
                                        nextMap[name] = cur;
                                        return { ...prev, mcpServers: nextMap };
                                      });
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="icon-btn danger"
                                    aria-label={`Remove MCP server ${name}`}
                                    title="Remove"
                                    onClick={() => {
                                      setDraftSettings((prev) => {
                                        const nextMap = { ...getMcpServerMap(prev) };
                                        delete nextMap[name];
                                        return { ...prev, mcpServers: nextMap };
                                      });
                                    }}
                                  >
                                    <Trash2 size={15} strokeWidth={1.75} />
                                  </button>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </SettingsGroup>
                  </>
                )}

                <div className="settings-actions">
                  {cliDirty && (
                    <span className="settings-dirty-hint">
                      <span className="settings-dirty-dot" aria-hidden="true" />
                      Unsaved changes
                    </span>
                  )}
                  <div className="settings-actions-btns">
                    {cliDirty && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={cliBusy}
                        onClick={() => {
                          setDraftSettings(cliSettings);
                          setRawJsonText(JSON.stringify(cliSettings, null, 2));
                          setJsonError(null);
                        }}
                      >
                        Discard
                      </button>
                    )}
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={cliBusy || (rawJsonMode && Boolean(jsonError))}
                    >
                      <Check size={14} />
                      <span>{cliBusy ? 'Saving...' : 'Save changes'}</span>
                    </button>
                  </div>
                </div>
              </form>
            )}

            {/* ===================== SUBAGENTS (/cswarm) ===================== */}
            {activeTab === 'subagents' && (
              <SubagentSettingsPanel
                runtime={runtime}
                onRuntimeChange={onRuntimeChange}
                onOpenProviders={() => setActiveTab('providers')}
                onFeedback={setFeedback}
              />
            )}

            {/* ===================== WORKSPACES ===================== */}
            {activeTab === 'workspaces' && (
              <div className="settings-section">
                <SettingsPageHeader
                  title="Workspaces"
                  desc="Project directories registered for sessions, files, and terminal access."
                  action={
                    onBrowseWorkspace ? (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={onBrowseWorkspace}
                      >
                        <FolderOpen size={14} />
                        <span>Browse folders…</span>
                      </button>
                    ) : undefined
                  }
                />

                <SettingsGroup
                  title="Add by path"
                  desc="Enter an absolute folder path on this server directly."
                >
                  <form className="workspace-add-form" onSubmit={handleAddWorkspace}>
                    <div className="workspace-add-grid">
                      <input
                        type="text"
                        className="field-input"
                        placeholder="/path/to/project"
                        aria-label="Project folder path"
                        value={newWsPath}
                        onChange={(e) => setNewWsPath(e.target.value)}
                        required
                      />
                      <input
                        type="text"
                        className="field-input"
                        placeholder="Label (optional)"
                        aria-label="Display name"
                        value={newWsName}
                        onChange={(e) => setNewWsName(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="btn btn-ghost"
                        disabled={wsBusy || !newWsPath.trim()}
                      >
                        <FolderPlus size={14} />
                        <span>Add</span>
                      </button>
                    </div>
                  </form>
                </SettingsGroup>

                <SettingsGroup
                  title="Registered workspaces"
                  action={<span className="badge">{workspaces.length}</span>}
                >
                  {workspaces.length === 0 ? (
                    <div className="settings-empty">
                      <FolderPlus size={16} strokeWidth={1.75} />
                      <span>No workspaces registered yet.</span>
                    </div>
                  ) : (
                    <ul className="workspace-list">
                      {workspaces.map((ws) => (
                        <li key={ws.id} className="workspace-row">
                          <span className="workspace-row-ico" aria-hidden="true">
                            <Folder size={15} strokeWidth={1.75} />
                          </span>
                          <div className="workspace-row-info">
                            <div className="workspace-row-title">
                              <strong>{ws.name}</strong>
                            </div>
                            <code className="workspace-row-path">{ws.path}</code>
                          </div>
                          <button
                            type="button"
                            className="icon-btn danger"
                            disabled={wsBusy}
                            onClick={() => handleRemoveWorkspace(ws.id)}
                            aria-label={`Remove workspace ${ws.name}`}
                            title={`Remove ${ws.name}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </SettingsGroup>
              </div>
            )}

            {/* ===================== APPEARANCE ===================== */}
            {activeTab === 'customization' && (
              <div className="settings-section">
                <SettingsPageHeader
                  title="Appearance"
                  desc="Theme palette, typography, and layout preferences. Changes apply immediately."
                  action={
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => {
                        onResetUiPrefs();
                        setFeedback({ kind: 'ok', text: 'Layout and display settings restored to defaults.' });
                      }}
                    >
                      <RotateCcw size={14} />
                      <span>Reset defaults</span>
                    </button>
                  }
                />

                <SettingsGroup
                  title="Color theme"
                  desc="Sets interface surfaces, accents, and code syntax colors."
                >
                  <div className="settings-theme-grid" role="radiogroup" aria-label="Color theme">
                    {THEME_PRESETS.map((t) => {
                      const active = t.id === themeId;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`settings-theme-card${active ? ' active' : ''}`}
                          onClick={() => onSelectTheme(t.id)}
                        >
                          <div
                            className="settings-theme-preview"
                            style={{ background: t.bgCanvas, borderColor: t.border }}
                          >
                            <span
                              className="settings-theme-preview-sidebar"
                              style={{ background: t.bgSidebar, borderColor: t.border }}
                            />
                            <span className="settings-theme-preview-main">
                              <span
                                className="settings-theme-preview-line"
                                style={{ background: t.foreground }}
                              />
                              <span
                                className="settings-theme-preview-pill"
                                style={{ background: t.primary }}
                              />
                            </span>
                          </div>
                          <div className="settings-theme-meta">
                            <span className="settings-theme-name">{t.name}</span>
                            <span className="settings-theme-tag">
                              {active ? <Check size={13} /> : t.variant}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </SettingsGroup>

                <SettingsGroup
                  title="Reading & density"
                  desc="Tune typography scale, conversation column width, and vertical rhythm."
                >
                  <SettingsRow
                    label="Text size"
                    help="Scales interface and conversation typography."
                  >
                    <div className="settings-segmented" role="group" aria-label="Text size">
                      {(
                        [
                          ['small', 'Small'],
                          ['default', 'Default'],
                          ['large', 'Large'],
                        ] as Array<[FontSizeScale, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          className={uiPrefs.fontSize === val ? 'active' : ''}
                          aria-pressed={uiPrefs.fontSize === val}
                          onClick={() => onChangeUiPrefs({ fontSize: val })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    label="Chat width"
                    help="Maximum width of messages and composer on wide screens."
                  >
                    <div className="settings-segmented" role="group" aria-label="Chat width">
                      {(
                        [
                          ['standard', 'Standard'],
                          ['wider', 'Wider'],
                          ['full', 'Full'],
                        ] as Array<[ChatWidth, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          className={chatWidth === val ? 'active' : ''}
                          aria-pressed={chatWidth === val}
                          onClick={() => onChatWidthChange(val)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    label="Interface density"
                    help="Compact trims spacing in the sidebar, top bar, and timeline."
                  >
                    <div className="settings-segmented" role="group" aria-label="Interface density">
                      {(
                        [
                          ['comfortable', 'Comfortable'],
                          ['compact', 'Compact'],
                        ] as Array<[UiDensity, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          className={uiPrefs.density === val ? 'active' : ''}
                          aria-pressed={uiPrefs.density === val}
                          onClick={() => onChangeUiPrefs({ density: val })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>
                </SettingsGroup>

                <SettingsGroup
                  title="Top bar & panels"
                  desc="Choose which chrome controls remain visible while chatting."
                >
                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Session tabs</div>
                      <div className="settings-row-help">
                        Show open sessions as tabs in the top bar instead of only the active title.
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        checked={uiPrefs.showSessionTabs}
                        onChange={(e) => onChangeUiPrefs({ showSessionTabs: e.target.checked })}
                      />
                    </div>
                  </label>

                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Context usage ring</div>
                      <div className="settings-row-help">
                        Display live context window fill percentage in the top bar.
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        checked={uiPrefs.showContextUsage}
                        onChange={(e) => onChangeUiPrefs({ showContextUsage: e.target.checked })}
                      />
                    </div>
                  </label>

                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Right utility rail</div>
                      <div className="settings-row-help">
                        Show the vertical icon rail for Context, Files, Terminal, and Notes.
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        checked={uiPrefs.showSideRail}
                        onChange={(e) => onChangeUiPrefs({ showSideRail: e.target.checked })}
                      />
                    </div>
                  </label>
                </SettingsGroup>

                <SettingsGroup
                  title="Sidebar"
                  desc="Control extra metadata and shortcuts inside the left sidebar."
                >
                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Plan quota &amp; account switcher</div>
                      <div className="settings-row-help">
                        Show the Antigravity usage meter above the sidebar footer.
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        checked={uiPrefs.showSidebarQuota}
                        onChange={(e) => onChangeUiPrefs({ showSidebarQuota: e.target.checked })}
                      />
                    </div>
                  </label>

                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Session timestamps</div>
                      <div className="settings-row-help">
                        Show relative last-active times (e.g. 5m ago) on each session row.
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        checked={uiPrefs.showSidebarTimestamps}
                        onChange={(e) =>
                          onChangeUiPrefs({ showSidebarTimestamps: e.target.checked })
                        }
                      />
                    </div>
                  </label>

                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Sidebar theme shortcut</div>
                      <div className="settings-row-help">
                        Show the quick palette picker button in the sidebar footer.
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        checked={uiPrefs.showSidebarThemeButton}
                        onChange={(e) =>
                          onChangeUiPrefs({ showSidebarThemeButton: e.target.checked })
                        }
                      />
                    </div>
                  </label>
                </SettingsGroup>
              </div>
            )}

            {/* ===================== CLI & RUNTIME ===================== */}
            {activeTab === 'runtime' && (
              <form className="settings-section" onSubmit={handleSaveAgyBin}>
                <SettingsPageHeader
                  title="CLI & Runtime"
                  desc="Antigravity CLI (agy) binary, isolated profile paths, and server setup helpers."
                  action={
                    <span className={`badge ${runtime?.agyInstalled ? 'badge-ok' : 'badge-warn'}`}>
                      {runtime?.agyInstalled ? 'Installed' : 'Not found'}
                    </span>
                  }
                />

                <div className="settings-runtime-strip">
                  <div className="settings-runtime-tile">
                    <span className="settings-runtime-label">CLI status</span>
                    <strong className={runtime?.agyInstalled ? 'tone-ok' : 'tone-warn'}>
                      {runtime?.agyInstalled ? 'Ready' : 'Missing'}
                    </strong>
                  </div>
                  <div className="settings-runtime-tile">
                    <span className="settings-runtime-label">Version</span>
                    <strong>{runtime?.agyVersion ?? '—'}</strong>
                  </div>
                  <div className="settings-runtime-tile">
                    <span className="settings-runtime-label">Protocol</span>
                    <strong>{runtime?.acpSupported ? 'ACP v1' : '—'}</strong>
                  </div>
                  <div className="settings-runtime-tile">
                    <span className="settings-runtime-label">Environment</span>
                    <strong>{runtime?.platform ?? '—'}</strong>
                  </div>
                </div>

                {runtime?.agyVersionWarning && (
                  <div className="settings-banner warn" role="alert">
                    <AlertTriangle size={15} />
                    <span>{runtime.agyVersionWarning}</span>
                  </div>
                )}
                {runtime && !runtime.agyInstalled && runtime.authHint && (
                  <div className="settings-banner warn" role="alert">
                    <AlertTriangle size={15} />
                    <span>{runtime.authHint}</span>
                  </div>
                )}

                <SettingsGroup
                  title="Updates"
                  desc={
                    updates?.lastCheckedAt
                      ? `Last checked ${new Date(updates.lastCheckedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Auto-updates only run while idle.`
                      : 'Check for new releases and configure idle-safe automatic updates.'
                  }
                  action={
                    <button
                      type="button"
                      className="btn btn-ghost xs"
                      disabled={
                        checkingUpdates ||
                        Boolean(updates?.checking) ||
                        Boolean(updates?.agy.updating) ||
                        Boolean(updates?.graviton.updating)
                      }
                      onClick={() => void handleCheckUpdates()}
                    >
                      <RefreshCw size={13} className={checkingUpdates || updates?.checking ? 'spin' : ''} />
                      <span>{checkingUpdates || updates?.checking ? 'Checking…' : 'Check for updates'}</span>
                    </button>
                  }
                >
                  <SettingsRow
                    label="Antigravity CLI (agy)"
                    help={
                      updates?.agy.error ? (
                        <span className="settings-update-err">{updates.agy.error}</span>
                      ) : updates?.agy.updateAvailable && updates.agy.latestVersion ? (
                        <span className="settings-update-avail">
                          v{updates.agy.currentVersion ?? runtime?.agyVersion ?? '?'} → v
                          {updates.agy.latestVersion} available
                        </span>
                      ) : updates?.agy.lastCheckedAt ? (
                        `v${updates.agy.currentVersion ?? runtime?.agyVersion ?? '—'} · Up to date`
                      ) : (
                        runtime?.agyVersion ? `v${runtime.agyVersion}` : 'Not installed'
                      )
                    }
                  >
                    {updates?.agy.updateAvailable ? (
                      <button
                        type="button"
                        className="btn btn-primary xs"
                        disabled={updates.agy.updating || updates.checking}
                        onClick={() => void handleApplyUpdate('agy')}
                      >
                        {updates.agy.updating ? (
                          <RefreshCw size={13} className="spin" />
                        ) : (
                          <Download size={13} />
                        )}
                        <span>
                          {updates.agy.updating
                            ? 'Updating…'
                            : `Update to v${updates.agy.latestVersion}`}
                        </span>
                      </button>
                    ) : (
                      <span className={`badge ${updates?.agy.lastCheckedAt && !updates?.agy.error ? 'badge-ok' : ''}`}>
                        {updates?.agy.updating
                          ? 'Updating…'
                          : updates?.agy.lastCheckedAt && !updates?.agy.error
                            ? 'Up to date'
                            : runtime?.agyVersion ?? '—'}
                      </span>
                    )}
                  </SettingsRow>

                  <SettingsRow
                    label="Graviton"
                    help={
                      updates?.graviton.error ? (
                        <span className="settings-update-err">{updates.graviton.error}</span>
                      ) : updates?.graviton.restarting ? (
                        <span className="settings-update-avail">
                          Updated and rebuilt — restarting service…
                        </span>
                      ) : updates?.graviton.updateAvailable ? (
                        <span className="settings-update-avail">
                          v{updates.graviton.currentVersion} → v
                          {updates.graviton.latestVersion ?? '?'} available
                          {(updates.graviton.behindCount ?? 0) === 0
                            ? ' (ready on disk — rebuild & restart to apply)'
                            : updates.graviton.latestSummary
                              ? ` · ${updates.graviton.latestSummary}`
                              : ''}
                          {!updates.graviton.canUpdate && updates.graviton.cannotUpdateReason
                            ? ` — ${updates.graviton.cannotUpdateReason}`
                            : ''}
                        </span>
                      ) : updates?.graviton.lastCheckedAt &&
                        updates.graviton.source !== 'git' &&
                        updates.graviton.cannotUpdateReason ? (
                        `v${updates.graviton.currentVersion} · ${updates.graviton.cannotUpdateReason}`
                      ) : updates?.graviton.lastCheckedAt ? (
                        `v${updates.graviton.currentVersion} · Up to date`
                      ) : (
                        updates?.graviton.currentVersion
                          ? `v${updates.graviton.currentVersion}`
                          : 'Click Check for updates to check for new releases.'
                      )
                    }
                  >
                    {updates?.graviton.updateAvailable ? (
                      <button
                        type="button"
                        className="btn btn-primary xs"
                        disabled={
                          !updates.graviton.canUpdate ||
                          updates.graviton.updating ||
                          checkingUpdates ||
                          updates.checking
                        }
                        title={updates.graviton.cannotUpdateReason}
                        onClick={() => void handleApplyUpdate('graviton')}
                      >
                        {updates.graviton.updating ? (
                          <RefreshCw size={13} className="spin" />
                        ) : (
                          <Download size={13} />
                        )}
                        <span>
                          {updates.graviton.updating
                            ? 'Updating…'
                            : (updates.graviton.behindCount ?? 0) === 0
                              ? `Apply v${updates.graviton.latestVersion ?? ''}`
                              : `Update to v${updates.graviton.latestVersion ?? ''}`}
                        </span>
                      </button>
                    ) : (
                      <span
                        className={`badge ${
                          updates?.graviton.lastCheckedAt && !updates?.graviton.error
                            ? 'badge-ok'
                            : ''
                        }`}
                      >
                        {updates?.graviton.updating
                          ? 'Updating…'
                          : updates?.graviton.restarting
                            ? 'Restarting…'
                            : updates?.graviton.lastCheckedAt && !updates?.graviton.error
                              ? 'Up to date'
                              : updates?.graviton.currentVersion
                                ? `v${updates.graviton.currentVersion}`
                                : '—'}
                      </span>
                    )}
                  </SettingsRow>

                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Auto-update Antigravity CLI</div>
                      <div className="settings-row-help">
                        Checks every 6 hours and runs <code>agy update</code> automatically while no sessions are active.
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        aria-label="Auto-update Antigravity CLI"
                        checked={Boolean(updates?.settings.autoUpdateAgy)}
                        disabled={updateSettingsBusy}
                        onChange={(e) =>
                          void handleToggleAutoUpdate({ autoUpdateAgy: e.target.checked })
                        }
                      />
                    </div>
                  </label>

                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Auto-update Graviton</div>
                      <div className="settings-row-help">
                        Fast-forwards from upstream, rebuilds, and restarts automatically when idle (skipped if working tree has local edits).
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        aria-label="Auto-update Graviton"
                        checked={Boolean(updates?.settings.autoUpdateGraviton)}
                        disabled={updateSettingsBusy}
                        onChange={(e) =>
                          void handleToggleAutoUpdate({ autoUpdateGraviton: e.target.checked })
                        }
                      />
                    </div>
                  </label>
                </SettingsGroup>

                <SettingsGroup
                  title="Privacy & telemetry"
                  desc="Optional anonymous daily heartbeat to count active Graviton installations. Zero prompts, code, file paths, or credentials are ever sent."
                >
                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Send anonymous usage stats</div>
                      <div className="settings-row-help">
                        {telemetry?.disabledByEnv ? (
                          <>
                            Disabled by environment (<code>{telemetry.disabledByEnv}</code>).
                          </>
                        ) : telemetry && !telemetry.endpointConfigured ? (
                          <>
                            Sends a random install ID, Graviton version, OS, architecture, and Node major version once per day. Collector URL is currently unset (dormant until configured).
                          </>
                        ) : (
                          <>
                            Sends a random install ID, Graviton version, OS, architecture, and Node major version once per day. Also respects <code>DO_NOT_TRACK=1</code> and <code>GRAVITON_TELEMETRY=0</code>.
                          </>
                        )}
                      </div>
                    </div>
                    <div className="settings-row-control">
                      <input
                        type="checkbox"
                        className="gc-switch"
                        aria-label="Send anonymous usage stats"
                        checked={telemetry ? telemetry.enabled && !telemetry.disabledByEnv : true}
                        disabled={telemetryBusy || !telemetry || Boolean(telemetry.disabledByEnv)}
                        onChange={(e) => void handleToggleTelemetry(e.target.checked)}
                      />
                    </div>
                  </label>

                  {telemetry?.previewPayload && (
                    <details className="settings-more">
                      <summary>
                        <ChevronRight size={13} className="ci-chev" />
                        <span>Preview exact payload</span>
                      </summary>
                      <pre className="settings-telemetry-pre">
                        <code>{JSON.stringify(telemetry.previewPayload, null, 2)}</code>
                      </pre>
                    </details>
                  )}
                </SettingsGroup>

                <SettingsGroup
                  title="Binary & paths"
                  desc="Override the agy executable path or inspect Graviton's isolated profile directory."
                >
                  <SettingsRow
                    stacked
                    label="Custom agy binary path"
                    help="Optional. Leave empty to resolve agy from your server PATH."
                  >
                    <input
                      type="text"
                      className="field-input"
                      placeholder="/usr/local/bin/agy"
                      value={agyBin}
                      onChange={(e) => setAgyBin(e.target.value)}
                      aria-label="Custom agy binary path"
                    />
                  </SettingsRow>
                  <SettingsRow stacked label="Resolved executable">
                    <div className="settings-copy-row">
                      <code className="settings-path">{runtime?.agyPath ?? 'Not found on PATH'}</code>
                      {runtime?.agyPath && (
                        <button
                          type="button"
                          className="btn btn-ghost xs"
                          onClick={() => void copyText('agyPath', runtime.agyPath!)}
                        >
                          {copiedId === 'agyPath' ? <Check size={13} /> : <Copy size={13} />}
                          <span>{copiedId === 'agyPath' ? 'Copied' : 'Copy'}</span>
                        </button>
                      )}
                    </div>
                  </SettingsRow>
                  <SettingsRow
                    stacked
                    label="Isolated profile directory"
                    help="Graviton stores agy sign-in state and profile settings here."
                  >
                    <div className="settings-copy-row">
                      <code className="settings-path">{runtime?.profilePath ?? '—'}</code>
                      {runtime?.profilePath && (
                        <button
                          type="button"
                          className="btn btn-ghost xs"
                          onClick={() => void copyText('profilePath', runtime.profilePath!)}
                        >
                          {copiedId === 'profilePath' ? <Check size={13} /> : <Copy size={13} />}
                          <span>{copiedId === 'profilePath' ? 'Copied' : 'Copy'}</span>
                        </button>
                      )}
                    </div>
                  </SettingsRow>
                </SettingsGroup>

                <SettingsGroup
                  title="Setup commands"
                  desc="Run these in a terminal on the Graviton server when installing or signing into Gemini Enterprise."
                >
                  <div className="settings-row stacked">
                    <div className="settings-cmd">
                      <small>Install or update agy</small>
                      <div className="install-cmd-row">
                        <code>{INSTALL_CMD}</code>
                        <button
                          type="button"
                          className="btn btn-ghost xs"
                          onClick={() => void copyText('install', INSTALL_CMD)}
                        >
                          {copiedId === 'install' ? <Check size={13} /> : <Copy size={13} />}
                          <span>{copiedId === 'install' ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                    </div>
                    <div className="settings-cmd">
                      <small>Server terminal sign-in (Gemini Enterprise)</small>
                      <div className="install-cmd-row">
                        <code>{loginCmd}</code>
                        <button
                          type="button"
                          className="btn btn-ghost xs"
                          onClick={() => void copyText('login', loginCmd)}
                        >
                          {copiedId === 'login' ? <Check size={13} /> : <Copy size={13} />}
                          <span>{copiedId === 'login' ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </SettingsGroup>

                <div className="settings-actions">
                  <div className="settings-actions-btns">
                    <button type="submit" className="btn btn-primary" disabled={driverBusy}>
                      <RefreshCw size={14} className={driverBusy ? 'spin' : ''} />
                      <span>{driverBusy ? 'Checking...' : 'Save & re-check'}</span>
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

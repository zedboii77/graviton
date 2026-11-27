import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  Copy,
  FolderOpen,
  FolderPlus,
  KeyRound,
  LogIn,
  Palette,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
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
  type RuntimeStatus,
  type ToolPermissionPreset,
  type WorkspaceProject,
} from '@graviton/shared';
import type { FontSizeScale, UiDensity, UiPreferences } from '../lib/ui-prefs';
import { GoogleSignIn } from './GoogleSignIn';
import { OpenAiModelManager } from './OpenAiModelManager';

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
  activate?: boolean;
}

export interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  runtime: RuntimeStatus | null;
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
}> = [
  {
    id: 'oauth-personal',
    label: 'Google account',
    desc: 'Sign in with your own Google account, from any device.',
  },
  {
    id: 'oauth-business',
    label: 'Gemini Enterprise',
    desc: 'Work or school account. Needs a GCP project and location.',
  },
  {
    id: 'gemini-api-key',
    label: 'Gemini API key',
    desc: 'Use a Gemini API key. No browser sign-in needed.',
  },
  {
    id: 'agent-platform',
    label: 'Agent Platform (Vertex AI)',
    desc: 'Use an API key, or a GCP project and location.',
  },
  {
    id: 'openai-compatible',
    label: 'OpenAI-compatible only (no Google sign-in)',
    desc: 'Use only your OpenAI-compatible provider as the sole backend. To use it alongside Google, keep Google account selected and enable the provider below.',
  },
];

const OPENAI_PRESETS: Array<{ label: string; name: string; baseUrl: string; sampleModel: string }> = [
  { label: 'OpenRouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', sampleModel: 'anthropic/claude-sonnet-4.5' },
  { label: 'OpenAI', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', sampleModel: 'gpt-4.1' },
  { label: 'DeepSeek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', sampleModel: 'deepseek-chat' },
  { label: 'Ollama (local)', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', sampleModel: 'qwen2.5-coder:32b' },
  { label: 'LM Studio (local)', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', sampleModel: 'local-model' },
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

type SettingsTab = 'connection' | 'customization' | 'cli' | 'workspaces';

const SETTINGS_TABS: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
  { id: 'connection', label: 'Connection', icon: <Plug size={16} strokeWidth={1.75} /> },
  { id: 'customization', label: 'Customization', icon: <Palette size={16} strokeWidth={1.75} /> },
  { id: 'cli', label: 'Agent & tools', icon: <SlidersHorizontal size={16} strokeWidth={1.75} /> },
  { id: 'workspaces', label: 'Workspaces', icon: <FolderPlus size={16} strokeWidth={1.75} /> },
];

function SettingsGroup({
  title,
  desc,
  action,
  children,
}: {
  title: string;
  desc?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="settings-group">
      <header className="settings-group-head">
        <div>
          <h3>{title}</h3>
          {desc && <p>{desc}</p>}
        </div>
        {action}
      </header>
      <div className="settings-group-body">{children}</div>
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
  onClose,
  runtime,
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
  const [activeTab, setActiveTab] = useState<SettingsTab>('connection');

  // Connection state
  const [agyBin, setAgyBin] = useState(runtime?.agyPath ?? '');
  const [driverBusy, setDriverBusy] = useState(false);
  const [copiedInstall, setCopiedInstall] = useState(false);
  const [copiedLogin, setCopiedLogin] = useState(false);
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
  const [renamingProfileId, setRenamingProfileId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // OpenAI-compatible bridge state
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
  const [oaiBusy, setOaiBusy] = useState(false);

  // CLI Settings state
  const [draftSettings, setDraftSettings] = useState<AntigravityCliSettings>(cliSettings);
  const [rawJsonMode, setRawJsonMode] = useState(false);
  const [rawJsonText, setRawJsonText] = useState(() =>
    JSON.stringify(cliSettings, null, 2)
  );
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

  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null
  );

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
    const curOai = openaiProvider ?? runtime?.openaiProvider;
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
    setSignInProfileId((prev) => {
      const list = runtime?.profiles ?? [];
      if (list.some((p) => p.id === prev)) return prev;
      return runtime?.activeProfileId ?? 'default';
    });
  }, [open, runtime, cliSettings, gcpProject, gcpLocation, openaiProvider]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const handleSaveAgyBin = async (e: React.FormEvent) => {
    e.preventDefault();
    setDriverBusy(true);
    setFeedback(null);
    try {
      await onSaveAgyBin(agyBin.trim() || undefined);
      setFeedback({ kind: 'ok', text: 'Saved. agy was checked again.' });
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
      setFeedback({ kind: 'ok', text: 'GCP project and location saved.' });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save GCP settings',
      });
    } finally {
      setGcpBusy(false);
    }
  };

  const handleCopyInstall = async () => {
    try {
      await navigator.clipboard.writeText(INSTALL_CMD);
      setCopiedInstall(true);
      window.setTimeout(() => setCopiedInstall(false), 1800);
    } catch {
      setCopiedInstall(false);
    }
  };

  const loginCmd = `agy acp --gemini-dir ${runtime?.profilePath ?? '<profile>'} --app-data-dir antigravity-acp --login`;
  const handleCopyLogin = async () => {
    try {
      await navigator.clipboard.writeText(loginCmd);
      setCopiedLogin(true);
      window.setTimeout(() => setCopiedLogin(false), 1800);
    } catch {
      setCopiedLogin(false);
    }
  };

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
      setFeedback({ kind: 'ok', text: 'Antigravity CLI settings saved.' });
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
    'Graviton runs the official agy command (agy acp) in its own isolated profile (--gemini-dir) and sends your prompts exactly as typed. Each Google account profile has its own isolated directory and signs in via official agy acp --login. Switching profiles is strictly manual—Graviton never auto-rotates accounts, copies tokens, or polls inactive accounts. Saved API keys live in server memory only.';

  const handleCreateProfile = async () => {
    const trimmed = newProfileName.trim();
    if (!trimmed || !onCreateProfile) return;
    setProfileBusy(true);
    setFeedback(null);
    try {
      const created = await onCreateProfile(trimmed);
      setNewProfileName('');
      setSignInProfileId(created.id);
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

  const handleSaveOpenAi = async (clearKey = false, enabledOverride?: boolean) => {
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
        activate: currentAuth === 'openai-compatible',
      });
      setOaiApiKey('');
      setFeedback({
        kind: 'ok',
        text: clearKey
          ? 'OpenAI-compatible API key cleared.'
          : currentAuth === 'openai-compatible'
            ? `OpenAI-compatible provider saved (${visibleIds.length} visible model${visibleIds.length === 1 ? '' : 's'}).`
            : nextEnabled
              ? `OpenAI-compatible provider saved (${visibleIds.length} model${visibleIds.length === 1 ? '' : 's'} visible alongside your primary account).`
              : 'OpenAI-compatible provider disabled in the model picker.',
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save OpenAI-compatible provider',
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
            ? 'Commands that run without asking.'
            : 'Commands the agent can never run.'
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
        <header className="modal-header">
          <div className="modal-title-row">
            <h2>Settings</h2>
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
            {SETTINGS_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`settings-nav-item${activeTab === tab.id ? ' active' : ''}`}
                aria-current={activeTab === tab.id ? 'page' : undefined}
                onClick={() => {
                  setActiveTab(tab.id);
                  setFeedback(null);
                }}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            ))}
          </nav>

          <div className="modal-body settings-body">
            {feedback && (
              <div
                role="status"
                className={`settings-feedback ${
                  feedback.kind === 'ok' ? 'settings-feedback-ok' : 'settings-feedback-err'
                }`}
              >
                {feedback.text}
              </div>
            )}

            {activeTab === 'connection' && (
              <form className="settings-section" onSubmit={handleSaveAgyBin}>
                <SettingsGroup
                  title="Antigravity CLI"
                  desc="The agy command-line tool that does the work."
                >
                  <SettingsRow label="Status">
                    <span className={`badge ${runtime?.agyInstalled ? 'badge-ok' : 'badge-warn'}`}>
                      {runtime?.agyInstalled ? 'Installed' : 'Not found'}
                    </span>
                  </SettingsRow>
                  <SettingsRow label="Version">
                    <span className="settings-value">{runtime?.agyVersion ?? '—'}</span>
                  </SettingsRow>
                  <SettingsRow label="Location" stacked>
                    <code className="settings-path">{runtime?.agyPath ?? 'Not found on PATH'}</code>
                  </SettingsRow>
                  <SettingsRow label="Profile" help="Graviton keeps its own agy sign-in and settings here." stacked>
                    <code className="settings-path">{runtime?.profilePath ?? '—'}</code>
                  </SettingsRow>
                  {runtime?.agyVersionWarning && (
                    <div className="settings-note warn">
                      <AlertTriangle size={14} />
                      <span>{runtime.agyVersionWarning}</span>
                    </div>
                  )}
                  {runtime && !runtime.agyInstalled && runtime.authHint && (
                    <div className="settings-note warn">
                      <AlertTriangle size={14} />
                      <span>{runtime.authHint}</span>
                    </div>
                  )}
                  <details className="settings-more" open={!runtime?.agyInstalled}>
                    <summary>
                      <ChevronRight size={14} className="ci-chev" aria-hidden="true" />
                      <span>Setup commands</span>
                    </summary>
                    <div className="settings-cmd">
                      <small>Install or update agy</small>
                      <div className="install-cmd-row">
                        <code>{INSTALL_CMD}</code>
                        <button type="button" className="btn btn-ghost" onClick={handleCopyInstall}>
                          {copiedInstall ? <Check size={14} /> : <Copy size={14} />}
                          <span>{copiedInstall ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                    </div>
                    <div className="settings-cmd">
                      <small>Sign in from a terminal on the server (needed for Gemini Enterprise)</small>
                      <div className="install-cmd-row">
                        <code>{loginCmd}</code>
                        <button type="button" className="btn btn-ghost" onClick={handleCopyLogin}>
                          {copiedLogin ? <Check size={14} /> : <Copy size={14} />}
                          <span>{copiedLogin ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                    </div>
                  </details>
                </SettingsGroup>

                <SettingsGroup title="Sign-in" desc="Choose how agy signs in to Google.">
                  <div className="settings-choices" role="radiogroup" aria-label="Sign-in method">
                    {AUTH_METHOD_OPTIONS.map((opt) => {
                      const active = currentAuth === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`settings-choice${active ? ' active' : ''}`}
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

                  {runtime?.authConfigIssue && (
                    <div className="settings-note warn">
                      <AlertTriangle size={14} />
                      <span>{runtime.authConfigIssue}</span>
                    </div>
                  )}

                  {currentAuth === 'oauth-personal' && (
                    <>
                      <SettingsRow
                        stacked
                        label="Google account profiles"
                        help="Keep a primary account and optional fallback accounts (e.g. Work or Backup) in separate isolated agy profiles. Switching is always manual—inactive accounts are never polled or rotated automatically."
                      >
                        <ul className="profile-list" aria-label="Google account profiles">
                          {profiles.map((p) => {
                            const isRenaming = renamingProfileId === p.id;
                            const isSignInTarget = signInProfile?.id === p.id;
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
                                  <div className="profile-row-sub">
                                    {p.lastSignedInAt
                                      ? `Signed in ${new Date(p.lastSignedInAt).toLocaleDateString()}`
                                      : p.active && !runtime?.authRequired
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
                                    <button
                                      type="button"
                                      className={`btn xs ${isSignInTarget ? 'btn-primary' : 'btn-ghost'}`}
                                      disabled={profileBusy || !runtime?.agyInstalled}
                                      onClick={() => setSignInProfileId(p.id)}
                                    >
                                      <LogIn size={13} />
                                      <span>Sign in</span>
                                    </button>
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
                              <span>Add account</span>
                            </button>
                          </div>
                        )}
                      </SettingsRow>

                      <SettingsRow
                        stacked
                        label={
                          signInProfile
                            ? `Sign in "${signInProfile.name}" with Google`
                            : 'Google account'
                        }
                        help="agy runs on this server, so sign in here: open the link on any device and paste the code back."
                      >
                        <GoogleSignIn
                          profileId={signInProfile?.id}
                          profileName={signInProfile?.name}
                          disabled={!runtime?.agyInstalled}
                          onSignedIn={async () => {
                            await onSignedIn?.();
                          }}
                        />
                      </SettingsRow>
                    </>
                  )}

                  {showKeyField && (
                    <SettingsRow
                      stacked
                      label={currentAuth === 'agent-platform' ? 'API key (optional)' : 'Gemini API key'}
                      help={
                        hasGeminiApiKey
                          ? 'A key is set. It lives in server memory only and is never written to disk.'
                          : currentAuth === 'agent-platform'
                            ? 'Use a key, or fill in the project and location below. Kept in server memory only.'
                            : 'Kept in server memory only and never written to disk.'
                      }
                    >
                      <div className="settings-auth-key-row">
                        <input
                          type="password"
                          className="field-input"
                          placeholder="Paste API key"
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
                      label="Google Cloud project and location"
                      help={
                        currentAuth === 'oauth-business'
                          ? 'Required for Gemini Enterprise. Saved on the server; these are not secrets.'
                          : 'Needed when you do not use an API key. Saved on the server; these are not secrets.'
                      }
                    >
                      <div className="settings-gcp-grid">
                        <input
                          type="text"
                          className="field-input"
                          placeholder="Project ID, e.g. my-project-123"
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
                          placeholder="Location, e.g. us-central1"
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
                        Gemini Enterprise signs in from a terminal on the server. Run the sign-in command under
                        “Setup commands” above, then come back here.
                      </span>
                    </div>
                  )}

                  <details className="settings-more">
                    <summary>
                      <ChevronRight size={14} className="ci-chev" aria-hidden="true" />
                      <span>Learn more</span>
                    </summary>
                    <p className="settings-more-text">{learnMore}</p>
                  </details>
                </SettingsGroup>

                <SettingsGroup
                  title="OpenAI-compatible provider"
                  desc={
                    currentAuth === 'openai-compatible'
                      ? 'Active as your sole provider through Graviton’s localhost Gemini→OpenAI bridge.'
                      : 'Use custom OpenAI-compatible models (OpenRouter, OpenAI, DeepSeek, Ollama, LM Studio, vLLM, or custom proxies) directly in the model picker alongside your primary account.'
                  }
                  action={
                    currentAuth === 'openai-compatible' ? (
                      <span className="badge badge-ok">Primary</span>
                    ) : (
                      <label className="oai-header-toggle">
                        <span>{oaiEnabled && oaiBaseUrl.trim() ? 'Enabled' : 'Off'}</span>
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
                >
                  <SettingsRow
                    stacked
                    label="Provider presets"
                    help="Quick-fill an OpenAI-compatible endpoint, or enter any custom /v1 URL below."
                  >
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
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </SettingsRow>

                  <SettingsRow
                    stacked
                    label="Provider name & Base URL"
                    help="Display label is shown as the provider group in the model picker. Base URL is your OpenAI-compatible API root (e.g. https://openrouter.ai/api/v1)."
                  >
                    <div className="oai-conn-grid">
                      <input
                        type="text"
                        className="field-input"
                        placeholder="Label (optional, e.g. OpenRouter)"
                        aria-label="OpenAI-compatible provider name"
                        maxLength={64}
                        value={oaiName}
                        onChange={(e) => setOaiName(e.target.value)}
                        autoComplete="off"
                      />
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
                        ? 'An API key is saved privately on the server (0600, persists across restarts) and is never passed to agy or returned to the browser.'
                        : 'Leave blank for local Ollama / LM Studio / vLLM. Saved privately on the server (0600) so it persists across restarts.'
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
                      <div className="settings-row-label">Auto-fetch models & context windows</div>
                      <div className="settings-row-help">
                        Automatically sync <code>/models</code> on server startup and model picker refresh while keeping your visibility toggles and custom overrides.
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
                            ? `Fetched ${total} model${total === 1 ? '' : 's'} from /models${added > 0 ? ` (${added} new)` : ''}. Toggle visibility below and save.`
                            : 'Connected, but /models returned an empty list. Add a model ID manually.',
                      });
                    }}
                    onError={(msg) => setFeedback({ kind: 'err', text: msg })}
                  />

                  <details className="settings-more">
                    <summary>
                      <ChevronRight size={14} className="ci-chev" aria-hidden="true" />
                      <span>Bridge options (fast title model, max tokens, reasoning effort)</span>
                    </summary>
                    <div className="oai-advanced">
                      <SettingsRow
                        stacked
                        label="Fast / title model (optional)"
                        help="Used for lightweight non-tool calls like conversation title generation. Defaults to your selected model."
                      >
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
                      </SettingsRow>
                      <SettingsRow
                        label="Default max output tokens"
                        help="Fallback cap when a model has no per-model max output override. Blank omits max_tokens."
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
                            Send <code>reasoning_effort</code> (for o-series / OpenRouter reasoning models). Automatically retries without it if rejected.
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

                  <div className="oai-save-row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={oaiBusy || (!oaiBaseUrl.trim() && oaiEnabled)}
                      onClick={() => void handleSaveOpenAi(false)}
                    >
                      <Check size={14} />
                      <span>{oaiBusy ? 'Saving...' : 'Save OpenAI provider'}</span>
                    </button>
                  </div>
                </SettingsGroup>

                <SettingsGroup title="agy location" desc="Where Graviton finds the agy command.">
                  <SettingsRow
                    stacked
                    label="Custom agy path"
                    help="Optional. Leave empty to use agy from your PATH."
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
                </SettingsGroup>

                <div className="settings-actions">
                  <button type="submit" className="btn btn-primary" disabled={driverBusy}>
                    <RefreshCw size={14} className={driverBusy ? 'spin' : ''} />
                    <span>{driverBusy ? 'Checking...' : 'Save and check'}</span>
                  </button>
                </div>
              </form>
            )}

            {activeTab === 'cli' && (
              <form className="settings-section" onSubmit={handleSaveCliSettings}>
                <div className="cli-settings-topbar">
                  <span className="cli-settings-path" title="Settings file">
                    <code>{runtime?.settingsPath ?? 'agy profile settings.json'}</code>
                  </span>
                  <button type="button" className="btn btn-ghost" onClick={toggleRawMode}>
                    <Code2 size={14} />
                    <span>{rawJsonMode ? 'Back to form' : 'Edit as JSON'}</span>
                  </button>
                </div>

                {rawJsonMode ? (
                  <div className="cli-raw-editor">
                    <textarea
                      className="field-input cli-raw-textarea"
                      rows={14}
                      value={rawJsonText}
                      onChange={(e) => handleRawJsonChange(e.target.value)}
                      spellCheck={false}
                      aria-label="Raw settings JSON"
                    />
                    {jsonError && <div className="cli-json-error">{jsonError}</div>}
                  </div>
                ) : (
                  <>
                    <SettingsGroup title="Behavior" desc="Defaults for new agent runs.">
                      <SettingsRow label="Tool permissions" help="When the agent should ask before acting.">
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
                      <SettingsRow label="Verbosity" help="How much detail replies include.">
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
                    </SettingsGroup>

                    <SettingsGroup title="Safety" desc="Limits on what the agent can touch.">
                      <label className="settings-row">
                        <div className="settings-row-text">
                          <div className="settings-row-label">Access files outside the workspace</div>
                          <div className="settings-row-help">Off by default. Turn on only if you need it.</div>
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
                            Official Antigravity fallback (<code>useG1Credits</code>): draws from your purchased AI credits after your plan quota runs out. Personal accounts only.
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

                    <SettingsGroup title="Permission rules" desc="Fine-grained command rules.">
                      {renderRuleGroup('allow')}
                      {renderRuleGroup('deny')}
                    </SettingsGroup>

                    <SettingsGroup
                      title="MCP servers"
                      desc="External tools the agent can use."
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
                          className="field-input"
                          placeholder={
                            newMcpTransport === 'http'
                              ? 'https://mcp.example.com/sse'
                              : 'Command (e.g. npx)'
                          }
                          value={newMcpCommandOrUrl}
                          onChange={(e) => setNewMcpCommandOrUrl(e.target.value)}
                          aria-label={newMcpTransport === 'http' ? 'MCP server URL' : 'MCP command'}
                        />
                        {newMcpTransport === 'stdio' && (
                          <input
                            type="text"
                            className="field-input"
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
                          <Unplug size={18} strokeWidth={1.75} />
                          <span>No MCP servers yet.</span>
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
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </SettingsGroup>
                  </>
                )}

                <div className="settings-actions">
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={cliBusy || (rawJsonMode && Boolean(jsonError))}
                  >
                    <Check size={14} />
                    <span>{cliBusy ? 'Saving...' : 'Save changes'}</span>
                  </button>
                </div>
              </form>
            )}

            {activeTab === 'customization' && (
              <div className="settings-section">
                <SettingsGroup
                  title="Theme"
                  desc="Choose a color palette for the interface and code blocks."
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
                  desc="Adjust text scale, chat column width, and spacing."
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
                    help="How wide messages and the composer stretch on large screens."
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
                    help="Compact trims padding in the sidebar, top bar, and messages."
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
                  title="Top bar & layout"
                  desc="Choose which chrome elements stay visible while you work."
                >
                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Session tabs</div>
                      <div className="settings-row-help">
                        Show open sessions as tabs in the top bar. When off, only the active session title is shown.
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
                        Show the active context window fill percentage in the top bar.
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
                        Show the vertical icon rail for Context, Files, Terminal, and Notes. You can still toggle the side panel from the top bar.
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
                  desc="Control extra details shown in the session list and footer."
                >
                  <label className="settings-row">
                    <div className="settings-row-text">
                      <div className="settings-row-label">Plan quota &amp; account switcher</div>
                      <div className="settings-row-help">
                        Display your Antigravity usage meter above the sidebar footer.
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
                        Show relative last-active times (such as 5m ago) on each session row.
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

                <div className="settings-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      onResetUiPrefs();
                      setFeedback({ kind: 'ok', text: 'Layout and display settings restored to defaults.' });
                    }}
                  >
                    <RotateCcw size={14} />
                    <span>Reset layout defaults</span>
                  </button>
                </div>
              </div>
            )}

            {activeTab === 'workspaces' && (
              <div className="settings-section">
                <SettingsGroup
                  title="Add a workspace"
                  desc="Pick a project folder from the server or enter a path manually."
                  action={
                    onBrowseWorkspace ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={onBrowseWorkspace}
                      >
                        <FolderOpen size={14} />
                        <span>Browse folders…</span>
                      </button>
                    ) : undefined
                  }
                >
                  <form className="workspace-add-form" onSubmit={handleAddWorkspace}>
                    <div className="workspace-path-row">
                      <input
                        type="text"
                        className="field-input"
                        placeholder="/path/to/project"
                        aria-label="Project folder path"
                        value={newWsPath}
                        onChange={(e) => setNewWsPath(e.target.value)}
                        required
                      />
                      {onBrowseWorkspace && (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={onBrowseWorkspace}
                        >
                          <FolderOpen size={14} />
                          <span>Browse</span>
                        </button>
                      )}
                    </div>
                    <input
                      type="text"
                      className="field-input"
                      placeholder="Display name (optional)"
                      aria-label="Display name"
                      value={newWsName}
                      onChange={(e) => setNewWsName(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={wsBusy || !newWsPath.trim()}
                    >
                      <FolderPlus size={14} />
                      <span>Add folder</span>
                    </button>
                  </form>
                </SettingsGroup>

                <SettingsGroup title="Your workspaces">
                  {workspaces.length === 0 ? (
                    <div className="settings-empty">
                      <FolderPlus size={18} strokeWidth={1.75} />
                      <span>No workspaces yet.</span>
                    </div>
                  ) : (
                    <ul className="workspace-list">
                      {workspaces.map((ws) => (
                        <li key={ws.id} className="workspace-row">
                          <div className="workspace-row-info">
                            <div className="workspace-row-title">
                              <strong>{ws.name}</strong>
                            </div>
                            <code className="workspace-row-path">{ws.path}</code>
                          </div>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            disabled={wsBusy}
                            onClick={() => handleRemoveWorkspace(ws.id)}
                            aria-label={`Remove workspace ${ws.name}`}
                          >
                            <Trash2 size={14} />
                            <span>Remove</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </SettingsGroup>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

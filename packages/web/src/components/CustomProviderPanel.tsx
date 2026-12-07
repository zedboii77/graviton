import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Layers,
  Link2,
  RefreshCw,
  Sliders,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  AntigravityAuthMethod,
  OpenAiModelConfig,
  OpenAiProviderPublicConfig,
  OpenAiWebSearchProvider,
} from '@graviton/shared';
import { ModelIcon } from './ModelIcon';
import { OpenAiModelManager } from './OpenAiModelManager';

export type CustomProviderSubTab = 'connection' | 'models' | 'advanced';

export interface OpenAiDraftState {
  enabled: boolean;
  name: string;
  baseUrl: string;
  model: string;
  catalog: OpenAiModelConfig[];
  autoFetch: boolean;
  lastFetchedAt?: number;
  fastModel: string;
  apiKey: string;
  maxTokens: string;
  sendEffort: boolean;
  webSearchProvider: OpenAiWebSearchProvider;
  webSearchBaseUrl: string;
  webSearchApiKey: string;
}

export interface OpenAiConnectionTestResult {
  kind: 'ok' | 'err';
  text: string;
  total?: number;
  added?: number;
  testedUrl: string;
}

export const OPENAI_PRESETS: Array<{
  label: string;
  name: string;
  baseUrl: string;
  sampleModel: string;
  local?: boolean;
}> = [
  {
    label: 'OpenRouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    sampleModel: 'anthropic/claude-sonnet-4.5',
  },
  {
    label: 'OpenAI',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    sampleModel: 'gpt-4.1',
  },
  {
    label: 'DeepSeek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    sampleModel: 'deepseek-chat',
  },
  {
    label: 'Ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    sampleModel: 'qwen2.5-coder:32b',
    local: true,
  },
  {
    label: 'LM Studio',
    name: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    sampleModel: 'local-model',
    local: true,
  },
];

export const OPENAI_WEB_SEARCH_OPTIONS: Array<{
  id: OpenAiWebSearchProvider;
  label: string;
  shortLabel: string;
  needsKey: boolean;
  optionalKey?: boolean;
  needsBaseUrl?: boolean;
  keyPlaceholder?: string;
  help: string;
}> = [
  {
    id: 'auto',
    label: 'Built-in auto (Exa + Bing RSS, no key needed)',
    shortLabel: 'Built-in auto',
    needsKey: false,
    help: 'Searches the live web via Exa with automatic Bing RSS and DuckDuckGo/Wikipedia fallbacks so search_web works out of the box.',
  },
  {
    id: 'tavily',
    label: 'Tavily API',
    shortLabel: 'Tavily',
    needsKey: true,
    keyPlaceholder: 'tvly-...',
    help: 'AI-focused search with synthesized answers and domain filtering. Falls back to built-in search if unavailable.',
  },
  {
    id: 'brave',
    label: 'Brave Search API',
    shortLabel: 'Brave',
    needsKey: true,
    keyPlaceholder: 'BSA...',
    help: 'Independent web index via Brave Search API (X-Subscription-Token). Falls back to built-in search if unavailable.',
  },
  {
    id: 'serper',
    label: 'Serper.dev (Google)',
    shortLabel: 'Serper',
    needsKey: true,
    keyPlaceholder: 'Serper API key',
    help: 'Google SERP and answer boxes via Serper.dev. Falls back to built-in search if unavailable.',
  },
  {
    id: 'exa',
    label: 'Exa Search API',
    shortLabel: 'Exa',
    needsKey: true,
    keyPlaceholder: 'Exa API key',
    help: 'Dedicated Exa Search API with highlights and domain filtering. Falls back to built-in search if unavailable.',
  },
  {
    id: 'searxng',
    label: 'SearXNG (self-hosted)',
    shortLabel: 'SearXNG',
    needsKey: false,
    optionalKey: true,
    needsBaseUrl: true,
    keyPlaceholder: 'Optional Bearer token',
    help: 'Queries your self-hosted SearXNG instance (/search?format=json). Falls back to built-in search if unreachable.',
  },
  {
    id: 'passthrough',
    label: 'Upstream provider passthrough',
    shortLabel: 'Passthrough',
    needsKey: false,
    help: 'Forwards search_web sub-requests directly to your OpenAI-compatible endpoint (for search-native providers like Perplexity).',
  },
];

export function hydrateInitialCatalog(cfg?: OpenAiProviderPublicConfig): OpenAiModelConfig[] {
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

export function buildOpenAiDraftFromSaved(cfg?: OpenAiProviderPublicConfig): OpenAiDraftState {
  return {
    enabled: cfg?.enabled !== false,
    name: cfg?.name ?? '',
    baseUrl: cfg?.baseUrl ?? '',
    model: cfg?.model ?? '',
    catalog: hydrateInitialCatalog(cfg),
    autoFetch: cfg?.autoFetchModels !== false,
    lastFetchedAt: cfg?.lastFetchedAt,
    fastModel: cfg?.fastModel ?? '',
    apiKey: '',
    maxTokens: cfg?.maxTokens ? String(cfg.maxTokens) : '',
    sendEffort: Boolean(cfg?.sendReasoningEffort),
    webSearchProvider: cfg?.webSearch?.provider ?? 'auto',
    webSearchBaseUrl: cfg?.webSearch?.baseUrl ?? '',
    webSearchApiKey: '',
  };
}

export function serializeOpenAiDraftSnapshot(draft: OpenAiDraftState): string {
  return JSON.stringify({
    enabled: draft.enabled,
    name: draft.name.trim(),
    baseUrl: draft.baseUrl.trim(),
    model: draft.model.trim(),
    catalog: draft.catalog,
    autoFetch: draft.autoFetch,
    fastModel: draft.fastModel.trim(),
    maxTokens: draft.maxTokens.trim(),
    sendEffort: draft.sendEffort,
    wsProvider: draft.webSearchProvider,
    wsBaseUrl: draft.webSearchBaseUrl.trim(),
  });
}

export function serializeSavedOpenAiSnapshot(cfg?: OpenAiProviderPublicConfig): string {
  return serializeOpenAiDraftSnapshot(buildOpenAiDraftFromSaved(cfg));
}

export interface UrlValidationResult {
  valid: boolean;
  normalized: string;
  error: string | null;
  notice: string | null;
}

export function validateOpenAiBaseUrl(raw: string): UrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, normalized: '', error: null, notice: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      normalized: '',
      error: 'Enter a valid http:// or https:// URL (e.g. https://openrouter.ai/api/v1).',
      notice: null,
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      normalized: '',
      error: 'Base URL must start with http:// or https://.',
      notice: null,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: '',
      error: 'Do not embed credentials in the Base URL; use the API key field instead.',
      notice: null,
    };
  }
  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  let notice: string | null = null;
  if (cleanPath.endsWith('/chat/completions')) {
    cleanPath = cleanPath.slice(0, -'/chat/completions'.length);
    notice = `Will normalize to ${parsed.origin}${cleanPath} on save.`;
  }
  return {
    valid: true,
    normalized: `${parsed.origin}${cleanPath}`,
    error: null,
    notice,
  };
}

export function validateWebSearchBaseUrl(raw: string): UrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, normalized: '', error: null, notice: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      normalized: '',
      error: 'Enter a valid http:// or https:// SearXNG URL.',
      notice: null,
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      normalized: '',
      error: 'SearXNG URL must start with http:// or https://.',
      notice: null,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: '',
      error: 'Do not embed credentials in the SearXNG URL; use the optional key field.',
      notice: null,
    };
  }
  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/search')) {
    cleanPath = cleanPath.slice(0, -'/search'.length);
  }
  return {
    valid: true,
    normalized: `${parsed.origin}${cleanPath}`,
    error: null,
    notice: null,
  };
}

export function validateMaxTokens(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) {
    return 'Enter a whole number between 1 and 10,000,000, or leave blank.';
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num < 1 || num > 10_000_000) {
    return 'Max output tokens must be between 1 and 10,000,000.';
  }
  return null;
}

function extractHostLabel(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.host;
  } catch {
    return trimmed;
  }
}

export interface CustomProviderPanelProps {
  currentAuth: AntigravityAuthMethod;
  savedConfig?: OpenAiProviderPublicConfig;
  draft: OpenAiDraftState;
  dirty: boolean;
  busy: boolean;
  fetching: boolean;
  subTab: CustomProviderSubTab;
  connectionTest: OpenAiConnectionTestResult | null;
  onChangeSubTab: (tab: CustomProviderSubTab) => void;
  onChangeDraft: (updater: (prev: OpenAiDraftState) => OpenAiDraftState) => void;
  onToggleEnabled: (next: boolean) => Promise<void>;
  onSave: () => Promise<void>;
  onDiscard: () => void;
  onClearApiKey: () => Promise<void>;
  onClearWebSearchApiKey: () => Promise<void>;
  onFetchModels: (opts?: { fromConnectionTest?: boolean }) => Promise<void>;
  onOpenAccountTab: () => void;
}

export function CustomProviderPanel({
  currentAuth,
  savedConfig,
  draft,
  dirty,
  busy,
  fetching,
  subTab,
  connectionTest,
  onChangeSubTab,
  onChangeDraft,
  onToggleEnabled,
  onSave,
  onDiscard,
  onClearApiKey,
  onClearWebSearchApiKey,
  onFetchModels,
  onOpenAccountTab,
}: CustomProviderPanelProps) {
  const [showApiKey, setShowApiKey] = useState(false);
  const [showWsApiKey, setShowWsApiKey] = useState(false);
  const [urlTouched, setUrlTouched] = useState(false);
  const [wsUrlTouched, setWsUrlTouched] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);

  const isSoleProvider = currentAuth === 'openai-compatible';
  const patchDraft = (patch: Partial<OpenAiDraftState>) => {
    onChangeDraft((prev) => ({ ...prev, ...patch }));
  };

  const baseUrlValidation = useMemo(() => validateOpenAiBaseUrl(draft.baseUrl), [draft.baseUrl]);
  const wsUrlValidation = useMemo(
    () => validateWebSearchBaseUrl(draft.webSearchBaseUrl),
    [draft.webSearchBaseUrl],
  );
  const maxTokensError = useMemo(() => validateMaxTokens(draft.maxTokens), [draft.maxTokens]);

  const activeWsOpt =
    OPENAI_WEB_SEARCH_OPTIONS.find((o) => o.id === draft.webSearchProvider) ??
    OPENAI_WEB_SEARCH_OPTIONS[0];

  const baseUrlMissingError =
    (isSoleProvider || draft.enabled) && !draft.baseUrl.trim()
      ? 'Base URL is required while Custom Provider is enabled.'
      : null;

  const baseUrlError = !baseUrlValidation.valid
    ? baseUrlValidation.error
    : submitAttempted
      ? baseUrlMissingError
      : null;

  const wsUrlError =
    activeWsOpt.needsBaseUrl && !wsUrlValidation.valid ? wsUrlValidation.error : null;

  const showBaseUrlError = Boolean(baseUrlError && (urlTouched || submitAttempted));
  const showWsUrlError = Boolean(wsUrlError && (wsUrlTouched || submitAttempted));

  const visibleCount = useMemo(
    () => draft.catalog.filter((m) => m.visible).length,
    [draft.catalog],
  );
  const defaultModelEntry = useMemo(
    () =>
      draft.catalog.find((m) => m.id === draft.model) ??
      draft.catalog.find((m) => m.visible) ??
      draft.catalog[0],
    [draft.catalog, draft.model],
  );

  const hasConnectionIssue = Boolean(
    !baseUrlValidation.valid || ((isSoleProvider || draft.enabled) && !draft.baseUrl.trim()),
  );
  const hasModelsIssue = Boolean(draft.baseUrl.trim() && draft.catalog.length > 0 && visibleCount === 0);
  const hasAdvancedIssue = Boolean(wsUrlError || maxTokensError);

  const statusSummary = useMemo(() => {
    if (!isSoleProvider && !draft.enabled) {
      return {
        label: 'Disabled',
        tone: 'muted' as const,
        sub: 'Hidden from model picker',
      };
    }
    if (!draft.baseUrl.trim()) {
      return {
        label: 'Setup needed',
        tone: 'warn' as const,
        sub: 'Add a Base URL to connect',
      };
    }
    if (!baseUrlValidation.valid) {
      return {
        label: 'Invalid URL',
        tone: 'warn' as const,
        sub: 'Check your Base URL format',
      };
    }
    if (visibleCount === 0) {
      return {
        label: draft.catalog.length > 0 ? 'No visible models' : 'No models yet',
        tone: 'warn' as const,
        sub:
          draft.catalog.length > 0
            ? 'Show at least one model in Models'
            : 'Fetch /models or add a model ID',
      };
    }
    const label = draft.name.trim() || extractHostLabel(draft.baseUrl) || 'Connected';
    return {
      label: isSoleProvider ? 'Sole provider' : 'Active',
      tone: 'ok' as const,
      sub: label,
    };
  }, [isSoleProvider, draft.enabled, draft.baseUrl, draft.name, draft.catalog.length, baseUrlValidation.valid, visibleCount]);

  const normalizedDraftUrl = baseUrlValidation.valid ? baseUrlValidation.normalized : '';
  const activePreset = useMemo(
    () =>
      OPENAI_PRESETS.find((p) => {
        const normPreset = validateOpenAiBaseUrl(p.baseUrl).normalized;
        return normalizedDraftUrl !== '' && normPreset === normalizedDraftUrl;
      }) ?? null,
    [normalizedDraftUrl],
  );

  const showConnTestBanner =
    connectionTest && connectionTest.testedUrl === draft.baseUrl.trim();

  const handleApplyPreset = (preset: (typeof OPENAI_PRESETS)[number]) => {
    setUrlTouched(false);
    onChangeDraft((prev) => {
      const curName = prev.name.trim();
      const nameIsPresetOrBlank =
        !curName ||
        OPENAI_PRESETS.some((p) => p.name.toLowerCase() === curName.toLowerCase());
      return {
        ...prev,
        baseUrl: preset.baseUrl,
        name: nameIsPresetOrBlank ? preset.name : prev.name,
      };
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitAttempted(true);
    setUrlTouched(true);
    setWsUrlTouched(true);

    if (!baseUrlValidation.valid || baseUrlMissingError) {
      onChangeSubTab('connection');
      return;
    }
    if (wsUrlError || maxTokensError) {
      onChangeSubTab('advanced');
      return;
    }

    await onSave();
    setSubmitAttempted(false);
  };

  return (
    <form className="settings-section oai-panel" noValidate onSubmit={(e) => void handleSubmit(e)}>
      <header className="settings-page-head">
        <div className="settings-page-head-text">
          <h3>Custom Provider</h3>
          <p>
            {isSoleProvider
              ? 'Active as your sole backend via Graviton’s localhost Gemini→OpenAI bridge.'
              : 'Connect OpenRouter, OpenAI, DeepSeek, Ollama, LM Studio, or any OpenAI-compatible /v1 endpoint alongside your primary account.'}
          </p>
        </div>
        <div className="settings-page-head-action">
          {isSoleProvider ? (
            <span className="badge badge-ok">Sole provider</span>
          ) : (
            <label className="oai-header-toggle">
              <span>{draft.enabled ? 'Enabled' : 'Disabled'}</span>
              <input
                type="checkbox"
                className="gc-switch"
                aria-label="Enable OpenAI-compatible provider alongside primary account"
                checked={draft.enabled}
                disabled={busy}
                onChange={(e) => void onToggleEnabled(e.target.checked)}
              />
            </label>
          )}
        </div>
      </header>

      {/* Compact at-a-glance status summary (matches CLI & Runtime visual language) */}
      <div className="oai-summary-strip">
        <button
          type="button"
          className={`oai-summary-tile${subTab === 'connection' ? ' active' : ''}`}
          onClick={() => onChangeSubTab('connection')}
        >
          <span className="oai-summary-label">Endpoint</span>
          <strong className={statusSummary.tone === 'ok' ? 'tone-ok' : statusSummary.tone === 'warn' ? 'tone-warn' : ''}>
            {statusSummary.label}
          </strong>
          <span className="oai-summary-sub">{statusSummary.sub}</span>
        </button>

        <button
          type="button"
          className={`oai-summary-tile${subTab === 'models' ? ' active' : ''}`}
          onClick={() => onChangeSubTab('models')}
        >
          <span className="oai-summary-label">Models</span>
          <strong className={hasModelsIssue ? 'tone-warn' : visibleCount > 0 ? 'tone-ok' : ''}>
            {visibleCount} visible{draft.catalog.length > 0 ? ` / ${draft.catalog.length}` : ''}
          </strong>
          <span className="oai-summary-sub">
            {defaultModelEntry
              ? `Default: ${defaultModelEntry.label || defaultModelEntry.id}`
              : 'None configured'}
          </span>
        </button>

        <button
          type="button"
          className={`oai-summary-tile${subTab === 'advanced' ? ' active' : ''}`}
          onClick={() => onChangeSubTab('advanced')}
        >
          <span className="oai-summary-label">Web search</span>
          <strong>{activeWsOpt.shortLabel}</strong>
          <span className="oai-summary-sub">
            {draft.fastModel.trim()
              ? `Fast: ${draft.fastModel.trim()}`
              : draft.sendEffort
                ? 'Reasoning effort on'
                : 'Default bridge'}
          </span>
        </button>
      </div>

      {/* Sub-navigation bar */}
      <div className="oai-subnav" role="tablist" aria-label="Custom provider sections">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'connection'}
          className={`oai-subnav-tab${subTab === 'connection' ? ' active' : ''}`}
          onClick={() => onChangeSubTab('connection')}
        >
          <Link2 size={14} />
          <span>Connection</span>
          {hasConnectionIssue && (
            <span className="oai-subnav-dot warn" aria-label="Attention needed" />
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'models'}
          className={`oai-subnav-tab${subTab === 'models' ? ' active' : ''}`}
          onClick={() => onChangeSubTab('models')}
        >
          <Layers size={14} />
          <span>Models</span>
          {hasModelsIssue ? (
            <span className="oai-subnav-pill warn">0 visible</span>
          ) : draft.catalog.length > 0 ? (
            <span className="oai-subnav-pill">{visibleCount}</span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'advanced'}
          className={`oai-subnav-tab${subTab === 'advanced' ? ' active' : ''}`}
          onClick={() => onChangeSubTab('advanced')}
        >
          <Sliders size={14} />
          <span>Search &amp; Bridge</span>
          {hasAdvancedIssue && (
            <span className="oai-subnav-dot warn" aria-label="Attention needed" />
          )}
        </button>
      </div>

      {/* ================= SUB-TAB 1: CONNECTION ================= */}
      {subTab === 'connection' && (
        <div className="oai-subtab-body" role="tabpanel">
          <section className="settings-group">
            <header className="settings-group-head">
              <div>
                <h4>Quick presets</h4>
                <p>Prefill a common endpoint URL and label, or enter any OpenAI-compatible server below.</p>
              </div>
            </header>
            <div className="oai-preset-grid">
              {OPENAI_PRESETS.map((preset) => {
                const isSelected = activePreset?.label === preset.label;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    className={`oai-preset-card${isSelected ? ' active' : ''}`}
                    disabled={busy}
                    onClick={() => handleApplyPreset(preset)}
                  >
                    <ModelIcon model={preset.sampleModel} size={15} />
                    <span className="oai-preset-meta">
                      <strong>{preset.label}</strong>
                      <span>{preset.local ? 'Local' : 'Cloud'}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="settings-group">
            <header className="settings-group-head">
              <div>
                <h4>Endpoint &amp; credentials</h4>
                <p>Base URL should point to your OpenAI-compatible root (typically ending in /v1).</p>
              </div>
              {savedConfig?.hasApiKey && (
                <span className="badge badge-ok">
                  <KeyRound size={11} />
                  <span>Key saved</span>
                </span>
              )}
            </header>
            <div className="settings-group-body">
              <div className="settings-row stacked">
                <div className="oai-conn-fields">
                  <label className="oai-field">
                    <span className="oai-field-label">Display name</span>
                    <div className="settings-model-field">
                      <ModelIcon
                        model={draft.model}
                        label={draft.name}
                        provider={draft.baseUrl}
                        size={15}
                      />
                      <input
                        type="text"
                        className="field-input"
                        placeholder="e.g. OpenRouter, Local Ollama"
                        aria-label="OpenAI-compatible provider name"
                        maxLength={64}
                        value={draft.name}
                        onChange={(e) => patchDraft({ name: e.target.value })}
                        autoComplete="off"
                      />
                    </div>
                    <span className="oai-field-hint">Shown as the group header in the model picker.</span>
                  </label>

                  <label className="oai-field">
                    <span className="oai-field-label">Base URL</span>
                    <div className="oai-input-with-action">
                      <input
                        type="text"
                        inputMode="url"
                        className={`field-input${showBaseUrlError ? ' is-invalid' : ''}`}
                        placeholder="https://openrouter.ai/api/v1"
                        aria-label="OpenAI-compatible Base URL"
                        aria-invalid={showBaseUrlError || undefined}
                        value={draft.baseUrl}
                        onChange={(e) => patchDraft({ baseUrl: e.target.value })}
                        onBlur={() => setUrlTouched(true)}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                      {draft.baseUrl && (
                        <button
                          type="button"
                          className="icon-btn xs oai-input-inline-btn"
                          aria-label="Clear Base URL"
                          title="Clear Base URL"
                          disabled={busy}
                          onClick={() => patchDraft({ baseUrl: '' })}
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                    {showBaseUrlError ? (
                      <span className="oai-field-error" role="alert">
                        {baseUrlError}
                      </span>
                    ) : baseUrlValidation.notice ? (
                      <span className="oai-field-hint">{baseUrlValidation.notice}</span>
                    ) : (
                      <span className="oai-field-hint">
                        e.g. <code>https://api.openai.com/v1</code> or <code>http://127.0.0.1:11434/v1</code>
                      </span>
                    )}
                  </label>
                </div>
              </div>

              <div className="settings-row stacked">
                <div className="settings-row-text">
                  <div className="settings-row-label">API key (optional for local servers)</div>
                  <div className="settings-row-help">
                    {savedConfig?.hasApiKey
                      ? 'Saved privately on the server (0600, persists across restarts). Enter a new key to replace it, or leave blank to keep the existing key.'
                      : 'Leave blank for local Ollama / LM Studio / vLLM. Saved privately on the server (0600) and never returned to browsers.'}
                  </div>
                </div>
                <div className="settings-row-control">
                  <div className="settings-auth-key-row">
                    <div className="oai-input-with-action oai-key-input-wrap">
                      <input
                        type={showApiKey ? 'text' : 'password'}
                        className="field-input"
                        placeholder={
                          savedConfig?.hasApiKey ? '•••••••• (saved on server)' : 'sk-...'
                        }
                        aria-label="OpenAI-compatible API key"
                        value={draft.apiKey}
                        onChange={(e) => patchDraft({ apiKey: e.target.value })}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <button
                        type="button"
                        className="icon-btn xs oai-input-inline-btn"
                        aria-label={showApiKey ? 'Hide API key' : 'Show API key'}
                        title={showApiKey ? 'Hide key' : 'Show key'}
                        onClick={() => setShowApiKey((v) => !v)}
                      >
                        {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
                      </button>
                    </div>
                    {savedConfig?.hasApiKey && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busy}
                        onClick={() => void onClearApiKey()}
                        title="Remove saved API key from server without discarding form edits"
                      >
                        <X size={14} />
                        <span>Clear saved key</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="settings-row oai-test-row">
                <div className="settings-row-text">
                  <div className="settings-row-label">Test connection &amp; discover models</div>
                  <div className="settings-row-help">
                    Calls <code>/models</code> using your current Base URL and key before saving.
                  </div>
                </div>
                <div className="settings-row-control">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy || fetching || !draft.baseUrl.trim() || !baseUrlValidation.valid}
                    onClick={() => void onFetchModels({ fromConnectionTest: true })}
                  >
                    <RefreshCw size={14} className={fetching ? 'spin' : ''} />
                    <span>{fetching ? 'Testing…' : 'Test & fetch /models'}</span>
                  </button>
                </div>
              </div>

              {showConnTestBanner && (
                <div className={`oai-test-result ${connectionTest.kind}`}>
                  <span className="oai-test-result-ico" aria-hidden="true">
                    {connectionTest.kind === 'ok' ? (
                      <Check size={14} />
                    ) : (
                      <AlertTriangle size={14} />
                    )}
                  </span>
                  <span className="oai-test-result-text">{connectionTest.text}</span>
                  {connectionTest.kind === 'ok' && (
                    <button
                      type="button"
                      className="btn btn-ghost xs"
                      onClick={() => onChangeSubTab('models')}
                    >
                      <span>Manage models</span>
                      <ArrowRight size={12} />
                    </button>
                  )}
                </div>
              )}
            </div>
          </section>

          {!isSoleProvider && (
            <div className="oai-mode-hint">
              <Sparkles size={14} aria-hidden="true" />
              <span>
                Running side-by-side with your primary account. Want to use this endpoint as your only backend without Google sign-in?{' '}
                <button
                  type="button"
                  className="settings-inline-link"
                  onClick={onOpenAccountTab}
                >
                  Switch in Account
                </button>
              </span>
            </div>
          )}
        </div>
      )}

      {/* ================= SUB-TAB 2: MODELS ================= */}
      {subTab === 'models' && (
        <div className="oai-subtab-body" role="tabpanel">
          {!draft.baseUrl.trim() && (
            <div className="settings-banner warn" role="status">
              <AlertTriangle size={15} />
              <span>
                Set a Base URL in{' '}
                <button
                  type="button"
                  className="settings-inline-link"
                  onClick={() => onChangeSubTab('connection')}
                >
                  Connection
                </button>{' '}
                to fetch models automatically from <code>/models</code>, or add model IDs manually below.
              </span>
            </div>
          )}

          {hasModelsIssue && (
            <div className="settings-banner warn" role="status">
              <AlertTriangle size={15} />
              <span>
                {draft.catalog.length} model{draft.catalog.length === 1 ? '' : 's'} discovered, but none are visible in the Composer picker yet. Click the eye icon on models you want to use.
              </span>
            </div>
          )}

          <section className="settings-group">
            <div className="settings-group-body flush">
              <OpenAiModelManager
                baseUrl={draft.baseUrl}
                apiKeyDraft={draft.apiKey}
                catalog={draft.catalog}
                defaultModel={draft.model}
                fastModel={draft.fastModel}
                lastFetchedAt={draft.lastFetchedAt}
                busy={busy}
                fetching={fetching}
                onRequestFetch={() => onFetchModels({ fromConnectionTest: false })}
                onChangeCatalog={(next) =>
                  onChangeDraft((prev) => ({
                    ...prev,
                    catalog: typeof next === 'function' ? next(prev.catalog) : next,
                  }))
                }
                onChangeDefaultModel={(modelId) => patchDraft({ model: modelId })}
                onChangeFastModel={(modelId) => patchDraft({ fastModel: modelId })}
              />
            </div>
          </section>

          <section className="settings-group">
            <div className="settings-group-body">
              <label className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-label">Auto-sync /models on startup</div>
                  <div className="settings-row-help">
                    Refreshes available models and context windows while preserving your visibility toggles and custom overrides.
                  </div>
                </div>
                <div className="settings-row-control">
                  <input
                    type="checkbox"
                    className="gc-switch"
                    checked={draft.autoFetch}
                    onChange={(e) => patchDraft({ autoFetch: e.target.checked })}
                  />
                </div>
              </label>
            </div>
          </section>
        </div>
      )}

      {/* ================= SUB-TAB 3: SEARCH & BRIDGE ================= */}
      {subTab === 'advanced' && (
        <div className="oai-subtab-body" role="tabpanel">
          <section className="settings-group">
            <header className="settings-group-head">
              <div>
                <h4>Web search (search_web)</h4>
                <p>Powers live web search when chatting with custom provider models.</p>
              </div>
              <span className="badge">
                <Globe size={11} />
                <span>{activeWsOpt.shortLabel}</span>
              </span>
            </header>
            <div className="settings-group-body">
              <div className="settings-row stacked">
                <div className="settings-row-text">
                  <div className="settings-row-label">Search backend</div>
                  <div className="settings-row-help">{activeWsOpt.help}</div>
                </div>
                <div className="settings-row-control">
                  <select
                    className="field-select"
                    aria-label="Web search backend for OpenAI-compatible models"
                    value={draft.webSearchProvider}
                    onChange={(e) =>
                      patchDraft({
                        webSearchProvider: e.target.value as OpenAiWebSearchProvider,
                      })
                    }
                  >
                    {OPENAI_WEB_SEARCH_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {activeWsOpt.needsBaseUrl && (
                <div className="settings-row stacked">
                  <div className="settings-row-text">
                    <div className="settings-row-label">SearXNG Base URL</div>
                    <div className="settings-row-help">
                      Root URL of your SearXNG server (must allow <code>format=json</code>).
                    </div>
                  </div>
                  <div className="settings-row-control">
                    <input
                      type="text"
                      inputMode="url"
                      className={`field-input${showWsUrlError ? ' is-invalid' : ''}`}
                      placeholder="https://search.example.com"
                      aria-label="SearXNG Base URL"
                      aria-invalid={showWsUrlError || undefined}
                      value={draft.webSearchBaseUrl}
                      onChange={(e) => patchDraft({ webSearchBaseUrl: e.target.value })}
                      onBlur={() => setWsUrlTouched(true)}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                    />
                    {showWsUrlError && (
                      <span className="oai-field-error" role="alert">
                        {wsUrlError}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {(activeWsOpt.needsKey || activeWsOpt.optionalKey) && (
                <div className="settings-row stacked">
                  <div className="settings-row-text">
                    <div className="settings-row-label">
                      {activeWsOpt.optionalKey
                        ? 'Web search API key (optional)'
                        : `${activeWsOpt.label} key`}
                    </div>
                    <div className="settings-row-help">
                      {savedConfig?.webSearch?.hasApiKey
                        ? 'Saved privately on the server (0600, persists across restarts).'
                        : 'Saved privately on the server (0600) and never returned to browsers.'}
                    </div>
                  </div>
                  <div className="settings-row-control">
                    <div className="settings-auth-key-row">
                      <div className="oai-input-with-action oai-key-input-wrap">
                        <input
                          type={showWsApiKey ? 'text' : 'password'}
                          className="field-input"
                          placeholder={
                            savedConfig?.webSearch?.hasApiKey
                              ? '•••••••• (saved on server)'
                              : (activeWsOpt.keyPlaceholder ?? 'API key')
                          }
                          aria-label="Web search API key"
                          value={draft.webSearchApiKey}
                          onChange={(e) => patchDraft({ webSearchApiKey: e.target.value })}
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <button
                          type="button"
                          className="icon-btn xs oai-input-inline-btn"
                          aria-label={showWsApiKey ? 'Hide web search API key' : 'Show web search API key'}
                          title={showWsApiKey ? 'Hide key' : 'Show key'}
                          onClick={() => setShowWsApiKey((v) => !v)}
                        >
                          {showWsApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                      </div>
                      {savedConfig?.webSearch?.hasApiKey && (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={busy}
                          onClick={() => void onClearWebSearchApiKey()}
                        >
                          <X size={14} />
                          <span>Clear saved key</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>

          <section className="settings-group">
            <header className="settings-group-head">
              <div>
                <h4>Bridge &amp; request defaults</h4>
                <p>Optional tuning for auxiliary calls, token caps, and reasoning parameters.</p>
              </div>
            </header>
            <div className="settings-group-body">
              <div className="settings-row stacked">
                <div className="settings-row-text">
                  <div className="settings-row-label">Fast / title model (optional)</div>
                  <div className="settings-row-help">
                    Used for lightweight non-tool calls such as automatic conversation title generation.
                  </div>
                </div>
                <div className="settings-row-control">
                  <div className="settings-model-field">
                    <ModelIcon model={draft.fastModel} size={14} />
                    <input
                      type="text"
                      list="oai-fast-model-options"
                      className="field-input"
                      placeholder="e.g. gpt-4.1-mini or openai/gpt-4o-mini"
                      aria-label="Fast model ID"
                      value={draft.fastModel}
                      onChange={(e) => patchDraft({ fastModel: e.target.value })}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {draft.catalog.length > 0 && (
                      <datalist id="oai-fast-model-options">
                        {draft.catalog.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label && m.label !== m.id ? m.label : m.id}
                          </option>
                        ))}
                      </datalist>
                    )}
                    {draft.fastModel && (
                      <button
                        type="button"
                        className="icon-btn xs"
                        aria-label="Clear fast model"
                        title="Clear"
                        onClick={() => patchDraft({ fastModel: '' })}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-label">Default max output tokens</div>
                  <div className="settings-row-help">
                    Fallback cap when a model has no per-model override. Leave blank to omit <code>max_tokens</code>.
                  </div>
                  {maxTokensError && (
                    <div className="oai-field-error" role="alert">
                      {maxTokensError}
                    </div>
                  )}
                </div>
                <div className="settings-row-control">
                  <input
                    type="text"
                    inputMode="numeric"
                    className={`field-input${maxTokensError ? ' is-invalid' : ''}`}
                    placeholder="Provider default"
                    aria-label="Max output tokens"
                    aria-invalid={Boolean(maxTokensError) || undefined}
                    value={draft.maxTokens}
                    onChange={(e) => patchDraft({ maxTokens: e.target.value })}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
              </div>

              <label className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-label">Forward reasoning effort</div>
                  <div className="settings-row-help">
                    Sends <code>reasoning_effort</code> for o-series and reasoning models (automatically retries without if unsupported).
                  </div>
                </div>
                <div className="settings-row-control">
                  <input
                    type="checkbox"
                    className="gc-switch"
                    checked={draft.sendEffort}
                    onChange={(e) => patchDraft({ sendEffort: e.target.checked })}
                  />
                </div>
              </label>
            </div>
          </section>
        </div>
      )}

      {/* Persistent sticky action footer across all sub-tabs */}
      <div className="settings-actions">
        {dirty ? (
          <span className="settings-dirty-hint">
            <span className="settings-dirty-dot" aria-hidden="true" />
            Unsaved changes
          </span>
        ) : (
          <span className="oai-saved-hint">All changes saved</span>
        )}
        <div className="settings-actions-btns">
          {dirty && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => {
                setUrlTouched(false);
                setWsUrlTouched(false);
                setSubmitAttempted(false);
                onDiscard();
              }}
            >
              Discard
            </button>
          )}
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy}
          >
            <Check size={14} />
            <span>{busy ? 'Saving…' : 'Save provider'}</span>
          </button>
        </div>
      </div>
    </form>
  );
}

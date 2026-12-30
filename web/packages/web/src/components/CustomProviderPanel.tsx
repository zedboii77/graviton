import React, { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type {
  AntigravityAuthMethod,
  OpenAiModelConfig,
  OpenAiProviderPublicConfig,
  OpenAiSystemPromptMode,
  OpenAiWebSearchProvider,
} from '@graviton/shared';
import { ModelIcon } from './ModelIcon';
import { OpenAiModelManager } from './OpenAiModelManager';
import {
  InlineConfirmButton,
  SecretInput,
  SettingsActionBar,
  SettingsChoice,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsToggle,
} from './settings/SettingsPrimitives';

export type CustomProviderSubTab = 'connection' | 'models' | 'advanced';

export interface OpenAiSystemPromptDraftRule {
  key: string;
  find: string;
  replace: string;
  regex: boolean;
  enabled: boolean;
}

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
  systemPromptMode: OpenAiSystemPromptMode;
  systemPromptText: string;
  systemPromptRules: OpenAiSystemPromptDraftRule[];
  webSearchProvider: OpenAiWebSearchProvider;
  webSearchBaseUrl: string;
  webSearchApiKey: string;
}

const MAX_SYSTEM_PROMPT_TEXT_CHARS = 32_000;
const MAX_SYSTEM_PROMPT_RULES = 30;
const MAX_SYSTEM_PROMPT_FIND_CHARS = 2_000;
const MAX_SYSTEM_PROMPT_REPLACE_CHARS = 8_000;

let nextSystemPromptRuleSeq = 1;
function createSystemPromptRuleKey(): string {
  return `sp-rule-${nextSystemPromptRuleSeq++}`;
}

export const SYSTEM_PROMPT_MODE_OPTIONS: Array<{
  id: OpenAiSystemPromptMode;
  label: string;
  help: string;
  placeholder: string;
}> = [
  { id: 'off', label: 'As it is', help: 'Antigravity’s instructions go to the model unchanged.', placeholder: '' },
  {
    id: 'append',
    label: 'Add after',
    help: 'Your text follows Antigravity’s instructions.',
    placeholder: 'Keep changes small and explain trade-offs before a refactor.',
  },
  {
    id: 'prepend',
    label: 'Add before',
    help: 'Your text comes ahead of Antigravity’s instructions.',
    placeholder: 'You are a senior engineer. Use strict TypeScript.',
  },
  {
    id: 'replace',
    label: 'Replace',
    help: 'Only your text is sent. Antigravity’s guidance on tools and your project notes is lost. Empty sends no instructions at all.',
    placeholder: 'The complete instructions for the model',
  },
];

const SYSTEM_PROMPT_RULE_PRESETS: Array<{
  label: string;
  find: string;
  replace: string;
  regex: boolean;
}> = [
  {
    label: 'Remove <identity>',
    find: '<identity>[\\s\\S]*?</identity>\\n?',
    replace: '',
    regex: true,
  },
  {
    label: 'Remove <artifacts>',
    find: '<artifacts>[\\s\\S]*?</artifacts>\\n?',
    replace: '',
    regex: true,
  },
  {
    label: 'Remove <slash_commands>',
    find: '<slash_commands>[\\s\\S]*?</slash_commands>\\n?',
    replace: '',
    regex: true,
  },
];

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
  needsKey: boolean;
  optionalKey?: boolean;
  needsBaseUrl?: boolean;
  help: string;
}> = [
  { id: 'auto', label: 'Built in, no key', needsKey: false, help: 'Uses Exa, then Bing, DuckDuckGo and Wikipedia if it has to.' },
  { id: 'tavily', label: 'Tavily', needsKey: true, help: 'Built-in search takes over if Tavily does not answer.' },
  { id: 'brave', label: 'Brave Search', needsKey: true, help: 'Built-in search takes over if Brave does not answer.' },
  { id: 'serper', label: 'Serper (Google)', needsKey: true, help: 'Built-in search takes over if Serper does not answer.' },
  { id: 'exa', label: 'Exa', needsKey: true, help: 'Built-in search takes over if Exa does not answer.' },
  {
    id: 'searxng',
    label: 'SearXNG (your own)',
    needsKey: false,
    optionalKey: true,
    needsBaseUrl: true,
    help: 'Built-in search takes over if your server does not answer.',
  },
  { id: 'passthrough', label: 'The provider itself', needsKey: false, help: 'For providers with search of their own, such as Perplexity.' },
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
    systemPromptMode: cfg?.systemPrompt?.mode ?? 'off',
    systemPromptText: cfg?.systemPrompt?.text ?? '',
    systemPromptRules: (cfg?.systemPrompt?.replacements ?? []).map((rule, idx) => ({
      key: `saved-${idx}`,
      find: rule.find,
      replace: rule.replace,
      regex: Boolean(rule.regex),
      enabled: rule.enabled !== false,
    })),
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
    spMode: draft.systemPromptMode,
    spText: draft.systemPromptText.trim(),
    spRules: draft.systemPromptRules.map(({ find, replace, regex, enabled }) => ({
      find,
      replace,
      regex,
      enabled,
    })),
    wsProvider: draft.webSearchProvider,
    wsBaseUrl: draft.webSearchBaseUrl.trim(),
  });
}

export function serializeSavedOpenAiSnapshot(cfg?: OpenAiProviderPublicConfig): string {
  return serializeOpenAiDraftSnapshot(buildOpenAiDraftFromSaved(cfg));
}

/** Keys belong to the machine they were entered for; the server applies the same rule. */
export function isSameServer(a: string, b: string): boolean {
  try {
    return new URL(a.trim()).hostname === new URL(b.trim()).hostname;
  } catch {
    return false;
  }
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
      error: 'Enter a full address, like https://openrouter.ai/api/v1.',
      notice: null,
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      normalized: '',
      error: 'The address has to start with http:// or https://.',
      notice: null,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: '',
      error: 'Leave the user name and password out of the address. Use the key below.',
      notice: null,
    };
  }
  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  let notice: string | null = null;
  if (cleanPath.endsWith('/chat/completions')) {
    cleanPath = cleanPath.slice(0, -'/chat/completions'.length);
    notice = `Saved as ${parsed.origin}${cleanPath}`;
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
      error: 'Enter a full address, like https://search.example.com.',
      notice: null,
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      normalized: '',
      error: 'The address has to start with http:// or https://.',
      notice: null,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: '',
      error: 'Leave the user name and password out of the address. Use the key below.',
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
    return 'Enter a whole number from 1 to 10,000,000, or leave it empty.';
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num < 1 || num > 10_000_000) {
    return 'Enter a whole number from 1 to 10,000,000, or leave it empty.';
  }
  return null;
}

export function validateSystemPromptText(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_SYSTEM_PROMPT_TEXT_CHARS) {
    return `This is ${(trimmed.length - MAX_SYSTEM_PROMPT_TEXT_CHARS).toLocaleString('en-US')} characters too long.`;
  }
  return null;
}

export function validateSystemPromptRules(
  rules: OpenAiSystemPromptDraftRule[],
): Map<string, string> {
  const errors = new Map<string, string>();
  for (const rule of rules) {
    if (rule.find.length === 0) {
      if (rule.replace.length > 0) {
        errors.set(rule.key, 'Say what to look for, or clear the replacement.');
      }
      continue;
    }
    if (rule.find.length > MAX_SYSTEM_PROMPT_FIND_CHARS) {
      errors.set(
        rule.key,
        `Find pattern must be at most ${MAX_SYSTEM_PROMPT_FIND_CHARS.toLocaleString('en-US')} characters.`,
      );
      continue;
    }
    if (rule.replace.length > MAX_SYSTEM_PROMPT_REPLACE_CHARS) {
      errors.set(
        rule.key,
        `Replacement must be at most ${MAX_SYSTEM_PROMPT_REPLACE_CHARS.toLocaleString('en-US')} characters.`,
      );
      continue;
    }
    if (rule.regex) {
      try {
        new RegExp(rule.find, 'gm');
      } catch (err) {
        errors.set(
          rule.key,
          `This pattern is not valid: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return errors;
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
  const systemPromptTextError = useMemo(
    () => validateSystemPromptText(draft.systemPromptText),
    [draft.systemPromptText],
  );
  const systemPromptRuleErrors = useMemo(
    () => validateSystemPromptRules(draft.systemPromptRules),
    [draft.systemPromptRules],
  );
  const hasSystemPromptIssue = Boolean(systemPromptTextError || systemPromptRuleErrors.size > 0);

  const activeWsOpt =
    OPENAI_WEB_SEARCH_OPTIONS.find((o) => o.id === draft.webSearchProvider) ??
    OPENAI_WEB_SEARCH_OPTIONS[0];
  const activeSpModeOpt =
    SYSTEM_PROMPT_MODE_OPTIONS.find((o) => o.id === draft.systemPromptMode) ??
    SYSTEM_PROMPT_MODE_OPTIONS[0];

  const handleAddSystemPromptRule = (preset?: (typeof SYSTEM_PROMPT_RULE_PRESETS)[number]) => {
    onChangeDraft((prev) => {
      if (prev.systemPromptRules.length >= MAX_SYSTEM_PROMPT_RULES) return prev;
      if (
        preset &&
        prev.systemPromptRules.some(
          (r) => r.find === preset.find && r.replace === preset.replace && r.regex === preset.regex,
        )
      ) {
        return prev;
      }
      return {
        ...prev,
        systemPromptRules: [
          ...prev.systemPromptRules,
          {
            key: createSystemPromptRuleKey(),
            find: preset?.find ?? '',
            replace: preset?.replace ?? '',
            regex: preset?.regex ?? false,
            enabled: true,
          },
        ],
      };
    });
  };

  const handleUpdateSystemPromptRule = (
    key: string,
    patch: Partial<Omit<OpenAiSystemPromptDraftRule, 'key'>>,
  ) => {
    onChangeDraft((prev) => ({
      ...prev,
      systemPromptRules: prev.systemPromptRules.map((rule) =>
        rule.key === key ? { ...rule, ...patch } : rule,
      ),
    }));
  };

  const handleRemoveSystemPromptRule = (key: string) => {
    onChangeDraft((prev) => ({
      ...prev,
      systemPromptRules: prev.systemPromptRules.filter((rule) => rule.key !== key),
    }));
  };

  const baseUrlMissingError =
    (isSoleProvider || draft.enabled) && !draft.baseUrl.trim()
      ? 'Enter the address of the provider.'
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
  const hasConnectionIssue = Boolean(
    !baseUrlValidation.valid || ((isSoleProvider || draft.enabled) && !draft.baseUrl.trim()),
  );
  const hasModelsIssue = Boolean(draft.baseUrl.trim() && draft.catalog.length > 0 && visibleCount === 0);
  const hasAdvancedIssue = Boolean(wsUrlError || maxTokensError || hasSystemPromptIssue);

  const normalizedDraftUrl = baseUrlValidation.valid ? baseUrlValidation.normalized : '';
  const activePreset = useMemo(
    () =>
      OPENAI_PRESETS.find((p) => {
        const normPreset = validateOpenAiBaseUrl(p.baseUrl).normalized;
        return normalizedDraftUrl !== '' && normPreset === normalizedDraftUrl;
      }) ?? null,
    [normalizedDraftUrl],
  );

  const test = connectionTest?.testedUrl === draft.baseUrl.trim() ? connectionTest : null;

  // A saved key stays with the server it was entered for.
  const movedAway = Boolean(
    savedConfig?.baseUrl && draft.baseUrl.trim() && baseUrlValidation.valid && !isSameServer(savedConfig.baseUrl, draft.baseUrl),
  );
  const keySaved = Boolean(savedConfig?.hasApiKey) && !movedAway;
  const searchKeySaved =
    Boolean(savedConfig?.webSearch?.hasApiKey) && savedConfig?.webSearch?.provider === draft.webSearchProvider;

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
    if (wsUrlError || maxTokensError || hasSystemPromptIssue) {
      onChangeSubTab('advanced');
      return;
    }

    await onSave();
    setSubmitAttempted(false);
  };

  const parts: Array<[CustomProviderSubTab, string, string | null]> = [
    ['connection', 'Connection', hasConnectionIssue ? 'Needs attention' : null],
    ['models', 'Models', hasModelsIssue ? 'No model is shown' : null],
    ['advanced', 'Search and prompt', hasAdvancedIssue ? 'Needs attention' : null],
  ];
  const ready = Boolean(draft.baseUrl.trim());

  return (
    <form className="settings-section" noValidate onSubmit={(e) => void handleSubmit(e)}>
      <SettingsPageHeader
        title="Custom provider"
        desc="Models from OpenRouter, OpenAI, Ollama or any other server that speaks the OpenAI API."
      />

      {isSoleProvider ? (
        <p className="settings-note">
          This is the only thing Graviton uses.{' '}
          <button type="button" className="settings-inline-link" onClick={onOpenAccountTab}>
            Change that under Account
          </button>
        </p>
      ) : (
        <SettingsGroup>
          <SettingsToggle
            label="Show its models"
            help="They appear in the model picker next to the ones from your account."
            checked={draft.enabled}
            disabled={busy}
            onChange={(on) => void onToggleEnabled(on)}
          />
        </SettingsGroup>
      )}

      <div className="panel-switch" role="group" aria-label="Part">
        {parts.map(([id, label, issue]) => (
          <button key={id} type="button" aria-pressed={subTab === id} onClick={() => onChangeSubTab(id)}>
            {label}
            {id === 'models' && visibleCount > 0 && ` ${visibleCount}`}
            {issue && ready && <span className="settings-dot" role="img" aria-label={issue} title={issue} />}
          </button>
        ))}
      </div>

      {subTab === 'connection' && (
        <SettingsGroup>
          <SettingsRow stacked label="Service">
            <div className="settings-chips" role="group" aria-label="Service">
              {OPENAI_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  aria-pressed={activePreset?.label === preset.label}
                  disabled={busy}
                  onClick={() => handleApplyPreset(preset)}
                >
                  <ModelIcon model={preset.sampleModel} size={15} />
                  {preset.label}
                </button>
              ))}
            </div>
          </SettingsRow>
          <SettingsRow
            stacked
            label="Server address"
            help={baseUrlValidation.notice ?? 'Usually ends in /v1.'}
            error={showBaseUrlError ? baseUrlError : null}
          >
            <input
              type="text"
              inputMode="url"
              className={`field-input${showBaseUrlError ? ' is-invalid' : ''}`}
              placeholder="https://openrouter.ai/api/v1"
              aria-label="Server address"
              aria-invalid={showBaseUrlError}
              value={draft.baseUrl}
              onChange={(e) => patchDraft({ baseUrl: e.target.value })}
              onBlur={() => setUrlTouched(true)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </SettingsRow>
          <SettingsRow
            stacked
            label="API key"
            help={
              movedAway && savedConfig?.hasApiKey
                ? 'The saved key belongs to another server and is not sent to this one. Enter a key for this server, if it needs one.'
                : keySaved
                  ? 'A key is saved on the server. It is never shown again.'
                  : 'Saved on the server and never shown again. Servers on your own machine usually need none.'
            }
          >
            <div className="settings-inline">
              <SecretInput
                value={draft.apiKey}
                onChange={(apiKey) => patchDraft({ apiKey })}
                placeholder={keySaved ? 'Enter a new key to replace it' : 'Paste your key'}
                ariaLabel="API key"
              />
              {keySaved && (
                <InlineConfirmButton
                  confirmLabel="Remove key"
                  className="btn btn-ghost"
                  disabled={busy}
                  ariaLabel="Remove the saved key"
                  onConfirm={() => onClearApiKey()}
                >
                  Remove
                </InlineConfirmButton>
              )}
            </div>
          </SettingsRow>
          <SettingsRow label="Name" help="How the model picker calls it.">
            <input
              type="text"
              className="field-input"
              placeholder="OpenRouter"
              aria-label="Name"
              maxLength={64}
              value={draft.name}
              onChange={(e) => patchDraft({ name: e.target.value })}
              autoComplete="off"
            />
          </SettingsRow>
          <SettingsRow
            label="Test the connection"
            help={test?.kind === 'ok' ? <span className="is-ok">{test.text}</span> : 'Asks the server for its models. Nothing is saved yet.'}
            error={test?.kind === 'err' ? test.text : null}
          >
            {test?.kind === 'ok' && (
              <button type="button" className="btn btn-ghost" onClick={() => onChangeSubTab('models')}>
                Choose models
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy || fetching || !draft.baseUrl.trim() || !baseUrlValidation.valid}
              onClick={() => void onFetchModels({ fromConnectionTest: true })}
            >
              {fetching ? 'Testing…' : 'Test'}
            </button>
          </SettingsRow>
        </SettingsGroup>
      )}

      {subTab === 'models' && (
        <SettingsGroup>
          <OpenAiModelManager
            baseUrl={draft.baseUrl}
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
          <SettingsToggle
            label="Refresh the list at startup"
            help="What you show, hide or change here is kept."
            checked={draft.autoFetch}
            onChange={(autoFetch) => patchDraft({ autoFetch })}
          />
        </SettingsGroup>
      )}

      {subTab === 'advanced' && (
        <>
          <SettingsGroup title="Web search">
            <SettingsRow label="Search with" help={activeWsOpt.help}>
              <select
                className="field-select"
                aria-label="Search with"
                value={draft.webSearchProvider}
                onChange={(e) => patchDraft({ webSearchProvider: e.target.value as OpenAiWebSearchProvider, webSearchApiKey: '' })}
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
                label="Address of SearXNG"
                help="It has to allow results as JSON."
                error={showWsUrlError ? wsUrlError : null}
              >
                <input
                  type="text"
                  inputMode="url"
                  className={`field-input${showWsUrlError ? ' is-invalid' : ''}`}
                  placeholder="https://search.example.com"
                  aria-label="Address of SearXNG"
                  aria-invalid={showWsUrlError}
                  value={draft.webSearchBaseUrl}
                  onChange={(e) => patchDraft({ webSearchBaseUrl: e.target.value })}
                  onBlur={() => setWsUrlTouched(true)}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </SettingsRow>
            )}
            {(activeWsOpt.needsKey || activeWsOpt.optionalKey) && (
              <SettingsRow
                stacked
                label={activeWsOpt.optionalKey ? 'Search key (optional)' : `Key for ${activeWsOpt.label}`}
                help={
                  searchKeySaved
                    ? 'A key is saved on the server. It is never shown again.'
                    : activeWsOpt.needsKey
                      ? 'Saved on the server and never shown again. Until there is one, built-in search is used.'
                      : 'Saved on the server and never shown again.'
                }
              >
                <div className="settings-inline">
                  <SecretInput
                    value={draft.webSearchApiKey}
                    onChange={(webSearchApiKey) => patchDraft({ webSearchApiKey })}
                    placeholder={searchKeySaved ? 'Enter a new key to replace it' : 'Paste your key'}
                    ariaLabel="Search key"
                  />
                  {searchKeySaved && (
                    <InlineConfirmButton
                      confirmLabel="Remove key"
                      className="btn btn-ghost"
                      disabled={busy}
                      ariaLabel="Remove the saved search key"
                      onConfirm={() => onClearWebSearchApiKey()}
                    >
                      Remove
                    </InlineConfirmButton>
                  )}
                </div>
              </SettingsRow>
            )}
          </SettingsGroup>

          <SettingsGroup title="Instructions for the model">
            <SettingsRow stacked label="System prompt" help={activeSpModeOpt.help} error={systemPromptTextError}>
              <SettingsChoice
                label="System prompt"
                value={draft.systemPromptMode}
                options={SYSTEM_PROMPT_MODE_OPTIONS.map((o) => [o.id, o.label] as const)}
                onChange={(systemPromptMode) => patchDraft({ systemPromptMode })}
              />
              {draft.systemPromptMode !== 'off' ? (
                <textarea
                  className={`field-input${systemPromptTextError ? ' is-invalid' : ''}`}
                  rows={5}
                  aria-label="Your text"
                  aria-invalid={Boolean(systemPromptTextError)}
                  placeholder={activeSpModeOpt.placeholder}
                  value={draft.systemPromptText}
                  onChange={(e) => patchDraft({ systemPromptText: e.target.value })}
                  disabled={busy}
                />
              ) : (
                draft.systemPromptText.trim() && (
                  <p className="settings-note">
                    Your earlier text is kept but not used.{' '}
                    <button type="button" className="settings-inline-link" onClick={() => patchDraft({ systemPromptText: '' })}>
                      Delete it
                    </button>
                  </p>
                )
              )}
            </SettingsRow>
            {draft.systemPromptMode !== 'replace' && (
              <SettingsRow stacked label="Find and replace" help="Changes parts of Antigravity’s instructions, from top to bottom.">
                {draft.systemPromptRules.length > 0 && (
                  <ul className="settings-swaps">
                    {draft.systemPromptRules.map((rule, idx) => {
                      const ruleErr = systemPromptRuleErrors.get(rule.key);
                      const n = idx + 1;
                      return (
                        <li key={rule.key} className={rule.enabled ? undefined : 'is-off'}>
                          <input
                            type="checkbox"
                            aria-label={`Use rule ${n}`}
                            title={rule.enabled ? 'In use' : 'Not in use'}
                            checked={rule.enabled}
                            onChange={(e) => handleUpdateSystemPromptRule(rule.key, { enabled: e.target.checked })}
                          />
                          <input
                            type="text"
                            className={`field-input${ruleErr ? ' is-invalid' : ''}`}
                            placeholder={rule.regex ? 'Pattern to find' : 'Text to find'}
                            aria-label={`Rule ${n}: find`}
                            aria-invalid={Boolean(ruleErr)}
                            value={rule.find}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(e) => handleUpdateSystemPromptRule(rule.key, { find: e.target.value })}
                          />
                          <input
                            type="text"
                            className="field-input"
                            placeholder="Replace with nothing"
                            aria-label={`Rule ${n}: replace with`}
                            value={rule.replace}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(e) => handleUpdateSystemPromptRule(rule.key, { replace: e.target.value })}
                          />
                          <button
                            type="button"
                            className="icon-btn settings-regex"
                            aria-pressed={rule.regex}
                            aria-label={`Rule ${n}: regular expression`}
                            title="Regular expression"
                            onClick={() => handleUpdateSystemPromptRule(rule.key, { regex: !rule.regex })}
                          >
                            .*
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Remove rule ${n}`}
                            title="Remove"
                            onClick={() => handleRemoveSystemPromptRule(rule.key)}
                          >
                            <X size={15} />
                          </button>
                          {ruleErr && (
                            <p className="settings-row-error" role="alert">
                              {ruleErr}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {draft.systemPromptRules.length < MAX_SYSTEM_PROMPT_RULES && (
                  <div className="settings-chips">
                    <button type="button" disabled={busy} onClick={() => handleAddSystemPromptRule()}>
                      <Plus size={14} />
                      New rule
                    </button>
                    {SYSTEM_PROMPT_RULE_PRESETS.filter((p) => !draft.systemPromptRules.some((r) => r.find === p.find && r.replace === p.replace)).map(
                      (preset) => (
                        <button key={preset.label} type="button" disabled={busy} onClick={() => handleAddSystemPromptRule(preset)}>
                          {preset.label}
                        </button>
                      ),
                    )}
                  </div>
                )}
              </SettingsRow>
            )}
          </SettingsGroup>

          <SettingsGroup title="Requests">
            <SettingsRow label="Model for small jobs" help="Names sessions, for example. Empty uses the default model.">
              <input
                type="text"
                list="oai-fast-model-options"
                className="field-input"
                placeholder="Default model"
                aria-label="Model for small jobs"
                value={draft.fastModel}
                onChange={(e) => patchDraft({ fastModel: e.target.value })}
                autoComplete="off"
                spellCheck={false}
              />
              <datalist id="oai-fast-model-options">
                {draft.catalog.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label && m.label !== m.id ? m.label : m.id}
                  </option>
                ))}
              </datalist>
            </SettingsRow>
            <SettingsRow label="Longest reply" help="In tokens, for models without a limit of their own." error={maxTokensError}>
              <input
                type="text"
                inputMode="numeric"
                className={`field-input settings-number${maxTokensError ? ' is-invalid' : ''}`}
                placeholder="No limit"
                aria-label="Longest reply"
                aria-invalid={Boolean(maxTokensError)}
                value={draft.maxTokens}
                onChange={(e) => patchDraft({ maxTokens: e.target.value.replace(/[,\s]/g, '') })}
                autoComplete="off"
              />
            </SettingsRow>
            <SettingsToggle
              label="Send reasoning effort"
              help="For models that can think longer. If a model refuses it, the request is sent again without."
              checked={draft.sendEffort}
              onChange={(sendEffort) => patchDraft({ sendEffort })}
            />
          </SettingsGroup>
        </>
      )}

      <SettingsActionBar
        dirty={dirty}
        busy={busy}
        problem={submitAttempted && (hasConnectionIssue || hasAdvancedIssue) ? 'Check the marked field' : null}
        onDiscard={() => {
          setUrlTouched(false);
          setWsUrlTouched(false);
          setSubmitAttempted(false);
          onDiscard();
        }}
      />
    </form>
  );
}

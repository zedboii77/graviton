import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  GitBranch,
  Info,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  ReasoningEffort,
  RuntimeStatus,
  SubagentBridgeConfig,
  SubagentBridgeStatus,
  SubagentModelProvider,
  SubagentPreset,
  SubagentWorkspaceMode,
} from '@graviton/shared';
import { api } from '../lib/api';
import { ModelIcon } from './ModelIcon';
import { SettingsActionBar } from './settings/SettingsPrimitives';

const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_IDS = new Set(['default', 'all']);
const ALL_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

type AvailableSubagentModel = SubagentBridgeStatus['availableModels'][number];

function encodeModelChoice(provider: SubagentModelProvider | undefined, modelId: string): string {
  if (!modelId) return '';
  return `${provider ?? 'openai-compatible'}::${modelId}`;
}

function decodeModelChoice(raw: string): { provider?: SubagentModelProvider; model: string } {
  if (!raw) return { model: '' };
  const idx = raw.indexOf('::');
  if (idx < 0) return { model: raw };
  const prov = raw.slice(0, idx);
  const model = raw.slice(idx + 2);
  if (prov === 'google' || prov === 'openai-compatible') {
    return { provider: prov, model };
  }
  return { model };
}

/** Small family mark shown next to model selects so the provider is recognizable at a glance. */
function ModelChoiceMark({
  modelId,
  provider,
  providerName,
}: {
  modelId: string;
  provider?: SubagentModelProvider;
  providerName?: string;
}) {
  if (!modelId) return null;
  return (
    <ModelIcon
      model={modelId}
      provider={provider === 'google' ? 'google' : providerName}
      family={provider === 'google' ? 'Gemini 4' : undefined}
      size={13}
      title={modelId}
    />
  );
}

const DEFAULT_CONFIG: SubagentBridgeConfig = {
  enabled: false,
  defaultModel: '',
  defaultWorkspace: 'worktree',
  presets: [],
  maxConcurrent: 4,
  defaultTimeoutMs: 300_000,
  autoCleanup: true,
};

export interface SubagentDraftState {
  draft: SubagentBridgeConfig;
  /** Server config this draft was built from; lets a remounted tab tell real edits from stale data. */
  base: SubagentBridgeConfig;
}

export interface SubagentSettingsPanelProps {
  runtime: RuntimeStatus | null;
  onRuntimeChange?: (runtime: RuntimeStatus) => void;
  onOpenProviders: () => void;
  onOpenAccount?: () => void;
  onFeedback: (feedback: { kind: 'ok' | 'err'; text: string } | null) => void;
  persistedDraft?: SubagentDraftState | null;
  onPersistDraft?: (next: SubagentDraftState | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

let presetKeyCounter = 1;
function makePresetKey(): string {
  return `subagent-preset-${presetKeyCounter++}`;
}

export function SubagentSettingsPanel({
  runtime,
  onRuntimeChange,
  onOpenProviders,
  onOpenAccount,
  onFeedback,
  persistedDraft,
  onPersistDraft,
  onDirtyChange,
}: SubagentSettingsPanelProps) {
  const [status, setStatus] = useState<SubagentBridgeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [localDraft, setLocalDraft] = useState<SubagentBridgeConfig>(
    () => persistedDraft?.draft ?? runtime?.subagentBridge ?? DEFAULT_CONFIG,
  );
  const draft = persistedDraft?.draft ?? localDraft;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // Baseline the current draft was derived from (survives tab switches via persistedDraft).
  const baseRef = useRef<SubagentBridgeConfig>(
    persistedDraft?.base ?? runtime?.subagentBridge ?? DEFAULT_CONFIG,
  );
  const setDraft = useCallback(
    (updater: (prev: SubagentBridgeConfig) => SubagentBridgeConfig) => {
      if (onPersistDraft) {
        onPersistDraft({ draft: updater(draftRef.current), base: baseRef.current });
      } else {
        setLocalDraft(updater);
      }
    },
    [onPersistDraft],
  );
  /** Replace the draft with server data and make that data the new baseline. */
  const setDraftValue = useCallback(
    (next: SubagentBridgeConfig) => {
      baseRef.current = next;
      if (onPersistDraft) onPersistDraft({ draft: next, base: next });
      else setLocalDraft(next);
    },
    [onPersistDraft],
  );
  const [savedSnapshot, setSavedSnapshot] = useState<SubagentBridgeConfig>(
    runtime?.subagentBridge ?? DEFAULT_CONFIG,
  );
  const presetKeysRef = useRef<string[]>([]);
  const syncPresetKeys = (len: number) => {
    while (presetKeysRef.current.length < len) {
      presetKeysRef.current.push(makePresetKey());
    }
    if (presetKeysRef.current.length > len) {
      presetKeysRef.current = presetKeysRef.current.slice(0, len);
    }
    return presetKeysRef.current;
  };
  const presetKeys = syncPresetKeys(draft.presets.length);
  const timeoutMinutes = Math.max(1, Math.round((draft.defaultTimeoutMs || 300_000) / 60_000));
  const [maxConcurrentDraft, setMaxConcurrentDraft] = useState(() => String(draft.maxConcurrent));
  const [timeoutMinutesDraft, setTimeoutMinutesDraft] = useState(() => String(timeoutMinutes));
  const maxConcurrentFocusedRef = useRef(false);
  const timeoutMinutesFocusedRef = useRef(false);

  useEffect(() => {
    if (!maxConcurrentFocusedRef.current) {
      setMaxConcurrentDraft(String(draft.maxConcurrent));
    }
  }, [draft.maxConcurrent]);

  useEffect(() => {
    if (!timeoutMinutesFocusedRef.current) {
      setTimeoutMinutesDraft(String(timeoutMinutes));
    }
  }, [timeoutMinutes]);

  const dirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(savedSnapshot),
    [draft, savedSnapshot],
  );
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getSubagentConfig();
      setStatus(res);
      setSavedSnapshot(res.config);
      // Adopt fresh server data unless the user has edited the draft since its baseline.
      const edited = JSON.stringify(draftRef.current) !== JSON.stringify(baseRef.current);
      if (!edited) {
        setDraftValue(res.config);
      }
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to load Subagent settings.',
      });
    } finally {
      setLoading(false);
    }
  }, [onFeedback, setDraftValue]);

  useEffect(() => {
    void loadConfig();
  }, [
    loadConfig,
    runtime?.authMethod,
    runtime?.authRequired,
    runtime?.availableModels?.length,
    runtime?.openaiProvider?.baseUrl,
    runtime?.openaiProvider?.enabled,
    runtime?.openaiProvider?.models?.length,
  ]);

  const availableModels = useMemo(() => status?.availableModels ?? [], [status]);
  const googleModels = useMemo(
    () => availableModels.filter((m) => m.provider === 'google'),
    [availableModels],
  );
  const customModels = useMemo(
    () => availableModels.filter((m) => m.provider !== 'google'),
    [availableModels],
  );

  const modelByKey = useMemo(() => {
    const map = new Map<string, AvailableSubagentModel>();
    for (const m of availableModels) {
      map.set(encodeModelChoice(m.provider ?? 'openai-compatible', m.id), m);
    }
    return map;
  }, [availableModels]);

  const resolveModelMeta = useCallback(
    (modelId: string, provider?: SubagentModelProvider): AvailableSubagentModel | undefined => {
      if (!modelId) return undefined;
      if (provider) {
        return modelByKey.get(encodeModelChoice(provider, modelId));
      }
      return (
        modelByKey.get(encodeModelChoice('openai-compatible', modelId)) ??
        modelByKey.get(encodeModelChoice('google', modelId))
      );
    },
    [modelByKey],
  );

  const resolveSelectedKey = useCallback(
    (modelId: string, provider?: SubagentModelProvider): string => {
      if (!modelId) return '';
      const meta = resolveModelMeta(modelId, provider);
      if (meta) return encodeModelChoice(meta.provider ?? 'openai-compatible', meta.id);
      return encodeModelChoice(provider ?? 'openai-compatible', modelId);
    },
    [resolveModelMeta],
  );

  const effortsForModel = (modelId: string, provider?: SubagentModelProvider): ReasoningEffort[] => {
    const found = resolveModelMeta(modelId, provider);
    return found && found.efforts.length > 0 ? found.efforts : ALL_EFFORTS;
  };

  const validationError = useMemo(() => {
    if (draft.enabled && !draft.defaultModel.trim()) {
      return 'Select a default worker model before enabling /cswarm.';
    }
    const seen = new Set<string>();
    for (let i = 0; i < draft.presets.length; i += 1) {
      const p = draft.presets[i]!;
      const id = p.id.trim().toLowerCase();
      if (!PRESET_ID_RE.test(id)) {
        return `Preset #${i + 1}: ID "${p.id}" must be a lowercase slug (a-z, 0-9, -, _).`;
      }
      if (RESERVED_IDS.has(id)) {
        return `Preset #${i + 1}: ID "${id}" is reserved.`;
      }
      if (seen.has(id)) {
        return `Duplicate preset ID "${id}".`;
      }
      seen.add(id);
      if (!p.label.trim()) {
        return `Preset "${id}": label is required.`;
      }
      if (!p.model.trim()) {
        return `Preset "${id}": choose a worker model.`;
      }
    }
    if (draft.maxConcurrent < 1 || draft.maxConcurrent > 8) {
      return 'Max concurrent workers must be between 1 and 8.';
    }
    return null;
  }, [draft]);

  const preferredFirstModel = useMemo(
    () => customModels[0] ?? googleModels[0] ?? availableModels[0],
    [customModels, googleModels, availableModels],
  );

  const handleAddPreset = () => {
    const fallbackModel = draft.defaultModel || preferredFirstModel?.id || '';
    const fallbackMeta = resolveModelMeta(fallbackModel, draft.defaultProvider);
    const existingIds = new Set(draft.presets.map((p) => p.id.trim().toLowerCase()));
    let candidate = 'worker';
    let n = 1;
    while (existingIds.has(candidate)) {
      candidate = `worker-${n++}`;
    }
    const entry: SubagentPreset = {
      id: candidate,
      label: candidate.replace(/^\w/, (c) => c.toUpperCase()),
      model: fallbackModel,
      ...(fallbackMeta?.provider ? { provider: fallbackMeta.provider } : {}),
      effort: fallbackMeta?.defaultEffort ?? 'medium',
      systemPrompt: '',
    };
    presetKeysRef.current = [...presetKeysRef.current, makePresetKey()];
    setDraft((prev) => ({ ...prev, presets: [...prev.presets, entry] }));
  };

  const handleLoadStarterPresets = () => {
    const ordered = [...customModels, ...googleModels];
    const first = resolveModelMeta(draft.defaultModel, draft.defaultProvider) ?? ordered[0];
    const second = ordered[1] ?? first;
    const third = ordered[2] ?? second;
    if (!first) return;
    const starters: SubagentPreset[] = [
      {
        id: 'coder',
        label: 'Coder',
        model: first.id,
        ...(first.provider ? { provider: first.provider } : {}),
        effort: first.efforts.includes('high') ? 'high' : first.defaultEffort ?? 'medium',
        systemPrompt:
          'Implement assigned changes cleanly, run relevant tests, and report changed files and verification output.',
      },
      {
        id: 'researcher',
        label: 'Researcher',
        model: second.id,
        ...(second.provider ? { provider: second.provider } : {}),
        effort: second.defaultEffort ?? 'medium',
        workspace: 'inherit',
        systemPrompt:
          'Explore the codebase read-only and return concise, file-linked findings without modifying files.',
      },
      {
        id: 'reviewer',
        label: 'Reviewer',
        model: third.id,
        ...(third.provider ? { provider: third.provider } : {}),
        effort: third.efforts.includes('high') ? 'high' : third.defaultEffort ?? 'medium',
        workspace: 'inherit',
        systemPrompt:
          'Audit diffs for correctness, edge cases, regressions, and security issues.',
      },
    ];
    presetKeysRef.current = starters.map(() => makePresetKey());
    setDraft((prev) => ({
      ...prev,
      defaultModel: prev.defaultModel || first.id,
      defaultProvider: prev.defaultModel ? prev.defaultProvider : first.provider,
      presets: starters,
    }));
  };

  const updatePreset = (index: number, patch: Partial<SubagentPreset>) => {
    setDraft((prev) => ({
      ...prev,
      presets: prev.presets.map((p, idx) => (idx === index ? { ...p, ...patch } : p)),
    }));
  };

  const removePreset = (index: number) => {
    presetKeysRef.current = presetKeysRef.current.filter((_, idx) => idx !== index);
    setDraft((prev) => ({
      ...prev,
      presets: prev.presets.filter((_, idx) => idx !== index),
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (validationError) {
      onFeedback({ kind: 'err', text: validationError });
      return;
    }
    setSaving(true);
    onFeedback(null);
    try {
      const defaultMeta = resolveModelMeta(draft.defaultModel.trim(), draft.defaultProvider);
      const cleaned: SubagentBridgeConfig = {
        ...draft,
        defaultModel: draft.defaultModel.trim(),
        ...(defaultMeta?.provider
          ? { defaultProvider: defaultMeta.provider }
          : draft.defaultProvider
            ? { defaultProvider: draft.defaultProvider }
            : {}),
        presets: draft.presets.map((p) => {
          const pMeta = resolveModelMeta(p.model.trim(), p.provider);
          const pProvider = pMeta?.provider ?? p.provider;
          return {
            id: p.id.trim().toLowerCase(),
            label: p.label.trim(),
            model: p.model.trim(),
            ...(pProvider ? { provider: pProvider } : {}),
            ...(p.effort ? { effort: p.effort } : {}),
            ...(p.workspace ? { workspace: p.workspace } : {}),
            ...(p.systemPrompt?.trim() ? { systemPrompt: p.systemPrompt.trim() } : {}),
          };
        }),
      };
      const res = await api.saveSubagentConfig(cleaned);
      setStatus(res);
      setDraftValue(res.config);
      setSavedSnapshot(res.config);
      if (res.runtime) onRuntimeChange?.(res.runtime);
      onFeedback({
        kind: 'ok',
        text: res.config.enabled
          ? 'Custom Subagent Bridge (/cswarm) saved and enabled.'
          : 'Subagent settings saved.',
      });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save Subagent settings.',
      });
    } finally {
      setSaving(false);
    }
  };

  const defaultMeta = resolveModelMeta(draft.defaultModel, draft.defaultProvider);
  const defaultIsGoogle =
    (defaultMeta?.provider ?? draft.defaultProvider) === 'google';
  const defaultModelEfforts = effortsForModel(draft.defaultModel, draft.defaultProvider);
  const customProviderLabel = status?.providerName || 'Custom Provider';
  const googleProviderLabel = status?.googleProviderLabel || 'Google';

  const renderModelOptions = (selectedModel: string, selectedProvider?: SubagentModelProvider) => {
    const selectedKey = resolveSelectedKey(selectedModel, selectedProvider);
    const missingFromCatalog = Boolean(selectedModel) && !modelByKey.has(selectedKey);
    return (
      <>
        <option value="">Select a model…</option>
        {missingFromCatalog && (
          <option value={selectedKey}>
            {selectedProvider === 'google' ? `Google · ${selectedModel}` : `${selectedModel} (custom)`}
          </option>
        )}
        {googleModels.length > 0 && (
          <optgroup label={`${googleProviderLabel} (Primary)`}>
            {googleModels.map((m) => (
              <option key={`g-${m.id}`} value={encodeModelChoice('google', m.id)}>
                Google · {m.label !== m.id ? `${m.label} (${m.id})` : m.id}
              </option>
            ))}
          </optgroup>
        )}
        {customModels.length > 0 && (
          <optgroup label={`Custom Provider (${customProviderLabel})`}>
            {customModels.map((m) => (
              <option key={`c-${m.id}`} value={encodeModelChoice('openai-compatible', m.id)}>
                {m.label !== m.id ? `${m.label} (${m.id})` : m.id}
              </option>
            ))}
          </optgroup>
        )}
      </>
    );
  };

  return (
    <form className="settings-section" onSubmit={(e) => void handleSubmit(e)}>
      <header className="settings-page-head">
        <div className="settings-page-head-text">
          <h3>Subagents (/cswarm)</h3>
          <p>
            Let your coordinator spawn parallel <code>agy</code> workers backed by your Primary{' '}
            <strong>Google</strong> models and/or <strong>Custom Provider</strong> models with
            isolated git worktrees.
          </p>
        </div>
        <div className="settings-page-head-action">
          <span className={`badge${draft.enabled && status?.providerReady ? ' badge-ok' : ''}`}>
            <Bot size={12} />
            <span>{draft.enabled ? 'Enabled' : 'Disabled'}</span>
          </span>
        </div>
      </header>

      {/* Provider readiness status banner */}
      <div className={`subagent-status-banner${status?.providerReady ? ' ready' : ' warn'}`}>
        <div className="subagent-status-banner-main">
          <div className="subagent-status-banner-title">
            {status?.providerReady ? (
              <>
                <Check size={14} className="text-ok" />
                <span>Subagent models ready</span>
                {status.googleReady && googleModels.length > 0 && (
                  <span className="subagent-provider-badge google">
                    {googleProviderLabel} · {googleModels.length}
                  </span>
                )}
                {status.customProviderReady && customModels.length > 0 && (
                  <span className="badge">
                    {customProviderLabel} · {customModels.length}
                  </span>
                )}
              </>
            ) : (
              <>
                <AlertTriangle size={14} className="text-warn" />
                <span>{loading ? 'Checking available providers…' : status?.providerIssue || 'No subagent model provider ready'}</span>
              </>
            )}
          </div>
          <p className="subagent-status-banner-desc">
            {status?.providerReady
              ? 'Workers run full agy sessions — Google models use your primary sign-in, while Custom Provider models route through Graviton’s localhost bridge (API keys stay in server memory).'
              : 'Sign in with your Google account or configure an OpenAI-compatible Custom Provider so /cswarm workers have models to run.'}
          </p>
        </div>
        <div className="subagent-banner-actions">
          {!status?.googleReady && onOpenAccount && (
            <button type="button" className="btn btn-ghost sm" onClick={onOpenAccount}>
              <span>Account</span>
              <ArrowRight size={13} />
            </button>
          )}
          <button type="button" className="btn btn-ghost sm" onClick={onOpenProviders}>
            <span>Custom Provider</span>
            <ArrowRight size={13} />
          </button>
        </div>
      </div>

      {/* Master toggle + Default worker */}
      <section className="settings-group">
        <header className="settings-group-head">
          <div>
            <h4>Bridge &amp; default worker</h4>
            <p>
              Model selection is strictly <strong>Presets + Default only</strong> — arbitrary model
              names from tool calls are rejected.
            </p>
          </div>
        </header>
        <div className="settings-group-body">
          <label className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Enable Custom Subagent Bridge (/cswarm)</div>
              <div className="settings-row-help">
                Attaches the <code>graviton-subagents</code> MCP server and coordinator guidance to
                parent sessions.
              </div>
            </div>
            <div className="settings-row-control">
              <input
                type="checkbox"
                className="gc-switch"
                checked={draft.enabled}
                onChange={(e) => {
                  const nextEnabled = e.target.checked;
                  setDraft((prev) => ({
                    ...prev,
                    enabled: nextEnabled,
                    defaultModel:
                      prev.defaultModel || (nextEnabled ? preferredFirstModel?.id || '' : ''),
                    defaultProvider:
                      prev.defaultModel
                        ? prev.defaultProvider
                        : nextEnabled
                          ? preferredFirstModel?.provider
                          : prev.defaultProvider,
                  }));
                }}
              />
            </div>
          </label>

          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">
                <span className="subagent-model-label">
                  <ModelChoiceMark
                    modelId={draft.defaultModel}
                    provider={defaultMeta?.provider ?? draft.defaultProvider}
                    providerName={status?.providerName}
                  />
                  <span>Default worker model</span>
                </span>
                {defaultIsGoogle && (
                  <span className="subagent-provider-badge google">Google</span>
                )}
              </div>
              <div className="settings-row-help">
                Used whenever the coordinator spawns a worker without specifying a preset.
              </div>
            </div>
            <div className="settings-row-control">
              <select
                className="field-select"
                aria-label="Default worker model"
                value={resolveSelectedKey(draft.defaultModel, draft.defaultProvider)}
                onChange={(e) => {
                  const { provider, model } = decodeModelChoice(e.target.value);
                  const meta = resolveModelMeta(model, provider);
                  setDraft((prev) => ({
                    ...prev,
                    defaultModel: model,
                    defaultProvider: meta?.provider ?? provider,
                    defaultEffort:
                      prev.defaultEffort && meta?.efforts.includes(prev.defaultEffort)
                        ? prev.defaultEffort
                        : meta?.defaultEffort ?? prev.defaultEffort,
                  }));
                }}
              >
                {renderModelOptions(draft.defaultModel, draft.defaultProvider)}
              </select>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Default reasoning effort</div>
              <div className="settings-row-help">
                Forwarded to the OpenAI-compatible bridge when supported by the model.
              </div>
            </div>
            <div className="settings-row-control">
              <select
                className="field-select"
                aria-label="Default reasoning effort"
                value={draft.defaultEffort ?? ''}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    defaultEffort: (e.target.value || undefined) as ReasoningEffort | undefined,
                  }))
                }
              >
                <option value="">Model default</option>
                {defaultModelEfforts.map((eff) => (
                  <option key={eff} value={eff}>
                    {eff}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Default workspace isolation</div>
              <div className="settings-row-help">
                Git worktrees isolate parallel file edits on dedicated branches (<code>graviton/sub-*</code>).
                Applies to the default worker and any preset set to <strong>Use default</strong>; presets with an
                explicit workspace override keep their own setting.
              </div>
            </div>
            <div className="settings-row-control">
              <select
                className="field-select"
                aria-label="Default workspace isolation"
                value={draft.defaultWorkspace}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    defaultWorkspace: e.target.value as SubagentWorkspaceMode,
                  }))
                }
              >
                <option value="worktree">Git worktree (isolated branch)</option>
                <option value="inherit">Shared workspace (inherit)</option>
              </select>
            </div>
          </div>
        </div>
      </section>

      {/* Role Presets */}
      <section className="settings-group">
        <header className="settings-group-head">
          <div>
            <h4>Role presets</h4>
            <p>
              Named specialist workers (e.g. <code>coder</code>, <code>researcher</code>,{' '}
              <code>reviewer</code>) that Gemini can reference in <code>subagent_spawn</code>.
            </p>
          </div>
          <div className="subagent-presets-head-actions">
            {draft.presets.length === 0 && availableModels.length > 0 && (
              <button
                type="button"
                className="btn btn-ghost sm"
                onClick={handleLoadStarterPresets}
              >
                <Sparkles size={13} />
                <span>Load starters</span>
              </button>
            )}
            <button type="button" className="btn btn-ghost sm" onClick={handleAddPreset}>
              <Plus size={13} />
              <span>Add preset</span>
            </button>
          </div>
        </header>
        <div className="settings-group-body">
          {draft.presets.length === 0 ? (
            <div className="subagent-presets-empty">
              No role presets yet. Add presets to map roles like <code>coder</code> or{' '}
              <code>researcher</code> to specific models and workspace modes.
            </div>
          ) : (
            <div className="subagent-preset-list">
              {draft.presets.map((preset, idx) => {
                const effs = effortsForModel(preset.model, preset.provider);
                const presetMeta = resolveModelMeta(preset.model, preset.provider);
                const presetIsGoogle = (presetMeta?.provider ?? preset.provider) === 'google';
                return (
                  <div key={presetKeys[idx]} className="subagent-preset-card">
                    <div className="subagent-preset-grid">
                      <label className="subagent-preset-field subagent-field-id">
                        <span>Preset ID</span>
                        <input
                          type="text"
                          className="field-input"
                          placeholder="coder"
                          value={preset.id}
                          onChange={(e) =>
                            updatePreset(idx, {
                              id: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
                            })
                          }
                          spellCheck={false}
                        />
                      </label>
                      <label className="subagent-preset-field subagent-field-label">
                        <span>Label</span>
                        <input
                          type="text"
                          className="field-input"
                          placeholder="Coder"
                          value={preset.label}
                          onChange={(e) => updatePreset(idx, { label: e.target.value })}
                        />
                      </label>
                      <label className="subagent-preset-field subagent-preset-field-wide">
                        <span className="subagent-field-label-row">
                          <ModelChoiceMark
                            modelId={preset.model}
                            provider={presetMeta?.provider ?? preset.provider}
                            providerName={status?.providerName}
                          />
                          <span>Worker model</span>
                          {presetIsGoogle && (
                            <span className="subagent-provider-badge google">Google</span>
                          )}
                        </span>
                        <select
                          className="field-select"
                          value={resolveSelectedKey(preset.model, preset.provider)}
                          onChange={(e) => {
                            const { provider, model } = decodeModelChoice(e.target.value);
                            const meta = resolveModelMeta(model, provider);
                            updatePreset(idx, {
                              model,
                              provider: meta?.provider ?? provider,
                              effort:
                                preset.effort && meta?.efforts.includes(preset.effort)
                                  ? preset.effort
                                  : meta?.defaultEffort ?? preset.effort,
                            });
                          }}
                        >
                          {renderModelOptions(preset.model, preset.provider)}
                        </select>
                      </label>
                      <div className="subagent-preset-remove">
                        <button
                          type="button"
                          className="icon-btn danger"
                          title={`Delete preset ${preset.id || idx + 1}`}
                          aria-label={`Delete preset ${preset.id || idx + 1}`}
                          onClick={() => removePreset(idx)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                      <label className="subagent-preset-field subagent-field-effort">
                        <span>Effort</span>
                        <select
                          className="field-select"
                          value={preset.effort ?? ''}
                          onChange={(e) =>
                            updatePreset(idx, {
                              effort: (e.target.value || undefined) as ReasoningEffort | undefined,
                            })
                          }
                        >
                          <option value="">Default</option>
                          {effs.map((eff) => (
                            <option key={eff} value={eff}>
                              {eff}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="subagent-preset-field subagent-field-workspace">
                        <span>Workspace</span>
                        <select
                          className="field-select"
                          value={preset.workspace ?? ''}
                          onChange={(e) =>
                            updatePreset(idx, {
                              workspace: (e.target.value || undefined) as
                                | SubagentWorkspaceMode
                                | undefined,
                            })
                          }
                        >
                          <option value="">
                            Use default ({draft.defaultWorkspace === 'worktree' ? 'Git worktree' : 'Shared'})
                          </option>
                          <option value="worktree">Git worktree</option>
                          <option value="inherit">Shared (inherit)</option>
                        </select>
                      </label>
                    </div>
                    <label className="subagent-preset-prompt">
                      <span>Standing instructions (optional)</span>
                      <textarea
                        className="field-input"
                        rows={2}
                        placeholder="Optional role instructions appended to this worker's system prompt…"
                        value={preset.systemPrompt ?? ''}
                        onChange={(e) => updatePreset(idx, { systemPrompt: e.target.value })}
                      />
                    </label>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Limits & Cleanup */}
      <section className="settings-group">
        <header className="settings-group-head">
          <div>
            <h4>Limits &amp; cleanup</h4>
            <p>Control parallel worker concurrency, wait timeouts, and git worktree cleanup.</p>
          </div>
        </header>
        <div className="settings-group-body">
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Max concurrent workers</div>
              <div className="settings-row-help">
                Maximum simultaneously running custom workers per parent session (1–8).
              </div>
            </div>
            <div className="settings-row-control">
              <input
                type="number"
                className="field-input subagent-num-input"
                min={1}
                max={8}
                aria-label="Max concurrent workers"
                value={maxConcurrentDraft}
                onFocus={() => {
                  maxConcurrentFocusedRef.current = true;
                }}
                onBlur={() => {
                  maxConcurrentFocusedRef.current = false;
                  const n = Number.parseInt(maxConcurrentDraft.trim(), 10);
                  if (Number.isFinite(n)) {
                    const clamped = Math.max(1, Math.min(8, n));
                    setMaxConcurrentDraft(String(clamped));
                    setDraft((prev) => ({ ...prev, maxConcurrent: clamped }));
                  } else {
                    setMaxConcurrentDraft(String(draft.maxConcurrent));
                  }
                }}
                onChange={(e) => {
                  const raw = e.target.value;
                  setMaxConcurrentDraft(raw);
                  const n = Number.parseInt(raw.trim(), 10);
                  if (Number.isFinite(n)) {
                    setDraft((prev) => ({
                      ...prev,
                      maxConcurrent: Math.max(1, Math.min(8, n)),
                    }));
                  }
                }}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Default wait timeout (minutes)</div>
              <div className="settings-row-help">
                Default timeout for <code>subagent_wait</code> calls (1–30 minutes).
              </div>
            </div>
            <div className="settings-row-control">
              <input
                type="number"
                className="field-input subagent-num-input"
                min={1}
                max={30}
                aria-label="Default wait timeout in minutes"
                value={timeoutMinutesDraft}
                onFocus={() => {
                  timeoutMinutesFocusedRef.current = true;
                }}
                onBlur={() => {
                  timeoutMinutesFocusedRef.current = false;
                  const mins = Number.parseInt(timeoutMinutesDraft.trim(), 10);
                  if (Number.isFinite(mins)) {
                    const clamped = Math.max(1, Math.min(30, mins));
                    setTimeoutMinutesDraft(String(clamped));
                    setDraft((prev) => ({ ...prev, defaultTimeoutMs: clamped * 60_000 }));
                  } else {
                    setTimeoutMinutesDraft(String(timeoutMinutes));
                  }
                }}
                onChange={(e) => {
                  const raw = e.target.value;
                  setTimeoutMinutesDraft(raw);
                  const mins = Number.parseInt(raw.trim(), 10);
                  if (Number.isFinite(mins)) {
                    const clamped = Math.max(1, Math.min(30, mins));
                    setDraft((prev) => ({ ...prev, defaultTimeoutMs: clamped * 60_000 }));
                  }
                }}
              />
            </div>
          </div>

          <label className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Auto-cleanup worktrees on session close</div>
              <div className="settings-row-help">
                Automatically terminates workers and removes managed worktree checkouts when a
                parent session is deleted or the server shuts down.
              </div>
            </div>
            <div className="settings-row-control">
              <input
                type="checkbox"
                className="gc-switch"
                checked={draft.autoCleanup}
                onChange={(e) => setDraft((prev) => ({ ...prev, autoCleanup: e.target.checked }))}
              />
            </div>
          </label>
        </div>
      </section>

      {/* Permission inheritance info note */}
      <div className="subagent-info-note">
        <Info size={14} />
        <div>
          <strong>Permissions &amp; isolation:</strong> Every worker inherits the parent session’s
          execution mode (<code>plan</code>, <code>default</code>, <code>auto</code>,{' '}
          <code>turbo</code>). When a worker requests tool approval, the card is forwarded to your
          parent chat badged with <code>[worker · model]</code> and its{' '}
          <GitBranch size={11} style={{ display: 'inline', verticalAlign: '-1px' }} /> worktree
          location.
        </div>
      </div>

      {validationError && <div className="cli-json-error">{validationError}</div>}

      <SettingsActionBar
        dirty={dirty}
        busy={saving}
        cleanLabel="All changes saved"
        saveLabel="Save subagents"
        saveDisabled={saving || !dirty || Boolean(validationError)}
        onDiscard={() => {
          presetKeysRef.current = savedSnapshot.presets.map(() => makePresetKey());
          setDraftValue(savedSnapshot);
        }}
      />
    </form>
  );
}

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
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
import { Field } from './PanelField';
import { SettingsActionBar, SettingsGroup, SettingsPageHeader, SettingsRow, SettingsToggle } from './settings/SettingsPrimitives';
import { Menu, MenuItem, type MenuAnchor } from './sidebar/Menu';

const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_IDS = new Set(['default', 'all']);
const ALL_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_LABEL: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum' };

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

/** Shown while a fresh copy loads, so coming back to this page does not blank it. */
let lastStatus: SubagentBridgeStatus | null = null;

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
  const [status, setStatus] = useState<SubagentBridgeStatus | null>(lastStatus);
  useEffect(() => {
    lastStatus = status;
  }, [status]);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Index of the role being edited, by its key. */
  const [editing, setEditing] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ index: number; anchor: MenuAnchor } | null>(null);
  const loadSeq = useRef(0);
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
    const mine = ++loadSeq.current;
    try {
      const res = await api.getSubagentConfig();
      // A save or a newer load has already brought something fresher.
      if (mine !== loadSeq.current) return;
      setStatus(res);
      setLoadError(null);
      setSavedSnapshot(res.config);
      // Adopt fresh server data unless the user has edited the draft since its baseline.
      const edited = JSON.stringify(draftRef.current) !== JSON.stringify(baseRef.current);
      if (!edited) {
        setDraftValue(res.config);
      }
    } catch (err) {
      if (mine === loadSeq.current) setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [setDraftValue]);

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
      return 'Choose a default model first';
    }
    const seen = new Set<string>();
    for (let i = 0; i < draft.presets.length; i += 1) {
      const p = draft.presets[i]!;
      const id = p.id.trim().toLowerCase();
      const name = p.label.trim() || `Role ${i + 1}`;
      if (!PRESET_ID_RE.test(id)) return `${name} needs a short name of lowercase letters, numbers and dashes`;
      if (RESERVED_IDS.has(id)) return `“${id}” is reserved. Give ${name} another short name`;
      if (seen.has(id)) return `Two roles are called “${id}”`;
      seen.add(id);
      if (!p.label.trim()) return `Give the role “${id}” a title`;
      if (!p.model.trim()) return `Choose a model for ${name}`;
    }
    if (draft.maxConcurrent < 1 || draft.maxConcurrent > 8) {
      return 'Between 1 and 8 agents can work at once';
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
    let candidate = 'helper';
    let n = 1;
    while (existingIds.has(candidate)) {
      candidate = `helper-${++n}`;
    }
    const entry: SubagentPreset = {
      id: candidate,
      label: candidate.replace(/^\w/, (c) => c.toUpperCase()),
      model: fallbackModel,
      ...(fallbackMeta?.provider ? { provider: fallbackMeta.provider } : {}),
      effort: fallbackMeta?.defaultEffort ?? 'medium',
      systemPrompt: '',
    };
    const key = makePresetKey();
    presetKeysRef.current = [...presetKeysRef.current, key];
    setEditing(key);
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
    loadSeq.current += 1;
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
      setEditing(null);
      onFeedback({ kind: 'ok', text: res.config.enabled ? 'Saved. /cswarm is ready to use.' : 'Saved.' });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'These settings could not be saved.',
      });
    } finally {
      setSaving(false);
    }
  };

  const defaultMeta = resolveModelMeta(draft.defaultModel, draft.defaultProvider);
  const defaultModelEfforts = effortsForModel(draft.defaultModel, draft.defaultProvider);

  const renderModelOptions = (selectedModel: string, selectedProvider?: SubagentModelProvider) => {
    const selectedKey = resolveSelectedKey(selectedModel, selectedProvider);
    const missingFromCatalog = Boolean(selectedModel) && !modelByKey.has(selectedKey);
    return (
      <>
        <option value="">Choose a model</option>
        {missingFromCatalog && <option value={selectedKey}>{selectedModel} (not available right now)</option>}
        {googleModels.length > 0 && (
          <optgroup label={status?.googleProviderLabel || 'Google'}>
            {googleModels.map((m) => (
              <option key={`g-${m.id}`} value={encodeModelChoice('google', m.id)}>
                {m.label || m.id}
              </option>
            ))}
          </optgroup>
        )}
        {customModels.length > 0 && (
          <optgroup label={status?.providerName || 'Custom provider'}>
            {customModels.map((m) => (
              <option key={`c-${m.id}`} value={encodeModelChoice('openai-compatible', m.id)}>
                {m.label || m.id}
              </option>
            ))}
          </optgroup>
        )}
      </>
    );
  };

  const effortOptions = (efforts: ReasoningEffort[], first: string) => (
    <>
      <option value="">{first}</option>
      {efforts.map((eff) => (
        <option key={eff} value={eff}>
          {EFFORT_LABEL[eff] ?? eff}
        </option>
      ))}
    </>
  );

  /** What a number field commits: nothing while it is empty, and never out of range. */
  const numberField = (
    label: string,
    max: number,
    text: string,
    setText: (v: string) => void,
    focused: React.MutableRefObject<boolean>,
    current: number,
    commit: (n: number) => void,
  ) => (
    <input
      type="text"
      inputMode="numeric"
      className="field-input settings-number"
      aria-label={label}
      value={text}
      onFocus={() => {
        focused.current = true;
      }}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number.parseInt(e.target.value, 10);
        if (Number.isFinite(n)) commit(Math.max(1, Math.min(max, n)));
      }}
      onBlur={() => {
        focused.current = false;
        setText(String(current));
      }}
    />
  );

  if (!status) {
    return (
      <div className="settings-section">
        <SettingsPageHeader title="Swarm agents" />
        <div className="panel-empty">
          {loadError ? (
            <>
              <strong>These settings could not be loaded</strong>
              <span>{loadError}</span>
              <button type="button" className="btn btn-ghost" onClick={() => void loadConfig()}>
                Try again
              </button>
            </>
          ) : (
            <span role="status">Loading…</span>
          )}
        </div>
      </div>
    );
  }

  const roleLine = (p: SubagentPreset) =>
    [
      resolveModelMeta(p.model, p.provider)?.label || p.model || 'No model',
      p.workspace && (p.workspace === 'worktree' ? 'own copy' : 'project folder'),
    ]
      .filter(Boolean)
      .join(', ');

  return (
    <form className="settings-section" onSubmit={(e) => void handleSubmit(e)}>
      <SettingsPageHeader
        title="Swarm agents"
        desc="With /cswarm the main agent can hand parts of a task to several others, on the models you choose here."
      />

      {!status.providerReady && (
        <div className="settings-banner warn" role="status">
          <span>{status.providerIssue || 'There is no model for them to run on yet.'}</span>
          {!status.googleReady && onOpenAccount && (
            <button type="button" className="btn btn-ghost" onClick={onOpenAccount}>
              Sign in
            </button>
          )}
          <button type="button" className="btn btn-ghost" onClick={onOpenProviders}>
            Custom provider
          </button>
        </div>
      )}

      <SettingsGroup>
        <SettingsToggle
          label="Allow /cswarm"
          help="Off, only Antigravity’s own /swarm is available."
          checked={draft.enabled}
          onChange={(enabled) =>
            setDraft((prev) => ({
              ...prev,
              enabled,
              ...(enabled && !prev.defaultModel && preferredFirstModel
                ? { defaultModel: preferredFirstModel.id, defaultProvider: preferredFirstModel.provider }
                : {}),
            }))
          }
        />
        <SettingsRow label="Default model" help="For agents started without a role.">
          <select
            className="field-select"
            aria-label="Default model"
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
                    : (meta?.defaultEffort ?? prev.defaultEffort),
              }));
            }}
          >
            {renderModelOptions(draft.defaultModel, draft.defaultProvider)}
          </select>
        </SettingsRow>
        <SettingsRow label="Default effort" help="How long the model thinks before it answers, if it can.">
          <select
            className="field-select"
            aria-label="Default effort"
            value={draft.defaultEffort ?? ''}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, defaultEffort: (e.target.value || undefined) as ReasoningEffort | undefined }))
            }
          >
            {effortOptions(defaultModelEfforts, `The model’s own${defaultMeta ? ` (${EFFORT_LABEL[defaultMeta.defaultEffort] ?? defaultMeta.defaultEffort})` : ''}`)}
          </select>
        </SettingsRow>
        <SettingsRow
          label="Agents work in"
          help={
            draft.defaultWorkspace === 'worktree'
              ? 'Each gets a git worktree with its own branch, so they do not get in each other’s way.'
              : 'They all edit the same files, so give them separate parts of the project.'
          }
        >
          <select
            className="field-select"
            aria-label="Agents work in"
            value={draft.defaultWorkspace}
            onChange={(e) => setDraft((prev) => ({ ...prev, defaultWorkspace: e.target.value as SubagentWorkspaceMode }))}
          >
            <option value="worktree">Their own copy</option>
            <option value="inherit">The project folder</option>
          </select>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Roles"
        desc="Specialists the main agent can ask for by name. It cannot use models that are not listed here."
        action={
          <button type="button" className="btn btn-ghost" onClick={handleAddPreset}>
            <Plus size={15} />
            Add role
          </button>
        }
      >
        <ul className="settings-list" aria-label="Roles">
          {draft.presets.map((preset, idx) => {
            const key = presetKeys[idx]!;
            const open = editing === key;
            return (
              <li key={key} className={open ? 'is-editing' : undefined}>
                <ModelIcon
                  model={preset.model}
                  provider={preset.provider === 'google' ? 'google' : status.providerName}
                  size={17}
                />
                <div>
                  <strong>{preset.label || preset.id || 'New role'}</strong>
                  <span>{roleLine(preset)}</span>
                </div>
                {!open && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Actions for ${preset.label || preset.id}`}
                    aria-haspopup="menu"
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setMenu({ index: idx, anchor: { x: r.right, top: r.top, bottom: r.bottom, align: 'end' } });
                    }}
                  >
                    <MoreHorizontal size={16} />
                  </button>
                )}
                {open && (
                  <div className="settings-sheet is-grid">
                    <Field label="Title">
                      {(id) => (
                        <input
                          id={id}
                          className="field-input"
                          autoFocus
                          value={preset.label}
                          maxLength={60}
                          onChange={(e) => updatePreset(idx, { label: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field label="Short name">
                      {(id) => (
                        <input
                          id={id}
                          className="field-input"
                          value={preset.id}
                          maxLength={32}
                          autoCapitalize="none"
                          spellCheck={false}
                          onChange={(e) =>
                            updatePreset(idx, { id: e.target.value.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '') })
                          }
                        />
                      )}
                    </Field>
                    <Field label="Model">
                      {(id) => (
                        <select
                          id={id}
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
                                  : (meta?.defaultEffort ?? preset.effort),
                            });
                          }}
                        >
                          {renderModelOptions(preset.model, preset.provider)}
                        </select>
                      )}
                    </Field>
                    <Field label="Effort">
                      {(id) => (
                        <select
                          id={id}
                          className="field-select"
                          value={preset.effort ?? ''}
                          onChange={(e) => updatePreset(idx, { effort: (e.target.value || undefined) as ReasoningEffort | undefined })}
                        >
                          {effortOptions(effortsForModel(preset.model, preset.provider), 'The model’s own')}
                        </select>
                      )}
                    </Field>
                    <Field label="Works in">
                      {(id) => (
                        <select
                          id={id}
                          className="field-select"
                          value={preset.workspace ?? ''}
                          onChange={(e) => updatePreset(idx, { workspace: (e.target.value || undefined) as SubagentWorkspaceMode | undefined })}
                        >
                          <option value="">Same as above</option>
                          <option value="worktree">Its own copy</option>
                          <option value="inherit">The project folder</option>
                        </select>
                      )}
                    </Field>
                    <Field label="Standing instructions" optional>
                      {(id) => (
                        <textarea
                          id={id}
                          className="field-input"
                          rows={3}
                          placeholder="Only read, never edit. Answer with file links."
                          value={preset.systemPrompt ?? ''}
                          onChange={(e) => updatePreset(idx, { systemPrompt: e.target.value })}
                        />
                      )}
                    </Field>
                    <footer>
                      <button type="button" className="btn btn-ghost" onClick={() => setEditing(null)}>
                        Done
                      </button>
                    </footer>
                  </div>
                )}
              </li>
            );
          })}
          {draft.presets.length === 0 && (
            <li className="is-empty">
              <span>No roles yet, so every agent uses the default model.</span>
              {availableModels.length > 0 && (
                <button type="button" className="btn btn-ghost" onClick={handleLoadStarterPresets}>
                  Add coder, researcher and reviewer
                </button>
              )}
            </li>
          )}
        </ul>
      </SettingsGroup>

      <SettingsGroup title="Limits">
        <SettingsRow label="Agents at once" help="Per session, from 1 to 8.">
          {numberField('Agents at once', 8, maxConcurrentDraft, setMaxConcurrentDraft, maxConcurrentFocusedRef, draft.maxConcurrent, (n) =>
            setDraft((prev) => ({ ...prev, maxConcurrent: n })),
          )}
        </SettingsRow>
        <SettingsRow label="Wait for an agent" help="Minutes the main agent waits before it carries on, up to 30.">
          {numberField('Wait for an agent, in minutes', 30, timeoutMinutesDraft, setTimeoutMinutesDraft, timeoutMinutesFocusedRef, timeoutMinutes, (n) =>
            setDraft((prev) => ({ ...prev, defaultTimeoutMs: n * 60_000 })),
          )}
        </SettingsRow>
        <SettingsToggle
          label="Clean up when a session is deleted"
          help="Stops its agents and deletes their copies of the project. Also happens when Graviton shuts down."
          checked={draft.autoCleanup}
          onChange={(autoCleanup) => setDraft((prev) => ({ ...prev, autoCleanup }))}
        />
      </SettingsGroup>

      <SettingsActionBar
        dirty={dirty}
        busy={saving}
        problem={validationError}
        onDiscard={() => {
          presetKeysRef.current = savedSnapshot.presets.map(() => makePresetKey());
          setEditing(null);
          setDraftValue(savedSnapshot);
        }}
      />

      {menu && draft.presets[menu.index] && (
        <Menu anchor={menu.anchor} title={draft.presets[menu.index]!.label || 'Role'} onClose={() => setMenu(null)}>
          <MenuItem
            icon={<Pencil size={16} />}
            onSelect={() => {
              setEditing(presetKeys[menu.index] ?? null);
              setMenu(null);
            }}
          >
            Edit
          </MenuItem>
          <MenuItem
            danger
            icon={<Trash2 size={16} />}
            onSelect={() => {
              removePreset(menu.index);
              setMenu(null);
            }}
          >
            Remove
          </MenuItem>
        </Menu>
      )}
    </form>
  );
}

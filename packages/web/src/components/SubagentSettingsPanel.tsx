import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  SubagentPreset,
  SubagentWorkspaceMode,
} from '@graviton/shared';
import { api } from '../lib/api';

const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_IDS = new Set(['default', 'all']);
const ALL_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const DEFAULT_CONFIG: SubagentBridgeConfig = {
  enabled: false,
  defaultModel: '',
  defaultWorkspace: 'worktree',
  presets: [],
  maxConcurrent: 4,
  defaultTimeoutMs: 300_000,
  autoCleanup: true,
};

export interface SubagentSettingsPanelProps {
  runtime: RuntimeStatus | null;
  onRuntimeChange?: (runtime: RuntimeStatus) => void;
  onOpenProviders: () => void;
  onFeedback: (feedback: { kind: 'ok' | 'err'; text: string } | null) => void;
}

export function SubagentSettingsPanel({
  runtime,
  onRuntimeChange,
  onOpenProviders,
  onFeedback,
}: SubagentSettingsPanelProps) {
  const [status, setStatus] = useState<SubagentBridgeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<SubagentBridgeConfig>(
    runtime?.subagentBridge ?? DEFAULT_CONFIG,
  );
  const [savedSnapshot, setSavedSnapshot] = useState<SubagentBridgeConfig>(
    runtime?.subagentBridge ?? DEFAULT_CONFIG,
  );

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getSubagentConfig();
      setStatus(res);
      setDraft(res.config);
      setSavedSnapshot(res.config);
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to load Subagent settings.',
      });
    } finally {
      setLoading(false);
    }
  }, [onFeedback]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, runtime?.openaiProvider?.baseUrl, runtime?.openaiProvider?.enabled, runtime?.openaiProvider?.models?.length]);

  const availableModels = useMemo(() => status?.availableModels ?? [], [status]);

  const modelMap = useMemo(() => {
    const map = new Map<
      string,
      { id: string; label: string; efforts: ReasoningEffort[]; defaultEffort: ReasoningEffort }
    >();
    for (const m of availableModels) {
      map.set(m.id, m);
    }
    return map;
  }, [availableModels]);

  const effortsForModel = (modelId: string): ReasoningEffort[] => {
    const found = modelMap.get(modelId);
    return found && found.efforts.length > 0 ? found.efforts : ALL_EFFORTS;
  };

  const dirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(savedSnapshot),
    [draft, savedSnapshot],
  );

  const validationError = useMemo(() => {
    if (draft.enabled && !draft.defaultModel.trim()) {
      return 'Select a default custom model before enabling /cswarm.';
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
        return `Preset "${id}": choose a custom model.`;
      }
    }
    if (draft.maxConcurrent < 1 || draft.maxConcurrent > 8) {
      return 'Max concurrent workers must be between 1 and 8.';
    }
    return null;
  }, [draft]);

  const handleAddPreset = () => {
    const fallbackModel = draft.defaultModel || availableModels[0]?.id || '';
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
      effort: modelMap.get(fallbackModel)?.defaultEffort ?? 'medium',
      systemPrompt: '',
    };
    setDraft((prev) => ({ ...prev, presets: [...prev.presets, entry] }));
  };

  const handleLoadStarterPresets = () => {
    const first = draft.defaultModel || availableModels[0]?.id || '';
    const second = availableModels[1]?.id || first;
    const third = availableModels[2]?.id || second;
    if (!first) return;
    const starters: SubagentPreset[] = [
      {
        id: 'coder',
        label: 'Coder',
        model: first,
        effort: modelMap.get(first)?.efforts.includes('high') ? 'high' : modelMap.get(first)?.defaultEffort ?? 'medium',
        systemPrompt:
          'Implement assigned changes cleanly, run relevant tests, and report changed files and verification output.',
      },
      {
        id: 'researcher',
        label: 'Researcher',
        model: second,
        effort: modelMap.get(second)?.defaultEffort ?? 'medium',
        workspace: 'inherit',
        systemPrompt:
          'Explore the codebase read-only and return concise, file-linked findings without modifying files.',
      },
      {
        id: 'reviewer',
        label: 'Reviewer',
        model: third,
        effort: modelMap.get(third)?.efforts.includes('high') ? 'high' : modelMap.get(third)?.defaultEffort ?? 'medium',
        workspace: 'inherit',
        systemPrompt:
          'Audit diffs for correctness, edge cases, regressions, and security issues.',
      },
    ];
    setDraft((prev) => ({
      ...prev,
      defaultModel: prev.defaultModel || first,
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
      const cleaned: SubagentBridgeConfig = {
        ...draft,
        defaultModel: draft.defaultModel.trim(),
        presets: draft.presets.map((p) => ({
          id: p.id.trim().toLowerCase(),
          label: p.label.trim(),
          model: p.model.trim(),
          ...(p.effort ? { effort: p.effort } : {}),
          ...(p.workspace ? { workspace: p.workspace } : {}),
          ...(p.systemPrompt?.trim() ? { systemPrompt: p.systemPrompt.trim() } : {}),
        })),
      };
      const res = await api.saveSubagentConfig(cleaned);
      setStatus(res);
      setDraft(res.config);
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

  const timeoutMinutes = Math.max(1, Math.round((draft.defaultTimeoutMs || 300_000) / 60_000));
  const defaultModelEfforts = effortsForModel(draft.defaultModel);

  return (
    <form className="settings-section" onSubmit={(e) => void handleSubmit(e)}>
      <header className="settings-page-head">
        <div className="settings-page-head-text">
          <h3>Subagents (/cswarm)</h3>
          <p>
            Let your primary coordinator model spawn parallel <code>agy</code> workers backed by your
            Custom Provider models with isolated git worktrees.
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
                <span>
                  Custom Provider ready: <strong>{status.providerName || 'Custom Provider'}</strong>
                </span>
                <span className="badge">{availableModels.length} models</span>
              </>
            ) : (
              <>
                <AlertTriangle size={14} className="text-warn" />
                <span>{loading ? 'Checking Custom Provider…' : status?.providerIssue || 'Custom Provider not ready'}</span>
              </>
            )}
          </div>
          <p className="subagent-status-banner-desc">
            {status?.providerReady
              ? 'Workers run full agy sessions routed through Graviton’s localhost bridge; upstream API keys stay in server memory.'
              : 'Configure and enable an OpenAI-compatible Custom Provider first so /cswarm workers can route to its models.'}
          </p>
        </div>
        <button type="button" className="btn btn-ghost sm" onClick={onOpenProviders}>
          <span>Custom Provider</span>
          <ArrowRight size={13} />
        </button>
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
                      prev.defaultModel || (nextEnabled ? availableModels[0]?.id || '' : ''),
                  }));
                }}
              />
            </div>
          </label>

          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Default custom model</div>
              <div className="settings-row-help">
                Used whenever the coordinator spawns a worker without specifying a preset.
              </div>
            </div>
            <div className="settings-row-control">
              <select
                className="field-select"
                aria-label="Default custom model"
                value={draft.defaultModel}
                onChange={(e) => {
                  const nextModel = e.target.value;
                  const meta = modelMap.get(nextModel);
                  setDraft((prev) => ({
                    ...prev,
                    defaultModel: nextModel,
                    defaultEffort:
                      prev.defaultEffort && meta?.efforts.includes(prev.defaultEffort)
                        ? prev.defaultEffort
                        : meta?.defaultEffort ?? prev.defaultEffort,
                  }));
                }}
              >
                <option value="">Select a model…</option>
                {draft.defaultModel && !modelMap.has(draft.defaultModel) && (
                  <option value={draft.defaultModel}>{draft.defaultModel} (custom)</option>
                )}
                {availableModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                  </option>
                ))}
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
                const effs = effortsForModel(preset.model);
                return (
                  <div key={idx} className="subagent-preset-card">
                    <div className="subagent-preset-grid">
                      <label className="subagent-preset-field">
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
                      <label className="subagent-preset-field">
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
                        <span>Custom model</span>
                        <select
                          className="field-select"
                          value={preset.model}
                          onChange={(e) => {
                            const nextModel = e.target.value;
                            const meta = modelMap.get(nextModel);
                            updatePreset(idx, {
                              model: nextModel,
                              effort:
                                preset.effort && meta?.efforts.includes(preset.effort)
                                  ? preset.effort
                                  : meta?.defaultEffort ?? preset.effort,
                            });
                          }}
                        >
                          <option value="">Select model…</option>
                          {preset.model && !modelMap.has(preset.model) && (
                            <option value={preset.model}>{preset.model} (custom)</option>
                          )}
                          {availableModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="subagent-preset-field">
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
                      <label className="subagent-preset-field">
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
                value={draft.maxConcurrent}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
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
                value={timeoutMinutes}
                onChange={(e) => {
                  const mins = Number.parseInt(e.target.value, 10);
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

      <div className="settings-actions">
        {dirty && (
          <span className="settings-dirty-hint">
            <span className="settings-dirty-dot" aria-hidden="true" />
            Unsaved changes
          </span>
        )}
        <div className="settings-actions-btns">
          {dirty && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={saving}
              onClick={() => setDraft(savedSnapshot)}
            >
              Discard
            </button>
          )}
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || Boolean(validationError)}
          >
            <Check size={14} />
            <span>{saving ? 'Saving…' : 'Save subagents'}</span>
          </button>
        </div>
      </div>
    </form>
  );
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, RotateCcw } from 'lucide-react';
import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  type AutoCompactionSettings,
  type AutoCompactionTiming,
  type RuntimeStatus,
} from '@graviton/shared';
import { api } from '../lib/api';
import {
  SettingsActionBar,
  SettingsGroup,
  SettingsPageHeader,
} from './settings/SettingsPrimitives';

export interface CompactionDraftState {
  draft: AutoCompactionSettings;
  reserveText: string;
  maxCapText: string;
  oaiPctText: string;
  /** Server settings this draft was built from; lets a remounted tab tell real edits from stale data. */
  base: AutoCompactionSettings;
}

export function buildCompactionDraft(
  values: AutoCompactionSettings,
  base: AutoCompactionSettings = values,
): CompactionDraftState {
  return {
    draft: values,
    reserveText: String(values.reserveTokens),
    maxCapText: values.maxContextTokens ? String(values.maxContextTokens) : '',
    oaiPctText: values.openaiThresholdPercent ? String(values.openaiThresholdPercent) : '',
    base,
  };
}

export function isCompactionDraftDirty(
  state: CompactionDraftState,
  saved: AutoCompactionSettings,
): boolean {
  const { draft, reserveText, maxCapText, oaiPctText } = state;
  // A blank reserve field saves as the current value, so it is not a change.
  const parsedReserve = reserveText.trim() ? Number(reserveText.trim()) : saved.reserveTokens;
  const parsedMax = maxCapText.trim() ? Number(maxCapText.trim()) : undefined;
  const parsedOaiPct = oaiPctText.trim() ? Number(oaiPctText.trim()) : undefined;
  return (
    draft.enabled !== saved.enabled ||
    draft.thresholdPercent !== saved.thresholdPercent ||
    parsedReserve !== saved.reserveTokens ||
    draft.timing !== saved.timing ||
    draft.recoverOnOverflow !== saved.recoverOnOverflow ||
    draft.autoRetryOnOverflow !== saved.autoRetryOnOverflow ||
    draft.preserveWorkContext !== saved.preserveWorkContext ||
    draft.applyToSubagents !== saved.applyToSubagents ||
    (draft.customInstructions ?? '') !== (saved.customInstructions ?? '') ||
    parsedMax !== saved.maxContextTokens ||
    parsedOaiPct !== saved.openaiThresholdPercent
  );
}

export interface AutoCompactionSettingsCardProps {
  runtime: RuntimeStatus | null;
  onRuntimeChange?: (runtime: RuntimeStatus) => void;
  onFeedback?: (fb: { kind: 'ok' | 'err'; text: string } | null) => void;
  /** Optional externally managed draft state so edits persist across tab switches. */
  persistedDraft?: CompactionDraftState | null;
  onPersistDraft?: (next: CompactionDraftState | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  standaloneTab?: boolean;
}

const THRESHOLD_PRESETS: Array<{ label: string; value: number }> = [
  { label: '70% Lean', value: 70 },
  { label: '80% Balanced', value: 80 },
  { label: '90% Max', value: 90 },
];

export function AutoCompactionSettingsCard({
  runtime,
  onRuntimeChange,
  onFeedback,
  persistedDraft,
  onPersistDraft,
  onDirtyChange,
  standaloneTab = true,
}: AutoCompactionSettingsCardProps) {
  const saved = runtime?.autoCompaction ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
  const savedKey = useMemo(() => JSON.stringify(saved), [saved]);
  // Start from the settings the persisted draft was built from, so changes that
  // arrived while this tab was unmounted are still detected and synced below.
  const lastSavedKeyRef = useRef(
    persistedDraft ? JSON.stringify(persistedDraft.base) : savedKey,
  );

  const [localState, setLocalState] = useState<CompactionDraftState>(
    () => persistedDraft ?? buildCompactionDraft(saved),
  );
  const state = persistedDraft ?? localState;
  const setState = (updater: (prev: CompactionDraftState) => CompactionDraftState) => {
    if (onPersistDraft) {
      onPersistDraft(updater(state));
    } else {
      setLocalState(updater);
    }
  };

  const { draft, reserveText, maxCapText, oaiPctText } = state;
  const [busy, setBusy] = useState(false);

  const dirty = useMemo(() => isCompactionDraftDirty(state, saved), [state, saved]);
  // Whether the user changed anything relative to the draft's own baseline.
  const editedRef = useRef(false);
  editedRef.current = isCompactionDraftDirty(state, state.base);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // Dirty-aware sync so background runtime refreshes never overwrite in-progress edits.
  useEffect(() => {
    if (savedKey === lastSavedKeyRef.current) return;
    lastSavedKeyRef.current = savedKey;
    if (!editedRef.current) {
      const next = buildCompactionDraft(saved);
      if (onPersistDraft) onPersistDraft(next);
      else setLocalState(next);
    }
  }, [saved, savedKey, onPersistDraft]);

  const parsedReserveNum = reserveText.trim() ? Number(reserveText.trim()) : NaN;
  const reserveInvalid =
    reserveText.trim().length > 0 &&
    (!Number.isFinite(parsedReserveNum) || parsedReserveNum < 4_000 || parsedReserveNum > 128_000);

  const parsedOaiPctNum = oaiPctText.trim() ? Number(oaiPctText.trim()) : NaN;
  const oaiPctInvalid =
    oaiPctText.trim().length > 0 &&
    (!Number.isFinite(parsedOaiPctNum) || parsedOaiPctNum < 50 || parsedOaiPctNum > 95);

  const parsedMaxCapNum = maxCapText.trim() ? Number(maxCapText.trim()) : NaN;
  const maxCapInvalid =
    maxCapText.trim().length > 0 &&
    (!Number.isFinite(parsedMaxCapNum) || parsedMaxCapNum < 16_000 || parsedMaxCapNum > 10_000_000);

  const hasValidationError = reserveInvalid || oaiPctInvalid || maxCapInvalid;

  // The Advanced disclosure opens by default when it holds non-default values, then
  // follows the user's toggle. It is never auto-collapsed while the user is typing.
  const [advancedOpen, setAdvancedOpen] = useState(() =>
    Boolean(maxCapText || oaiPctText || draft.customInstructions?.trim() || hasValidationError),
  );
  useEffect(() => {
    if (hasValidationError) setAdvancedOpen(true);
  }, [hasValidationError]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (hasValidationError) return;
    setBusy(true);
    onFeedback?.(null);
    try {
      const parsedReserve = reserveText.trim() ? Number(reserveText.trim()) : saved.reserveTokens;
      const parsedMax = maxCapText.trim() ? Number(maxCapText.trim()) : null;
      const parsedOaiPct = oaiPctText.trim() ? Number(oaiPctText.trim()) : null;
      const payload: Record<string, unknown> = {
        ...draft,
        reserveTokens:
          Number.isFinite(parsedReserve) && parsedReserve >= 4_000
            ? Math.round(parsedReserve)
            : DEFAULT_AUTO_COMPACTION_SETTINGS.reserveTokens,
        maxContextTokens:
          parsedMax !== null && Number.isFinite(parsedMax) && parsedMax > 0
            ? Math.round(parsedMax)
            : null,
        openaiThresholdPercent:
          parsedOaiPct !== null && Number.isFinite(parsedOaiPct)
            ? Math.round(parsedOaiPct)
            : null,
        customInstructions: draft.customInstructions?.trim() || null,
      };
      const res = await api.saveAutoCompactionSettings(
        payload as Partial<AutoCompactionSettings>,
      );
      lastSavedKeyRef.current = JSON.stringify(res.settings);
      const nextDraft = buildCompactionDraft(res.settings);
      if (onPersistDraft) onPersistDraft(nextDraft);
      else setLocalState(nextDraft);
      onRuntimeChange?.(res.runtime);
      onFeedback?.({ kind: 'ok', text: 'Auto-compaction settings saved.' });
    } catch (err) {
      onFeedback?.({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save auto-compaction settings.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleReset = () => {
    const defaults = buildCompactionDraft(DEFAULT_AUTO_COMPACTION_SETTINGS, saved);
    if (onPersistDraft) onPersistDraft(defaults);
    else setLocalState(defaults);
  };

  const handleDiscard = () => {
    const restored = buildCompactionDraft(saved);
    if (onPersistDraft) onPersistDraft(restored);
    else setLocalState(restored);
  };

  const defaultsButton = (
    <button
      type="button"
      className="btn btn-ghost xs"
      disabled={busy}
      onClick={handleReset}
      title="Restore default auto-compaction values"
    >
      <RotateCcw size={12} />
      <span>Defaults</span>
    </button>
  );

  return (
    <form className="settings-section compaction-settings-form" onSubmit={(e) => void handleSave(e)}>
      {standaloneTab && (
        <SettingsPageHeader
          title="Auto-Compaction"
          desc="Automatically summarize long conversations into checkpoints before hitting model context limits, including 3-tier overflow recovery."
          action={
            <>
              <span className={`badge ${draft.enabled ? 'badge-ok' : ''}`}>
                {draft.enabled ? `On · ${draft.thresholdPercent}%` : 'Disabled'}
              </span>
              {defaultsButton}
            </>
          }
        />
      )}

      <SettingsGroup
        title="Trigger & timing"
        desc="Control when proactive compaction runs across primary sessions and custom providers."
        action={!standaloneTab ? defaultsButton : undefined}
      >
        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Enable auto-compaction</div>
            <div className="settings-row-help">
              Proactively compacts sessions when context usage reaches the trigger threshold. Can be overridden per session in the Context panel.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={draft.enabled}
              onChange={(e) =>
                setState((p) => ({ ...p, draft: { ...p.draft, enabled: e.target.checked } }))
              }
            />
          </div>
        </label>

        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">
              Trigger threshold ({draft.thresholdPercent}%)
            </div>
            <div className="settings-row-help">
              Percentage of the active model&apos;s context window before proactive compaction runs (50–95%).
            </div>
            <div className="compaction-presets">
              {THRESHOLD_PRESETS.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  className={`compaction-preset-chip${draft.thresholdPercent === preset.value ? ' active' : ''}`}
                  aria-pressed={draft.thresholdPercent === preset.value}
                  onClick={() =>
                    setState((p) => ({
                      ...p,
                      draft: { ...p.draft, thresholdPercent: preset.value },
                    }))
                  }
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
          <div className="settings-row-control compaction-range-wrap">
            <input
              type="range"
              min={50}
              max={95}
              step={1}
              aria-label="Auto-compaction threshold percentage"
              value={draft.thresholdPercent}
              onChange={(e) =>
                setState((p) => ({
                  ...p,
                  draft: { ...p.draft, thresholdPercent: Number(e.target.value) },
                }))
              }
            />
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Trigger timing</div>
            <div className="settings-row-help">
              &ldquo;Post-turn + pre-turn guard&rdquo; compacts quietly right after a turn and also protects before sending when switching to a smaller model or attaching large files.
            </div>
          </div>
          <div className="settings-row-control">
            <select
              className="field-select"
              aria-label="Auto-compaction trigger timing"
              value={draft.timing}
              onChange={(e) =>
                setState((p) => ({
                  ...p,
                  draft: { ...p.draft, timing: e.target.value as AutoCompactionTiming },
                }))
              }
            >
              <option value="both">Post-turn + pre-turn guard (Recommended)</option>
              <option value="pre_turn">Before next turn only</option>
              <option value="post_turn">After turn only</option>
            </select>
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="Overflow recovery & scope"
        desc="Choose how Graviton recovers when a context window fills unexpectedly."
      >
        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Auto-recover on context overflow</div>
            <div className="settings-row-help">
              When a turn fails with a context-length error, escalates through native <code>/compact</code>, one-shot bridge emergency trimming, and synthetic session handoff.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={draft.recoverOnOverflow}
              onChange={(e) =>
                setState((p) => ({
                  ...p,
                  draft: { ...p.draft, recoverOnOverflow: e.target.checked },
                }))
              }
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Safe auto-retry after overflow</div>
            <div className="settings-row-help">
              Automatically retries the failed prompt after recovery only if zero mutating tools (edits, shell commands, MCP, subagents) ran before the error.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              disabled={!draft.recoverOnOverflow}
              checked={draft.autoRetryOnOverflow}
              onChange={(e) =>
                setState((p) => ({
                  ...p,
                  draft: { ...p.draft, autoRetryOnOverflow: e.target.checked },
                }))
              }
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Preserve active work context</div>
            <div className="settings-row-help">
              Passes edited file paths, open plan steps, and active subagent worktrees into compaction prompts so key state survives summarization.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={draft.preserveWorkContext}
              onChange={(e) =>
                setState((p) => ({
                  ...p,
                  draft: { ...p.draft, preserveWorkContext: e.target.checked },
                }))
              }
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Apply to custom subagent workers (/cswarm)</div>
            <div className="settings-row-help">
              Automatically compacts long-running subagent workers and recovers them from context overflow.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={draft.applyToSubagents}
              onChange={(e) =>
                setState((p) => ({
                  ...p,
                  draft: { ...p.draft, applyToSubagents: e.target.checked },
                }))
              }
            />
          </div>
        </label>
      </SettingsGroup>

      <details
        className="settings-disclosure"
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
      >
        <summary>
          <ChevronRight size={14} className="ci-chev" aria-hidden="true" />
          <span>Advanced budgets &amp; custom instructions</span>
        </summary>
        <div className="settings-disclosure-body">
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Reserve headroom tokens</div>
              <div className="settings-row-help">
                Minimum tokens reserved for compaction and the next reply (4,000–128,000; auto-clamped to ≤35% on smaller local models).
              </div>
              {reserveInvalid && (
                <div className="oai-field-error" role="alert">
                  Enter a value between 4,000 and 128,000.
                </div>
              )}
            </div>
            <div className="settings-row-control">
              <input
                type="number"
                min={4000}
                max={128000}
                step={1000}
                className={`field-input${reserveInvalid ? ' is-invalid' : ''}`}
                aria-label="Reserve headroom tokens"
                aria-invalid={reserveInvalid || undefined}
                value={reserveText}
                onChange={(e) => setState((p) => ({ ...p, reserveText: e.target.value }))}
                onBlur={() => {
                  if (!reserveText.trim()) {
                    setState((p) => ({
                      ...p,
                      reserveText: String(p.draft.reserveTokens || DEFAULT_AUTO_COMPACTION_SETTINGS.reserveTokens),
                    }));
                  }
                }}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">Optional soft token ceiling</div>
              <div className="settings-row-help">
                Compact even earlier on large 1M-window models (e.g. <code>250000</code>). Leave blank for percentage-only.
              </div>
              {maxCapInvalid && (
                <div className="oai-field-error" role="alert">
                  Enter a value between 16,000 and 10,000,000, or leave blank.
                </div>
              )}
            </div>
            <div className="settings-row-control">
              <input
                type="number"
                min={16000}
                max={10000000}
                step={10000}
                className={`field-input${maxCapInvalid ? ' is-invalid' : ''}`}
                placeholder="No cap"
                aria-label="Optional soft token ceiling"
                aria-invalid={maxCapInvalid || undefined}
                value={maxCapText}
                onChange={(e) => setState((p) => ({ ...p, maxCapText: e.target.value }))}
              />
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-label">OpenAI-compatible threshold override (%)</div>
              <div className="settings-row-help">
                Optional separate threshold (50–95%) applied only to custom OpenAI-compatible models.
              </div>
              {oaiPctInvalid && (
                <div className="oai-field-error" role="alert">
                  Enter a percentage between 50 and 95, or leave blank.
                </div>
              )}
            </div>
            <div className="settings-row-control">
              <input
                type="number"
                min={50}
                max={95}
                step={1}
                className={`field-input${oaiPctInvalid ? ' is-invalid' : ''}`}
                placeholder={`${draft.thresholdPercent}%`}
                aria-label="OpenAI-compatible threshold percentage"
                aria-invalid={oaiPctInvalid || undefined}
                value={oaiPctText}
                onChange={(e) => setState((p) => ({ ...p, oaiPctText: e.target.value }))}
              />
            </div>
          </div>

          <div className="settings-row stacked">
            <div className="settings-row-text">
              <div className="settings-row-label">Custom compaction instructions</div>
              <div className="settings-row-help">
                Optional standing note appended to auto-compaction prompts (e.g. &ldquo;Always keep exact SQL migration numbers and failing test names.&rdquo;).
              </div>
            </div>
            <textarea
              className="field-input"
              rows={3}
              maxLength={1000}
              placeholder="Optional instructions for what summaries must preserve…"
              value={draft.customInstructions ?? ''}
              onChange={(e) =>
                setState((p) => ({
                  ...p,
                  draft: { ...p.draft, customInstructions: e.target.value },
                }))
              }
            />
          </div>
        </div>
      </details>

      <SettingsActionBar
        dirty={dirty}
        busy={busy}
        dirtyLabel="Unsaved auto-compaction changes"
        cleanLabel="All changes saved"
        saveLabel="Save auto-compaction"
        saveDisabled={busy || !dirty || hasValidationError}
        onDiscard={handleDiscard}
      />
    </form>
  );
}

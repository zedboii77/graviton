import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  SettingsRow,
  SettingsToggle,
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
    parsedMax !== (saved.maxContextTokens ?? undefined) ||
    parsedOaiPct !== (saved.openaiThresholdPercent ?? undefined)
  );
}

export interface AutoCompactionSettingsCardProps {
  runtime: RuntimeStatus;
  onRuntimeChange?: (runtime: RuntimeStatus) => void;
  onFeedback?: (fb: { kind: 'ok' | 'err'; text: string } | null) => void;
  /** Optional externally managed draft state so edits persist across tab switches. */
  persistedDraft?: CompactionDraftState | null;
  onPersistDraft?: (next: CompactionDraftState | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function AutoCompactionSettingsCard({
  runtime,
  onRuntimeChange,
  onFeedback,
  persistedDraft,
  onPersistDraft,
  onDirtyChange,
}: AutoCompactionSettingsCardProps) {
  const saved = runtime.autoCompaction ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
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
    Boolean(maxCapText || oaiPctText || hasValidationError),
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
      onFeedback?.({ kind: 'ok', text: 'Saved.' });
    } catch (err) {
      onFeedback?.({
        kind: 'err',
        text: err instanceof Error ? err.message : 'These settings could not be saved.',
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

  const set = (patch: Partial<AutoCompactionSettings>) => setState((p) => ({ ...p, draft: { ...p.draft, ...patch } }));
  const isDefault = !isCompactionDraftDirty(state, DEFAULT_AUTO_COMPACTION_SETTINGS);
  const number = (key: 'reserveText' | 'maxCapText' | 'oaiPctText', label: string, placeholder: string, invalid: boolean) => (
    <input
      type="text"
      inputMode="numeric"
      className={`field-input settings-number${invalid ? ' is-invalid' : ''}`}
      aria-label={label}
      aria-invalid={invalid}
      placeholder={placeholder}
      value={state[key]}
      onChange={(e) => {
        // Accept "250,000" and "250 000" as people write them.
        const text = e.target.value.replace(/[,\s]/g, '');
        setState((p) => ({ ...p, [key]: text }));
      }}
    />
  );

  return (
    <form className="settings-section" onSubmit={(e) => void handleSave(e)}>
      <SettingsPageHeader
        title="Long sessions"
        desc="A model can only take in so much at once. Compacting replaces the older part of a session with a summary, so it can go on."
      />

      <SettingsGroup>
        <SettingsToggle
          label="Compact automatically"
          help="A single session can differ: see Context in its side panel."
          checked={draft.enabled}
          onChange={(enabled) => set({ enabled })}
        />
        {draft.enabled && (
          <>
            <SettingsRow label="Compact at" help="How full the context may get first.">
              <input
                type="range"
                min={50}
                max={95}
                step={1}
                aria-label="Compact at"
                aria-valuetext={`${draft.thresholdPercent} percent full`}
                value={draft.thresholdPercent}
                onChange={(e) => set({ thresholdPercent: Number(e.target.value) })}
              />
              <output className="settings-value">{draft.thresholdPercent}%</output>
            </SettingsRow>
            <SettingsRow
              label="When to compact"
              help={
                draft.timing === 'both'
                  ? 'After a reply, and again before sending if a message would not fit.'
                  : draft.timing === 'pre_turn'
                    ? 'You wait for it before your message is sent.'
                    : 'A very large message can still overflow the context.'
              }
            >
              <select
                className="field-select"
                aria-label="When to compact"
                value={draft.timing}
                onChange={(e) => set({ timing: e.target.value as AutoCompactionTiming })}
              >
                <option value="both">Whenever needed</option>
                <option value="post_turn">Only after a reply</option>
                <option value="pre_turn">Only before sending</option>
              </select>
            </SettingsRow>
          </>
        )}
      </SettingsGroup>

      <SettingsGroup title="If it fills up anyway">
        <SettingsToggle
          label="Recover when the context is full"
          help="Compacts, and if that is not enough, continues in a fresh session with a summary."
          checked={draft.recoverOnOverflow}
          onChange={(recoverOnOverflow) => set({ recoverOnOverflow })}
        />
        <SettingsToggle
          label="Try again after recovering"
          help="Sends your message again, but only if the agent had not changed anything yet."
          disabled={!draft.recoverOnOverflow}
          checked={draft.recoverOnOverflow && draft.autoRetryOnOverflow}
          onChange={(autoRetryOnOverflow) => set({ autoRetryOnOverflow })}
        />
      </SettingsGroup>

      <SettingsGroup title="What the summary covers">
        <SettingsToggle
          label="Remember the work in progress"
          help="Always includes edited files, open plan steps and running agents."
          checked={draft.preserveWorkContext}
          onChange={(preserveWorkContext) => set({ preserveWorkContext })}
        />
        <SettingsToggle
          label="Compact swarm agents too"
          help="Applies to agents started with /cswarm."
          checked={draft.applyToSubagents}
          onChange={(applyToSubagents) => set({ applyToSubagents })}
        />
        <SettingsRow stacked label="Always keep" help="Added to the instructions for every summary.">
          <textarea
            className="field-input"
            rows={3}
            maxLength={1000}
            aria-label="Always keep"
            placeholder="Exact migration numbers and the names of failing tests"
            value={draft.customInstructions ?? ''}
            onChange={(e) => set({ customInstructions: e.target.value })}
          />
        </SettingsRow>
      </SettingsGroup>

      <details className="settings-details" open={advancedOpen} onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}>
        <summary>Exact limits</summary>
        <SettingsRow
          label="Room kept free"
          help="Tokens set aside for the summary and the next reply. Smaller models use at most 35%."
          error={reserveInvalid ? 'Enter a number from 4,000 to 128,000.' : null}
        >
          {number('reserveText', 'Room kept free', String(DEFAULT_AUTO_COMPACTION_SETTINGS.reserveTokens), reserveInvalid)}
        </SettingsRow>
        <SettingsRow
          label="Never go past"
          help="Tokens. Compacts earlier on models with a very large context."
          error={maxCapInvalid ? 'Enter a number from 16,000 to 10,000,000, or leave it empty.' : null}
        >
          {number('maxCapText', 'Never go past', 'No limit', maxCapInvalid)}
        </SettingsRow>
        <SettingsRow
          label="Percent for custom provider models"
          error={oaiPctInvalid ? 'Enter a number from 50 to 95, or leave it empty.' : null}
        >
          {number('oaiPctText', 'Percent for custom provider models', `${draft.thresholdPercent}`, oaiPctInvalid)}
        </SettingsRow>
      </details>

      {!isDefault && (
        <div>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={handleReset}>
            Fill in the defaults
          </button>
        </div>
      )}

      <SettingsActionBar
        dirty={dirty}
        busy={busy}
        problem={hasValidationError ? 'Check the exact limits first' : null}
        onDiscard={handleDiscard}
      />
    </form>
  );
}

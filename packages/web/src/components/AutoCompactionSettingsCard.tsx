import React, { useEffect, useMemo, useState } from 'react';
import { Check, Minimize2, RotateCcw } from 'lucide-react';
import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  type AutoCompactionSettings,
  type AutoCompactionTiming,
  type RuntimeStatus,
} from '@graviton/shared';
import { api } from '../lib/api';

export interface AutoCompactionSettingsCardProps {
  runtime: RuntimeStatus | null;
  onRuntimeChange?: (runtime: RuntimeStatus) => void;
  onFeedback?: (fb: { kind: 'ok' | 'err'; text: string }) => void;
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
}: AutoCompactionSettingsCardProps) {
  const saved = runtime?.autoCompaction ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
  const [draft, setDraft] = useState<AutoCompactionSettings>(saved);
  const [maxCapText, setMaxCapText] = useState(
    saved.maxContextTokens ? String(saved.maxContextTokens) : '',
  );
  const [oaiPctText, setOaiPctText] = useState(
    saved.openaiThresholdPercent ? String(saved.openaiThresholdPercent) : '',
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraft(saved);
    setMaxCapText(saved.maxContextTokens ? String(saved.maxContextTokens) : '');
    setOaiPctText(saved.openaiThresholdPercent ? String(saved.openaiThresholdPercent) : '');
  }, [saved]);

  const dirty = useMemo(() => {
    const parsedMax = maxCapText.trim() ? Number(maxCapText.trim()) : undefined;
    const parsedOaiPct = oaiPctText.trim() ? Number(oaiPctText.trim()) : undefined;
    return (
      draft.enabled !== saved.enabled ||
      draft.thresholdPercent !== saved.thresholdPercent ||
      draft.reserveTokens !== saved.reserveTokens ||
      draft.timing !== saved.timing ||
      draft.recoverOnOverflow !== saved.recoverOnOverflow ||
      draft.autoRetryOnOverflow !== saved.autoRetryOnOverflow ||
      draft.preserveWorkContext !== saved.preserveWorkContext ||
      draft.applyToSubagents !== saved.applyToSubagents ||
      (draft.customInstructions ?? '') !== (saved.customInstructions ?? '') ||
      parsedMax !== saved.maxContextTokens ||
      parsedOaiPct !== saved.openaiThresholdPercent
    );
  }, [draft, maxCapText, oaiPctText, saved]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const parsedMax = maxCapText.trim() ? Number(maxCapText.trim()) : null;
      const parsedOaiPct = oaiPctText.trim() ? Number(oaiPctText.trim()) : null;
      const payload: Record<string, unknown> = {
        ...draft,
        maxContextTokens:
          parsedMax !== null && Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : null,
        openaiThresholdPercent:
          parsedOaiPct !== null && Number.isFinite(parsedOaiPct) ? parsedOaiPct : null,
        customInstructions: draft.customInstructions?.trim() || null,
      };
      const res = await api.saveAutoCompactionSettings(
        payload as Partial<AutoCompactionSettings>,
      );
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
    setDraft(DEFAULT_AUTO_COMPACTION_SETTINGS);
    setMaxCapText('');
    setOaiPctText('');
  };

  return (
    <form className="settings-section compaction-settings-form" onSubmit={handleSave}>
      <section className="settings-group">
        <div className="settings-group-head">
          <div className="settings-group-head-text">
            <h3 className="settings-group-title">
              <Minimize2 size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />
              Context &amp; Auto-Compaction
            </h3>
            <p className="settings-group-desc">
              Automatically summarize long conversations into checkpoints before hitting model limits,
              including 3-tier overflow recovery for smaller OpenAI-compatible context windows.
            </p>
          </div>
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
        </div>

        <div className="settings-card">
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
                onChange={(e) => setDraft((p) => ({ ...p, enabled: e.target.checked }))}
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
                    onClick={() => setDraft((p) => ({ ...p, thresholdPercent: preset.value }))}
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
                  setDraft((p) => ({ ...p, thresholdPercent: Number(e.target.value) }))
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
                  setDraft((p) => ({ ...p, timing: e.target.value as AutoCompactionTiming }))
                }
              >
                <option value="both">Post-turn + pre-turn guard (Recommended)</option>
                <option value="pre_turn">Before next turn only</option>
                <option value="post_turn">After turn only</option>
              </select>
            </div>
          </div>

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
                  setDraft((p) => ({ ...p, recoverOnOverflow: e.target.checked }))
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
                  setDraft((p) => ({ ...p, autoRetryOnOverflow: e.target.checked }))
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
                  setDraft((p) => ({ ...p, preserveWorkContext: e.target.checked }))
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
                  setDraft((p) => ({ ...p, applyToSubagents: e.target.checked }))
                }
              />
            </div>
          </label>

          <details className="settings-disclosure">
            <summary>Advanced budgets &amp; custom instructions</summary>
            <div className="settings-disclosure-body">
              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-label">Reserve headroom tokens</div>
                  <div className="settings-row-help">
                    Minimum tokens reserved for compaction and the next reply (4,000–128,000; auto-clamped to ≤35% on smaller local models).
                  </div>
                </div>
                <div className="settings-row-control">
                  <input
                    type="number"
                    min={4000}
                    max={128000}
                    step={1000}
                    className="field-input"
                    aria-label="Reserve headroom tokens"
                    value={draft.reserveTokens}
                    onChange={(e) =>
                      setDraft((p) => ({
                        ...p,
                        reserveTokens: Number(e.target.value) || 24_000,
                      }))
                    }
                  />
                </div>
              </div>

              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-label">Optional soft token ceiling</div>
                  <div className="settings-row-help">
                    Compact even earlier on large 1M-window models (e.g. <code>250000</code>). Leave blank for percentage-only.
                  </div>
                </div>
                <div className="settings-row-control">
                  <input
                    type="number"
                    min={16000}
                    max={10000000}
                    step={10000}
                    className="field-input"
                    placeholder="No cap"
                    aria-label="Optional soft token ceiling"
                    value={maxCapText}
                    onChange={(e) => setMaxCapText(e.target.value)}
                  />
                </div>
              </div>

              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-label">OpenAI-compatible threshold override (%)</div>
                  <div className="settings-row-help">
                    Optional separate threshold (50–95%) applied only to custom OpenAI-compatible models.
                  </div>
                </div>
                <div className="settings-row-control">
                  <input
                    type="number"
                    min={50}
                    max={95}
                    step={1}
                    className="field-input"
                    placeholder={`${draft.thresholdPercent}%`}
                    aria-label="OpenAI-compatible threshold percentage"
                    value={oaiPctText}
                    onChange={(e) => setOaiPctText(e.target.value)}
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
                    setDraft((p) => ({ ...p, customInstructions: e.target.value }))
                  }
                />
              </div>
            </div>
          </details>
        </div>
      </section>

      <div className="settings-actions">
        {dirty && (
          <span className="settings-dirty-hint">
            <span className="settings-dirty-dot" aria-hidden="true" />
            Unsaved auto-compaction changes
          </span>
        )}
        <div className="settings-actions-btns">
          {dirty && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => {
                setDraft(saved);
                setMaxCapText(saved.maxContextTokens ? String(saved.maxContextTokens) : '');
                setOaiPctText(saved.openaiThresholdPercent ? String(saved.openaiThresholdPercent) : '');
              }}
            >
              Discard
            </button>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy || !dirty}>
            <Check size={14} />
            <span>{busy ? 'Saving…' : 'Save auto-compaction'}</span>
          </button>
        </div>
      </div>
    </form>
  );
}

import { memo, useMemo } from 'react';
import { AlertTriangle, ChevronRight, Loader2, Minimize2, Network, RotateCcw, Settings } from 'lucide-react';
import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  computeCacheHitRate,
  computeEffectiveCompactionBudget,
  effectiveSessionUsage,
  estimateSessionContextUsage,
  findModelDescriptor,
  type AntigravityAuthMethod,
  type ExecutionMode,
  type ModelDescriptor,
  type RuntimeStatus,
  type Session,
  type SessionAutoCompactionOverride,
} from '@graviton/shared';
import { formatDuration, formatTokens } from '../lib/format';
import { ModelIcon } from './ModelIcon';

const MODE_LABELS: Record<ExecutionMode, string> = {
  auto: 'Auto',
  default: 'Ask',
  'accept-edits': 'Accept edits',
  plan: 'Plan',
  turbo: 'Turbo (unrestricted)',
};

const AUTH_LABELS: Record<AntigravityAuthMethod, string> = {
  'oauth-personal': 'Google account',
  'oauth-business': 'Gemini Enterprise',
  'gemini-api-key': 'API key',
  'agent-platform': 'Agent Platform',
  'openai-compatible': 'OpenAI-compatible',
};

export interface ContextInspectorProps {
  session: Session | null;
  runtime: RuntimeStatus | null;
  models: ModelDescriptor[];
  onToggleUiGuidance: (enabled: boolean) => void;
  onCompactNow?: () => void;
  onChangeAutoCompaction?: (mode: SessionAutoCompactionOverride) => void;
  onResetCompactionBreaker?: () => void;
  onOpenSettings: () => void;
  /** Jump to the Swarm Board side panel, optionally focused on one worker. */
  onOpenSwarmBoard?: (workerId?: string) => void;
}

export const ContextInspector = memo(function ContextInspector({
  session,
  runtime,
  models,
  onToggleUiGuidance,
  onCompactNow,
  onChangeAutoCompaction,
  onResetCompactionBreaker,
  onOpenSettings,
  onOpenSwarmBoard,
}: ContextInspectorProps) {
  const turnMetrics = useMemo(() => {
    const turns = session?.turns ?? [];
    let completedCompactionsCount = 0;
    let lastCompaction: (typeof turns)[number]['compaction'];
    let hasCompletedUserTurn = false;
    let userChars = 0;
    let assistantChars = 0;
    let toolChars = 0;
    let lastAssistant: (typeof turns)[number] | undefined;
    let liveTurn: (typeof turns)[number] | undefined;
    const allSubagents: (typeof turns)[number]['subagents'] = [];

    for (let i = 0; i < turns.length; i += 1) {
      const t = turns[i]!;
      if (t.compaction && t.status === 'done') {
        completedCompactionsCount += 1;
        lastCompaction = t.compaction;
      }
      if (t.role === 'user') {
        if (t.status === 'done') hasCompletedUserTurn = true;
        userChars += t.content.length;
      } else if (t.role === 'assistant') {
        assistantChars += t.content.length + (t.thinking?.length ?? 0);
        lastAssistant = t;
        if (t.status === 'streaming') liveTurn = t;
      }
      for (const tc of t.toolCalls) {
        toolChars += (tc.output?.length ?? 0) + (tc.diff?.length ?? 0) + 120;
      }
      if (t.subagents.length > 0) {
        allSubagents.push(...t.subagents);
      }
    }

    return {
      completedCompactionsCount,
      lastCompaction,
      hasCompletedUserTurn,
      userChars,
      assistantChars,
      toolChars,
      lastAssistant,
      liveTurn,
      allSubagents,
    };
  }, [session?.turns]);

  if (!session) {
    return (
      <div className="inspector-body">
        <div className="inspector-empty">Open a session to see its usage and details.</div>
      </div>
    );
  }

  const modelMeta = findModelDescriptor(models, session.model);
  const {
    used: ctxUsed,
    size: ctxWindow,
    estimated: ctxEstimated,
  } = estimateSessionContextUsage(session, modelMeta?.contextWindow ?? 1_000_000);
  // Live totals = settled cumulative usage + the in-flight turn's streamed usage.
  const usage = effectiveSessionUsage(session);
  const isCompacting = session.status === 'compacting';
  const isLive =
    session.status === 'running' ||
    session.status === 'compacting' ||
    session.status === 'waiting_permission';
  const pct = Math.min(100, (ctxUsed / ctxWindow) * 100);
  const compactSettings = runtime?.autoCompaction ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
  const compactBudget = computeEffectiveCompactionBudget({
    contextWindow: ctxWindow,
    settings: compactSettings,
    isOpenAiModel: modelMeta?.provider === 'openai-compatible',
    sessionThresholdPercent: session.autoCompactionThresholdPercent,
  });
  const sessionCompactOverride: SessionAutoCompactionOverride = session.autoCompaction ?? 'inherit';
  const autoCompactActive =
    sessionCompactOverride === 'on' ||
    (sessionCompactOverride === 'inherit' && compactSettings.enabled);
  const {
    lastCompaction,
    hasCompletedUserTurn,
    userChars,
    assistantChars,
    toolChars,
    lastAssistant,
    allSubagents,
  } = turnMetrics;
  const completedCompactions = { length: turnMetrics.completedCompactionsCount };
  const canCompactNow = Boolean(onCompactNow) && !isLive && hasCompletedUserTurn;
  const totalInputTokens = usage.inputTokens + usage.cacheReadTokens;
  const cacheHit = computeCacheHitRate(usage.inputTokens, usage.cacheReadTokens) * 100;

  const systemBase = Math.max(400, Math.round((userChars + assistantChars + toolChars) * 0.22));
  const totalWeight = Math.max(1, userChars + assistantChars + toolChars + systemBase);
  const segUser = Math.round((userChars / totalWeight) * 100);
  const segAssistant = Math.round((assistantChars / totalWeight) * 100);
  const segTools = Math.round((toolChars / totalWeight) * 100);
  const segSystem = Math.max(0, 100 - segUser - segAssistant - segTools);

  const lastTokPerSec =
    lastAssistant?.usage && lastAssistant.durationSeconds && lastAssistant.durationSeconds > 0.1
      ? Math.round(
          (lastAssistant.usage.outputTokens + lastAssistant.usage.thinkingTokens) /
            lastAssistant.durationSeconds,
        )
      : undefined;
  const liveTurn = isLive ? turnMetrics.liveTurn : undefined;
  const liveTurnTokens = liveTurn?.usage
    ? liveTurn.usage.outputTokens + liveTurn.usage.thinkingTokens
    : undefined;

  const authMethod: AntigravityAuthMethod = runtime?.authMethod ?? 'oauth-personal';
  const isOpenAiModel = modelMeta?.provider === 'openai-compatible';
  const signInLabel =
    runtime && !runtime.agyInstalled
      ? 'Not installed'
      : isOpenAiModel
        ? `OpenAI-compatible (${modelMeta?.providerName || 'bridge'})`
        : AUTH_LABELS[authMethod];
  const lastTurnBits: string[] = [];
  if (lastAssistant) {
    if (lastTokPerSec !== undefined) lastTurnBits.push(`~${lastTokPerSec} tok/s`);
    lastTurnBits.push(formatDuration(lastAssistant.durationSeconds));
    const n = lastAssistant.toolCalls.length;
    lastTurnBits.push(`${n} tool call${n === 1 ? '' : 's'}`);
  }
  const liveBits: string[] = [];
  if (liveTurn) {
    if (liveTurnTokens !== undefined) liveBits.push(`${formatTokens(liveTurnTokens)} tokens`);
    const n = liveTurn.toolCalls.length;
    liveBits.push(`${n} tool call${n === 1 ? '' : 's'}`);
  }

  return (
    <div className="inspector-body ci">
      <section className="ci-card" aria-label="Token usage">
        <div className="ci-usage-top">
          <span className="ci-usage-num">
            {formatTokens(ctxUsed)}
            <span className="ci-usage-limit"> / {formatTokens(ctxWindow)}</span>
          </span>
          <span className="ci-usage-pct">
            {isLive && <span className="ci-live-dot" aria-hidden="true" />}
            {pct.toFixed(pct < 10 ? 1 : 0)}% used
          </span>
        </div>
        <div className="progress-track ci-track" title="Context window used">
          <div
            className={`progress-fill ${pct >= compactBudget.effectiveThresholdPercent ? 'warn' : ''} ${isLive ? 'live' : ''}`}
            style={{ width: `${pct > 0 ? Math.max(1.5, pct) : 0}%` }}
          />
          {autoCompactActive && (
            <span
              className="ci-threshold-tick"
              style={{ left: `${compactBudget.effectiveThresholdPercent}%` }}
              title={`Auto-compact threshold: ${compactBudget.effectiveThresholdPercent}% (${formatTokens(compactBudget.thresholdTokens)})`}
              aria-hidden="true"
            />
          )}
        </div>
        <div className="ci-quiet">
          User {segUser}% · Assistant {segAssistant}% · Tools {segTools}% · System {segSystem}%
          {ctxEstimated && isLive ? ' · estimated live' : ''}
        </div>

        {(onCompactNow || onChangeAutoCompaction) && (
          <div className="ci-compact-bar">
            {onCompactNow && (
              <button
                type="button"
                className="btn btn-ghost xs ci-compact-btn"
                disabled={!canCompactNow}
                onClick={onCompactNow}
                title={
                  isCompacting
                    ? 'Compacting conversation…'
                    : canCompactNow
                      ? 'Summarize conversation into a checkpoint now'
                      : 'Send at least one message and wait for idle to compact'
                }
              >
                {isCompacting ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <Minimize2 size={12} />
                )}
                <span>{isCompacting ? 'Compacting…' : 'Compact now'}</span>
              </button>
            )}
            {onChangeAutoCompaction && (
              <select
                className="field-select xs ci-compact-select"
                aria-label="Session auto-compaction mode"
                value={sessionCompactOverride}
                onChange={(e) =>
                  onChangeAutoCompaction(e.target.value as SessionAutoCompactionOverride)
                }
              >
                <option value="inherit">
                  Auto: {compactSettings.enabled ? `On (${compactBudget.effectiveThresholdPercent}%)` : 'Off'}
                </option>
                <option value="on">Auto: Always on ({compactBudget.effectiveThresholdPercent}%)</option>
                <option value="off">Auto: Off for chat</option>
              </select>
            )}
          </div>
        )}

        {completedCompactions.length > 0 && (
          <div className="ci-quiet ci-compact-history">
            Compacted {completedCompactions.length}×
            {lastCompaction?.beforeTokens &&
            lastCompaction?.afterTokens !== undefined &&
            lastCompaction.afterTokens < lastCompaction.beforeTokens
              ? ` · last freed ${Math.max(1, Math.round(((lastCompaction.beforeTokens - lastCompaction.afterTokens) / lastCompaction.beforeTokens) * 100))}%`
              : ''}
          </div>
        )}

        {session.compactionPausedReason && (
          <div className="ci-compact-breaker" role="alert">
            <AlertTriangle size={13} className="ci-compact-breaker-ico" />
            <div className="ci-compact-breaker-text">
              <span>{session.compactionPausedReason}</span>
              {onResetCompactionBreaker && (
                <button
                  type="button"
                  className="btn btn-ghost xs"
                  onClick={onResetCompactionBreaker}
                >
                  <RotateCcw size={11} />
                  <span>Resume auto-compact</span>
                </button>
              )}
            </div>
          </div>
        )}

        <dl className="ci-stats">
          <div>
            <dt>Input</dt>
            <dd>{formatTokens(totalInputTokens)}</dd>
          </div>
          <div>
            <dt>Output</dt>
            <dd>{formatTokens(usage.outputTokens)}</dd>
          </div>
          <div>
            <dt>Reasoning</dt>
            <dd>{formatTokens(usage.thinkingTokens)}</dd>
          </div>
          <div>
            <dt>Cache hit</dt>
            <dd className={cacheHit >= 50 ? 'text-ok' : ''}>{cacheHit.toFixed(0)}%</dd>
          </div>
        </dl>

        {liveTurn && (
          <div className="ci-quiet ci-lastturn ci-live">
            <span className="ci-live-dot" aria-hidden="true" />
            Running: {liveBits.join(' · ')}
            {session.liveUsageEstimated ? ' (estimated)' : ''}
          </div>
        )}
        {lastAssistant && (
          <div className="ci-quiet ci-lastturn">Last turn: {lastTurnBits.join(' · ')}</div>
        )}
      </section>

      <section className="ci-section">
        <h3 className="ci-heading">Goals</h3>
        <p className="ci-hint">
          For long tasks, send <code>/goal &lt;objective&gt;</code> and agy keeps working on it natively.
        </p>
      </section>

      {allSubagents.length > 0 && (
        <section className="ci-section">
          <h3 className="ci-heading">
            Subagents <span className="ci-count">{allSubagents.length}</span>
            {onOpenSwarmBoard && (
              <button
                type="button"
                className="ci-link"
                style={{ margin: 0, marginLeft: 'auto', padding: '2px 6px', fontSize: 11.5 }}
                title="Open the Swarm Board"
                onClick={() => onOpenSwarmBoard()}
              >
                <Network size={11} />
                <span>Open Swarm Board</span>
              </button>
            )}
          </h3>
          <ul className="ci-list">
            {allSubagents.map((sa) => {
              const clickable = Boolean(onOpenSwarmBoard);
              const body = (
                <>
                  <div className="ci-row-title">
                    {sa.role}
                    {sa.model && (
                      <span className="ci-mono-sub">
                        {' '}
                        <ModelIcon
                          model={sa.model}
                          provider={sa.modelProvider === 'google' ? 'google' : sa.providerName}
                          size={11}
                        />{' '}
                        {sa.model}
                      </span>
                    )}
                    {clickable && (
                      <Network
                        size={11}
                        style={{ marginLeft: 4, opacity: 0.55, verticalAlign: '-1px' }}
                        aria-hidden="true"
                      />
                    )}
                  </div>
                  {sa.summary && <div className="ci-row-help">{sa.summary}</div>}
                </>
              );
              return (
                <li key={sa.id} className="ci-list-item">
                  <span className={`status-dot status-${sa.status === 'done' ? 'idle' : sa.status}`} />
                  {clickable ? (
                    <button
                      type="button"
                      className="ci-list-main"
                      style={{
                        background: 'transparent',
                        border: 'none',
                        padding: 0,
                        margin: 0,
                        font: 'inherit',
                        color: 'inherit',
                        textAlign: 'left',
                        cursor: 'pointer',
                      }}
                      title={`Open ${sa.role} in Swarm Board`}
                      onClick={() => onOpenSwarmBoard?.(sa.id)}
                    >
                      {body}
                    </button>
                  ) : (
                    <div className="ci-list-main">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <details className="ci-details">
        <summary>
          <ChevronRight size={14} className="ci-chev" aria-hidden="true" />
          <span>Details</span>
        </summary>
        <dl className="ci-kv">
          <div>
            <dt>Mode</dt>
            <dd>{MODE_LABELS[session.mode] ?? session.mode}</dd>
          </div>
          {runtime?.accountTier && (
            <div>
              <dt>Plan</dt>
              <dd>{runtime.accountTier}</dd>
            </div>
          )}
          <div>
            <dt>agy version</dt>
            <dd>{runtime?.agyInstalled ? (runtime.agyVersion ?? 'installed') : 'not installed'}</dd>
          </div>
          <div>
            <dt>Sign-in</dt>
            <dd>{signInLabel}</dd>
          </div>
        </dl>
        <label className="ci-row">
          <span className="ci-row-text">
            <span className="ci-row-title">Visual reports</span>
            <span className="ci-row-help">
              Let replies include charts and tables. Applies when agy next starts for this session.
            </span>
          </span>
          <input
            type="checkbox"
            className="gc-switch"
            checked={session.injectUiGuidance !== false}
            onChange={(e) => onToggleUiGuidance(e.target.checked)}
          />
        </label>
      </details>

      <button type="button" className="ci-link" onClick={onOpenSettings}>
        <Settings size={14} />
        <span>Open settings</span>
      </button>
    </div>
  );
});

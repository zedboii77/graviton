import { memo } from 'react';
import { ChevronRight, Network, Settings } from 'lucide-react';
import {
  computeCacheHitRate,
  effectiveSessionUsage,
  estimateSessionContextUsage,
  findModelDescriptor,
  type AntigravityAuthMethod,
  type ExecutionMode,
  type ModelDescriptor,
  type RuntimeStatus,
  type Session,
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
  onOpenSettings: () => void;
  /** Jump to the Swarm Board side panel, optionally focused on one worker. */
  onOpenSwarmBoard?: (workerId?: string) => void;
}

export const ContextInspector = memo(function ContextInspector({
  session,
  runtime,
  models,
  onToggleUiGuidance,
  onOpenSettings,
  onOpenSwarmBoard,
}: ContextInspectorProps) {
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
  const isLive = session.status === 'running' || session.status === 'waiting_permission';
  const pct = Math.min(100, (ctxUsed / ctxWindow) * 100);
  const totalInputTokens = usage.inputTokens + usage.cacheReadTokens;
  const cacheHit = computeCacheHitRate(usage.inputTokens, usage.cacheReadTokens) * 100;

  // Rough composition of the conversation by source
  const userChars = session.turns
    .filter((t) => t.role === 'user')
    .reduce((acc, t) => acc + t.content.length, 0);
  const assistantChars = session.turns
    .filter((t) => t.role === 'assistant')
    .reduce((acc, t) => acc + t.content.length + (t.thinking?.length ?? 0), 0);
  const toolChars = session.turns.reduce(
    (acc, t) =>
      acc +
      t.toolCalls.reduce(
        (ta, tc) => ta + (tc.output?.length ?? 0) + (tc.diff?.length ?? 0) + 120,
        0,
      ),
    0,
  );
  const systemBase = Math.max(400, Math.round((userChars + assistantChars + toolChars) * 0.22));
  const totalWeight = Math.max(1, userChars + assistantChars + toolChars + systemBase);
  const segUser = Math.round((userChars / totalWeight) * 100);
  const segAssistant = Math.round((assistantChars / totalWeight) * 100);
  const segTools = Math.round((toolChars / totalWeight) * 100);
  const segSystem = Math.max(0, 100 - segUser - segAssistant - segTools);

  const lastAssistant = [...session.turns].reverse().find((t) => t.role === 'assistant');
  const lastTokPerSec =
    lastAssistant?.usage && lastAssistant.durationSeconds && lastAssistant.durationSeconds > 0.1
      ? Math.round(
          (lastAssistant.usage.outputTokens + lastAssistant.usage.thinkingTokens) /
            lastAssistant.durationSeconds,
        )
      : undefined;
  const liveTurn = isLive
    ? [...session.turns].reverse().find((t) => t.role === 'assistant' && t.status === 'streaming')
    : undefined;
  const liveTurnTokens = liveTurn?.usage
    ? liveTurn.usage.outputTokens + liveTurn.usage.thinkingTokens
    : undefined;

  const allSubagents = session.turns.flatMap((t) => t.subagents);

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
            className={`progress-fill ${pct >= 80 ? 'warn' : ''} ${isLive ? 'live' : ''}`}
            style={{ width: `${pct > 0 ? Math.max(1.5, pct) : 0}%` }}
          />
        </div>
        <div className="ci-quiet">
          User {segUser}% · Assistant {segAssistant}% · Tools {segTools}% · System {segSystem}%
          {ctxEstimated && isLive ? ' · estimated live' : ''}
        </div>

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

import { memo, useMemo } from 'react';
import { Loader2, Minimize2, RotateCcw, TriangleAlert } from 'lucide-react';
import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  computeCacheHitRate,
  computeEffectiveCompactionBudget,
  effectiveSessionUsage,
  estimateSessionContextUsage,
  findModelDescriptor,
  type AntigravityAuthMethod,
  type ExecutionMode,
  type MessageTurn,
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

const EFFORT_LABELS: Record<Session['effort'], string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Maximum',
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
  onCompactNow: () => void;
  onChangeAutoCompaction: (mode: SessionAutoCompactionOverride) => void;
  onResetCompactionBreaker: () => void;
  /** Open the Swarm section, optionally focused on one worker. */
  onOpenSwarmBoard: (workerId?: string) => void;
}

const CHARS_PER_TOKEN = 4;

/** Rough tokens written by each side since the last compaction, which replaced everything before it. */
function estimateWritten(turns: MessageTurn[]) {
  const start = turns.map((t) => Boolean(t.compaction && t.status === 'done')).lastIndexOf(true);
  let you = 0;
  let replies = 0;
  let tools = 0;
  for (const t of turns.slice(Math.max(0, start))) {
    if (t.role === 'user') you += t.content.length;
    else replies += t.content.length + (t.thinking?.length ?? 0);
    for (const c of t.toolCalls) tools += (c.output?.length ?? 0) + (c.diff?.length ?? 0);
  }
  return { you: you / CHARS_PER_TOKEN, replies: replies / CHARS_PER_TOKEN, tools: tools / CHARS_PER_TOKEN };
}

/** Split the tokens in use. What the visible text does not explain is instructions, tools and files. */
function splitContext(used: number, written: ReturnType<typeof estimateWritten>) {
  const known = written.you + written.replies + written.tools;
  const scale = known > used ? used / known : 1;
  return [
    { id: 'tools', label: 'Tool results', tokens: written.tools * scale },
    { id: 'replies', label: 'Replies and reasoning', tokens: written.replies * scale },
    { id: 'you', label: 'Your messages', tokens: written.you * scale },
    { id: 'system', label: 'Instructions, tools and the rest', tokens: Math.max(0, used - known) },
  ];
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const percent = (n: number) => (n > 0 && n < 1 ? '<1%' : `${Math.round(n)}%`);

export const ContextInspector = memo(function ContextInspector({
  session,
  runtime,
  models,
  onToggleUiGuidance,
  onCompactNow,
  onChangeAutoCompaction,
  onResetCompactionBreaker,
  onOpenSwarmBoard,
}: ContextInspectorProps) {
  const history = useMemo(() => {
    const turns = session?.turns ?? [];
    const compactions = turns.filter((t) => t.compaction && t.status === 'done');
    const replies = turns.filter((t) => t.role === 'assistant');
    return {
      written: estimateWritten(turns),
      compactions: compactions.length,
      lastCompaction: compactions.at(-1)?.compaction,
      hasExchange: turns.some((t) => t.role === 'user' && t.status === 'done'),
      streaming: replies.filter((t) => t.status === 'streaming').at(-1),
      lastDone: replies.filter((t) => t.status !== 'streaming').at(-1),
      subagents: turns.flatMap((t) => t.subagents),
    };
  }, [session?.turns]);

  if (!session) {
    return (
      <div className="ctx">
        <p className="ctx-empty">Open a session to see its context.</p>
      </div>
    );
  }

  const model = findModelDescriptor(models, session.model);
  const context = estimateSessionContextUsage(session, model?.contextWindow ?? 1_000_000);
  const usage = effectiveSessionUsage(session);
  const isCompacting = session.status === 'compacting';
  const isBusy = isCompacting || session.status === 'running' || session.status === 'waiting_permission';
  const parts = splitContext(context.used, history.written);
  const full = Math.min(100, Math.max(0, (context.used / context.size) * 100));

  const settings = runtime?.autoCompaction ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
  const { effectiveThresholdPercent: threshold } = computeEffectiveCompactionBudget({
    contextWindow: context.size,
    settings,
    isOpenAiModel: model?.provider === 'openai-compatible',
    sessionThresholdPercent: session.autoCompactionThresholdPercent,
  });
  const override = session.autoCompaction ?? 'inherit';
  const autoCompacts = override === 'on' || (override === 'inherit' && settings.enabled);

  const cacheHit = computeCacheHitRate(usage.inputTokens, usage.cacheReadTokens) * 100;
  const { lastCompaction, streaming, lastDone, subagents } = history;
  const freed =
    lastCompaction?.beforeTokens && lastCompaction.afterTokens !== undefined
      ? Math.round((1 - lastCompaction.afterTokens / lastCompaction.beforeTokens) * 100)
      : 0;
  const compactNote = isCompacting
    ? 'Summarizing the conversation so far.'
    : isBusy
      ? 'You can compact once this turn finishes.'
      : !history.hasExchange
        ? 'There is nothing to compact yet.'
        : history.compactions > 0
          ? `Compacted ${count(history.compactions, 'time')}${freed > 0 ? `. The last one freed ${freed}%.` : '.'}`
          : 'Compacting replaces older messages with a summary to free up space.';

  const doneTokens = lastDone?.usage ? lastDone.usage.outputTokens + lastDone.usage.thinkingTokens : 0;
  const lastReply = lastDone && [
    lastDone.durationSeconds !== undefined && `Last reply took ${formatDuration(lastDone.durationSeconds)}`,
    doneTokens > 0 &&
      (lastDone.durationSeconds ?? 0) > 0.1 &&
      `${Math.round(doneTokens / lastDone.durationSeconds!)} tokens a second`,
    lastDone.toolCalls.length > 0 && count(lastDone.toolCalls.length, 'tool call'),
  ];

  const facts: Array<[string, string | undefined]> = [
    ['Model', model?.label ?? session.model],
    ['Effort', EFFORT_LABELS[session.effort]],
    ['Mode', MODE_LABELS[session.mode] ?? session.mode],
    ['Folder', session.cwd],
    ['Plan', model?.provider === 'claude' ? undefined : runtime?.accountTier],
    [
      'Sign-in',
      model?.provider === 'openai-compatible'
        ? `OpenAI-compatible${model.providerName ? ` (${model.providerName})` : ''}`
        : model?.provider === 'claude'
          ? (model.providerName ?? 'Claude')
        : runtime?.agyInstalled
          ? AUTH_LABELS[runtime.authMethod ?? 'oauth-personal']
          : undefined,
    ],
    model?.provider === 'claude'
      ? ['Claude', runtime?.claudeProvider?.version]
      : ['agy', runtime ? (runtime.agyInstalled ? (runtime.agyVersion?.replace(/^agy\s+/, '') ?? 'Installed') : 'Not installed') : undefined],
  ];

  return (
    <div className="ctx">
      <section aria-label="Context window">
        <p className="ctx-total">
          <strong>{formatTokens(context.used)}</strong>
          of {formatTokens(context.size)} tokens in context
        </p>
        <div
          className="ctx-bar"
          role="meter"
          aria-label="Context window used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(full)}
        >
          {context.used > 0 && (
            <div className="ctx-fill" style={{ width: `${full}%` }}>
              {/* Too short to tell colours apart below this */}
              {full >= 8 &&
                parts.map((p) => (
                  <span key={p.id} className={`ctx-part is-${p.id}`} style={{ flexGrow: p.tokens }} />
                ))}
            </div>
          )}
          {autoCompacts && <span className="ctx-mark" style={{ left: `${threshold}%` }} />}
        </div>
        <div className="ctx-scale">
          <span className={autoCompacts && full >= threshold * 0.9 ? 'is-near' : ''}>{percent(full)} full</span>
          <span>{autoCompacts ? `Compacts at ${threshold}%` : 'Automatic compaction is off'}</span>
        </div>
      </section>

      {context.used > 0 && (
        <section>
          <h3>
            What fills it <small>Estimated from text length</small>
          </h3>
          <ul className="ctx-parts">
            {parts.map((p) => (
              <li key={p.id}>
                <span className={`ctx-part is-${p.id}`} aria-hidden="true" />
                <span>{p.label}</span>
                <span>~{formatTokens(p.tokens)}</span>
                <span>{percent((p.tokens / context.used) * 100)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h3>Free up space</h3>
        <div className="ctx-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={isBusy || !history.hasExchange}
            onClick={onCompactNow}
          >
            {isCompacting ? <Loader2 size={14} className="spin" /> : <Minimize2 size={14} />}
            {isCompacting ? 'Compacting…' : 'Compact now'}
          </button>
          <label>
            <select
              className="field-select"
              aria-label="Automatic compaction in this session"
              value={override}
              onChange={(e) => onChangeAutoCompaction(e.target.value as SessionAutoCompactionOverride)}
            >
              <option value="inherit">Automatic: default ({settings.enabled ? 'on' : 'off'})</option>
              <option value="on">Automatic: on</option>
              <option value="off">Automatic: off</option>
            </select>
          </label>
        </div>
        <p className="ctx-note">{compactNote}</p>
        {session.compactionPausedReason && (
          <div className="ctx-alert" role="alert">
            <TriangleAlert size={15} aria-hidden="true" />
            <div>
              <p>{session.compactionPausedReason}</p>
              <button type="button" className="btn btn-ghost" onClick={onResetCompactionBreaker}>
                <RotateCcw size={13} />
                Resume automatic compaction
              </button>
            </div>
          </div>
        )}
      </section>

      <section>
        <h3>
          Tokens used <small>Whole session</small>
        </h3>
        <dl className="ctx-stats">
          <div>
            <dt>Input</dt>
            <dd>{formatTokens(usage.inputTokens + usage.cacheReadTokens)}</dd>
          </div>
          <div>
            <dt>Output</dt>
            <dd>{formatTokens(usage.outputTokens)}</dd>
          </div>
          <div>
            <dt>Reasoning</dt>
            <dd>{formatTokens(usage.thinkingTokens)}</dd>
          </div>
          <div title="Share of the input that was read from cache">
            <dt>Cached</dt>
            <dd>{percent(cacheHit)}</dd>
          </div>
        </dl>
        {isBusy && streaming ? (
          <p className="ctx-live" role="status">
            <span className={`session-ball is-${session.status}`} aria-hidden="true" />
            {session.status === 'waiting_permission' ? 'Waiting for your approval' : 'Working'}
            {streaming.toolCalls.length > 0 && `, ${count(streaming.toolCalls.length, 'tool call')} so far`}
          </p>
        ) : (
          lastReply && <p className="ctx-note">{lastReply.filter(Boolean).join(', ')}</p>
        )}
      </section>

      {subagents.length > 0 && (
        <section>
          <h3>
            Subagents <small>{subagents.length}</small>
          </h3>
          <ul className="ctx-agents">
            {subagents.map((agent) => (
              <li key={agent.id}>
                <button type="button" title={`Open ${agent.role} in Swarm`} onClick={() => onOpenSwarmBoard(agent.id)}>
                  <span
                    className={`session-ball is-${agent.status === 'done' ? 'idle' : agent.status}`}
                    role="img"
                    aria-label={agent.status}
                  />
                  <span>{agent.role}</span>
                  {agent.model && (
                    <small>
                      <ModelIcon
                        model={agent.model}
                        provider={agent.modelProvider === 'google' ? 'google' : agent.providerName}
                        size={12}
                      />
                      {agent.model}
                    </small>
                  )}
                  {agent.summary && <p>{agent.summary}</p>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h3>This session</h3>
        <dl className="ctx-facts">
          {facts.map(
            ([label, value]) =>
              value && (
                <div key={label} style={{ display: 'contents' }}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ),
          )}
        </dl>
      </section>

      <section>
        <label className="ctx-switch">
          <span>
            Visual reports
            <span>Let replies include charts and tables. Applies the next time agy starts for this session.</span>
          </span>
          <input
            type="checkbox"
            className="gc-switch"
            checked={session.injectUiGuidance !== false}
            onChange={(e) => onToggleUiGuidance(e.target.checked)}
          />
        </label>
        <p className="ctx-note">
          For long tasks, send <code>/goal</code> followed by what you want, and agy keeps working towards it.
        </p>
      </section>
    </div>
  );
});

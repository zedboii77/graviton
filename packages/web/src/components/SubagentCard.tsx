import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileEdit,
  FileText,
  GitBranch,
  Loader2,
  Network,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { SubagentActivity, SubagentWorkerDetail, ToolCallItem } from '@graviton/shared';
import { api } from '../lib/api';
import { formatDuration, formatTokens } from '../lib/format';
import { MarkdownView } from '../lib/markdown';
import { useTimelineExpanded } from '../lib/timeline-ui-state';
import { ModelIcon } from './ModelIcon';

const WorkerTurnThinking = React.memo(function WorkerTurnThinking({
  sessionId,
  itemKey,
  thinking,
  autoExpandReasoning = false,
}: {
  sessionId: string;
  itemKey: string;
  thinking: string;
  autoExpandReasoning?: boolean;
}) {
  const [open, setOpen] = useTimelineExpanded(sessionId, itemKey, autoExpandReasoning);
  return (
    <details
      className="sw-turn-thinking"
      open={open}
      onToggle={(e) => {
        if (e.currentTarget.open !== open) {
          setOpen(e.currentTarget.open);
        }
      }}
    >
      <summary>Reasoning</summary>
      <pre className="oc-act-pre oc-act-thinking-pre">{thinking}</pre>
    </details>
  );
});

const WorkerToolRow = React.memo(function WorkerToolRow({
  sessionId,
  itemKey,
  tool,
  onOpenFile,
}: {
  sessionId: string;
  itemKey: string;
  tool: ToolCallItem;
  onOpenFile: (path: string, line?: number) => void;
}) {
  const [open, setOpen] = useTimelineExpanded(sessionId, itemKey);
  const hasDetails = Boolean(tool.diff || tool.output || tool.error);

  const icon =
    tool.kind === 'edit' ? (
      <FileEdit size={12} className="oc-tool-ico oc-tool-ico-edit" />
    ) : tool.kind === 'command' ? (
      <Terminal size={12} className="oc-tool-ico oc-tool-ico-cmd" />
    ) : tool.kind === 'search' ? (
      <Search size={12} className="oc-tool-ico oc-tool-ico-search" />
    ) : tool.kind === 'read' ? (
      <FileText size={12} className="oc-tool-ico oc-tool-ico-read" />
    ) : (
      <Wrench size={12} className="oc-tool-ico oc-tool-ico-other" />
    );

  return (
    <div className="sw-tool-row">
      <button
        type="button"
        className={`sw-tool-head${hasDetails ? '' : ' static'}`}
        disabled={!hasDetails}
        onClick={() => hasDetails && setOpen((v) => !v)}
      >
        <span className="sw-tool-ico">{icon}</span>
        <span className="sw-tool-title">{tool.title || tool.name}</span>
        {tool.filePath && (
          <span className="sw-tool-path" title={tool.filePath}>
            {tool.filePath}
          </span>
        )}
        <span className="sw-tool-status">
          {tool.status === 'running' ? (
            <Loader2 size={11} className="spin" />
          ) : tool.status === 'error' || tool.status === 'denied' ? (
            <XCircle size={11} className="text-danger" />
          ) : (
            <Check size={11} className="oc-act-done-icon" />
          )}
        </span>
      </button>
      {open && hasDetails && (
        <div className="sw-tool-body">
          {tool.filePath && (
            <button
              type="button"
              className="oc-link-btn"
              onClick={() => onOpenFile(tool.filePath!)}
            >
              {tool.filePath}
            </button>
          )}
          {tool.diff && (
            <pre className="oc-act-diff">
              {tool.diff.split('\n').map((line, idx) => (
                <div
                  key={idx}
                  className={
                    line.startsWith('+') && !line.startsWith('+++')
                      ? 'diff-inline-add'
                      : line.startsWith('-') && !line.startsWith('---')
                        ? 'diff-inline-del'
                        : line.startsWith('@@')
                          ? 'diff-inline-hunk'
                          : ''
                  }
                >
                  {line}
                </div>
              ))}
            </pre>
          )}
          {tool.output && !tool.diff && <pre className="oc-act-pre">{tool.output}</pre>}
          {tool.error && (
            <div className="tool-error-box">
              <strong>{tool.error.type}:</strong> {tool.error.message}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export interface SubagentCardProps {
  sessionId: string;
  turnId?: string;
  subagent: SubagentActivity;
  onOpenFile: (path: string, line?: number) => void;
  /** Jump to this worker in the Swarm Board side panel. */
  onOpenInSwarmBoard?: (workerId: string) => void;
  autoExpandReasoning?: boolean;
}

export const SubagentCard = React.memo(function SubagentCard({
  sessionId,
  turnId,
  subagent: sa,
  onOpenFile,
  onOpenInSwarmBoard,
  autoExpandReasoning = false,
}: SubagentCardProps) {
  const scopeKey = turnId ? `subagent:${turnId}:${sa.id}` : `subagent:${sa.id}`;
  const [expanded, setExpanded] = useTimelineExpanded(sessionId, scopeKey);
  const [detail, setDetail] = useState<SubagentWorkerDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [killing, setKilling] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const isManaged = Boolean(sa.managed || sa.hasTranscript);
  const isActive = sa.status === 'running' || sa.status === 'waiting';

  const reqSeqRef = useRef(0);
  const hasDetailRef = useRef(false);
  hasDetailRef.current = detail !== null;

  useEffect(() => {
    if (sa.status !== 'running') return;
    let timer: number | null = null;
    const start = () => {
      if (timer !== null) return;
      setNowTick(Date.now());
      timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    };
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop();
      else start();
    };
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      start();
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [sa.status]);

  const fetchDetail = useCallback(async () => {
    if (!isManaged) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await api.getSubagentWorkerDetail(sessionId, sa.id);
      if (seq !== reqSeqRef.current) return;
      setDetail(data);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : 'Unable to load worker transcript.');
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [isManaged, sessionId, sa.id]);

  useEffect(() => {
    if (!expanded) {
      // Release large worker transcripts from browser memory when collapsed
      reqSeqRef.current += 1;
      setDetail(null);
      return;
    }
    if (!isManaged) return;
    const delay = hasDetailRef.current ? 350 : 0;
    const timer = window.setTimeout(() => {
      void fetchDetail();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [expanded, isManaged, sa.status, sa.toolCallCount, fetchDetail]);

  const handleKill = async (removeWorktree = false) => {
    if (killing) return;
    setKilling(true);
    try {
      await api.killSubagentWorker(sessionId, sa.id, { removeWorktree });
      if (expanded) {
        void fetchDetail();
      }
    } catch {
      // Ignore if worker already stopped
    } finally {
      setKilling(false);
    }
  };

  if (!isManaged) {
    return (
      <div className="oc-act-row">
        <div className="oc-act-row-head static">
          <span className="oc-act-row-icon">
            <Bot size={13} className="oc-tool-ico oc-tool-ico-agent" />
          </span>
          <span className="oc-act-label">{sa.role}</span>
          {sa.model && (
            <span className="oc-badge">
              <ModelIcon
                model={sa.model}
                provider={sa.modelProvider === 'google' ? 'google' : sa.providerName}
                size={11}
              />
              {sa.model}
            </span>
          )}
          <span className="oc-act-desc">{sa.summary || sa.typeName}</span>
          <span className="oc-act-meta">
            {sa.status === 'running' ? (
              <Loader2 size={12} className="spin" />
            ) : sa.status === 'error' ? (
              <AlertCircle size={12} className="text-danger" />
            ) : sa.status === 'canceled' ? (
              <XCircle size={12} className="text-warn" />
            ) : (
              <CheckCircle2 size={12} className="text-ok" />
            )}
            {onOpenInSwarmBoard && (
              <button
                type="button"
                className="icon-btn xs"
                title="Open in Swarm Board"
                aria-label={`Open ${sa.role} in Swarm Board`}
                onClick={() => onOpenInSwarmBoard(sa.id)}
              >
                <Network size={11} />
              </button>
            )}
          </span>
        </div>
      </div>
    );
  }

  const elapsedSeconds = Math.max(
    0,
    ((sa.finishedAt ?? (sa.status === 'running' ? nowTick : sa.startedAt)) - sa.startedAt) / 1000,
  );
  const workerTitle =
    sa.workerName && sa.role && sa.role.toLowerCase() !== sa.workerName.toLowerCase()
      ? `${sa.workerName} · ${sa.role}`
      : sa.workerName || sa.role;
  const modelChip = sa.providerName && sa.model ? `${sa.providerName} · ${sa.model}` : sa.model;
  const activityLine = sa.currentStep || sa.error || sa.summary;

  return (
    <div className={`oc-act-row sw-card sw-status-${sa.status}`}>
      <div className="sw-card-head-wrap">
        <button
          type="button"
          className="oc-act-row-head sw-card-head"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="oc-act-row-icon">
            <span className="oc-act-icon-rest">
              <Bot size={13} className="oc-tool-ico oc-tool-ico-agent" />
            </span>
            <span className="oc-act-icon-hover">
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </span>
          </span>

          <span className="oc-act-label sw-worker-name">{workerTitle}</span>

          {modelChip && (
            <span
              className={`sw-chip sw-chip-model${sa.modelProvider === 'google' || /^google\b/i.test(sa.providerName || '') ? ' sw-chip-google' : ''}`}
            >
              <ModelIcon
                model={sa.model}
                provider={sa.modelProvider === 'google' ? 'google' : sa.providerName}
                size={11}
              />
              {modelChip}
            </span>
          )}

          {sa.workspaceMode === 'worktree' && sa.worktreeBranch && (
            <span className="sw-chip sw-chip-branch" title={sa.worktreePath || sa.worktreeBranch}>
              <GitBranch size={11} />
              <span>{sa.worktreeBranch}</span>
            </span>
          )}

          <span className="sw-head-spacer" />

          <span className="oc-act-meta sw-head-meta">
            {sa.usage && sa.usage.totalTokens > 0 && (
              <span className="sw-meta-pill">{formatTokens(sa.usage.totalTokens)} tok</span>
            )}
            {elapsedSeconds > 0 && (
              <span className="sw-meta-pill">
                <Clock size={11} />
                {formatDuration(elapsedSeconds)}
              </span>
            )}
            {sa.status === 'running' && (
              <span className="sw-status-pill running">
                <Loader2 size={11} className="spin" />
                <span>Running</span>
              </span>
            )}
            {sa.status === 'waiting' && (
              <span className="sw-status-pill waiting">
                <span>Waiting</span>
              </span>
            )}
            {sa.status === 'done' && <CheckCircle2 size={13} className="text-ok" />}
            {sa.status === 'error' && <AlertCircle size={13} className="text-danger" />}
            {sa.status === 'canceled' && <XCircle size={13} className="text-warn" />}
          </span>
        </button>

        {isActive && (
          <button
            type="button"
            className="icon-btn xs sw-kill-btn"
            disabled={killing}
            title={sa.status === 'running' ? 'Stop worker' : 'Close idle worker'}
            aria-label={`Stop worker ${sa.workerName || sa.role}`}
            onClick={(e) => {
              e.stopPropagation();
              void handleKill(false);
            }}
          >
            <Square size={11} />
          </button>
        )}
        {onOpenInSwarmBoard && (
          <button
            type="button"
            className="icon-btn xs"
            title="Open in Swarm Board"
            aria-label={`Open ${sa.workerName || sa.role} in Swarm Board`}
            onClick={(e) => {
              e.stopPropagation();
              onOpenInSwarmBoard(sa.id);
            }}
          >
            <Network size={11} />
          </button>
        )}
      </div>

      {activityLine && (
        <div className="sw-activity-line" title={activityLine}>
          {activityLine}
        </div>
      )}

      {expanded && (
        <div className="oc-act-body sw-transcript">
          <div className="sw-transcript-bar">
            <span className="sw-transcript-meta">
              {sa.presetId ? `Preset: ${sa.presetId}` : 'Default worker'}
              {sa.effort ? ` · ${sa.effort}` : ''}
              {sa.toolCallCount ? ` · ${sa.toolCallCount} tool call${sa.toolCallCount === 1 ? '' : 's'}` : ''}
            </span>
            <div className="sw-transcript-actions">
              <button
                type="button"
                className="btn btn-ghost xs"
                disabled={loading}
                onClick={() => void fetchDetail()}
              >
                <RefreshCw size={11} className={loading ? 'spin' : ''} />
                <span>Refresh</span>
              </button>
              {isActive && sa.worktreePath && (
                <button
                  type="button"
                  className="btn btn-ghost xs"
                  disabled={killing}
                  onClick={() => void handleKill(true)}
                >
                  <Trash2 size={11} />
                  <span>Stop &amp; clean worktree</span>
                </button>
              )}
            </div>
          </div>

          {detail?.gitSummary &&
            (detail.gitSummary.changedFiles.length > 0 || detail.gitSummary.diffStat) && (
              <div className="sw-git-summary">
                <div className="sw-git-summary-head">
                  <GitBranch size={12} />
                  <strong>{detail.gitSummary.branch || 'Worktree changes'}</strong>
                  <span>
                    {detail.gitSummary.changedFiles.length} file
                    {detail.gitSummary.changedFiles.length === 1 ? '' : 's'}
                  </span>
                </div>
                {detail.gitSummary.changedFiles.length > 0 && (
                  <div className="sw-git-files">
                    {detail.gitSummary.changedFiles.map((file) => (
                      <button
                        key={file}
                        type="button"
                        className="sw-file-chip"
                        onClick={() => onOpenFile(file)}
                      >
                        {file}
                      </button>
                    ))}
                  </div>
                )}
                {detail.gitSummary.diffStat && (
                  <pre className="oc-act-pre sw-git-stat">{detail.gitSummary.diffStat}</pre>
                )}
              </div>
            )}

          {loading && !detail && (
            <div className="oc-act-loading">
              <Loader2 size={12} className="spin" />
              <span>Loading worker transcript…</span>
            </div>
          )}

          {loadError && <div className="tool-error-box">{loadError}</div>}

          {detail && detail.turns.length === 0 && (
            <div className="oc-act-loading">No turns recorded yet.</div>
          )}

          {detail &&
            detail.turns.map((turn, idx) => (
              <div key={idx} className="sw-turn">
                <div className="sw-turn-head">
                  <span className="sw-turn-badge">Turn {idx + 1}</span>
                  <span className="sw-turn-prompt" title={turn.prompt}>
                    {turn.prompt.split('\n')[0]}
                  </span>
                </div>

                {turn.thinking && turn.thinking.trim() && (
                  <WorkerTurnThinking
                    sessionId={sessionId}
                    itemKey={`${scopeKey}:t${idx}:thinking`}
                    thinking={turn.thinking.trim()}
                    autoExpandReasoning={autoExpandReasoning}
                  />
                )}

                {turn.toolCalls.length > 0 && (
                  <div className="sw-turn-tools">
                    {turn.toolCalls.map((tc) => (
                      <WorkerToolRow
                        key={tc.id}
                        sessionId={sessionId}
                        itemKey={`${scopeKey}:t${idx}:tool:${tc.id}`}
                        tool={tc}
                        onOpenFile={onOpenFile}
                      />
                    ))}
                  </div>
                )}

                {turn.response && (
                  <div className="sw-turn-response">
                    <MarkdownView
                      content={turn.response}
                      streaming={turn.status === 'running'}
                      onOpenFile={onOpenFile}
                      persistenceSessionId={sessionId}
                      persistencePrefix={`${scopeKey}:t${idx}`}
                    />
                  </div>
                )}

                {turn.error && <div className="tool-error-box">{turn.error}</div>}
              </div>
            ))}
        </div>
      )}
    </div>
  );
});

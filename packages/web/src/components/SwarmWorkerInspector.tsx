import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileEdit,
  FileText,
  GitBranch,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Square,
  Terminal,
  Trash2,
  Wrench,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  ModelDescriptor,
  SwarmPresetOption,
  SwarmSnapshot,
  SwarmTranscriptStep,
  SwarmWorker,
  SwarmWorkerDetail,
  SwarmWorkerStatus,
  ToolCallItem,
} from '@graviton/shared';
import { api } from '../lib/api';
import { formatDuration, formatTokens } from '../lib/format';
import { MarkdownView } from '../lib/markdown';
import { ModelIcon } from './ModelIcon';
import { SwarmWorkerWorkingBar } from './AgentWorkingBar';

const STATUS_LABEL: Record<SwarmWorkerStatus, string> = {
  running: 'Running',
  waiting: 'Waiting',
  done: 'Done',
  error: 'Error',
  canceled: 'Canceled',
  stopped: 'Stopped',
  killed: 'Killed',
};

const STATUS_TONE: Record<SwarmWorkerStatus, string> = {
  running: 'running',
  waiting: 'waiting',
  done: 'done',
  error: 'error',
  canceled: 'muted',
  stopped: 'muted',
  killed: 'muted',
};

export function SwarmStatusIcon({ status, size = 12 }: { status: SwarmWorkerStatus; size?: number }) {
  if (status === 'running') return <Loader2 size={size} className="spin" />;
  if (status === 'waiting') return <Clock size={size} />;
  if (status === 'done') return <CheckCircle2 size={size} className="text-ok" />;
  if (status === 'error') return <AlertCircle size={size} className="text-danger" />;
  return <XCircle size={size} className="swb-muted-icon" />;
}

function autoGrow(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
}

/** Colourised unified diff. Keeps hunk headers and adds/deletes readable. */
const DiffBlock = React.memo(function DiffBlock({ diff }: { diff: string }) {
  return (
    <pre className="swb-diff">
      {diff.split('\n').map((line, idx) => {
        let cls = '';
        if (line.startsWith('@@')) cls = 'diff-inline-hunk';
        else if (line.startsWith('+') && !line.startsWith('+++')) cls = 'diff-inline-add';
        else if (line.startsWith('-') && !line.startsWith('---')) cls = 'diff-inline-del';
        else if (
          line.startsWith('diff ') ||
          line.startsWith('index ') ||
          line.startsWith('+++') ||
          line.startsWith('---')
        )
          cls = 'swb-diff-meta';
        return (
          <div key={idx} className={cls}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
});

const ToolRow = React.memo(function ToolRow({
  tool,
  onOpenFile,
}: {
  tool: ToolCallItem;
  onOpenFile: (path: string, line?: number) => void;
}) {
  const [open, setOpen] = useState(false);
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
    <div className="swb-tool">
      <button
        type="button"
        className={`swb-tool-head${hasDetails ? '' : ' static'}`}
        disabled={!hasDetails}
        aria-expanded={hasDetails ? open : undefined}
        onClick={() => hasDetails && setOpen((v) => !v)}
      >
        <span className="swb-tool-chev">
          {hasDetails ? open ? <ChevronDown size={11} /> : <ChevronRight size={11} /> : null}
        </span>
        {icon}
        <span className="swb-tool-title">{tool.title || tool.name}</span>
        {tool.filePath && (
          <span className="swb-tool-path" title={tool.filePath}>
            {tool.filePath}
          </span>
        )}
        <span className="swb-tool-status">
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
        <div className="swb-tool-body">
          {tool.filePath && (
            <button type="button" className="oc-link-btn" onClick={() => onOpenFile(tool.filePath!)}>
              {tool.filePath}
            </button>
          )}
          {tool.diff && <DiffBlock diff={tool.diff} />}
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

const NativeStep = React.memo(function NativeStep({
  step,
  autoExpandReasoning = false,
}: {
  step: SwarmTranscriptStep;
  autoExpandReasoning?: boolean;
}) {
  const [thinkingOverride, setThinkingOverride] = useState<boolean | undefined>(undefined);
  const openThinking = thinkingOverride ?? autoExpandReasoning;
  return (
    <div className="swb-step">
      <div className="swb-step-head">
        <span className="swb-step-idx">#{step.index}</span>
        <span className="swb-step-type">{step.type}</span>
        {step.model && (
          <span className="swb-chip">
            <ModelIcon model={step.model} size={10} />
            {step.model}
          </span>
        )}
        {step.status && <span className="swb-chip swb-chip-quiet">{step.status}</span>}
        <span className="swb-step-spacer" />
        {step.usage && step.usage.totalTokens > 0 && (
          <span className="swb-step-usage">{formatTokens(step.usage.totalTokens)} tok</span>
        )}
      </div>
      {step.thinking && step.thinking.trim() && (
        <div className="swb-thinking">
          <button
            type="button"
            className="swb-thinking-toggle"
            onClick={() =>
              setThinkingOverride((prev) => {
                const next = !(prev ?? autoExpandReasoning);
                return next === autoExpandReasoning ? undefined : next;
              })
            }
            aria-expanded={openThinking}
          >
            {openThinking ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>Reasoning</span>
          </button>
          {openThinking && <pre className="oc-act-pre oc-act-thinking-pre">{step.thinking.trim()}</pre>}
        </div>
      )}
      {step.content && (
        <div className="swb-md">
          <MarkdownView content={step.content} compact />
        </div>
      )}
      {step.toolCalls && step.toolCalls.length > 0 && (
        <div className="swb-step-tools">
          {step.toolCalls.map((tc, idx) => (
            <div key={`${step.index}-${idx}`} className="swb-step-tool">
              <Wrench size={11} className="oc-tool-ico oc-tool-ico-other" />
              <span className="swb-step-tool-name">{tc.name}</span>
              {tc.title && <span className="swb-step-tool-title">{tc.title}</span>}
              {tc.status && <span className="swb-chip swb-chip-quiet">{tc.status}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

const InspectorTurnThinking = React.memo(function InspectorTurnThinking({
  thinking,
  autoExpandReasoning = false,
}: {
  thinking: string;
  autoExpandReasoning?: boolean;
}) {
  const [override, setOverride] = useState<boolean | undefined>(undefined);
  const open = override ?? autoExpandReasoning;
  return (
    <details
      className="swb-thinking"
      open={open}
      onToggle={(e) => {
        const next = e.currentTarget.open;
        if (next !== open) {
          setOverride(next === autoExpandReasoning ? undefined : next);
        }
      }}
    >
      <summary>Reasoning</summary>
      <pre className="oc-act-pre oc-act-thinking-pre">{thinking}</pre>
    </details>
  );
});

export interface SwarmWorkerInspectorProps {
  sessionId: string;
  worker: SwarmWorker;
  /** Shown as `← Roster` in single-column layouts. */
  onBack?: () => void;
  onOpenFile: (path: string, line?: number) => void;
  onRefresh?: () => void;
  onNotice?: (message: string, tone?: 'ok' | 'error') => void;
  onSnapshotUpdate?: (snapshot: SwarmSnapshot) => void;
  presets?: SwarmPresetOption[];
  defaultModel?: string;
  syncNonce?: number;
  autoExpandReasoning?: boolean;
  models?: ModelDescriptor[];
  playfulWorkingStatus?: boolean;
}

export const SwarmWorkerInspector = React.memo(function SwarmWorkerInspector({
  sessionId,
  worker,
  onBack,
  onOpenFile,
  onRefresh,
  onNotice,
  onSnapshotUpdate,
  presets,
  defaultModel,
  syncNonce = 0,
  autoExpandReasoning = false,
  models,
  playfulWorkingStatus = true,
}: SwarmWorkerInspectorProps) {
  const [detail, setDetail] = useState<SwarmWorkerDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<'transcript' | 'changes'>('transcript');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [respawnOpen, setRespawnOpen] = useState(false);
  const [respawnPreset, setRespawnPreset] = useState('');
  const [respawnBrief, setRespawnBrief] = useState('');
  const [respawning, setRespawning] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const requestSeq = useRef(0);
  const hasDetailRef = useRef(false);
  const workerIdRef = useRef(worker.id);

  useEffect(() => {
    hasDetailRef.current = detail !== null;
  }, [detail]);

  // Reset when the inspected worker changes so we never show stale turns.
  useEffect(() => {
    if (workerIdRef.current === worker.id) return;
    workerIdRef.current = worker.id;
    requestSeq.current += 1;
    setDetail(null);
    setLoadError(null);
    setTab('transcript');
    setRespawnOpen(false);
    setConfirmStop(false);
    setDraft('');
    hasDetailRef.current = false;
  }, [worker.id]);

  const fetchDetail = useCallback(
    async (opts?: { silent?: boolean }) => {
      const seq = ++requestSeq.current;
      if (!opts?.silent) setLoading(true);
      try {
        const data = await api.getSwarmWorkerDetail(sessionId, worker.id, worker.source);
        if (seq !== requestSeq.current) return;
        setDetail(data);
        setLoadError(null);
      } catch (err) {
        if (seq !== requestSeq.current) return;
        setLoadError(err instanceof Error ? err.message : 'Unable to load worker detail.');
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [sessionId, worker.id, worker.source],
  );

  // Debounced refetch on mount + whenever the worker's progress advances.
  useEffect(() => {
    const delay = hasDetailRef.current ? 350 : 0;
    const timer = window.setTimeout(() => {
      void fetchDetail({ silent: hasDetailRef.current });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [fetchDetail, worker.status, worker.toolCallCount, worker.turnCount]);

  // Immediately refresh worker transcript and elapsed clock when the app resumes.
  const lastSyncNonceRef = useRef(syncNonce);
  useEffect(() => {
    if (syncNonce === lastSyncNonceRef.current) return;
    lastSyncNonceRef.current = syncNonce;
    setNowTick(Date.now());
    void fetchDetail({ silent: hasDetailRef.current });
  }, [syncNonce, fetchDetail]);

  useEffect(() => {
    if (worker.status !== 'running') return;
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
  }, [worker.status]);

  const elapsedSeconds =
    worker.startedAt && worker.startedAt > 0
      ? Math.max(
          0,
          ((worker.finishedAt ?? (worker.status === 'running' ? nowTick : worker.startedAt)) -
            worker.startedAt) /
            1000,
        )
      : 0;

  const applyResult = useCallback(
    (snapshot?: SwarmSnapshot) => {
      if (snapshot) onSnapshotUpdate?.(snapshot);
      onRefresh?.();
    },
    [onRefresh, onSnapshotUpdate],
  );

  const handleStop = useCallback(
    async (clean: boolean) => {
      if (stopping) return;
      setStopping(true);
      try {
        const res = await api.killSwarmWorker(sessionId, worker.id, {
          source: worker.source,
          workerName: worker.name,
          removeWorktree: clean,
          deleteBranch: clean,
        });
        onNotice?.(clean ? `Stopped @${worker.name} and cleaned its worktree` : `Stopped @${worker.name}`, 'ok');
        applyResult(res.snapshot);
        setConfirmStop(false);
        void fetchDetail({ silent: true });
      } catch (err) {
        onNotice?.(err instanceof Error ? err.message : 'Unable to stop worker', 'error');
      } finally {
        setStopping(false);
      }
    },
    [applyResult, fetchDetail, onNotice, sessionId, stopping, worker.id, worker.name, worker.source],
  );

  const handleRespawn = useCallback(async () => {
    if (respawning) return;
    setRespawning(true);
    try {
      const res = await api.respawnSwarmWorker(sessionId, worker.id, {
        preset: respawnPreset || undefined,
        brief: respawnBrief.trim() || undefined,
      });
      onNotice?.(`Respawned @${worker.name}`, 'ok');
      applyResult(res.snapshot);
      setRespawnOpen(false);
      setRespawnBrief('');
      void fetchDetail({ silent: true });
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : 'Unable to respawn worker', 'error');
    } finally {
      setRespawning(false);
    }
  }, [
    applyResult,
    fetchDetail,
    onNotice,
    respawnBrief,
    respawnPreset,
    respawning,
    sessionId,
    worker.id,
    worker.name,
  ]);

  const sendMessage = useCallback(async () => {
    const text = draft.trim();
    if (!text || sending) return;
    const shouldSteer = worker.source === 'cswarm' && worker.status === 'running';
    setSending(true);
    try {
      const res = await api.messageSwarmWorker(sessionId, worker.id, {
        source: worker.source,
        message: text,
        workerName: worker.name,
        ...(shouldSteer ? { steer: true } : {}),
      });
      setDraft('');
      const routed = res.routedVia === 'coordinator' ? ' · via Coordinator' : '';
      onNotice?.(
        shouldSteer ? `Steered @${worker.name}` : `Sent to @${worker.name}${routed}`,
        'ok',
      );
      applyResult(res.snapshot);
      void fetchDetail({ silent: true });
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : 'Message failed', 'error');
    } finally {
      setSending(false);
    }
  }, [applyResult, draft, fetchDetail, onNotice, sending, sessionId, worker.id, worker.name, worker.source, worker.status]);

  const changedFiles = detail?.gitSummary?.changedFiles ?? [];
  const hasChanges = Boolean(
    detail?.gitSummary &&
      (changedFiles.length > 0 || detail.gitSummary.diffStat || detail.gitSummary.diff),
  );
  // Keep the tab reachable before the first fetch lands, so the capability is discoverable.
  const showChangesTab = hasChanges || worker.canInspectDiff;

  // Never strand the reader on a Changes tab that has no data to show.
  useEffect(() => {
    if (tab === 'changes' && detail && !hasChanges && !worker.canInspectDiff) setTab('transcript');
  }, [tab, detail, hasChanges, worker.canInspectDiff]);
  const branch = detail?.gitSummary?.branch || worker.worktreeBranch;
  const nativeSteps = detail?.recentSteps ?? [];
  const turns = detail?.turns ?? [];
  const showNativeSteps = turns.length === 0 && nativeSteps.length > 0;

  const modelChip = worker.providerName && worker.model
    ? `${worker.providerName} · ${worker.model}`
    : worker.model;

  return (
    <div className="swb-insp">
      <div className="swb-insp-head">
        <div className="swb-insp-head-top">
          {onBack && (
            <button type="button" className="swb-back" onClick={onBack} aria-label="Back to roster">
              <ArrowLeft size={14} />
              <span>Roster</span>
            </button>
          )}
          <span className="swb-insp-title" title={worker.name}>
            {worker.name}
          </span>
          <span className={`swb-status swb-status-${STATUS_TONE[worker.status]}`}>
            <SwarmStatusIcon status={worker.status} size={11} />
            <span>{STATUS_LABEL[worker.status]}</span>
          </span>
          <span className="swb-head-spacer" />
          <button
            type="button"
            className="swb-iconbtn"
            title="Refresh detail"
            aria-label="Refresh worker detail"
            disabled={loading}
            onClick={() => void fetchDetail()}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
          </button>
        </div>

        <div className="swb-insp-chips">
          {worker.role && worker.role !== worker.name && (
            <span className="swb-chip swb-chip-role">{worker.role}</span>
          )}
          <span className={`swb-src swb-src-${worker.source}`}>
            {worker.source === 'swarm' ? 'swarm · native' : 'cswarm'}
          </span>
          {modelChip && (
            <span
              className={`swb-chip${worker.modelProvider === 'google' || /^google\b/i.test(worker.providerName || '') ? ' swb-chip-google' : ''}`}
            >
              <ModelIcon
                model={worker.model}
                provider={worker.modelProvider === 'google' ? 'google' : worker.providerName}
                size={11}
              />
              {modelChip}
            </span>
          )}
          {worker.workspaceMode && <span className="swb-chip swb-chip-quiet">{worker.workspaceMode}</span>}
          {branch && (
            <span className="swb-chip swb-chip-branch" title={worker.worktreePath || branch}>
              <GitBranch size={10} />
              <span>{branch}</span>
            </span>
          )}
          {elapsedSeconds > 0 && (
            <span className="swb-chip swb-chip-quiet">
              <Clock size={10} />
              {formatDuration(elapsedSeconds)}
            </span>
          )}
          {worker.usage && worker.usage.totalTokens > 0 && (
            <span className="swb-chip swb-chip-quiet">{formatTokens(worker.usage.totalTokens)} tok</span>
          )}
        </div>

        {(worker.canKill || worker.canRespawn) && (
          <div className="swb-insp-actions">
            {worker.canKill &&
              (confirmStop ? (
                <span className="swb-confirm">
                  <span>Stop @{worker.name}?</span>
                  <button
                    type="button"
                    className="swb-wbtn danger"
                    disabled={stopping}
                    onClick={() => void handleStop(false)}
                  >
                    {stopping ? <Loader2 size={11} className="spin" /> : <Square size={11} />}
                    <span>Stop</span>
                  </button>
                  {worker.hasWorktree && worker.source === 'cswarm' && (
                    <button
                      type="button"
                      className="swb-wbtn danger"
                      disabled={stopping}
                      onClick={() => void handleStop(true)}
                    >
                      <Trash2 size={11} />
                      <span>Stop &amp; clean</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="swb-wbtn"
                    onClick={() => setConfirmStop(false)}
                  >
                    Cancel
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="swb-wbtn"
                  onClick={() => setConfirmStop(true)}
                  title="Stop this worker"
                >
                  <Square size={11} />
                  <span>Stop</span>
                </button>
              ))}
            {worker.canRespawn && worker.source === 'cswarm' && (
              <button
                type="button"
                className="swb-wbtn"
                onClick={() => {
                  setRespawnOpen((v) => !v);
                  setRespawnBrief(worker.brief ?? '');
                }}
                aria-expanded={respawnOpen}
              >
                <RotateCcw size={11} />
                <span>Respawn</span>
              </button>
            )}
          </div>
        )}

        {respawnOpen && (
          <div className="swb-insp-pop">
            <label className="swb-field">
              <span className="swb-label">Preset</span>
              <select
                className="field-select swb-select"
                value={respawnPreset}
                onChange={(e) => setRespawnPreset(e.target.value)}
              >
                <option value="">Default{defaultModel ? ` (${defaultModel})` : ''}</option>
                {(presets ?? []).map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label} · {preset.provider === 'google' ? '[Google] ' : ''}{preset.model}
                  </option>
                ))}
              </select>
            </label>
            <label className="swb-field">
              <span className="swb-label">Brief (optional)</span>
              <textarea
                className="swb-textarea"
                rows={2}
                value={respawnBrief}
                placeholder="Override the original brief…"
                onChange={(e) => setRespawnBrief(e.target.value)}
              />
            </label>
            <div className="swb-pop-actions">
              <button
                type="button"
                className="swb-wbtn primary"
                disabled={respawning}
                onClick={() => void handleRespawn()}
              >
                {respawning ? <Loader2 size={11} className="spin" /> : <RotateCcw size={11} />}
                <span>Respawn</span>
              </button>
              <button type="button" className="swb-wbtn" onClick={() => setRespawnOpen(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="segmented segmented-sm swb-insp-tabs" role="tablist" aria-label="Worker detail view">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'transcript'}
          className={`segmented-item${tab === 'transcript' ? ' active' : ''}`}
          onClick={() => setTab('transcript')}
        >
          Transcript
          {turns.length > 0 && <span className="segmented-count">{turns.length}</span>}
        </button>
        {showChangesTab && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'changes'}
            className={`segmented-item${tab === 'changes' ? ' active' : ''}`}
            onClick={() => setTab('changes')}
          >
            Changes
            {changedFiles.length > 0 && <span className="segmented-count">{changedFiles.length}</span>}
          </button>
        )}
      </div>

      <div className="swb-scroll swb-insp-body">
        {loadError && <div className="tool-error-box swb-insp-error">{loadError}</div>}

        {!detail && loading && (
          <div className="swb-loading">
            <Loader2 size={13} className="spin" />
            <span>Loading worker detail…</span>
          </div>
        )}

        {!detail && !loading && !loadError && (
          <div className="swb-loading">No detail available for this worker yet.</div>
        )}

        {detail && tab === 'transcript' && (
          <>
            {showNativeSteps &&
              nativeSteps.map((step) => (
                <NativeStep
                  key={`step-${step.index}`}
                  step={step}
                  autoExpandReasoning={autoExpandReasoning}
                />
              ))}

            {!showNativeSteps && turns.length === 0 && (
              <div className="swb-loading">
                {worker.status === 'running' ? 'Waiting for the first turn…' : 'No turns recorded yet.'}
              </div>
            )}

            {turns.map((turn, idx) => (
              <div key={`turn-${idx}`} className="swb-turn">
                <div className="swb-turn-head">
                  <span className="swb-turn-badge">Turn {idx + 1}</span>
                  <span className="swb-turn-prompt" title={turn.prompt}>
                    {turn.prompt.split('\n')[0]}
                  </span>
                  {turn.status && (
                    <span className={`swb-chip swb-chip-quiet swb-turn-${turn.status}`}>{turn.status}</span>
                  )}
                </div>

                {turn.thinking && turn.thinking.trim() && (
                  <InspectorTurnThinking
                    thinking={turn.thinking.trim()}
                    autoExpandReasoning={autoExpandReasoning}
                  />
                )}

                {turn.toolCalls.length > 0 && (
                  <div className="swb-turn-tools">
                    {turn.toolCalls.map((tc) => (
                      <ToolRow key={tc.id} tool={tc} onOpenFile={onOpenFile} />
                    ))}
                  </div>
                )}

                {turn.steeredMessages && turn.steeredMessages.length > 0 && (
                  <div className="swb-turn-steers">
                    {turn.steeredMessages.map((sm) => (
                      <div
                        key={sm.id}
                        className={`swb-steer-row${sm.status === 'pending_permission' ? ' is-pending' : ''}`}
                      >
                        <span className="swb-steer-badge">
                          {sm.status === 'pending_permission' ? <Clock size={10} /> : <Zap size={10} />}
                          <span>
                            {sm.status === 'pending_permission' ? 'Waiting for approval' : 'Steered'}
                          </span>
                        </span>
                        <span className="swb-steer-text">{sm.content}</span>
                      </div>
                    ))}
                  </div>
                )}

                {turn.response && (
                  <div className="swb-md">
                    <MarkdownView
                      content={turn.response}
                      streaming={turn.status === 'running'}
                      onOpenFile={onOpenFile}
                    />
                  </div>
                )}

                {turn.error && <div className="tool-error-box">{turn.error}</div>}
              </div>
            ))}
          </>
        )}

        {detail && tab === 'changes' && !detail.gitSummary && (
          <div className="swb-loading">
            {worker.hasWorktree
              ? 'No changes captured for this worker yet.'
              : 'This worker runs in the shared workspace, so it has no worktree diff.'}
          </div>
        )}

        {detail && tab === 'changes' && detail.gitSummary && (
          <div className="swb-changes">
            <div className="swb-changes-head">
              <GitBranch size={12} />
              <strong>{detail.gitSummary.branch || 'Worktree changes'}</strong>
              <span className="swb-chip swb-chip-quiet">
                {changedFiles.length} file{changedFiles.length === 1 ? '' : 's'}
              </span>
            </div>
            {changedFiles.length > 0 && (
              <div className="swb-file-chips">
                {changedFiles.map((file) => (
                  <button
                    key={file}
                    type="button"
                    className="swb-file-chip"
                    title={file}
                    onClick={() => onOpenFile(file)}
                  >
                    {file}
                  </button>
                ))}
              </div>
            )}
            {detail.gitSummary.diffStat && (
              <pre className="oc-act-pre swb-diffstat">{detail.gitSummary.diffStat}</pre>
            )}
            {detail.gitSummary.diff ? (
              <DiffBlock diff={detail.gitSummary.diff} />
            ) : (
              <div className="swb-loading">No diff captured for this worker.</div>
            )}
          </div>
        )}
      </div>

      {worker.status === 'running' && (
        <SwarmWorkerWorkingBar
          worker={worker}
          models={models}
          playful={playfulWorkingStatus}
        />
      )}

      {worker.canMessage && (
        <div className="swb-insp-composer">
          <div className="swb-composer-top">
            <span className={`swb-mode swb-mode-${worker.source}`}>
              {worker.source === 'cswarm'
                ? worker.status === 'running'
                  ? 'Steer · Direct'
                  : 'Direct'
                : 'Via Coordinator'}
            </span>
            <span className="swb-mode-hint">
              {worker.source === 'cswarm' ? '/cswarm' : '/swarm'} · @{worker.name}
            </span>
          </div>
          <div className="swb-composer-row">
            <textarea
              className="swb-textarea swb-composer-input"
              rows={1}
              value={draft}
              placeholder={
                worker.source === 'cswarm' && worker.status === 'running'
                  ? `Steer @${worker.name} (read at next step)…`
                  : `Message @${worker.name}…`
              }
              onChange={(e) => {
                setDraft(e.target.value);
                autoGrow(e.target);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void sendMessage();
                }
              }}
            />
            <button
              type="button"
              className="swb-send"
              disabled={!draft.trim() || sending}
              onClick={() => void sendMessage()}
              aria-label="Send message"
            >
              {sending ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

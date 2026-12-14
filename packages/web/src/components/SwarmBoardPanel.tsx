import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ChevronRight,
  Clock,
  GitBranch,
  Hash,
  Layers,
  ListChecks,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  SlidersHorizontal,
  Square,
  StopCircle,
  Target,
  Trash2,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  ModelDescriptor,
  SwarmBoardMessage,
  SwarmPlan,
  SwarmSnapshot,
  SwarmSource,
  SwarmWorker,
  SwarmWorkerStatus,
} from '@graviton/shared';
import { api } from '../lib/api';
import { formatDuration, formatTokens } from '../lib/format';
import { MarkdownView } from '../lib/markdown';
import { SwarmStatusIcon, SwarmWorkerInspector } from './SwarmWorkerInspector';
import { ModelIcon } from './ModelIcon';

type SwarmView = 'roster' | 'board' | 'plan';
type SourceFilter = 'all' | SwarmSource;
type WorkspaceChoice = 'inherit' | 'worktree' | 'share' | 'branch';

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

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

function authorHue(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) % 360;
  }
  return hash;
}

function normalizeMention(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

function formatClock(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function elapsedFor(worker: SwarmWorker, nowTick: number): number {
  if (!worker.startedAt || worker.startedAt <= 0) return 0;
  const end = worker.finishedAt ?? (worker.status === 'running' ? nowTick : worker.startedAt);
  return Math.max(0, (end - worker.startedAt) / 1000);
}

function autoGrow(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
}

function channelLabel(name?: string): string {
  if (!name) return '';
  return name.startsWith('#') ? name : `#${name}`;
}

function workerDisplayTitle(worker: SwarmWorker): string {
  if (worker.name && worker.role && worker.role.toLowerCase() !== worker.name.toLowerCase()) {
    return `${worker.name} · ${worker.role}`;
  }
  return worker.name || worker.role;
}

/** Message with its resolved author kind for colour chips. */
function messageAuthorKind(author: string): 'coordinator' | 'user' | 'system' | 'worker' {
  const key = author.trim().toLowerCase();
  if (key === 'coordinator' || key === 'lead' || key === 'main') return 'coordinator';
  if (key === 'user' || key === 'you' || key === 'human') return 'user';
  if (key === 'system' || key === 'control') return 'system';
  return 'worker';
}

// ---------------------------------------------------------------------------
// Worker roster card
// ---------------------------------------------------------------------------

interface WorkerCardProps {
  worker: SwarmWorker;
  nowTick: number;
  busy: boolean;
  lastRoute?: string;
  onInspectWorker: (workerId: string) => void;
  onStopWorker: (worker: SwarmWorker, clean: boolean) => void;
  onMessageWorker: (worker: SwarmWorker, text: string) => Promise<void>;
  onRespawnWorker: (worker: SwarmWorker, preset: string, brief: string) => Promise<void>;
  presets: NonNullable<SwarmSnapshot['cswarmPresets']>;
  defaultModel?: string;
}

const WorkerCard = React.memo(function WorkerCard({
  worker,
  nowTick,
  busy,
  lastRoute,
  onInspectWorker,
  onStopWorker,
  onMessageWorker,
  onRespawnWorker,
  presets,
  defaultModel,
}: WorkerCardProps) {
  const [msgOpen, setMsgOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [respawnOpen, setRespawnOpen] = useState(false);
  const [respawnPreset, setRespawnPreset] = useState('');
  const [respawnBrief, setRespawnBrief] = useState(worker.brief ?? '');
  const [respawning, setRespawning] = useState(false);

  const elapsed = elapsedFor(worker, nowTick);
  const line = worker.currentStep || worker.error || worker.task || worker.summary;
  const modelChip =
    worker.providerName && worker.model ? `${worker.providerName} · ${worker.model}` : worker.model;
  const tokens = worker.usage?.totalTokens ?? 0;

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await onMessageWorker(worker, text);
      setDraft('');
      setMsgOpen(false);
    } catch {
      // The parent already surfaced the failure through the notice strip.
    } finally {
      setSending(false);
    }
  };

  const respawn = async () => {
    if (respawning) return;
    setRespawning(true);
    try {
      await onRespawnWorker(worker, respawnPreset, respawnBrief.trim());
      setRespawnOpen(false);
    } catch {
      // Notice already shown by the parent.
    } finally {
      setRespawning(false);
    }
  };

  return (
    <div className={`swb-worker swb-ws-${worker.status}`}>
      <div className="swb-worker-top">
        <span className={`swb-status-ico swb-status-ico-${STATUS_TONE[worker.status]}`}>
          <SwarmStatusIcon status={worker.status} size={12} />
        </span>
        <button
          type="button"
          className="swb-worker-name"
          onClick={() => onInspectWorker(worker.id)}
          title={workerDisplayTitle(worker)}
        >
          {worker.name}
        </button>
        {worker.role && worker.role !== worker.name && (
          <span className="swb-worker-role">{worker.role}</span>
        )}
        <span className={`swb-src swb-src-${worker.source}`}>
          {worker.source === 'swarm' ? 'swarm' : 'cswarm'}
        </span>
        <span className="swb-head-spacer" />
        {lastRoute && <span className="swb-route-badge">{lastRoute}</span>}
        <span className={`swb-status swb-status-${STATUS_TONE[worker.status]}`}>
          {STATUS_LABEL[worker.status]}
        </span>
      </div>

      <div className="swb-worker-chips">
        {modelChip && (
          <span
            className={`swb-chip${worker.modelProvider === 'google' || /^google\b/i.test(worker.providerName || '') ? ' swb-chip-google' : ''}`}
            title={modelChip}
          >
            <ModelIcon
              model={worker.model}
              provider={worker.modelProvider === 'google' ? 'google' : worker.providerName}
              size={10}
            />
            {modelChip}
          </span>
        )}
        {worker.worktreeBranch && (
          <span className="swb-chip swb-chip-branch" title={worker.worktreePath || worker.worktreeBranch}>
            <GitBranch size={10} />
            <span>{worker.worktreeBranch}</span>
          </span>
        )}
        {worker.workspaceMode && !worker.worktreeBranch && (
          <span className="swb-chip swb-chip-quiet">{worker.workspaceMode}</span>
        )}
        {worker.source === 'swarm' && worker.phase && (
          <span className="swb-chip swb-chip-quiet">phase {worker.phase}</span>
        )}
        {worker.source === 'swarm' && worker.wakeMode && (
          <span className="swb-chip swb-chip-quiet">wake {worker.wakeMode}</span>
        )}
        {worker.presetId && <span className="swb-chip swb-chip-quiet">{worker.presetId}</span>}
      </div>

      {line && (
        <div className={`swb-worker-line${worker.error ? ' is-error' : ''}`} title={line}>
          {line}
        </div>
      )}

      <div className="swb-worker-meta">
        {elapsed > 0 && (
          <span className="swb-meta">
            <Clock size={10} />
            {formatDuration(elapsed)}
          </span>
        )}
        {tokens > 0 && <span className="swb-meta">{formatTokens(tokens)} tok</span>}
        {typeof worker.toolCallCount === 'number' && worker.toolCallCount > 0 && (
          <span className="swb-meta">
            {worker.toolCallCount} tool{worker.toolCallCount === 1 ? '' : 's'}
          </span>
        )}
        {typeof worker.postCount === 'number' && worker.postCount > 0 && (
          <span className="swb-meta">
            {worker.postCount} post{worker.postCount === 1 ? '' : 's'}
          </span>
        )}
        {typeof worker.turnCount === 'number' && worker.turnCount > 0 && (
          <span className="swb-meta">
            {worker.turnCount} turn{worker.turnCount === 1 ? '' : 's'}
          </span>
        )}
      </div>

      <div className="swb-worker-actions">
        <button type="button" className="swb-wbtn" onClick={() => onInspectWorker(worker.id)}>
          <Search size={11} />
          <span>Inspect</span>
        </button>
        {worker.canMessage && (
          <button
            type="button"
            className={`swb-wbtn${msgOpen ? ' active' : ''}`}
            onClick={() => setMsgOpen((v) => !v)}
            aria-expanded={msgOpen}
          >
            <MessageSquare size={11} />
            <span>{worker.source === 'cswarm' && worker.status === 'running' ? 'Steer' : 'Message'}</span>
          </button>
        )}
        {worker.canKill && (
          <button
            type="button"
            className="swb-wbtn danger"
            disabled={busy}
            onClick={() => onStopWorker(worker, false)}
          >
            <Square size={11} />
            <span>Stop</span>
          </button>
        )}
        {worker.canKill && worker.hasWorktree && worker.source === 'cswarm' && (
          <button
            type="button"
            className="swb-wbtn danger"
            disabled={busy}
            onClick={() => onStopWorker(worker, true)}
          >
            <Trash2 size={11} />
            <span>Stop &amp; clean</span>
          </button>
        )}
        {worker.canRespawn && worker.source === 'cswarm' && (
          <button
            type="button"
            className={`swb-wbtn${respawnOpen ? ' active' : ''}`}
            onClick={() => setRespawnOpen((v) => !v)}
            aria-expanded={respawnOpen}
          >
            <RotateCcw size={11} />
            <span>Respawn</span>
          </button>
        )}
      </div>

      {msgOpen && (
        <div className="swb-inline-box">
          <div className="swb-inline-box-top">
            <span className={`swb-mode swb-mode-${worker.source}`}>
              {worker.source === 'cswarm'
                ? worker.status === 'running'
                  ? 'Steer · Direct'
                  : 'Direct'
                : 'Via Coordinator'}
            </span>
            <span className="swb-inline-hint">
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
                  void send();
                }
              }}
            />
            <button
              type="button"
              className="swb-send"
              disabled={!draft.trim() || sending}
              onClick={() => void send()}
              aria-label={`Send message to ${worker.name}`}
            >
              {sending ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
            </button>
          </div>
        </div>
      )}

      {respawnOpen && (
        <div className="swb-inline-box">
          <label className="swb-field">
            <span className="swb-label">Preset</span>
            <select
              className="field-select swb-select"
              value={respawnPreset}
              onChange={(e) => setRespawnPreset(e.target.value)}
            >
              <option value="">Default{defaultModel ? ` (${defaultModel})` : ''}</option>
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label} · {preset.provider === 'google' ? '[Google] ' : ''}{preset.model}
                </option>
              ))}
            </select>
          </label>
          <label className="swb-field">
            <span className="swb-label">Brief override (optional)</span>
            <textarea
              className="swb-textarea"
              rows={2}
              value={respawnBrief}
              placeholder="Keep the original brief…"
              onChange={(e) => setRespawnBrief(e.target.value)}
            />
          </label>
          <div className="swb-inline-actions">
            <button
              type="button"
              className="swb-wbtn primary"
              disabled={respawning}
              onClick={() => void respawn()}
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
  );
});

// ---------------------------------------------------------------------------
// Board message card
// ---------------------------------------------------------------------------

interface MessageCardProps {
  message: SwarmBoardMessage;
  workerByName: Map<string, SwarmWorker>;
  onSelectWorker: (workerId: string) => void;
  onOpenFile: (path: string, line?: number) => void;
}

const MessageCard = React.memo(function MessageCard({ message, workerByName, onSelectWorker, onOpenFile }: MessageCardProps) {
  const kind = messageAuthorKind(message.author);
  const style =
    kind === 'worker'
      ? ({ '--swb-author-hue': authorHue(message.author) } as React.CSSProperties)
      : undefined;

  const mentionNames = useMemo(() => {
    const names = new Set<string>();
    for (const raw of message.mentions ?? []) {
      const name = normalizeMention(raw);
      if (name) names.add(name);
    }
    const scan = message.text.match(/@[a-z0-9][a-z0-9_-]*/gi) ?? [];
    for (const raw of scan) {
      const name = normalizeMention(raw);
      if (name) names.add(name);
    }
    return [...names];
  }, [message.mentions, message.text]);

  const mentions = (
    <div className="swb-mentions">
      {mentionNames.map((name) => {
        const worker = workerByName.get(name);
        return worker ? (
          <button
            key={name}
            type="button"
            className="swb-mention"
            title={`Inspect @${worker.name}`}
            onClick={() => onSelectWorker(worker.id)}
          >
            @{worker.name}
          </button>
        ) : (
          <span key={name} className="swb-mention static">
            @{name}
          </span>
        );
      })}
    </div>
  );

  return (
    <div className={`swb-msg${message.kind === 'system' || message.kind === 'control' ? ' is-event' : ''}`}>
      <div className="swb-msg-head">
        <span className="swb-author" data-kind={kind} style={style}>
          {message.author}
        </span>
        {message.channel && (
          <span className="swb-msg-channel">
            <Hash size={9} />
            {channelLabel(message.channel).slice(1)}
          </span>
        )}
        {message.kind && <span className="swb-msg-kind">{message.kind}</span>}
        <span className="swb-head-spacer" />
        <span className="swb-msg-time">{formatClock(message.createdAt)}</span>
      </div>
      {mentionNames.length > 0 && mentions}
      <div className="swb-md">
        <MarkdownView content={message.text} compact onOpenFile={onOpenFile} />
      </div>
      {message.kind === 'control' && message.control && (
        <div className="swb-msg-control">
          <SlidersHorizontal size={10} />
          <span>{message.control.op}</span>
          {message.control.channel && <span>{channelLabel(message.control.channel)}</span>}
          {message.control.members && message.control.members.length > 0 && (
            <span>{message.control.members.join(', ')}</span>
          )}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Plan view
// ---------------------------------------------------------------------------

function workerForTask(
  taskId: string,
  taskLabel: string,
  workers: SwarmWorker[],
): SwarmWorker | undefined {
  const label = taskLabel.toLowerCase();
  return (
    workers.find((w) => w.task === taskId) ??
    workers.find((w) => w.task === taskLabel) ??
    workers.find((w) => w.name.toLowerCase() === label.replace(/^@/, '')) ??
    workers.find((w) => label.includes(w.name.toLowerCase()))
  );
}

const PlanView = React.memo(function PlanView({
  plan,
  workers,
  onSelectWorker,
}: {
  plan: SwarmPlan;
  workers: SwarmWorker[];
  onSelectWorker: (workerId: string) => void;
}) {
  const threads = plan.threads ?? [];
  const taskMap = plan.tasks ?? {};
  const assigned = new Set<string>();
  for (const thread of threads) {
    for (const task of thread.tasks) assigned.add(task);
  }
  const unassigned = Object.entries(taskMap).filter(([id]) => !assigned.has(id));

  return (
    <div className="swb-plan">
      {(plan.goal?.title || plan.goal?.line) && (
        <div className="swb-plan-goal">
          <span className="swb-plan-goal-eyebrow">
            <Target size={11} />
            Goal
          </span>
          {plan.goal.title && <div className="swb-plan-goal-title">{plan.goal.title}</div>}
          {plan.goal.line && <div className="swb-plan-goal-line">{plan.goal.line}</div>}
        </div>
      )}

      {threads.map((thread) => (
        <div key={thread.id} className="swb-thread">
          <div className="swb-thread-head">
            <span className="swb-thread-title">{thread.title}</span>
            <span className="swb-chip swb-chip-quiet">{thread.tasks.length}</span>
          </div>
          {thread.goal && <div className="swb-thread-goal">{thread.goal}</div>}
          {thread.tasks.length > 0 && (
            <div className="swb-task-list">
              {thread.tasks.map((taskId) => {
                const label = taskMap[taskId] ?? taskId;
                const worker = workerForTask(taskId, label, workers);
                return (
                  <button
                    key={taskId}
                    type="button"
                    className={`swb-task-pill${worker ? '' : ' unassigned'}`}
                    disabled={!worker}
                    title={worker ? `Inspect @${worker.name}` : 'No worker assigned yet'}
                    onClick={() => worker && onSelectWorker(worker.id)}
                  >
                    {worker ? (
                      <SwarmStatusIcon status={worker.status} size={10} />
                    ) : (
                      <span className="swb-task-dot" />
                    )}
                    <span className="swb-task-label">{label}</span>
                    {worker && <span className="swb-task-worker">@{worker.name}</span>}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ))}

      {unassigned.length > 0 && (
        <div className="swb-thread">
          <div className="swb-thread-head">
            <span className="swb-thread-title">Unassigned tasks</span>
            <span className="swb-chip swb-chip-quiet">{unassigned.length}</span>
          </div>
          <div className="swb-task-list">
            {unassigned.map(([id, label]) => (
              <span key={id} className="swb-task-pill unassigned">
                <span className="swb-task-dot" />
                <span className="swb-task-label">{label}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {threads.length === 0 && unassigned.length === 0 && (
        <div className="swb-loading">This plan has no threads or tasks yet.</div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

export interface SwarmBoardPanelProps {
  sessionId: string | null;
  snapshot: SwarmSnapshot | null;
  loading?: boolean;
  selectedWorkerId?: string | null;
  onSelectWorker?: (workerId: string | null) => void;
  onRefresh: () => void;
  onSnapshotUpdate?: (snapshot: SwarmSnapshot) => void;
  onOpenFile: (path: string, line?: number) => void;
  onPrefillComposer: (text: string) => void;
  onOpenSubagentSettings: () => void;
  isExpanded?: boolean;
  syncNonce?: number;
  autoExpandReasoning?: boolean;
  models?: ModelDescriptor[];
  playfulWorkingStatus?: boolean;
}

export const SwarmBoardPanel = React.memo(function SwarmBoardPanel({
  sessionId,
  snapshot,
  loading = false,
  selectedWorkerId,
  onSelectWorker,
  onRefresh,
  onSnapshotUpdate,
  onOpenFile,
  onPrefillComposer,
  onOpenSubagentSettings,
  isExpanded = false,
  syncNonce = 0,
  autoExpandReasoning = false,
  models,
  playfulWorkingStatus = true,
}: SwarmBoardPanelProps) {
  const [view, setView] = useState<SwarmView | null>(null);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'done'>('all');
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  const [busyWorkerId, setBusyWorkerId] = useState<string | null>(null);
  const [routes, setRoutes] = useState<Record<string, string>>({});
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [isWide, setIsWide] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(min-width: 861px)').matches;
  });

  // Title editing
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);

  // Spawn drawer
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [spawnSourceState, setSpawnSourceState] = useState<SwarmSource | null>(null);
  const [spawnName, setSpawnName] = useState('');
  const [spawnBrief, setSpawnBrief] = useState('');
  const [spawnPreset, setSpawnPreset] = useState('');
  const [spawnRole, setSpawnRole] = useState('');
  const [spawnWorkspace, setSpawnWorkspace] = useState<WorkspaceChoice>('worktree');
  const [spawning, setSpawning] = useState(false);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const titleCancelRef = useRef(false);

  // Board
  const [channelFilter, setChannelFilter] = useState<string>('all');
  const [showBriefs, setShowBriefs] = useState(true);
  const [showEvents, setShowEvents] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [pinned, setPinned] = useState(true);
  const [showJump, setShowJump] = useState(false);
  const boardScrollRef = useRef<HTMLDivElement | null>(null);

  // Board composer
  const [composerSourceState, setComposerSourceState] = useState<SwarmSource | null>(null);
  const [composerTarget, setComposerTarget] = useState<string>('board');
  const [composerDraft, setComposerDraft] = useState('');
  const [sending, setSending] = useState(false);

  const sources = snapshot?.sources ?? [];
  const hasCswarm = sources.includes('cswarm');
  const hasSwarm = sources.includes('swarm');
  const bothSources = hasCswarm && hasSwarm;
  const canSpawnCswarm = Boolean(snapshot?.cswarmAvailable);
  const canSpawnSwarm = hasSwarm;
  const canSpawn = canSpawnCswarm || canSpawnSwarm;
  const presets = snapshot?.cswarmPresets ?? [];

  // Both selectors default to the only source that exists; only explicit user
  // choices override that, so there is never a first-paint flash of a wrong source.
  const onlySource: SwarmSource = hasCswarm && !hasSwarm ? 'cswarm' : !hasCswarm && hasSwarm ? 'swarm' : 'cswarm';
  const spawnSource: SwarmSource = spawnSourceState ?? onlySource;
  const composerSource: SwarmSource = composerSourceState ?? onlySource;
  const setSpawnSource = setSpawnSourceState;
  const setComposerSource = setComposerSourceState;

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 861px)');
    const onChange = (event: MediaQueryListEvent) => setIsWide(event.matches);
    setIsWide(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Each source has its own valid workspace modes; reset to a sane default on switch.
  const spawnSourceRef = useRef<SwarmSource | null>(null);
  useEffect(() => {
    if (!snapshot) return;
    if (spawnSourceRef.current === spawnSource) return;
    spawnSourceRef.current = spawnSource;
    setSpawnWorkspace(
      spawnSource === 'cswarm'
        ? snapshot.cswarmDefaultWorkspace === 'inherit'
          ? 'inherit'
          : 'worktree'
        : 'inherit',
    );
  }, [snapshot, spawnSource]);

  useEffect(() => {
    if (sourceFilter !== 'all' && !sources.includes(sourceFilter)) setSourceFilter('all');
  }, [sourceFilter, sources]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const pushNotice = useCallback((text: string, tone: 'ok' | 'error' = 'ok') => {
    setNotice({ text, tone });
  }, []);

  const hasRunning = (snapshot?.workers ?? []).some((w) => w.status === 'running');
  useEffect(() => {
    if (!hasRunning) return;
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
  }, [hasRunning, syncNonce]);

  const handleSelectWorkerId = useCallback(
    (workerId: string) => {
      onSelectWorker?.(workerId);
    },
    [onSelectWorker],
  );

  const filteredWorkers = useMemo(() => {
    const workers = snapshot?.workers ?? [];
    if (sourceFilter === 'all') return workers;
    return workers.filter((w) => w.source === sourceFilter);
  }, [snapshot?.workers, sourceFilter]);

  const activeCount = filteredWorkers.filter((w) => w.status === 'running').length;
  const waitingCount = filteredWorkers.filter((w) => w.status === 'waiting').length;
  const totalTokens = filteredWorkers.reduce((acc, w) => acc + (w.usage?.totalTokens ?? 0), 0);

  const rosterWorkers = useMemo(() => {
    if (filteredWorkers.length <= 2 || statusFilter === 'all') return filteredWorkers;
    if (statusFilter === 'active') {
      return filteredWorkers.filter((w) => w.status === 'running' || w.status === 'waiting');
    }
    return filteredWorkers.filter(
      (w) => w.status === 'done' || w.status === 'canceled' || w.status === 'stopped' || w.status === 'killed',
    );
  }, [filteredWorkers, statusFilter]);

  const workerByName = useMemo(() => {
    const map = new Map<string, SwarmWorker>();
    for (const worker of snapshot?.workers ?? []) {
      map.set(worker.name.toLowerCase(), worker);
    }
    return map;
  }, [snapshot?.workers]);

  const selectedWorker = useMemo(() => {
    if (!selectedWorkerId) return null;
    const target = selectedWorkerId.trim();
    const targetLower = target.toLowerCase();
    return (
      (snapshot?.workers ?? []).find(
        (w) =>
          w.id === target ||
          w.conversationId === target ||
          w.name.toLowerCase() === targetLower,
      ) ?? null
    );
  }, [selectedWorkerId, snapshot?.workers]);

  const messages = useMemo(() => {
    const list = [...(snapshot?.messages ?? [])];
    list.sort((a, b) => {
      if (a.source === b.source && a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) {
        return a.seq - b.seq;
      }
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      const seqA = a.seq ?? Number.MAX_SAFE_INTEGER;
      const seqB = b.seq ?? Number.MAX_SAFE_INTEGER;
      return seqA - seqB;
    });
    return list;
  }, [snapshot?.messages]);

  const visibleMessages = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return messages.filter((msg) => {
      if (sourceFilter !== 'all' && msg.source !== sourceFilter) return false;
      if (!showBriefs && msg.kind === 'brief') return false;
      if (!showEvents && (msg.kind === 'system' || msg.kind === 'control')) return false;
      if (channelFilter !== 'all' && (msg.channel ?? 'main') !== channelFilter.replace(/^#/, '')) {
        return false;
      }
      if (needle) {
        const haystack = `${msg.author}\n${msg.text}`.toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
  }, [messages, sourceFilter, showBriefs, showEvents, channelFilter, search]);

  const channels = snapshot?.channels ?? [];
  const plan = snapshot?.plan;
  const hasPlan = Boolean(plan && (plan.goal || plan.threads?.length || plan.tasks));
  const isSplit = Boolean(isExpanded && isWide);

  // Land on the most useful tab until the reader picks one themselves.
  const defaultView: SwarmView = hasPlan && filteredWorkers.length === 0 && messages.length === 0
    ? 'plan'
    : filteredWorkers.length === 0 && messages.length > 0
      ? 'board'
      : 'roster';
  const activeView: SwarmView = view ?? defaultView;
  const pickView = useCallback((next: SwarmView) => setView(next), []);

  // Board auto-scroll: stay pinned while the reader is near the bottom.
  const scrollBoardToBottom = useCallback((smooth = false) => {
    const el = boardScrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    setPinned(true);
    setShowJump(false);
  }, []);

  useEffect(() => {
    if (!pinned) return;
    const el = boardScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [visibleMessages.length, pinned, activeView, isSplit]);

  useEffect(() => {
    if (activeView !== 'board' && !isSplit) return;
    setPinned(true);
    setShowJump(false);
    const el = boardScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeView, isSplit]);

  const handleBoardScroll = useCallback(() => {
    const el = boardScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance < 72;
    setPinned(atBottom);
    setShowJump(!atBottom);
  }, []);

  // ---- Header title -------------------------------------------------------
  const activeTitleSource: SwarmSource =
    sourceFilter === 'swarm' || (sourceFilter === 'all' && !hasCswarm) ? 'swarm' : 'cswarm';
  const title = snapshot
    ? (snapshot.titles?.[activeTitleSource] ?? snapshot.title ?? 'Swarm Board')
    : 'Swarm Board';
  const titleEditable = hasCswarm && sourceFilter !== 'swarm';

  const beginTitleEdit = () => {
    if (!titleEditable) return;
    setTitleDraft(title);
    setTitleEditing(true);
  };

  const commitTitle = useCallback(async () => {
    if (titleCancelRef.current) {
      titleCancelRef.current = false;
      setTitleEditing(false);
      return;
    }
    if (!sessionId || savingTitle) return;
    const next = titleDraft.trim();
    if (!next || next === title) {
      setTitleEditing(false);
      return;
    }
    setSavingTitle(true);
    try {
      const res = await api.postSwarmBoard(sessionId, { source: 'cswarm', title: next });
      if (res.snapshot) onSnapshotUpdate?.(res.snapshot);
      setTitleEditing(false);
      pushNotice('Swarm title updated');
      onRefresh();
    } catch (err) {
      pushNotice(err instanceof Error ? err.message : 'Unable to rename swarm', 'error');
    } finally {
      setSavingTitle(false);
    }
  }, [sessionId, savingTitle, titleDraft, title, onSnapshotUpdate, pushNotice, onRefresh]);

  // ---- Spawn --------------------------------------------------------------
  const spawnNameValid = SLUG_RE.test(spawnName.trim());
  const spawnBriefValid = spawnBrief.trim().length > 0;

  const submitSpawn = useCallback(async () => {
    if (!sessionId || spawning) return;
    if (!spawnNameValid) {
      setSpawnError('Name must be a lowercase slug like coder-1.');
      return;
    }
    if (!spawnBriefValid) {
      setSpawnError('Add a brief so the worker knows what to do.');
      return;
    }
    setSpawning(true);
    setSpawnError(null);
    try {
      const res = await api.spawnSwarmWorker(sessionId, {
        source: spawnSource,
        name: spawnName.trim(),
        brief: spawnBrief.trim(),
        preset: spawnSource === 'cswarm' && spawnPreset ? spawnPreset : undefined,
        role: spawnSource === 'cswarm' && spawnRole.trim() ? spawnRole.trim() : undefined,
        workspace: spawnWorkspace,
      });
      if (res.snapshot) onSnapshotUpdate?.(res.snapshot);
      pushNotice(
        res.routedVia === 'coordinator'
          ? `Requested coordinator to spawn @${spawnName.trim()}`
          : `Spawned @${spawnName.trim()}`,
      );
      setSpawnName('');
      setSpawnBrief('');
      setSpawnRole('');
      setSpawnPreset('');
      setSpawnOpen(false);
      onRefresh();
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : 'Unable to spawn worker');
    } finally {
      setSpawning(false);
    }
  }, [
    sessionId,
    spawning,
    spawnNameValid,
    spawnBriefValid,
    spawnSource,
    spawnName,
    spawnBrief,
    spawnPreset,
    spawnRole,
    spawnWorkspace,
    snapshot?.cswarmDefaultModel,
    onSnapshotUpdate,
    pushNotice,
    onRefresh,
  ]);

  // ---- Worker actions -----------------------------------------------------
  const handleStopWorker = useCallback(
    async (worker: SwarmWorker, clean: boolean) => {
      if (!sessionId || busyWorkerId) return;
      setBusyWorkerId(worker.id);
      try {
        const res = await api.killSwarmWorker(sessionId, worker.id, {
          source: worker.source,
          workerName: worker.name,
          removeWorktree: clean,
          deleteBranch: clean,
        });
        if (res.snapshot) onSnapshotUpdate?.(res.snapshot);
        pushNotice(
          res.routedVia === 'coordinator'
            ? `Requested coordinator to stop @${worker.name}`
            : clean
              ? `Stopped @${worker.name} & cleaned worktree`
              : `Stopped @${worker.name}`,
        );
        onRefresh();
      } catch (err) {
        pushNotice(err instanceof Error ? err.message : 'Unable to stop worker', 'error');
      } finally {
        setBusyWorkerId(null);
      }
    },
    [sessionId, busyWorkerId, onSnapshotUpdate, pushNotice, onRefresh],
  );

  const handleMessageWorker = useCallback(
    async (worker: SwarmWorker, text: string) => {
      if (!sessionId) return;
      const shouldSteer = worker.source === 'cswarm' && worker.status === 'running';
      try {
        const res = await api.messageSwarmWorker(sessionId, worker.id, {
          source: worker.source,
          message: text,
          workerName: worker.name,
          ...(shouldSteer ? { steer: true } : {}),
        });
        const route =
          res.routedVia === 'coordinator'
            ? 'Via Coordinator'
            : res.mode === 'steered'
              ? 'Steered'
              : 'Direct';
        setRoutes((prev) => ({ ...prev, [worker.id]: route }));
        if (res.snapshot) onSnapshotUpdate?.(res.snapshot);
        pushNotice(
          res.routedVia === 'coordinator'
            ? `Routed via Coordinator to @${worker.name}`
            : shouldSteer
              ? `Steered @${worker.name} · Direct`
              : `Sent to @${worker.name} · Direct`,
        );
        onRefresh();
      } catch (err) {
        pushNotice(err instanceof Error ? err.message : 'Message failed', 'error');
        throw err;
      }
    },
    [sessionId, onSnapshotUpdate, pushNotice, onRefresh],
  );

  const handleRespawnWorker = useCallback(
    async (worker: SwarmWorker, preset: string, brief: string) => {
      if (!sessionId) return;
      setBusyWorkerId(worker.id);
      try {
        const res = await api.respawnSwarmWorker(sessionId, worker.id, {
          preset: preset || undefined,
          brief: brief || undefined,
        });
        if (res.snapshot) onSnapshotUpdate?.(res.snapshot);
        pushNotice(`Respawned @${worker.name}`);
        onRefresh();
      } catch (err) {
        pushNotice(err instanceof Error ? err.message : 'Unable to respawn worker', 'error');
        throw err;
      } finally {
        setBusyWorkerId(null);
      }
    },
    [sessionId, onSnapshotUpdate, pushNotice, onRefresh],
  );

  const liveCswarmWorkers = (snapshot?.workers ?? []).filter(
    (w) => w.source === 'cswarm' && (w.status === 'running' || w.status === 'waiting'),
  );

  const handleStopAll = useCallback(async () => {
    if (!sessionId || stoppingAll) return;
    setStoppingAll(true);
    try {
      const res = await api.killAllSwarmWorkers(sessionId);
      if (res.snapshot) onSnapshotUpdate?.(res.snapshot);
      pushNotice(`Stopped ${liveCswarmWorkers.length} cswarm worker${liveCswarmWorkers.length === 1 ? '' : 's'}`);
      setConfirmStopAll(false);
      onRefresh();
    } catch (err) {
      pushNotice(err instanceof Error ? err.message : 'Unable to stop workers', 'error');
    } finally {
      setStoppingAll(false);
    }
  }, [sessionId, stoppingAll, onSnapshotUpdate, pushNotice, liveCswarmWorkers.length, onRefresh]);

  // ---- Board composer -----------------------------------------------------
  const composerWorkers = useMemo(() => {
    const workers = snapshot?.workers ?? [];
    return workers.filter((w) => w.source === composerSource && w.canMessage);
  }, [snapshot?.workers, composerSource]);

  const composerTargetWorker = composerWorkers.find((w) => w.id === composerTarget);
  const composerMode =
    composerSource === 'cswarm'
      ? composerTargetWorker
        ? 'Direct'
        : 'Board'
      : 'Via Coordinator';

  useEffect(() => {
    if (composerTarget !== 'board' && !composerWorkers.some((w) => w.id === composerTarget)) {
      setComposerTarget('board');
    }
  }, [composerTarget, composerWorkers]);

  const sendBoardMessage = useCallback(async () => {
    if (!sessionId || sending) return;
    const text = composerDraft.trim();
    if (!text) return;
    setSending(true);
    try {
      if (composerSource === 'cswarm' && composerTargetWorker) {
        const shouldSteer = composerTargetWorker.status === 'running';
        const res = await api.messageSwarmWorker(sessionId, composerTargetWorker.id, {
          source: 'cswarm',
          message: text,
          workerName: composerTargetWorker.name,
          ...(shouldSteer ? { steer: true } : {}),
        });
        setRoutes((prev) => ({ ...prev, [composerTargetWorker.id]: shouldSteer ? 'Steered' : 'Direct' }));
        if (res.snapshot) onSnapshotUpdate?.(res.snapshot);
        pushNotice(
          shouldSteer
            ? `Steered @${composerTargetWorker.name} · Direct`
            : `Sent to @${composerTargetWorker.name} · Direct`,
        );
      } else {
        const res = await api.postSwarmBoard(sessionId, {
          source: composerSource,
          message: text,
          targetWorker: composerTargetWorker?.name,
        });
        if (res.snapshot) onSnapshotUpdate?.(res.snapshot);
        pushNotice(
          composerTargetWorker
            ? `Routed via Coordinator to @${composerTargetWorker.name} (steered)`
            : `Posted to #main · ${composerSource}`,
        );
      }
      setComposerDraft('');
      setPinned(true);
      onRefresh();
    } catch (err) {
      pushNotice(err instanceof Error ? err.message : 'Message failed', 'error');
    } finally {
      setSending(false);
    }
  }, [
    sessionId,
    sending,
    composerDraft,
    composerSource,
    composerTargetWorker,
    onSnapshotUpdate,
    pushNotice,
    onRefresh,
  ]);

  // ---- Render helpers -----------------------------------------------------
  const rosterList = (
    <div className="swb-roster">
      {filteredWorkers.length > 2 && (
        <div className="swb-filter-row">
          {(['all', 'active', 'done'] as const).map((filter) => (
            <button
              key={filter}
              type="button"
              className={`swb-pill${statusFilter === filter ? ' active' : ''}`}
              onClick={() => setStatusFilter(filter)}
            >
              {filter === 'all' ? 'All' : filter === 'active' ? 'Active' : 'Done'}
              <span className="swb-pill-count">
                {filter === 'all'
                  ? filteredWorkers.length
                  : filter === 'active'
                    ? filteredWorkers.filter((w) => w.status === 'running' || w.status === 'waiting').length
                    : filteredWorkers.filter(
                        (w) => w.status === 'done' || w.status === 'canceled' || w.status === 'stopped' || w.status === 'killed',
                      ).length}
              </span>
            </button>
          ))}
        </div>
      )}
      {rosterWorkers.length === 0 && (
        <div className="swb-loading">
          {loading && !snapshot ? (
            <>
              <Loader2 size={12} className="spin" />
              <span>Loading swarm state…</span>
            </>
          ) : filteredWorkers.length === 0 ? (
            'No workers yet — spawn one to get started.'
          ) : (
            'No workers match this filter.'
          )}
        </div>
      )}
      {rosterWorkers.map((worker) => (
        <WorkerCard
          key={`${worker.source}:${worker.id}`}
          worker={worker}
          nowTick={worker.status === 'running' ? nowTick : 0}
          busy={busyWorkerId === worker.id}
          lastRoute={routes[worker.id]}
          onInspectWorker={handleSelectWorkerId}
          onStopWorker={handleStopWorker}
          onMessageWorker={handleMessageWorker}
          onRespawnWorker={handleRespawnWorker}
          presets={presets}
          defaultModel={snapshot?.cswarmDefaultModel}
        />
      ))}
    </div>
  );

  const boardView = (
    <div className="swb-board">
      <div className="swb-board-toolbar">
        {channels.length > 1 && (
          <div className="swb-channel-row">
            <button
              type="button"
              className={`swb-pill${channelFilter === 'all' ? ' active' : ''}`}
              onClick={() => setChannelFilter('all')}
            >
              All
            </button>
            {channels.map((channel) => {
              const key = channel.name.replace(/^#/, '');
              return (
                <button
                  key={channel.name}
                  type="button"
                  className={`swb-pill${channelFilter === key ? ' active' : ''}`}
                  title={channel.topic}
                  onClick={() => setChannelFilter(key)}
                >
                  {channelLabel(channel.name)}
                  <span className="swb-pill-count">{channel.messageCount}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className="swb-board-tools">
          <button
            type="button"
            className={`swb-toggle${searchOpen ? ' active' : ''}`}
            aria-pressed={searchOpen}
            title="Search board"
            onClick={() => setSearchOpen((v) => !v)}
          >
            <Search size={12} />
          </button>
          <button
            type="button"
            className={`swb-toggle${showBriefs ? ' active' : ''}`}
            aria-pressed={showBriefs}
            onClick={() => setShowBriefs((v) => !v)}
          >
            Briefs
          </button>
          <button
            type="button"
            className={`swb-toggle${showEvents ? ' active' : ''}`}
            aria-pressed={showEvents}
            onClick={() => setShowEvents((v) => !v)}
          >
            System
          </button>
          <span className="swb-head-spacer" />
          <span className="swb-board-count">
            {visibleMessages.length}/{messages.length}
          </span>
        </div>
        {searchOpen && (
          <div className="swb-search-row">
            <Search size={12} className="swb-search-ico" />
            <input
              className="swb-input swb-search-input"
              value={search}
              placeholder="Search messages…"
              autoFocus
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button type="button" className="swb-iconbtn" onClick={() => setSearch('')} aria-label="Clear search">
                <X size={12} />
              </button>
            )}
          </div>
        )}
      </div>

      <div className="swb-board-wrap">
        <div className="swb-scroll swb-board-scroll" ref={boardScrollRef} onScroll={handleBoardScroll}>
          {visibleMessages.length === 0 && (
            <div className="swb-loading">
              {messages.length === 0
                ? 'No board messages yet. Post a note to coordinate workers.'
                : 'No messages match these filters.'}
            </div>
          )}
          {visibleMessages.map((msg) => (
            <MessageCard
              key={`${msg.source}:${msg.id}`}
              message={msg}
              workerByName={workerByName}
              onSelectWorker={handleSelectWorkerId}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
        {showJump && (
          <button type="button" className="swb-jump" onClick={() => scrollBoardToBottom(true)}>
            <ArrowDown size={12} />
            <span>Jump to latest</span>
          </button>
        )}
      </div>

      <div className="swb-composer">
        <div className="swb-composer-top">
          {bothSources ? (
            <select
              className="field-select swb-select swb-select-xs"
              value={composerSource}
              aria-label="Board source"
              onChange={(e) => {
                setComposerSource(e.target.value as SwarmSource);
                setComposerTarget('board');
              }}
            >
              {hasCswarm && <option value="cswarm">cswarm</option>}
              {hasSwarm && <option value="swarm">swarm</option>}
            </select>
          ) : (
            <span className={`swb-src swb-src-${composerSource}`}>{composerSource}</span>
          )}
          <select
            className="field-select swb-select swb-select-xs swb-target-select"
            value={composerTarget}
            aria-label="Message target"
            onChange={(e) => setComposerTarget(e.target.value)}
          >
            <option value="board">Board (All)</option>
            {composerWorkers.map((worker) => (
              <option key={worker.id} value={worker.id}>
                @{worker.name}
              </option>
            ))}
          </select>
          <span className="swb-head-spacer" />
          <span className={`swb-mode swb-mode-${composerSource}`}>
            {composerMode === 'Direct'
              ? 'Direct (/cswarm)'
              : composerMode === 'Board'
                ? 'Board (/cswarm)'
                : 'Via Coordinator (/swarm)'}
          </span>
        </div>
        <div className="swb-composer-row">
          <textarea
            className="swb-textarea swb-composer-input"
            rows={1}
            value={composerDraft}
            placeholder={
              composerTargetWorker ? `Message @${composerTargetWorker.name}…` : 'Post to the swarm board…'
            }
            onChange={(e) => {
              setComposerDraft(e.target.value);
              autoGrow(e.target);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendBoardMessage();
              }
            }}
          />
          <button
            type="button"
            className="swb-send"
            disabled={!composerDraft.trim() || sending}
            onClick={() => void sendBoardMessage()}
            aria-label="Send board message"
          >
            {sending ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
          </button>
        </div>
      </div>
    </div>
  );

  const planView = plan ? (
    <div className="swb-scroll">
      <PlanView plan={plan} workers={snapshot?.workers ?? []} onSelectWorker={(id) => onSelectWorker?.(id)} />
    </div>
  ) : null;

  const inspectorView = selectedWorker && sessionId ? (
    <SwarmWorkerInspector
      sessionId={sessionId}
      worker={selectedWorker}
      onBack={isSplit ? undefined : () => onSelectWorker?.(null)}
      onOpenFile={onOpenFile}
      onRefresh={onRefresh}
      onNotice={pushNotice}
      onSnapshotUpdate={onSnapshotUpdate}
      presets={presets}
      defaultModel={snapshot?.cswarmDefaultModel}
      syncNonce={syncNonce}
      autoExpandReasoning={autoExpandReasoning}
      models={models}
      playfulWorkingStatus={playfulWorkingStatus}
    />
  ) : null;

  // ---- Empty / loading states --------------------------------------------
  const noContent =
    !snapshot ||
    ((snapshot.workers?.length ?? 0) === 0 &&
      (snapshot.messages?.length ?? 0) === 0 &&
      !hasPlan);
  const isEmpty = !sessionId || (noContent && !loading && !spawnOpen);

  const emptyState = (
    <div className="swb-empty">
      <div className="swb-empty-icon">
        <Users size={20} />
      </div>
      <div className="swb-empty-title">Swarm Board</div>
      <p>
        {!sessionId
          ? 'Open a session to coordinate /cswarm and /swarm workers from one board.'
          : 'Start a swarm or spawn a worker to coordinate multiple agents from this panel.'}
      </p>
      <div className="swb-empty-actions">
        <button
          type="button"
          className="swb-empty-btn primary"
          disabled={!sessionId}
          onClick={() => onPrefillComposer('/cswarm ')}
        >
          <Zap size={13} />
          <span>Start /cswarm</span>
        </button>
        <button
          type="button"
          className="swb-empty-btn"
          disabled={!sessionId}
          onClick={() => onPrefillComposer('/swarm ')}
        >
          <Layers size={13} />
          <span>Start /swarm</span>
        </button>
        {snapshot?.cswarmAvailable && (
          <button
            type="button"
            className="swb-empty-btn"
            onClick={() => {
              setSpawnSource('cswarm');
              setSpawnOpen(true);
            }}
          >
            <Plus size={13} />
            <span>Spawn worker</span>
          </button>
        )}
        {!snapshot?.cswarmAvailable && (
          <button type="button" className="swb-empty-btn" onClick={onOpenSubagentSettings}>
            <Settings size={13} />
            <span>Configure Subagents</span>
          </button>
        )}
      </div>
    </div>
  );

  if (!sessionId) {
    return (
      <div className="swb-root">
        <div className="swb-scroll">{emptyState}</div>
      </div>
    );
  }

  const statsEmpty = !snapshot;

  const showEmptyBody = isEmpty && Boolean(sessionId);
  const isDrilled = Boolean(!isSplit && selectedWorker && inspectorView);
  const rightPane =
    selectedWorker && inspectorView
      ? inspectorView
      : activeView === 'plan' && planView
        ? planView
        : boardView;

  return (
    <div className={`swb-root${isSplit ? ' is-split' : ''}${isDrilled ? ' is-drilled' : ''}`}>
      <div className="swb-header">
        <div className="swb-title-row">
          {titleEditing ? (
            <input
              className="swb-input swb-title-input"
              value={titleDraft}
              autoFocus
              maxLength={80}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void commitTitle()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void commitTitle();
                }
                if (e.key === 'Escape') {
                  titleCancelRef.current = true;
                  setTitleEditing(false);
                }
              }}
            />
          ) : (
            <>
              <span
                className={`swb-title${titleEditable ? ' is-editable' : ''}`}
                title={titleEditable ? 'Click to rename' : title}
                role={titleEditable ? 'button' : undefined}
                tabIndex={titleEditable ? 0 : undefined}
                onClick={titleEditable ? beginTitleEdit : undefined}
                onKeyDown={
                  titleEditable
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          beginTitleEdit();
                        }
                      }
                    : undefined
                }
              >
                {title}
              </span>
              {titleEditable && (
                <button
                  type="button"
                  className="swb-iconbtn"
                  title="Rename swarm"
                  aria-label="Rename swarm"
                  onClick={beginTitleEdit}
                >
                  <Pencil size={12} />
                </button>
              )}
            </>
          )}
          <span className="swb-head-spacer" />
          {savingTitle && <Loader2 size={12} className="spin swb-muted-icon" />}
          <button
            type="button"
            className="swb-iconbtn"
            title="Refresh swarm board"
            aria-label="Refresh swarm board"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
          </button>
        </div>

        <div className="swb-src-row">
          {hasCswarm && (
            <span className="swb-src-badge swb-src-cswarm">
              cswarm
              {snapshot?.cswarmProviderName && (
                <span className="swb-src-provider">{snapshot.cswarmProviderName}</span>
              )}
            </span>
          )}
          {hasSwarm && (
            <span className="swb-src-badge swb-src-swarm">
              swarm
              <span className="swb-src-provider">Native</span>
            </span>
          )}
          {bothSources && (
            <div className="swb-filter-row swb-filter-inline">
              {(['all', 'cswarm', 'swarm'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`swb-pill${sourceFilter === value ? ' active' : ''}`}
                  onClick={() => setSourceFilter(value)}
                >
                  {value === 'all' ? 'All' : value}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="swb-stats">
          <span className="swb-stat">
            <span className="swb-stat-num">{activeCount}</span>
            <span className="swb-stat-label">active</span>
          </span>
          <span className="swb-stat">
            <span className="swb-stat-num">{waitingCount}</span>
            <span className="swb-stat-label">waiting</span>
          </span>
          <span className="swb-stat">
            <span className="swb-stat-num">
              {sourceFilter === 'all' ? (snapshot?.totalWorkers ?? filteredWorkers.length) : filteredWorkers.length}
            </span>
            <span className="swb-stat-label">workers</span>
          </span>
          <span className="swb-stat">
            <span className="swb-stat-num">{messages.length}</span>
            <span className="swb-stat-label">posts</span>
          </span>
          {totalTokens > 0 && (
            <span className="swb-stat">
              <span className="swb-stat-num">{formatTokens(totalTokens)}</span>
              <span className="swb-stat-label">tok</span>
            </span>
          )}
          {statsEmpty && <span className="swb-stat-label">loading…</span>}
        </div>

        <div className="swb-actions">
          <button
            type="button"
            className="swb-action"
            disabled={!sessionId}
            onClick={onRefresh}
            title="Refresh"
          >
            <RefreshCw size={12} />
            <span>Refresh</span>
          </button>
          {canSpawn && (
            <button
              type="button"
              className={`swb-action${spawnOpen ? ' active' : ''}`}
              disabled={!sessionId}
              aria-expanded={spawnOpen}
              onClick={() => {
                setSpawnOpen((v) => !v);
                setSpawnError(null);
              }}
            >
              <Plus size={12} />
              <span>Spawn</span>
            </button>
          )}
          {liveCswarmWorkers.length > 0 && (
            confirmStopAll ? (
              <span className="swb-confirm-bar">
                <span>Stop {liveCswarmWorkers.length}?</span>
                <button
                  type="button"
                  className="swb-action danger"
                  disabled={stoppingAll}
                  onClick={() => void handleStopAll()}
                >
                  {stoppingAll ? <Loader2 size={12} className="spin" /> : <StopCircle size={12} />}
                  <span>Confirm</span>
                </button>
                <button type="button" className="swb-action" onClick={() => setConfirmStopAll(false)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="swb-action danger"
                onClick={() => setConfirmStopAll(true)}
              >
                <StopCircle size={12} />
                <span>Stop all</span>
              </button>
            )
          )}
        </div>

        {spawnOpen && (
          <div className="swb-drawer">
            <div className="swb-drawer-head">
              <span className="swb-drawer-title">
                <Plus size={12} />
                Spawn worker
              </span>
              <span className="swb-head-spacer" />
              <button
                type="button"
                className="swb-iconbtn"
                onClick={() => setSpawnOpen(false)}
                aria-label="Close spawn form"
              >
                <X size={12} />
              </button>
            </div>
            <div className="swb-drawer-grid">
              {(canSpawnCswarm && canSpawnSwarm) && (
                <label className="swb-field">
                  <span className="swb-label">Source</span>
                  <select
                    className="field-select swb-select"
                    value={spawnSource}
                    onChange={(e) => setSpawnSource(e.target.value as SwarmSource)}
                  >
                    {canSpawnCswarm && <option value="cswarm">cswarm</option>}
                    {canSpawnSwarm && <option value="swarm">swarm</option>}
                  </select>
                </label>
              )}
              <label className="swb-field">
                <span className="swb-label">Name</span>
                <input
                  className="swb-input"
                  value={spawnName}
                  placeholder="coder-1"
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(e) => {
                    setSpawnName(e.target.value.toLowerCase());
                    setSpawnError(null);
                  }}
                />
              </label>
              {spawnSource === 'cswarm' ? (
                <>
                  <label className="swb-field">
                    <span className="swb-label">Preset</span>
                    <select
                      className="field-select swb-select"
                      value={spawnPreset}
                      onChange={(e) => setSpawnPreset(e.target.value)}
                    >
                      <option value="">
                        Default
                        {snapshot?.cswarmDefaultModel
                          ? ` (${snapshot.cswarmDefaultProvider === 'google' ? 'Google · ' : ''}${snapshot.cswarmDefaultModel})`
                          : ''}
                      </option>
                      {presets.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.label} · {preset.provider === 'google' ? '[Google] ' : ''}{preset.model}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="swb-field">
                    <span className="swb-label">Workspace</span>
                    <select
                      className="field-select swb-select"
                      value={
                        spawnWorkspace === 'share' || spawnWorkspace === 'branch'
                          ? 'worktree'
                          : spawnWorkspace
                      }
                      onChange={(e) => setSpawnWorkspace(e.target.value as WorkspaceChoice)}
                    >
                      <option value="worktree">worktree</option>
                      <option value="inherit">inherit</option>
                    </select>
                  </label>
                  <label className="swb-field">
                    <span className="swb-label">Role (optional)</span>
                    <input
                      className="swb-input"
                      value={spawnRole}
                      placeholder="coder"
                      onChange={(e) => setSpawnRole(e.target.value)}
                    />
                  </label>
                </>
              ) : (
                <label className="swb-field">
                  <span className="swb-label">Workspace</span>
                  <select
                    className="field-select swb-select"
                    value={spawnWorkspace}
                    onChange={(e) => setSpawnWorkspace(e.target.value as WorkspaceChoice)}
                  >
                    <option value="inherit">inherit</option>
                    <option value="share">share</option>
                    <option value="branch">branch</option>
                  </select>
                </label>
              )}
              <label className="swb-field swb-field-wide">
                <span className="swb-label">Brief</span>
                <textarea
                  className="swb-textarea"
                  rows={3}
                  value={spawnBrief}
                  placeholder="What should this worker do? Include file ownership and what done looks like."
                  onChange={(e) => {
                    setSpawnBrief(e.target.value);
                    setSpawnError(null);
                  }}
                />
              </label>
            </div>
            {spawnError && <div className="swb-spawn-error">{spawnError}</div>}
            <div className="swb-drawer-actions">
              <button
                type="button"
                className="swb-wbtn primary"
                disabled={spawning || !spawnNameValid || !spawnBriefValid}
                onClick={() => void submitSpawn()}
              >
                {spawning ? <Loader2 size={11} className="spin" /> : <Plus size={11} />}
                <span>Spawn {spawnSource}</span>
              </button>
              <span className="swb-inline-hint">
                {spawnSource === 'cswarm'
                  ? 'Custom-provider worker with its own role preset.'
                  : 'Native Antigravity ACP worker.'}
              </span>
            </div>
          </div>
        )}

      </div>

      {notice && (
        <div className={`swb-notice swb-notice-bar${notice.tone === 'error' ? ' is-error' : ''}`} role="status">
          {notice.tone === 'error' ? <AlertCircle size={12} /> : <CheckCircleMini />}
          <span>{notice.text}</span>
        </div>
      )}

      {showEmptyBody ? (
        <div className="swb-scroll">{emptyState}</div>
      ) : (
        <>
          <div className="swb-tabs">
            <div className="segmented segmented-sm" role="tablist" aria-label="Swarm board view">
              {!isSplit && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === 'roster' && !selectedWorker}
                  className={`segmented-item${activeView === 'roster' && !selectedWorker ? ' active' : ''}`}
                  onClick={() => {
                    pickView('roster');
                    onSelectWorker?.(null);
                  }}
                >
                  <Users size={12} />
                  <span>Roster</span>
                  {activeCount > 0 && <span className="segmented-count">{activeCount}</span>}
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'board' && !selectedWorker}
                className={`segmented-item${activeView === 'board' && !selectedWorker ? ' active' : ''}`}
                onClick={() => {
                  pickView('board');
                  onSelectWorker?.(null);
                }}
              >
                <MessageSquare size={12} />
                <span>Board</span>
                {messages.length > 0 && <span className="segmented-count">{messages.length}</span>}
              </button>
              {hasPlan && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === 'plan' && !selectedWorker}
                  className={`segmented-item${activeView === 'plan' && !selectedWorker ? ' active' : ''}`}
                  onClick={() => {
                    pickView('plan');
                    onSelectWorker?.(null);
                  }}
                >
                  <ListChecks size={12} />
                  <span>Plan</span>
                </button>
              )}
              {selectedWorker && (
                <span className="swb-tab-current">
                  <ChevronRight size={11} />
                  {selectedWorker.name}
                </span>
              )}
            </div>
            {isSplit && (
              <span className="swb-split-hint">
                <Layers size={11} />
                Roster + {selectedWorker ? 'Inspector' : activeView === 'plan' ? 'Plan' : 'Board'}
              </span>
            )}
          </div>

          {isSplit ? (
            <div className="swb-split">
              <div className="swb-split-left">
                <div className="swb-scroll">{rosterList}</div>
              </div>
              <div className="swb-split-right">{rightPane}</div>
            </div>
          ) : selectedWorker && inspectorView ? (
            <div className="swb-drill">{inspectorView}</div>
          ) : activeView === 'board' ? (
            <div className="swb-view-fill">{boardView}</div>
          ) : activeView === 'plan' && planView ? (
            <div className="swb-view-fill">{planView}</div>
          ) : (
            <div className="swb-view-fill">
              <div className="swb-scroll">{rosterList}</div>
            </div>
          )}
        </>
      )}
    </div>
  );
});

/** Tiny inline check mark used by the notice strip (avoids another lucide import). */
function CheckCircleMini() {
  return <span className="swb-notice-check" aria-hidden="true">✓</span>;
}

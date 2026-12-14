import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ArrowDown,
  BarChart2,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  FileEdit,
  FileText,
  GitFork,
  Layers,
  Loader2,
  Minimize2,
  MoreHorizontal,
  RotateCcw,
  Search,
  ShieldAlert,
  Terminal,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { Logo } from './Logo';
import { ErrorBoundary } from './ErrorBoundary';
import { SubagentCard } from './SubagentCard';
import { ModelIcon } from './ModelIcon';
import {
  computeCacheHitRate,
  findModelDescriptor,
  stripOpenAiModelPrefix,
  type CompactionSummary,
  type ImageAttachment,
  type MessageTurn,
  type ModelDescriptor,
  type QuoteContext,
  type Session,
  type SteeredMessage,
  type SubagentActivity,
  type ThinkingBlock,
  type ToolCallDetails,
  type ToolCallItem,
} from '@graviton/shared';
import { MarkdownView } from '../lib/markdown';
import { FileTypeIcon } from '../lib/file-icons';
import { formatDuration, formatTokens } from '../lib/format';
import {
  getTimelineScrollTop,
  getTimelineVisibleCount,
  setTimelineScrollTop,
  setTimelineVisibleCount,
  useTimelineExpanded,
} from '../lib/timeline-ui-state';

export interface ChatTimelineProps {
  session: Session | null;
  sessionLoading?: boolean;
  loadingSessionTitle?: string;
  sessionLoadError?: string;
  onRetryLoadSession?: () => void;
  models?: ModelDescriptor[];
  workspaceName: string;
  onForkFromTurn: (turnId: string) => void;
  onRewindToTurn: (turnId: string) => void;
  onSubmitUiAnswer: (summary: string, data: Record<string, unknown>) => void;
  onRunShellCommand: (cmd: string) => void;
  onOpenFile: (path: string, line?: number) => void;
  onPickStarter?: (prompt: string) => void;
  onLoadToolDetails?: (sessionId: string, turnId: string, toolId: string) => Promise<ToolCallDetails | null>;
  onOpenInSwarmBoard?: (workerId: string) => void;
  onCancelCompaction?: () => void;
  onSendQuickPrompt?: (prompt: string) => void;
  autoExpandActivity?: boolean;
  autoExpandReasoning?: boolean;
}

const INITIAL_VISIBLE_TURNS = 24;
const VISIBLE_TURNS_STEP = 24;
const MAX_INITIAL_DIFF_LINES = 300;
const MAX_INITIAL_OUTPUT_CHARS = 32_000;

function resolveImageSrc(img: ImageAttachment, sessionId?: string | null): string {
  if (img.dataBase64) return `data:${img.mimeType};base64,${img.dataBase64}`;
  if (img.url) return img.url;
  if (sessionId) {
    return `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(img.id)}`;
  }
  return '';
}

const TurnErrorBoundary = React.memo(function TurnErrorBoundary({
  sessionId,
  turnId,
  turnStatus,
  children,
}: {
  sessionId: string;
  turnId: string;
  turnStatus: MessageTurn['status'];
  children: React.ReactNode;
}) {
  const resetKeys = useMemo(() => [sessionId, turnId, turnStatus], [sessionId, turnId, turnStatus]);
  return (
    <ErrorBoundary variant="inline" title="Message" resetKeys={resetKeys}>
      {children}
    </ErrorBoundary>
  );
});

const STARTERS = [
  {
    title: 'Explain this codebase',
    hint: 'Architecture, entry points and how to run it',
    prompt: 'Explain this codebase: the architecture, key entry points, and how to run the tests.',
  },
  {
    title: 'Find and fix a bug',
    hint: 'Trace a failing behaviour to its root cause',
    prompt: 'Help me find and fix a bug. Reproduce the problem, trace the root cause, and make a minimal fix. The problem: ',
  },
  {
    title: 'Write tests for…',
    hint: 'Cover a file or feature with tests',
    prompt: 'Write tests for ',
  },
  {
    title: 'Plan a new feature',
    hint: 'A step-by-step plan before any code changes',
    prompt: '/plan Outline a step-by-step implementation plan, with the files to change, for: ',
  },
];

interface ActivitySummary {
  changedFiles: number;
  additions: number;
  deletions: number;
  exploredCount: number;
  commands: number;
  subagents: number;
  runningTool?: ToolCallItem;
  totalItems: number;
}

function countDiffStats(diff?: string): { add: number; del: number } {
  if (!diff) return { add: 0, del: 0 };
  let add = 0;
  let del = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) add++;
    else if (line.startsWith('-') && !line.startsWith('---')) del++;
  }
  return { add, del };
}

function summarizeTurnActivity(turn: MessageTurn): ActivitySummary {
  const editedFiles = new Set<string>();
  let additions = 0;
  let deletions = 0;
  let exploredCount = 0;
  let commands = 0;
  let runningTool: ToolCallItem | undefined;

  for (const tc of turn.toolCalls) {
    if (tc.status === 'running' || tc.status === 'waiting_permission') {
      runningTool = tc;
    }
    if (tc.kind === 'edit') {
      editedFiles.add(tc.filePath || tc.title || tc.id);
      const st = tc.diffStats ?? countDiffStats(tc.diff);
      additions += st.add;
      deletions += st.del;
    } else if (tc.kind === 'read' || tc.kind === 'search') {
      exploredCount++;
    } else if (tc.kind === 'command') {
      commands++;
    }
  }

  const thinkingCount =
    turn.thinkingBlocks && turn.thinkingBlocks.length > 0
      ? turn.thinkingBlocks.length
      : turn.thinking?.trim()
        ? 1
        : 0;

  return {
    changedFiles: editedFiles.size,
    additions,
    deletions,
    exploredCount,
    commands,
    subagents: turn.subagents.length,
    runningTool,
    totalItems:
      turn.toolCalls.length +
      turn.subagents.length +
      thinkingCount +
      (turn.plan?.length ? 1 : 0),
  };
}

function ToolRowIcon({ kind }: { kind: ToolCallItem['kind'] }) {
  switch (kind) {
    case 'read':
      return <FileText size={13} className="oc-tool-ico oc-tool-ico-read" />;
    case 'edit':
      return <FileEdit size={13} className="oc-tool-ico oc-tool-ico-edit" />;
    case 'command':
      return <Terminal size={13} className="oc-tool-ico oc-tool-ico-cmd" />;
    case 'search':
      return <Search size={13} className="oc-tool-ico oc-tool-ico-search" />;
    case 'subagent':
      return <Bot size={13} className="oc-tool-ico oc-tool-ico-agent" />;
    default:
      return <Wrench size={13} className="oc-tool-ico oc-tool-ico-other" />;
  }
}

function toolDisplayLabel(tool: ToolCallItem): string {
  switch (tool.kind) {
    case 'read':
      return 'Read';
    case 'edit':
      return 'Edit';
    case 'command':
      return 'Bash';
    case 'search':
      return 'Search';
    case 'subagent':
      return 'Subagent';
    case 'mcp':
      return 'MCP';
    default:
      return tool.name;
  }
}

function extractCommandStringFromParams(parameters?: Record<string, unknown>): string | undefined {
  if (!parameters) return undefined;
  for (const key of ['CommandLine', 'command', 'cmd']) {
    if (typeof parameters[key] === 'string' && (parameters[key] as string).trim()) {
      return (parameters[key] as string).trim();
    }
  }
  return undefined;
}

function extractCommandString(tool: ToolCallItem): string | undefined {
  return extractCommandStringFromParams(tool.parameters);
}

function toolTargetPreview(tool: ToolCallItem): string {
  if (tool.kind === 'command') {
    const cmd = extractCommandString(tool);
    if (cmd) return cmd;
  }
  if (tool.filePath) return tool.filePath;
  const p = tool.parameters;
  if (p) {
    for (const key of ['Path', 'TargetFile', 'filePath', 'path', 'Query', 'query', 'pattern']) {
      if (typeof p[key] === 'string' && (p[key] as string).trim()) {
        return (p[key] as string).trim();
      }
    }
  }
  return tool.title;
}

const MinimalToolRow = React.memo(function MinimalToolRow({
  sessionId,
  turnId,
  tool,
  onOpenFile,
  onLoadToolDetails,
}: {
  sessionId: string;
  turnId: string;
  tool: ToolCallItem;
  onOpenFile: (path: string, line?: number) => void;
  onLoadToolDetails?: (sessionId: string, turnId: string, toolId: string) => Promise<ToolCallDetails | null>;
}) {
  // OpenChamber 1:1: never auto-expand tool rows (even for diffs or errors).
  // User-expanded state is persisted per session so switching sessions does not collapse it.
  const [expanded, setExpanded] = useTimelineExpanded(sessionId, `tool:${turnId}:${tool.id}`);
  const [paramsOpen, setParamsOpen] = useTimelineExpanded(
    sessionId,
    `tool-params:${turnId}:${tool.id}`,
  );
  const [copied, setCopied] = useState(false);
  const [showAllDiff, setShowAllDiff] = useState(false);
  const [showAllOutput, setShowAllOutput] = useState(false);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [loadedDetails, setLoadedDetails] = useState<ToolCallDetails | null>(null);
  const detailsRequestedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectiveOutput = tool.output ?? loadedDetails?.output;
  const effectiveDiff = tool.diff ?? loadedDetails?.diff;
  const effectiveParameters = loadedDetails?.parameters ?? tool.parameters;
  const effectiveError = tool.error ?? loadedDetails?.error;

  const stats = useMemo(
    () => tool.diffStats ?? countDiffStats(effectiveDiff),
    [tool.diffStats, effectiveDiff],
  );
  const commandStr = useMemo(
    () => extractCommandStringFromParams(effectiveParameters),
    [effectiveParameters],
  );
  const targetPreview = useMemo(() => toolTargetPreview(tool), [tool]);
  const hasParams = Boolean(effectiveParameters && Object.keys(effectiveParameters).length > 0);
  const needsDetails = Boolean(
    (tool.hasOutput && !effectiveOutput) ||
    (tool.hasDiff && !effectiveDiff) ||
    (tool.hasParameters && !hasParams)
  );
  const hasBody = Boolean(
    effectiveDiff ||
    effectiveOutput ||
    effectiveError ||
    tool.hasOutput ||
    tool.hasDiff ||
    tool.hasParameters ||
    commandStr ||
    hasParams
  );
  const diffLines = useMemo(
    () => (expanded && effectiveDiff ? effectiveDiff.split('\n') : null),
    [expanded, effectiveDiff],
  );
  const formattedParams = useMemo(
    () => (expanded && paramsOpen && effectiveParameters ? JSON.stringify(effectiveParameters, null, 2) : null),
    [expanded, paramsOpen, effectiveParameters],
  );
  const visibleDiffLines =
    diffLines && !showAllDiff && diffLines.length > MAX_INITIAL_DIFF_LINES
      ? diffLines.slice(0, MAX_INITIAL_DIFF_LINES)
      : diffLines;
  const outputTruncated = Boolean(
    effectiveOutput && !showAllOutput && effectiveOutput.length > MAX_INITIAL_OUTPUT_CHARS,
  );
  const displayOutput = outputTruncated
    ? effectiveOutput!.slice(0, MAX_INITIAL_OUTPUT_CHARS)
    : effectiveOutput;
  const copyableText =
    effectiveDiff ||
    effectiveOutput ||
    (effectiveError ? `${effectiveError.type}: ${effectiveError.message}` : '');

  const requestDetailsOnce = useCallback(() => {
    if (!onLoadToolDetails || detailsRequestedRef.current) return;
    detailsRequestedRef.current = true;
    setLoadingDetails(true);
    onLoadToolDetails(sessionId, turnId, tool.id)
      .then((details) => {
        if (!mountedRef.current) return;
        if (details) {
          setLoadedDetails(details);
        } else {
          // Allow retry if the fetch returned null (e.g. transient mobile wake network failure)
          detailsRequestedRef.current = false;
        }
      })
      .catch(() => {
        // Keep row interactive and allow retry on next expand/update
        detailsRequestedRef.current = false;
      })
      .finally(() => {
        if (mountedRef.current) {
          setLoadingDetails(false);
        }
      });
  }, [onLoadToolDetails, sessionId, turnId, tool.id]);

  // Ensure restored-open tool rows load full output/diff/parameters on remount (e.g. after
  // switching back to a session whose tool completed while away, or after a tab reload).
  useEffect(() => {
    if (!expanded) return;
    if (needsDetails || (paramsOpen && tool.hasParameters && !loadedDetails)) {
      requestDetailsOnce();
    }
  }, [expanded, needsDetails, paramsOpen, tool.hasParameters, loadedDetails, requestDetailsOnce]);

  // If the user expanded a tool call while it was running (e.g. before backgrounding) and it
  // later completes with compact output/diff, fetch the final details automatically.
  const prevToolStatusRef = useRef(tool.status);
  useEffect(() => {
    const prevStatus = prevToolStatusRef.current;
    prevToolStatusRef.current = tool.status;
    const wasInProgress = prevStatus === 'running' || prevStatus === 'waiting_permission';
    const isTerminal = tool.status !== 'running' && tool.status !== 'waiting_permission';
    if (wasInProgress && isTerminal) {
      detailsRequestedRef.current = false;
      if (expanded && needsDetails) {
        requestDetailsOnce();
      }
    }
  }, [tool.status, expanded, needsDetails, requestDetailsOnce]);

  const handleToggleExpand = () => {
    if (!hasBody) return;
    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    if (nextExpanded && needsDetails) {
      requestDetailsOnce();
    }
  };

  const handleToggleParams = () => {
    const nextOpen = !paramsOpen;
    setParamsOpen(nextOpen);
    if (nextOpen && tool.hasParameters && !loadedDetails) {
      requestDetailsOnce();
    }
  };

  const handleCopyBody = () => {
    if (!copyableText) return;
    void navigator.clipboard.writeText(copyableText);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className={`oc-act-row oc-act-status-${tool.status}`}>
      <button
        type="button"
        className="oc-act-row-head"
        disabled={!hasBody}
        aria-expanded={hasBody ? expanded : undefined}
        onClick={handleToggleExpand}
      >
        <span className="oc-act-row-icon">
          {hasBody ? (
            <>
              <span className="oc-act-icon-rest">
                <ToolRowIcon kind={tool.kind} />
              </span>
              <span className="oc-act-icon-hover">
                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </span>
            </>
          ) : (
            <ToolRowIcon kind={tool.kind} />
          )}
        </span>
        <span className="oc-act-label">{toolDisplayLabel(tool)}</span>
        <span className="oc-act-desc" title={targetPreview}>
          {targetPreview}
        </span>
        {(stats.add > 0 || stats.del > 0) && (
          <span className="oc-act-diffcount">
            <span className="stat-add">+{stats.add}</span>{' '}
            <span className="stat-del">−{stats.del}</span>
          </span>
        )}
        <span className="oc-act-meta">
          {tool.autoReview && (
            <span
              className={`oc-act-autoreview ${tool.autoReview.decision ?? 'unknown'}`}
              title={[
                tool.autoReview.decision === 'auto_approved'
                  ? 'Auto-reviewed: approved'
                  : tool.autoReview.decision === 'escalated'
                    ? 'Auto-reviewed: escalated for approval'
                    : tool.autoReview.decision === 'denied'
                      ? 'Auto-reviewed: denied'
                      : 'Auto-reviewed',
                tool.autoReview.reason,
                tool.autoReview.model ? `Model: ${tool.autoReview.model}` : undefined,
              ]
                .filter(Boolean)
                .join(' — ')}
            >
              {tool.autoReview.decision === 'auto_approved'
                ? 'Auto-approved'
                : tool.autoReview.decision === 'escalated'
                  ? 'Escalated'
                  : tool.autoReview.decision === 'denied'
                    ? 'Auto-denied'
                    : 'Reviewed'}
            </span>
          )}
          {tool.durationSeconds !== undefined && formatDuration(tool.durationSeconds)}
          {tool.status === 'running' && <Loader2 size={12} className="spin" />}
          {tool.status === 'done' && <Check size={12} className="oc-act-done-icon" />}
          {tool.status === 'waiting_permission' && <ShieldAlert size={12} className="text-warn" />}
          {tool.status === 'error' && <XCircle size={12} className="text-danger" />}
          {tool.status === 'denied' && <XCircle size={12} className="text-warn" />}
        </span>
      </button>

      {expanded && hasBody && (
        <div className="oc-act-body">
          {(tool.filePath || copyableText) && (
            <div className="oc-act-body-bar">
              {tool.filePath ? (
                <button
                  type="button"
                  className="oc-link-btn"
                  onClick={() => onOpenFile(tool.filePath!)}
                >
                  <FileTypeIcon path={tool.filePath} size={12.5} />
                  <span>{tool.filePath}</span>
                </button>
              ) : (
                <span />
              )}
              {copyableText && (
                <button
                  type="button"
                  className="icon-btn xs"
                  title="Copy tool output"
                  aria-label="Copy tool output"
                  onClick={handleCopyBody}
                >
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                </button>
              )}
            </div>
          )}

          {tool.autoReview?.reason && (
            <div className={`oc-act-autoreview-note ${tool.autoReview.decision ?? 'unknown'}`}>
              <strong>Auto-review:</strong> {tool.autoReview.reason}
            </div>
          )}

          {loadingDetails && (needsDetails || !hasParams) && (
            <div className="oc-act-loading">
              <Loader2 size={12} className="spin" />
              <span>Loading…</span>
            </div>
          )}

          {commandStr && (
            <pre className="oc-act-cmd">
              <code>$ {commandStr}</code>
            </pre>
          )}

          {visibleDiffLines && (
            <>
              <pre className="oc-act-diff">
                {visibleDiffLines.map((line, idx) => (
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
              {diffLines && diffLines.length > MAX_INITIAL_DIFF_LINES && !showAllDiff && (
                <button
                  type="button"
                  className="oc-act-params-toggle"
                  onClick={() => setShowAllDiff(true)}
                >
                  Show all {diffLines.length.toLocaleString()} diff lines
                </button>
              )}
            </>
          )}

          {displayOutput && !effectiveDiff && (
            <>
              <pre className="oc-act-pre">{displayOutput}</pre>
              {outputTruncated && effectiveOutput && (
                <button
                  type="button"
                  className="oc-act-params-toggle"
                  onClick={() => setShowAllOutput(true)}
                >
                  Show full output ({effectiveOutput.length.toLocaleString()} chars)
                </button>
              )}
            </>
          )}

          {effectiveError && (
            <div className="tool-error-box">
              <strong>{effectiveError.type}:</strong> {effectiveError.message}
            </div>
          )}

          {hasParams && (
            <div className="oc-act-params">
              <button
                type="button"
                className="oc-act-params-toggle"
                aria-expanded={paramsOpen}
                onClick={handleToggleParams}
              >
                {paramsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>Input</span>
              </button>
              {paramsOpen && formattedParams && (
                <pre className="oc-act-pre">{formattedParams}</pre>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const ThinkingRow = React.memo(function ThinkingRow({
  sessionId,
  turnId,
  block,
  isStreaming,
  autoExpandReasoning = false,
}: {
  sessionId: string;
  turnId: string;
  block: ThinkingBlock;
  isStreaming: boolean;
  autoExpandReasoning?: boolean;
}) {
  const [open, setOpen] = useTimelineExpanded(
    sessionId,
    `thinking:${turnId}:${block.id}`,
    autoExpandReasoning,
  );
  if (!block.content || !block.content.trim()) return null;

  // Slice only the leading window before normalizing whitespace so multi-KB thoughts aren't regex-scanned every frame.
  const preview = block.content.slice(0, 320).trim().replace(/\s+/g, ' ').slice(0, 140);
  const durationSeconds =
    block.finishedAt && block.startedAt && block.finishedAt > block.startedAt
      ? (block.finishedAt - block.startedAt) / 1000
      : undefined;

  return (
    <div className="oc-act-row oc-act-row-thinking">
      <button
        type="button"
        className="oc-act-row-head"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="oc-act-row-icon">
          <span className="oc-act-icon-rest">
            <Brain size={13} className="oc-tool-ico oc-tool-ico-think" />
          </span>
          <span className="oc-act-icon-hover">
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        </span>
        <span className="oc-act-label">Thinking</span>
        <span className="oc-act-desc" title={preview}>
          {preview}
        </span>
        <span className="oc-act-meta">
          {durationSeconds !== undefined && durationSeconds >= 0.1 && formatDuration(durationSeconds)}
          {isStreaming && <Loader2 size={12} className="spin" />}
        </span>
      </button>
      {open && <pre className="oc-act-body oc-act-pre oc-act-thinking-pre">{block.content.trim()}</pre>}
    </div>
  );
});

type ActivityTimelineItem =
  | { kind: 'thinking'; id: string; startedAt: number; order: number; block: ThinkingBlock }
  | { kind: 'tool'; id: string; startedAt: number; order: number; tool: ToolCallItem }
  | { kind: 'subagent'; id: string; startedAt: number; order: number; subagent: SubagentActivity }
  | { kind: 'steer'; id: string; startedAt: number; order: number; message: SteeredMessage };

const ActivityFold = React.memo(function ActivityFold({
  sessionId,
  turn,
  onOpenFile,
  onLoadToolDetails,
  onOpenInSwarmBoard,
  autoExpandActivity = false,
  autoExpandReasoning = false,
}: {
  sessionId: string;
  turn: MessageTurn;
  onOpenFile: (path: string, line?: number) => void;
  onLoadToolDetails?: (sessionId: string, turnId: string, toolId: string) => Promise<ToolCallDetails | null>;
  onOpenInSwarmBoard?: (workerId: string) => void;
  autoExpandActivity?: boolean;
  autoExpandReasoning?: boolean;
}) {
  const summary = useMemo(() => summarizeTurnActivity(turn), [turn]);

  const thinkingBlocks = useMemo<ThinkingBlock[]>(() => {
    if (turn.thinkingBlocks && turn.thinkingBlocks.length > 0) {
      return turn.thinkingBlocks.filter((b) => b.content.trim().length > 0);
    }
    if (turn.thinking && turn.thinking.trim()) {
      return [{ id: `${turn.id}-thinking`, content: turn.thinking.trim(), startedAt: turn.createdAt }];
    }
    return [];
  }, [turn.id, turn.createdAt, turn.thinking, turn.thinkingBlocks]);

  const hasThinking = thinkingBlocks.length > 0;
  const toolCount = turn.toolCalls.length;
  const steerCount = turn.steeredMessages?.length ?? 0;
  const isThinkingOnly =
    hasThinking &&
    toolCount === 0 &&
    summary.subagents === 0 &&
    !turn.plan?.length &&
    steerCount === 0;
  const defaultExpanded = autoExpandActivity || (autoExpandReasoning && isThinkingOnly);
  // Collapsed by default unless auto-expand is enabled; preserves manual toggles across session switches.
  const [expanded, setExpanded] = useTimelineExpanded(
    sessionId,
    `fold:${turn.id}`,
    defaultExpanded,
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingRailCollapseRef = useRef(false);

  const handleCollapseFromRail = useCallback(() => {
    pendingRailCollapseRef.current = true;
    setExpanded(false);
  }, [setExpanded]);

  useLayoutEffect(() => {
    if (!pendingRailCollapseRef.current || expanded) return;
    pendingRailCollapseRef.current = false;
    const triggerEl = triggerRef.current;
    const scrollEl = triggerEl?.closest('.timeline-scroll') as HTMLElement | null;
    if (!triggerEl || !scrollEl) return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    if (triggerRect.top < scrollRect.top) {
      scrollEl.scrollTop = Math.max(
        0,
        scrollEl.scrollTop + (triggerRect.top - scrollRect.top) - 16,
      );
    }
  }, [expanded]);

  const timelineItems = useMemo<ActivityTimelineItem[]>(() => {
    const items: ActivityTimelineItem[] = [];
    let order = 0;
    for (const block of thinkingBlocks) {
      items.push({
        kind: 'thinking',
        id: `think:${block.id}`,
        startedAt: block.startedAt,
        order: order++,
        block,
      });
    }
    for (const tc of turn.toolCalls) {
      items.push({
        kind: 'tool',
        id: `tool:${tc.id}`,
        startedAt: tc.startedAt,
        order: order++,
        tool: tc,
      });
    }
    for (const sa of turn.subagents) {
      items.push({
        kind: 'subagent',
        id: `subagent:${sa.id}`,
        startedAt: sa.startedAt,
        order: order++,
        subagent: sa,
      });
    }
    if (turn.steeredMessages?.length) {
      for (const sm of turn.steeredMessages) {
        items.push({
          kind: 'steer',
          id: `steer:${sm.id}`,
          startedAt: sm.createdAt,
          order: order++,
          message: sm,
        });
      }
    }
    items.sort((a, b) => a.startedAt - b.startedAt || a.order - b.order);
    return items;
  }, [thinkingBlocks, turn.toolCalls, turn.subagents, turn.steeredMessages]);

  if (summary.totalItems === 0) return null;

  const streaming = turn.status === 'streaming';
  const toolSeconds = turn.toolCalls.reduce((sum, tc) => sum + (tc.durationSeconds ?? 0), 0);

  const parts: string[] = [];
  if (streaming && summary.runningTool) {
    parts.push(`Running ${toolDisplayLabel(summary.runningTool)}`);
    if (toolCount > 1) parts.push(`${toolCount} tools`);
  } else {
    if (summary.exploredCount > 0) {
      parts.push(`Explored ${summary.exploredCount}`);
    }
    if (summary.commands > 0) {
      parts.push(`Ran ${summary.commands} ${summary.commands === 1 ? 'command' : 'commands'}`);
    }
    if (summary.changedFiles > 0) {
      parts.push(`Edited ${summary.changedFiles} ${summary.changedFiles === 1 ? 'file' : 'files'}`);
    }
    if (parts.length === 0 && toolCount > 0) {
      parts.push(`${streaming ? 'Running' : 'Ran'} ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`);
    }
  }
  if (summary.subagents > 0) {
    parts.push(`${summary.subagents} ${summary.subagents === 1 ? 'subagent' : 'subagents'}`);
  }
  if (steerCount > 0) {
    parts.push(`${steerCount} ${steerCount === 1 ? 'steer' : 'steers'}`);
  }
  if (parts.length === 0) {
    parts.push(hasThinking ? (streaming ? 'Thinking' : 'Thought') : 'Plan');
  }
  if (toolSeconds > 0 && !streaming) parts.push(formatDuration(toolSeconds));

  const lastTimelineId = timelineItems[timelineItems.length - 1]?.id;

  return (
    <div className="oc-activity-fold">
      <button
        ref={triggerRef}
        type="button"
        className={`oc-activity-trigger${streaming ? ' is-streaming' : ''}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((e) => !e)}
      >
        <span className="oc-activity-lead-ico">
          {streaming ? (
            <Loader2 size={13} className="spin" />
          ) : summary.changedFiles > 0 ? (
            <FileEdit size={13} className="oc-tool-ico-edit" />
          ) : summary.commands > 0 ? (
            <Terminal size={13} className="oc-tool-ico-cmd" />
          ) : hasThinking && toolCount === 0 ? (
            <Brain size={13} className="oc-tool-ico-think" />
          ) : (
            <Layers size={13} className="oc-tool-ico-read" />
          )}
        </span>
        <span className="oc-activity-summary">{parts.join(' \u00b7 ')}</span>
        {(summary.additions > 0 || summary.deletions > 0) && (
          <span className="oc-activity-changes">
            <span className="stat-add">+{summary.additions}</span>{' '}
            <span className="stat-del">{'\u2212'}{summary.deletions}</span>
          </span>
        )}
        <span className="oc-activity-chev">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>

      {expanded && (
        <div className="oc-activity-rail">
          <button
            type="button"
            className="oc-activity-rail-toggle"
            aria-label="Collapse agent activity"
            title="Collapse activity"
            onClick={handleCollapseFromRail}
          />
          {turn.plan && turn.plan.length > 0 && (
            <div className="oc-act-plan">
              {turn.plan.map((step) => (
                <div key={step.id} className={`plan-step plan-${step.status}`}>
                  {step.status === 'completed' ? (
                    <CheckCircle2 size={12} className="text-ok" />
                  ) : step.status === 'in_progress' ? (
                    <Loader2 size={12} className="spin" />
                  ) : (
                    <Circle size={12} />
                  )}
                  <span>{step.title}</span>
                </div>
              ))}
            </div>
          )}

          {timelineItems.map((item) => {
            if (item.kind === 'thinking') {
              const isBlockStreaming =
                streaming &&
                !turn.content &&
                item.id === lastTimelineId &&
                item.block.finishedAt === undefined;
              return (
                <ThinkingRow
                  key={item.id}
                  sessionId={sessionId}
                  turnId={turn.id}
                  block={item.block}
                  isStreaming={isBlockStreaming}
                  autoExpandReasoning={autoExpandReasoning}
                />
              );
            }
            if (item.kind === 'subagent') {
              return (
                <SubagentCard
                  key={item.id}
                  sessionId={sessionId}
                  turnId={turn.id}
                  subagent={item.subagent}
                  onOpenFile={onOpenFile}
                  onOpenInSwarmBoard={onOpenInSwarmBoard}
                  autoExpandReasoning={autoExpandReasoning}
                />
              );
            }
            if (item.kind === 'steer') {
              const firstLine = item.message.content.split('\n')[0]?.trim() || item.message.content;
              return (
                <div key={item.id} className="oc-act-steer">
                  <span className="oc-act-ico">
                    <Zap size={12} className="oc-act-steer-ico" />
                  </span>
                  <span className="oc-act-steer-text" title={item.message.content}>
                    Steered: {firstLine}
                  </span>
                  {item.message.status === 'pending_permission' && (
                    <span className="oc-act-steer-wait">waiting</span>
                  )}
                </div>
              );
            }
            return (
              <MinimalToolRow
                key={item.id}
                sessionId={sessionId}
                turnId={turn.id}
                tool={item.tool}
                onOpenFile={onOpenFile}
                onLoadToolDetails={onLoadToolDetails}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  const pt = prev.turn;
  const nt = next.turn;
  return (
    prev.sessionId === next.sessionId &&
    pt.id === nt.id &&
    pt.status === nt.status &&
    Boolean(pt.content) === Boolean(nt.content) &&
    pt.thinking === nt.thinking &&
    pt.thinkingBlocks === nt.thinkingBlocks &&
    pt.toolCalls === nt.toolCalls &&
    pt.subagents === nt.subagents &&
    pt.steeredMessages === nt.steeredMessages &&
    pt.plan === nt.plan &&
    prev.onOpenFile === next.onOpenFile &&
    prev.onLoadToolDetails === next.onLoadToolDetails &&
    prev.onOpenInSwarmBoard === next.onOpenInSwarmBoard &&
    prev.autoExpandActivity === next.autoExpandActivity &&
    prev.autoExpandReasoning === next.autoExpandReasoning
  );
});

function TurnError({
  sessionId,
  turnId,
  message,
}: {
  sessionId: string;
  turnId: string;
  message: string;
}) {
  const [detailsOpen, setDetailsOpen] = useTimelineExpanded(sessionId, `error:${turnId}`);
  const missingCli = /ENOENT/.test(message) && /agy/i.test(message);
  const summary = missingCli
    ? 'Could not start the Antigravity CLI. Check that agy is installed.'
    : message.split('\n')[0].slice(0, 200);
  const hasDetails = missingCli || message.length > summary.length;
  return (
    <div className="turn-error" role="alert">
      <AlertCircle size={16} className="turn-error-icon" />
      <div className="turn-error-body">
        <span>{summary}</span>
        {hasDetails && (
          <details
            className="turn-error-details"
            open={detailsOpen}
            onToggle={(e) => setDetailsOpen(e.currentTarget.open)}
          >
            <summary>Details</summary>
            <pre>{message}</pre>
          </details>
        )}
      </div>
    </div>
  );
}

function compactionTriggerLabel(info: CompactionSummary): string {
  switch (info.trigger) {
    case 'auto_post_turn':
      return 'Auto-compacted';
    case 'auto_pre_turn':
      return 'Pre-turn auto-compacted';
    case 'auto_overflow':
      return 'Overflow recovery checkpoint';
    case 'subagent_auto':
      return 'Worker compacted';
    default:
      return 'Conversation compacted';
  }
}

function compactionStrategyBadge(info: CompactionSummary): string | undefined {
  if (info.strategy === 'bridge_trimmed_compact') return 'Bridge-trimmed';
  if (info.strategy === 'session_handoff') return 'Fresh handoff';
  if (info.trigger && info.trigger !== 'manual') return 'Auto';
  return undefined;
}

function formatCompactionDetail(info: CompactionSummary): string {
  const { beforeTokens, afterTokens, summaryTokens } = info;
  if (
    beforeTokens &&
    beforeTokens > 0 &&
    afterTokens !== undefined &&
    afterTokens >= 0 &&
    afterTokens < beforeTokens
  ) {
    const pct = Math.max(1, Math.round(((beforeTokens - afterTokens) / beforeTokens) * 100));
    return `Context reduced from ${formatTokens(beforeTokens)} to ${formatTokens(afterTokens)} tokens (${pct}% freed)`;
  }
  if (beforeTokens && beforeTokens > 0 && summaryTokens && summaryTokens > 0) {
    return `Summarized ${formatTokens(beforeTokens)} context into a ${formatTokens(summaryTokens)} checkpoint`;
  }
  if (summaryTokens && summaryTokens > 0) {
    return `Created a ${formatTokens(summaryTokens)} context checkpoint`;
  }
  return 'Earlier conversation history was summarized into a checkpoint to free up context.';
}

const TurnView = React.memo(function TurnView({
  sessionId,
  turn,
  models,
  isCompactCommand,
  userTurnRef,
  onFork,
  onRewind,
  onSubmitUiAnswer,
  onRunShellCommand,
  onOpenFile,
  onOpenImage,
  onOpenQuote,
  onLoadToolDetails,
  onOpenInSwarmBoard,
  onCancelCompaction,
  onSendQuickPrompt,
  autoExpandActivity,
  autoExpandReasoning,
}: {
  sessionId: string;
  turn: MessageTurn;
  models?: ModelDescriptor[];
  isCompactCommand?: boolean;
  userTurnRef?: React.RefObject<HTMLElement | null>;
  onFork: (turnId: string) => void;
  onRewind: (turnId: string) => void;
  onSubmitUiAnswer: (summary: string, data: Record<string, unknown>) => void;
  onRunShellCommand: (cmd: string) => void;
  onOpenFile: (path: string, line?: number) => void;
  onOpenImage: (img: ImageAttachment) => void;
  onOpenQuote: (quote: QuoteContext) => void;
  onLoadToolDetails?: (sessionId: string, turnId: string, toolId: string) => Promise<ToolCallDetails | null>;
  onOpenInSwarmBoard?: (workerId: string) => void;
  onCancelCompaction?: () => void;
  onSendQuickPrompt?: (prompt: string) => void;
  autoExpandActivity?: boolean;
  autoExpandReasoning?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [statsOpen, setStatsOpen] = useTimelineExpanded(sessionId, `stats:${turn.id}`);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!menuPos) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuPos(null);
    };
    const onViewportChange = () => {
      if (window.innerWidth > 860) setMenuPos(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [menuPos]);

  const modelMeta = useMemo(
    () => (turn.model && models ? findModelDescriptor(models, turn.model) : undefined),
    [models, turn.model],
  );
  const modelDisplayName = turn.model
    ? (modelMeta?.label ?? stripOpenAiModelPrefix(turn.model))
    : undefined;

  const effectiveCompaction: CompactionSummary | undefined = useMemo(() => {
    if (turn.role === 'user') return undefined;
    if (turn.compaction) return turn.compaction;
    if (isCompactCommand && turn.status === 'done' && !turn.content.trim() && !turn.error) {
      const before = turn.usage
        ? (turn.usage.inputTokens || 0) + (turn.usage.cacheReadTokens || 0)
        : 0;
      const summaryTokens = turn.usage?.outputTokens || 0;
      return {
        ...(before > 0 ? { beforeTokens: before } : {}),
        ...(summaryTokens > 0 ? { summaryTokens } : {}),
      };
    }
    return undefined;
  }, [turn.role, turn.compaction, isCompactCommand, turn.status, turn.content, turn.error, turn.usage]);

  const handleCopy = () => {
    if (!turn.content) return;
    void navigator.clipboard.writeText(turn.content).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  if (turn.role === 'user') {
    const hasImages = Boolean(turn.images && turn.images.length > 0);
    const hasAttachments = Boolean(turn.attachments && turn.attachments.length > 0);
    const hasQuotes = Boolean(turn.quotes && turn.quotes.length > 0);
    const trimmedContent = turn.content.trim();
    const hideDefaultPlaceholder =
      (hasImages && trimmedContent === 'Please inspect the attached image(s).') ||
      (hasQuotes && trimmedContent === 'Please review the attached file(s).') ||
      ((hasImages || hasQuotes) && trimmedContent === 'Please inspect the attached file(s).');
    const showCopy = !hideDefaultPlaceholder && Boolean(trimmedContent);

    return (
      <article ref={userTurnRef} className="turn turn-user">
        <div className="user-bubble">
          {hasImages && (
            <div className="user-bubble-images">
              {turn.images!.map((img) => (
                <button
                  key={img.id}
                  type="button"
                  className="user-image-btn"
                  title={img.name}
                  aria-label={`View attached image ${img.name}`}
                  onClick={() => onOpenImage(img)}
                >
                  <img
                    src={resolveImageSrc(img, sessionId)}
                    alt={img.name}
                    className="user-image-thumb"
                    loading="lazy"
                    decoding="async"
                  />
                </button>
              ))}
            </div>
          )}
          {!hideDefaultPlaceholder && turn.content && (
            <div className="user-bubble-text">{turn.content}</div>
          )}
          {(hasAttachments || hasQuotes) && (
            <div className="attachment-chips">
              {turn.attachments?.map((att) => (
                <button
                  key={att}
                  type="button"
                  className="attachment-chip clickable"
                  title={`Open ${att}`}
                  onClick={() => onOpenFile(att)}
                >
                  <FileTypeIcon path={att} size={12.5} />
                  <span className="attachment-label">{att.split('/').pop() || att}</span>
                </button>
              ))}
              {turn.quotes?.map((q) => {
                const label = q.filePath
                  ? `${q.filePath.split('/').pop() || q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}`
                  : q.source;
                const fullTitle = q.filePath
                  ? `${q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}`
                  : q.source;
                const iconPath =
                  q.filePath ||
                  (q.kind === 'note' || q.mimeType === 'text/markdown' ? 'notes.md' : q.source);
                return (
                  <button
                    key={q.id}
                    type="button"
                    className="attachment-chip clickable"
                    title={`View ${fullTitle}`}
                    onClick={() => onOpenQuote(q)}
                  >
                    <FileTypeIcon path={iconPath} size={12.5} />
                    <span className="attachment-label">{label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {showCopy && (
          <div className={`user-turn-actions${copied ? ' is-copied' : ''}`}>
            <button
              type="button"
              className={`turn-action-btn${copied ? ' is-copied' : ''}`}
              title={copied ? 'Copied' : 'Copy message'}
              aria-label="Copy message"
              onClick={handleCopy}
            >
              {copied ? <Check size={13.5} /> : <Copy size={13.5} />}
            </button>
          </div>
        )}
      </article>
    );
  }

  if (turn.role === 'system' && turn.compaction) {
    const info = turn.compaction;
    const badge = compactionStrategyBadge(info);
    const isAuto = Boolean(info.trigger && info.trigger !== 'manual');
    return (
      <article className="turn turn-system-compaction">
        <div
          className={`turn-compaction${turn.status === 'streaming' ? ' is-streaming' : ''}${turn.status === 'error' ? ' is-error' : ''}${turn.status === 'canceled' ? ' is-canceled' : ''}`}
          role="status"
        >
          <span className="turn-compaction-icon" aria-hidden="true">
            {turn.status === 'streaming' ? (
              <Loader2 size={14} className="spin" />
            ) : (
              <Minimize2 size={14} />
            )}
          </span>
          <div className="turn-compaction-body">
            <div className="turn-compaction-head">
              <span className="turn-compaction-title">
                {turn.status === 'streaming'
                  ? isAuto
                    ? 'Auto-compacting context…'
                    : 'Compacting conversation…'
                  : turn.status === 'canceled'
                    ? 'Compaction canceled'
                    : turn.status === 'error'
                      ? 'Auto-compaction failed'
                      : compactionTriggerLabel(info)}
              </span>
              {badge && turn.status === 'done' && (
                <span className="turn-compaction-badge">{badge}</span>
              )}
              {info.retriedPrompt && turn.status === 'done' && (
                <span className="turn-compaction-badge">Retrying prompt</span>
              )}
            </div>
            <span className="turn-compaction-detail">
              {turn.status === 'streaming'
                ? info.reason || 'Summarizing earlier turns into a compact checkpoint…'
                : turn.status === 'error'
                  ? turn.error || 'Could not compact conversation context.'
                  : turn.status === 'canceled'
                    ? 'Earlier history was left unchanged.'
                    : formatCompactionDetail(info)}
            </span>
            {turn.status === 'done' && info.reason && isAuto && (
              <span className="turn-compaction-sub">{info.reason}</span>
            )}
            {turn.status === 'streaming' && onCancelCompaction && (
              <div className="turn-compaction-actions">
                <button
                  type="button"
                  className="btn btn-ghost xs"
                  onClick={onCancelCompaction}
                >
                  Cancel compaction
                </button>
              </div>
            )}
            {turn.status === 'done' && info.needsManualContinue && onSendQuickPrompt && (
              <div className="turn-compaction-actions">
                <button
                  type="button"
                  className="btn btn-primary xs"
                  onClick={() =>
                    onSendQuickPrompt(
                      'Continue from the compaction checkpoint and finish the remaining work without repeating already-applied edits.',
                    )
                  }
                >
                  Continue from checkpoint
                </button>
                {info.failedPrompt && (
                  <button
                    type="button"
                    className="btn btn-ghost xs"
                    onClick={() => onSendQuickPrompt(info.failedPrompt!)}
                  >
                    Retry original prompt
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </article>
    );
  }

  const hasActivity =
    turn.toolCalls.length > 0 ||
    turn.subagents.length > 0 ||
    Boolean(turn.thinkingBlocks?.length) ||
    Boolean(turn.thinking) ||
    Boolean(turn.plan?.length);

  const tokPerSec =
    turn.usage && turn.durationSeconds && turn.durationSeconds > 0.1
      ? Math.round((turn.usage.outputTokens + turn.usage.thinkingTokens) / turn.durationSeconds)
      : undefined;
  const cacheHit = turn.usage
    ? Math.round(computeCacheHitRate(turn.usage.inputTokens, turn.usage.cacheReadTokens) * 100)
    : 0;

  const hasSteered = Boolean(turn.steeredMessages && turn.steeredMessages.length > 0);

  if (
    turn.status === 'streaming' &&
    !turn.content &&
    !hasActivity &&
    !hasSteered &&
    !effectiveCompaction &&
    !turn.error
  ) {
    // Live working indicator is rendered persistently above the Composer.
    return null;
  }

  return (
    <article className="turn turn-assistant">
      {hasActivity && (
        <ActivityFold
          sessionId={sessionId}
          turn={turn}
          onOpenFile={onOpenFile}
          onLoadToolDetails={onLoadToolDetails}
          onOpenInSwarmBoard={onOpenInSwarmBoard}
          autoExpandActivity={autoExpandActivity}
          autoExpandReasoning={autoExpandReasoning}
        />
      )}

      {turn.steeredMessages && turn.steeredMessages.length > 0 && (
        <div className="oc-steered-list" role="region" aria-label="Mid-turn steering messages">
          {turn.steeredMessages.map((sm) => {
            const isPending = sm.status === 'pending_permission';
            const statusText = isPending
              ? 'Waiting for prompt'
              : turn.status === 'streaming'
                ? 'Steered · reading at next step'
                : 'Steered';
            const timeLabel = sm.createdAt
              ? new Date(sm.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
              : '';
            return (
              <div
                key={sm.id}
                className={`oc-steered-card${isPending ? ' is-pending' : ''}`}
              >
                <div className="oc-steered-head">
                  <span className="oc-steered-badge">
                    {isPending ? <Clock size={11} /> : <Zap size={11} />}
                    <span>{statusText}</span>
                  </span>
                  {timeLabel && <span className="oc-steered-time">{timeLabel}</span>}
                </div>
                {sm.images && sm.images.length > 0 && (
                  <div className="user-bubble-images">
                    {sm.images.map((img) => (
                      <button
                        key={img.id}
                        type="button"
                        className="user-image-btn"
                        title={`View ${img.name}`}
                        onClick={() => onOpenImage(img)}
                      >
                        <img
                          className="user-image-thumb"
                          src={resolveImageSrc(img, sessionId)}
                          alt={img.name}
                          loading="lazy"
                          decoding="async"
                        />
                      </button>
                    ))}
                  </div>
                )}
                {sm.content && <div className="oc-steered-text">{sm.content}</div>}
                {((sm.attachments && sm.attachments.length > 0) ||
                  (sm.quotes && sm.quotes.length > 0)) && (
                  <div className="turn-attachments">
                    {(sm.attachments ?? []).map((file) => (
                      <button
                        key={file}
                        type="button"
                        className="attachment-chip"
                        title={`Open ${file}`}
                        onClick={() => onOpenFile(file)}
                      >
                        <FileTypeIcon path={file} size={12} />
                        <span className="attachment-label">{file}</span>
                      </button>
                    ))}
                    {(sm.quotes ?? []).map((q) => {
                      const label = q.filePath
                        ? `${q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}`
                        : q.source;
                      return (
                        <button
                          key={q.id}
                          type="button"
                          className="attachment-chip"
                          title={`Preview ${label}`}
                          onClick={() => onOpenQuote(q)}
                        >
                          <FileTypeIcon path={q.filePath || q.source} size={12} />
                          <span className="attachment-label">{label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {hasActivity && turn.content && <div className="oc-turn-divider" />}

      {turn.content && (
        <div className="assistant-content">
          <MarkdownView
            content={turn.content}
            interactive={turn.status === 'done'}
            streaming={turn.status === 'streaming'}
            onSubmitUiAnswer={onSubmitUiAnswer}
            onRunCommand={onRunShellCommand}
            onOpenFile={onOpenFile}
            persistenceSessionId={sessionId}
            persistencePrefix={`turn:${turn.id}`}
          />
        </div>
      )}

      {effectiveCompaction && !turn.content && !turn.error && (
        <div className="turn-compaction" role="status">
          <span className="turn-compaction-icon" aria-hidden="true">
            <Minimize2 size={14} />
          </span>
          <div className="turn-compaction-body">
            <span className="turn-compaction-title">Conversation compacted</span>
            <span className="turn-compaction-detail">
              {formatCompactionDetail(effectiveCompaction)}
            </span>
          </div>
        </div>
      )}

      {turn.error && <TurnError sessionId={sessionId} turnId={turn.id} message={turn.error} />}

      {turn.status !== 'streaming' && (
        <footer className={`turn-footer${menuPos ? ' menu-open' : ''}`}>
          <div className="turn-footer-meta">
            {turn.model && modelDisplayName && (
              <span className="turn-meta-item turn-meta-model" title={modelDisplayName}>
                <ModelIcon
                  model={modelMeta?.upstreamModelId ?? turn.model}
                  label={modelMeta?.label}
                  provider={modelMeta?.providerName ?? modelMeta?.provider}
                  family={modelMeta?.family}
                  size={12}
                  className="turn-meta-model-icon"
                />
                <span className="turn-meta-model-name">{modelDisplayName}</span>
              </span>
            )}
            {turn.durationSeconds !== undefined && (
              <span className="turn-meta-item">
                <Clock size={11} className="turn-meta-ico" aria-hidden="true" />
                <span>{formatDuration(turn.durationSeconds)}</span>
              </span>
            )}
            {tokPerSec !== undefined && (
              <span className="turn-meta-item">
                <Zap size={11} className="turn-meta-ico" aria-hidden="true" />
                <span>{tokPerSec} tok/s</span>
              </span>
            )}
            {turn.createdAt && (
              <span className="turn-meta-item turn-meta-time">
                {new Date(turn.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
              </span>
            )}
            {turn.status === 'canceled' && <span className="turn-stopped">Stopped</span>}
          </div>

          <div className="turn-footer-actions">
            {turn.usage && (
              <button
                type="button"
                className={`turn-action-btn ${statsOpen ? 'active' : ''}`}
                title="Token stats"
                aria-label="Token stats"
                aria-pressed={statsOpen}
                onClick={() => setStatsOpen((o) => !o)}
              >
                <BarChart2 size={14} />
              </button>
            )}
            <button
              type="button"
              className={`turn-action-btn${menuPos ? ' active' : ''}${copied ? ' is-copied' : ''}`}
              title={copied ? 'Copied' : 'More actions'}
              aria-label="More actions"
              aria-haspopup="menu"
              aria-expanded={menuPos !== null}
              onClick={(e) => {
                e.stopPropagation();
                if (menuPos) {
                  setMenuPos(null);
                  return;
                }
                const r = e.currentTarget.getBoundingClientRect();
                const itemCount = turn.content ? 3 : 2;
                const menuH = itemCount * 36 + 12;
                const y =
                  r.bottom + 4 + menuH > window.innerHeight
                    ? Math.max(8, r.top - menuH - 4)
                    : r.bottom + 4;
                const x = Math.max(8, Math.min(r.right - 188, window.innerWidth - 196));
                setMenuPos({ x, y });
              }}
            >
              {copied ? <Check size={14} /> : <MoreHorizontal size={14} />}
            </button>
          </div>
        </footer>
      )}

      {menuPos &&
        createPortal(
          <>
            <div className="popover-scrim row-menu-scrim" onClick={() => setMenuPos(null)} />
            <div
              className="row-menu"
              role="menu"
              aria-label="Message actions"
              style={{ '--mx': `${menuPos.x}px`, '--my': `${menuPos.y}px` } as React.CSSProperties}
            >
              <div className="row-menu-title">
                {modelDisplayName
                  ? turn.createdAt
                    ? `${modelDisplayName} · ${new Date(turn.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                    : modelDisplayName
                  : 'Message actions'}
              </div>
              {turn.content && (
                <button
                  type="button"
                  role="menuitem"
                  className="row-menu-item"
                  onClick={() => {
                    handleCopy();
                    setMenuPos(null);
                  }}
                >
                  {copied ? <Check size={15} /> : <Copy size={15} />}
                  <span>{copied ? 'Copied' : 'Copy response'}</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className="row-menu-item"
                onClick={() => {
                  setMenuPos(null);
                  onFork(turn.id);
                }}
              >
                <GitFork size={15} />
                <span>Fork from here</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="row-menu-item"
                onClick={() => {
                  setMenuPos(null);
                  onRewind(turn.id);
                }}
              >
                <RotateCcw size={15} />
                <span>Rewind to here</span>
              </button>
            </div>
          </>,
          document.body,
        )}

      {statsOpen && turn.usage && (
        <div className="oc-box oc-turn-stats-drawer">
          <div>
            <span>Input</span>
            <strong>{formatTokens(turn.usage.inputTokens + turn.usage.cacheReadTokens)}</strong>
          </div>
          <div>
            <span>Output</span>
            <strong>{formatTokens(turn.usage.outputTokens)}</strong>
          </div>
          <div>
            <span>Reasoning</span>
            <strong>{formatTokens(turn.usage.thinkingTokens)}</strong>
          </div>
          <div>
            <span>Cache read</span>
            <strong className={cacheHit >= 50 ? 'text-ok' : ''}>
              {formatTokens(turn.usage.cacheReadTokens)} ({cacheHit}%)
            </strong>
          </div>
          <div>
            <span>Steps</span>
            <strong>{turn.toolCalls.length + 1}</strong>
          </div>
          {tokPerSec !== undefined && (
            <div>
              <span>Speed</span>
              <strong>~{tokPerSec} tok/s</strong>
            </div>
          )}
        </div>
      )}
    </article>
  );
});

export const ChatTimeline = React.memo(function ChatTimeline({
  session,
  sessionLoading = false,
  loadingSessionTitle,
  sessionLoadError,
  onRetryLoadSession,
  models,
  workspaceName,
  onForkFromTurn,
  onRewindToTurn,
  onSubmitUiAnswer,
  onRunShellCommand,
  onOpenFile,
  onPickStarter,
  onLoadToolDetails,
  onOpenInSwarmBoard,
  onCancelCompaction,
  onSendQuickPrompt,
  autoExpandActivity = false,
  autoExpandReasoning = false,
}: ChatTimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const lastUserTurnRef = useRef<HTMLElement>(null);
  const scrollRestoreRafRef = useRef<number | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const prevUserTurnCountRef = useRef<number>(0);
  const readySessionIdRef = useRef<string | null>(null);
  const pendingPrependRef = useRef<{
    sessionId: string | null;
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);

  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<ImageAttachment | null>(null);
  const [previewQuote, setPreviewQuote] = useState<QuoteContext | null>(null);
  const [previewQuoteRaw, setPreviewQuoteRaw] = useState(false);
  const [quoteCopied, setQuoteCopied] = useState(false);

  const sessionId = session?.id ?? null;
  const savedVisibleCount = getTimelineVisibleCount(sessionId, INITIAL_VISIBLE_TURNS);
  const [windowState, setWindowState] = useState<{ sessionId: string | null; count: number }>(() => ({
    sessionId,
    count: savedVisibleCount,
  }));
  const visibleCount =
    windowState.sessionId === sessionId ? windowState.count : savedVisibleCount;

  const turns = session?.turns ?? [];
  const totalTurns = turns.length;
  const hiddenTurnCount = Math.max(0, totalTurns - visibleCount);
  const visibleTurns = useMemo(
    () => (hiddenTurnCount > 0 ? turns.slice(hiddenTurnCount) : turns),
    [turns, hiddenTurnCount],
  );

  const userTurnCount = useMemo(
    () => turns.reduce((acc, t) => (t.role === 'user' ? acc + 1 : acc), 0),
    [turns],
  );
  const lastUserTurnId = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === 'user') return turns[i].id;
    }
    return null;
  }, [turns]);
  const isStreaming =
    session?.status === 'running' ||
    session?.status === 'compacting' ||
    session?.status === 'waiting_permission';

  const updateScrollIndicator = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setShowScrollBottom(false);
      return;
    }
    if (sessionId && readySessionIdRef.current === sessionId) {
      setTimelineScrollTop(sessionId, el.scrollTop);
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollBottom(distanceFromBottom > 120);
  }, [sessionId]);

  const loadEarlier = useCallback(() => {
    if (hiddenTurnCount <= 0) return;
    const el = scrollRef.current;
    if (el && !pendingPrependRef.current) {
      pendingPrependRef.current = {
        sessionId,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      };
    }
    const nextCount = visibleCount + VISIBLE_TURNS_STEP;
    if (sessionId) {
      setTimelineVisibleCount(sessionId, nextCount);
    }
    setWindowState({ sessionId, count: nextCount });
  }, [hiddenTurnCount, sessionId, visibleCount]);

  useLayoutEffect(() => {
    const pending = pendingPrependRef.current;
    const el = scrollRef.current;
    if (!pending || !el) {
      pendingPrependRef.current = null;
      return;
    }
    pendingPrependRef.current = null;
    if (pending.sessionId !== sessionId) return;
    const delta = el.scrollHeight - pending.prevScrollHeight;
    if (delta > 0) {
      el.scrollTop = pending.prevScrollTop + delta;
    }
    updateScrollIndicator();
  }, [visibleTurns.length, sessionId, updateScrollIndicator]);

  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = topSentinelRef.current;
    if (!root || !sentinel || hiddenTurnCount <= 0) return;
    if (typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (
          entry?.isIntersecting &&
          readySessionIdRef.current === sessionId &&
          !pendingPrependRef.current &&
          root.scrollHeight > root.clientHeight &&
          root.scrollTop <= 160
        ) {
          loadEarlier();
        }
      },
      { root, rootMargin: '120px 0px 0px 0px', threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hiddenTurnCount, sessionId, loadEarlier]);

  useEffect(() => {
    return () => {
      if (scrollRestoreRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRestoreRafRef.current);
        scrollRestoreRafRef.current = null;
      }
    };
  }, []);

  // OpenChamber 1:1 scroll handling:
  // - Restore saved scroll position on session switch (or land at bottom once on first open).
  // - Scroll to the new user prompt ONCE when the user sends a message.
  // - NEVER auto-scroll when the agent starts streaming, appends text, or runs tool calls.
  useEffect(() => {
    const el = scrollRef.current;
    if (!sessionId || !el) {
      if (scrollRestoreRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRestoreRafRef.current);
        scrollRestoreRafRef.current = null;
      }
      prevSessionIdRef.current = sessionId;
      prevUserTurnCountRef.current = userTurnCount;
      readySessionIdRef.current = null;
      setShowScrollBottom(false);
      return;
    }

    if (prevSessionIdRef.current !== sessionId) {
      if (scrollRestoreRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRestoreRafRef.current);
        scrollRestoreRafRef.current = null;
      }
      prevSessionIdRef.current = sessionId;
      prevUserTurnCountRef.current = userTurnCount;
      readySessionIdRef.current = null;
      pendingPrependRef.current = null;
      const restoredCount = getTimelineVisibleCount(sessionId, INITIAL_VISIBLE_TURNS);
      setWindowState((prev) =>
        prev.sessionId === sessionId ? prev : { sessionId, count: restoredCount },
      );
      const saved = getTimelineScrollTop(sessionId);
      const targetSessionId = sessionId;
      scrollRestoreRafRef.current = window.requestAnimationFrame(() => {
        scrollRestoreRafRef.current = null;
        if (!scrollRef.current || prevSessionIdRef.current !== targetSessionId) return;
        if (saved !== undefined) {
          scrollRef.current.scrollTop = saved;
        } else {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
        readySessionIdRef.current = targetSessionId;
        updateScrollIndicator();
      });
      return;
    }

    readySessionIdRef.current = sessionId;

    if (userTurnCount > prevUserTurnCountRef.current) {
      prevUserTurnCountRef.current = userTurnCount;
      window.requestAnimationFrame(() => {
        lastUserTurnRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      return;
    }

    prevUserTurnCountRef.current = userTurnCount;
  }, [sessionId, userTurnCount, updateScrollIndicator]);

  // Keep the jump-to-bottom button accurate when content grows below the fold (rAF-throttled to avoid per-token layout thrashing).
  const scrollIndicatorRafRef = useRef<number | null>(null);
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
  useEffect(() => {
    if (scrollIndicatorRafRef.current !== null) return;
    scrollIndicatorRafRef.current = window.requestAnimationFrame(() => {
      scrollIndicatorRafRef.current = null;
      updateScrollIndicator();
    });
  }, [
    turns.length,
    lastTurn?.content?.length,
    lastTurn?.toolCalls?.length,
    lastTurn?.steeredMessages?.length,
    updateScrollIndicator,
  ]);
  useEffect(() => {
    return () => {
      if (scrollIndicatorRafRef.current !== null) {
        window.cancelAnimationFrame(scrollIndicatorRafRef.current);
        scrollIndicatorRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!lightboxImage && !previewQuote) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxImage(null);
        setPreviewQuote(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxImage, previewQuote]);

  const handleOpenQuote = useCallback((quote: QuoteContext) => {
    setPreviewQuote(quote);
    setPreviewQuoteRaw(false);
    setQuoteCopied(false);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  if (!session && sessionLoadError) {
    return (
      <div className="timeline-wrap">
        <div className="timeline-scroll">
          <div className="oc-session-state-card" role="alert">
            <AlertCircle size={22} className="oc-session-state-icon error" />
            <h2 className="oc-session-state-title">
              {loadingSessionTitle ? `Couldn't open “${loadingSessionTitle}”` : "Couldn't open session"}
            </h2>
            <p className="oc-session-state-sub">{sessionLoadError}</p>
            {onRetryLoadSession && (
              <button
                type="button"
                className="btn btn-primary oc-session-state-retry"
                onClick={onRetryLoadSession}
              >
                <RotateCcw size={14} />
                <span>Retry</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (!session && sessionLoading) {
    return (
      <div className="timeline-wrap">
        <div className="timeline-scroll">
          <div className="oc-session-state-card" role="status" aria-live="polite">
            <Loader2 size={22} className="spin oc-session-state-icon" />
            <h2 className="oc-session-state-title">{loadingSessionTitle || 'Loading session'}</h2>
            <p className="oc-session-state-sub">Loading conversation…</p>
            <div className="oc-session-skeleton" aria-hidden="true">
              <div className="oc-skeleton-bar wide" />
              <div className="oc-skeleton-bar medium" />
              <div className="oc-skeleton-bar short" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!session || session.turns.length === 0) {
    return (
      <div className="timeline-wrap">
        <div className="timeline-scroll">
          <div className="oc-draft-hero">
            <Logo size={56} className="oc-draft-logo" />
            <h2 className="oc-draft-title">What are we working on?</h2>
            <p className="oc-draft-sub">{workspaceName}</p>
            {onPickStarter && (
              <div className="oc-starter-grid">
                {STARTERS.map((st) => (
                  <button
                    key={st.title}
                    type="button"
                    className="oc-starter-card"
                    onClick={() => onPickStarter(st.prompt)}
                  >
                    <span className="oc-starter-title">{st.title}</span>
                    <span className="oc-starter-hint">{st.hint}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="timeline-wrap">
      <div ref={scrollRef} className="timeline-scroll" onScroll={updateScrollIndicator}>
        <div className="chat-message-column timeline-inner">
          {hiddenTurnCount > 0 && (
            <div className="oc-load-earlier-wrap">
              <div ref={topSentinelRef} className="oc-top-sentinel" aria-hidden="true" />
              <button
                type="button"
                className="oc-load-earlier-btn"
                onClick={loadEarlier}
              >
                Show earlier messages ({hiddenTurnCount} remaining)
              </button>
            </div>
          )}
          {visibleTurns.map((turn, idx) => {
            const globalIdx = hiddenTurnCount + idx;
            const prevTurn = globalIdx > 0 ? turns[globalIdx - 1] : undefined;
            const isCompactCommand =
              turn.role === 'assistant' &&
              prevTurn?.role === 'user' &&
              /^\/compact(?:\s|$)/i.test(prevTurn.content.trim());
            return (
              <TurnErrorBoundary
                key={`${session.id}:${turn.id}`}
                sessionId={session.id}
                turnId={turn.id}
                turnStatus={turn.status}
              >
                <TurnView
                  sessionId={session.id}
                  turn={turn}
                  models={models}
                  isCompactCommand={isCompactCommand}
                  userTurnRef={turn.id === lastUserTurnId ? lastUserTurnRef : undefined}
                  onFork={onForkFromTurn}
                  onRewind={onRewindToTurn}
                  onSubmitUiAnswer={onSubmitUiAnswer}
                  onRunShellCommand={onRunShellCommand}
                  onOpenFile={onOpenFile}
                  onOpenImage={setLightboxImage}
                  onOpenQuote={handleOpenQuote}
                  onLoadToolDetails={onLoadToolDetails}
                  onOpenInSwarmBoard={onOpenInSwarmBoard}
                  onCancelCompaction={onCancelCompaction}
                  onSendQuickPrompt={onSendQuickPrompt}
                  autoExpandActivity={autoExpandActivity}
                  autoExpandReasoning={autoExpandReasoning}
                />
              </TurnErrorBoundary>
            );
          })}
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          className={`oc-scroll-bottom-btn ${isStreaming ? 'streaming' : ''}`}
          onClick={scrollToBottom}
          title="Jump to latest"
          aria-label="Jump to latest messages"
        >
          <ArrowDown size={15} strokeWidth={2} />
          {isStreaming && <span className="oc-scroll-bottom-dot" aria-hidden="true" />}
        </button>
      )}

      {lightboxImage && (
        <div
          className="oc-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={lightboxImage.name}
          onClick={() => setLightboxImage(null)}
        >
          <div className="oc-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="oc-lightbox-head">
              <span className="oc-lightbox-name">{lightboxImage.name}</span>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close image preview"
                onClick={() => setLightboxImage(null)}
              >
                <X size={16} />
              </button>
            </div>
            <img
              src={resolveImageSrc(lightboxImage, sessionId)}
              alt={lightboxImage.name}
              className="oc-lightbox-img"
            />
          </div>
        </div>
      )}

      {previewQuote && (() => {
        const quoteTitle = previewQuote.filePath
          ? `${previewQuote.filePath}${previewQuote.lineRange ? `:${previewQuote.lineRange}` : ''}`
          : previewQuote.source;
        const isMarkdown =
          previewQuote.kind === 'note' ||
          previewQuote.mimeType === 'text/markdown' ||
          /\.(?:md|markdown|mdx)$/i.test(previewQuote.filePath || previewQuote.source);
        const iconPath =
          previewQuote.filePath || (isMarkdown ? 'notes.md' : previewQuote.source);
        return (
          <div
            className="oc-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={quoteTitle}
            onClick={() => setPreviewQuote(null)}
          >
            <div
              className="oc-lightbox-card oc-quote-lightbox-card"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="oc-lightbox-head">
                <span className="oc-quote-lightbox-title">
                  <FileTypeIcon path={iconPath} size={14} />
                  <span className="oc-lightbox-name">{quoteTitle}</span>
                </span>
                <div className="oc-quote-lightbox-actions">
                  {isMarkdown && (
                    <div className="segmented segmented-sm" role="tablist" aria-label="Attachment view">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={!previewQuoteRaw}
                        className={`segmented-item${!previewQuoteRaw ? ' active' : ''}`}
                        onClick={() => setPreviewQuoteRaw(false)}
                      >
                        Preview
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={previewQuoteRaw}
                        className={`segmented-item${previewQuoteRaw ? ' active' : ''}`}
                        onClick={() => setPreviewQuoteRaw(true)}
                      >
                        Raw
                      </button>
                    </div>
                  )}
                  {previewQuote.filePath && (
                    <button
                      type="button"
                      className="btn btn-ghost xs"
                      onClick={() => {
                        const target = previewQuote.filePath!;
                        setPreviewQuote(null);
                        onOpenFile(target);
                      }}
                    >
                      Open
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn xs"
                    title={quoteCopied ? 'Copied' : 'Copy content'}
                    aria-label="Copy attached content"
                    onClick={() => {
                      void navigator.clipboard.writeText(previewQuote.text).catch(() => {});
                      setQuoteCopied(true);
                      window.setTimeout(() => setQuoteCopied(false), 1500);
                    }}
                  >
                    {quoteCopied ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                  <button
                    type="button"
                    className="icon-btn xs"
                    aria-label="Close attachment preview"
                    onClick={() => setPreviewQuote(null)}
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>
              <div className="oc-quote-lightbox-body">
                {isMarkdown && !previewQuoteRaw ? (
                  <MarkdownView content={previewQuote.text} onOpenFile={onOpenFile} />
                ) : (
                  <pre className="oc-quote-preview-pre">
                    <code>{previewQuote.text}</code>
                  </pre>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
});

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  addTokenUsage,
  isOpenAiModelId,
  stripOpenAiModelPrefix,
  type AcpAvailableCommand,
  type AcpCapabilitiesSummary,
  type AcpElicitationRequestParams,
  type AcpInitializeResult,
  type AcpSessionNewResult,
  type AntigravityAuthMethod,
  type ContextUsage,
  type ElicitationFieldOption,
  type ElicitationFieldSchema,
  type ElicitationRequest,
  type ExecutionMode,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type PermissionOption,
  type PermissionRequest,
  type PlanStep,
  type ReasoningEffort,
  type SlashCommandDescriptor,
  type SubagentActivity,
  type TokenUsage,
  type ToolAutoReview,
  type ToolCallItem,
} from '@graviton/shared';
import type { CliDriver, DriverCallbacks, DriverSessionConfig, SteerPromptResult } from './types.js';
import {
  AUTH_STDOUT_PREFIX,
  MANAGED_SETTINGS_KEYS,
  PERSONAL_AUTH,
  agyAuthConfigIssue,
  buildAcpArgs,
  buildAgySpawnEnv,
  mirrorProfileMcpConfig,
  prepareAgyProfile,
  readProfileSettingsFile,
  resolveAgyProfile,
  resolveAgyWireAuthMethod,
  writeProfileSettings,
  type AgyAuthConfig,
  type AgyProfile,
} from '../services/agy-profile.js';
import type { AcpMcpServerSpec } from '../services/secret-service.js';
import {
  parseAcpModels,
  resolveAcpModelSelection,
  type AccountModelDiscovery,
  type AcpConfigOptionEntry,
} from '../services/model-catalog.js';
import { SERVER_VERSION } from '../version.js';
import { classifyContextOverflowError } from '../services/compaction-service.js';

const MAX_TOOL_OUTPUT_CHARS = 16_000;
const TRUNCATED_OUTPUT_PREFIX = '[Earlier output truncated]\n\n';
const MAX_TOOL_DIFF_CHARS = 24_000;
const TRUNCATED_DIFF_SUFFIX = '\n\n[Diff truncated]';
const MAX_PARAM_STRING_CHARS = 2_000;
const TRUNCATED_PARAM_SUFFIX = '… [truncated]';
const MAX_TOOL_PARAMS_BYTES = 8_192;
const MAX_SECURITY_WARNING_CHARS = 512;
const CLOSE_RPC_TIMEOUT_MS = 1_500;
const CLOSE_RPC_UNADVERTISED_TIMEOUT_MS = 400;
const CANCEL_SETTLE_TIMEOUT_MS = 2_000;
const STEER_ACK_WINDOW_MS = 250;
const LOGOUT_RPC_TIMEOUT_MS = 5_000;
const FORK_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_SLOT_TIMEOUT_MS = 5 * 60 * 1_000;
const DEFAULT_MAX_IDLE_SLOTS = 4;
const DEFAULT_MAX_IDLE_HOSTS = 2;
const IDLE_SWEEP_INTERVAL_MS = 30_000;
const PROCESS_TERM_WAIT_MS = 500;
const PROCESS_KILL_ESCALATION_MS = 1_200;
const ACP_SESSION_ID_COLLISION = 'ACP_SESSION_ID_COLLISION';

function pickSessionHooks(
  callbacks: DriverCallbacks,
): Pick<DriverCallbacks, 'onModeUpdate' | 'onAvailableCommands' | 'onTitleUpdate' | 'onContextUsage'> {
  return {
    ...(callbacks.onModeUpdate ? { onModeUpdate: callbacks.onModeUpdate } : {}),
    ...(callbacks.onAvailableCommands ? { onAvailableCommands: callbacks.onAvailableCommands } : {}),
    ...(callbacks.onTitleUpdate ? { onTitleUpdate: callbacks.onTitleUpdate } : {}),
    ...(callbacks.onContextUsage ? { onContextUsage: callbacks.onContextUsage } : {}),
  };
}

function scheduleSigkillEscalation(proc: ChildProcessWithoutNullStreams): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
  }, PROCESS_KILL_ESCALATION_MS);
  killTimer.unref?.();
  const clear = () => clearTimeout(killTimer);
  proc.once('exit', clear);
  proc.once('close', clear);
}

export interface AcpRpcError extends Error {
  code?: number;
  kind?: 'context_overflow';
  observedContextWindow?: number;
}

const SIGN_IN_HINT = 'Open Settings → Account and choose "Sign in with Google".';
const ENTERPRISE_SIGN_IN_HINT =
  'Gemini Enterprise sign-in runs from a terminal on this server: see Settings → System and updates.';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface AcpActiveTurnRun {
  callbacks: DriverCallbacks;
  startedAt: number;
  /** In-flight `session/prompt` RPC IDs belonging to this live turn (initial + any soft steers). */
  promptRpcIds: number[];
  /** True once at least one concurrent soft steer was injected into this turn. */
  wasSteered: boolean;
  /** Usage accumulated across early-resolving handed-off `session/prompt` RPCs. */
  accumulatedUsage?: TokenUsage;
  /** Listeners notified when an earlier RPC hands off early, confirming soft-steer acceptance. */
  handoffWaiters: Set<() => void>;
  /** Resolves with `'retry_32002'` if the initial prompt hit stale-session `-32002`, else `'settled'`. */
  donePromise: Promise<'settled' | 'retry_32002'>;
  resolveDone: (outcome: 'settled' | 'retry_32002') => void;
  settled: boolean;
}

function extractPromptResultUsage(result: Record<string, unknown> | undefined): TokenUsage | undefined {
  const rawUsage = result?.usage as Record<string, unknown> | undefined;
  if (!rawUsage || typeof rawUsage !== 'object') return undefined;
  return {
    inputTokens: Number(rawUsage.inputTokens ?? rawUsage.input_tokens ?? 0),
    outputTokens: Number(rawUsage.outputTokens ?? rawUsage.output_tokens ?? 0),
    thinkingTokens: Number(
      rawUsage.thoughtTokens ??
        rawUsage.thought_tokens ??
        rawUsage.thinkingTokens ??
        rawUsage.thinking_tokens ??
        0,
    ),
    cacheReadTokens: Number(
      rawUsage.cachedReadTokens ??
        rawUsage.cached_read_tokens ??
        rawUsage.cacheReadTokens ??
        rawUsage.cache_read_tokens ??
        0,
    ),
    totalTokens: Number(rawUsage.totalTokens ?? rawUsage.total_tokens ?? 0),
  };
}

function isPermissionWaitSteerError(err: unknown): boolean {
  const rpcErr = err as AcpRpcError | undefined;
  const msg = rpcErr?.message ?? (err instanceof Error ? err.message : String(err ?? ''));
  return (
    rpcErr?.code === -32603 &&
    /waiting for a permission|question answer|pending permission|elicitation/i.test(msg)
  );
}

interface AcpHostProcess {
  id: number;
  hostKey: string;
  settingsFingerprint: string;
  shared: boolean;
  proc: ChildProcessWithoutNullStreams;
  rl: readline.Interface;
  initResult?: AcpInitializeResult;
  authResult?: Record<string, unknown>;
  usesOpenAiBridge: boolean;
  nextId: number;
  pending: Map<number | string, PendingRpc>;
  slotsBySessionId: Map<string, AcpSessionSlot>;
  slotsByAcpId: Map<string, AcpSessionSlot>;
  /** Number of sessions currently attaching to this host (`session/new`/`resume`/`load`). */
  openingCount: number;
  /** True when settings changed so no new sessions should attach to this host. */
  draining: boolean;
  initialized: boolean;
  closing: boolean;
  closed: boolean;
  signInRequired?: boolean;
}

interface AcpSessionSlot {
  sessionId: string;
  host: AcpHostProcess;
  acpSessionId?: string;
  initResult?: AcpInitializeResult;
  cwd: string;
  additionalDirsKey: string;
  mode: ExecutionMode;
  usesOpenAiBridge: boolean;
  currentModel?: string;
  currentEffort?: ReasoningEffort;
  activeCallbacks?: DriverCallbacks;
  activeRun?: AcpActiveTurnRun;
  sessionHooks?: Pick<
    DriverCallbacks,
    'onModeUpdate' | 'onAvailableCommands' | 'onTitleUpdate' | 'onContextUsage'
  >;
  activeTurnPromise?: Promise<void>;
  replaying?: boolean;
  closing?: boolean;
  toolMap: Map<string, ToolCallItem>;
  subagentMap: Map<string, SubagentActivity>;
  availableModes: string[];
  configOptions: AcpConfigOptionEntry[];
  sessionModels?: AcpSessionNewResult['models'];
  /** True when this slot opened a fresh ACP conversation via `session/new` and has not yet sent its first prompt. */
  createdFreshSession?: boolean;
  initialized: boolean;
  closed: boolean;
  lastActivityAt: number;
}

export interface AcpDriverOptions {
  /** Graviton's isolated agy profile (`--gemini-dir` / GEMINI_HOME), or a getter for the active profile. */
  profileDir: string | (() => string);
  /** Dedicated isolated agy profile used for OpenAI bridge sessions when coexisting alongside primary auth. */
  openaiProfileDir?: string;
  getAuth?: () => AgyAuthConfig;
  /** Home whose ~/.gemini skills and rules are linked into the profile. */
  userHome?: string;
  /** Environment to scrub and pass on; defaults to process.env. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Called whenever ACP advertises the account's live model catalog. */
  onAccountModels?: (discovery: AccountModelDiscovery) => void;
  /** Determines whether a given session model ID should route through the localhost OpenAI bridge. */
  isOpenAiModel?: (modelId: string) => boolean;
  /** Returns the configured/discovered context window for an OpenAI-compatible model ID. */
  getOpenAiContextWindow?: (modelId: string) => number | undefined;
  /** Returns a session-scoped bridge URL when routing through the OpenAI bridge. */
  getSessionBridgeBaseUrl?: (sessionId: string) => string | undefined;
  /** Updates the bridge's target OpenAI model & effort for a session. */
  onSessionTarget?: (sessionId: string, target: { model: string; effort?: ReasoningEffort }) => void;
  /** Called when a session slot is closed so bridge routing metadata can be cleaned up. */
  onSessionClosed?: (sessionId: string) => void;
  /** Optional MCP servers (HTTP or stdio) attached to each ACP session. */
  getSessionMcpServers?: (
    sessionId: string,
    cwd: string,
    caps?: { httpMcp?: boolean },
  ) => AcpMcpServerSpec[];
  /** Idle timeout (ms) after which inactive ACP slots are closed to reclaim RAM (0 disables). */
  idleSlotTimeoutMs?: number;
  /** Maximum number of warm idle ACP slots kept alive simultaneously (default: 4; <= 0 disables cap). */
  maxIdleSlots?: number;
  /** Maximum number of warm idle `agy acp` OS processes kept alive simultaneously (default: 2; <= 0 disables cap). */
  maxIdleHosts?: number;
  /** Multiplex compatible same-workspace primary sessions onto one shared `agy acp` process (default: true). */
  shareHostProcesses?: boolean;
}

export function mapAntigravitySessionMode(
  mode: ExecutionMode | string,
  availableModes: string[],
): string {
  if (mode === 'auto') {
    return availableModes.includes('auto') ? 'auto' : 'default';
  }
  if (mode === 'plan') {
    return availableModes.includes('plan') ? 'plan' : 'default';
  }
  if (mode === 'accept-edits') {
    return availableModes.includes('accept-edits') ? 'accept-edits' : 'default';
  }
  return 'default';
}

export function mapWireModeToExecutionMode(modeId: string | undefined): ExecutionMode | undefined {
  switch (modeId) {
    case 'default':
      return 'default';
    case 'accept-edits':
      return 'accept-edits';
    case 'plan':
      return 'plan';
    case 'auto':
      return 'auto';
    default:
      return undefined;
  }
}

function hasAcpCapability(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

export function extractAcpCapabilitiesSummary(
  init: AcpInitializeResult | undefined,
): AcpCapabilitiesSummary | undefined {
  const caps = init?.agentCapabilities;
  if (!caps) return undefined;
  const sess = caps.sessionCapabilities;
  const agyMeta =
    caps._meta?.antigravity && typeof caps._meta.antigravity === 'object'
      ? (caps._meta.antigravity as Record<string, unknown>)
      : undefined;
  const authLogout = caps.auth?.logout;
  return {
    load: caps.loadSession === true || caps.load_session === true || hasAcpCapability(sess?.load),
    resume: hasAcpCapability(sess?.resume),
    close: hasAcpCapability(sess?.close),
    fork: hasAcpCapability(sess?.fork),
    list: hasAcpCapability(sess?.list),
    additionalDirectories: hasAcpCapability(sess?.additionalDirectories),
    embeddedContext: caps.promptCapabilities?.embeddedContext === true,
    systemPromptAppend: agySupportsSystemPromptAppend(init),
    logout: hasAcpCapability(authLogout),
    ...(agyMeta?.autoReview !== undefined
      ? { autoReview: hasAcpCapability(agyMeta.autoReview) }
      : {}),
  };
}

/** `initialize` advertises `mcpCapabilities.http === true` when `agy` supports Streamable HTTP MCP servers. */
export function agySupportsHttpMcp(init: AcpInitializeResult | undefined): boolean {
  const caps = init?.agentCapabilities;
  return caps?.mcpCapabilities?.http === true || caps?.mcp_capabilities?.http === true;
}

/**
 * Multi-session multiplexing inside one shared `agy acp` process requires both native
 * `session/close` (to free individual sessions cleanly) and HTTP MCP support (agy 1.6+).
 */
export function agySupportsSessionMultiplexing(init: AcpInitializeResult | undefined): boolean {
  const caps = init?.agentCapabilities;
  return hasAcpCapability(caps?.sessionCapabilities?.close) && agySupportsHttpMcp(init);
}

function canonicalAdditionalDirsKey(dirs?: string[]): string {
  if (!Array.isArray(dirs) || dirs.length === 0) return '';
  return [...new Set(dirs.map((d) => path.resolve(d)))].sort().join('\0');
}

function computeHostKey(
  profileDir: string,
  auth: AgyAuthConfig,
  cwd: string,
  additionalDirsKey: string,
): string {
  const authHash = createHash('sha256')
    .update(JSON.stringify([auth.authMethod, auth.gcpProject, auth.gcpLocation, auth.apiKey]))
    .digest('hex')
    .slice(0, 16);
  return `${path.resolve(profileDir)}\0${authHash}\0${path.resolve(cwd)}\0${additionalDirsKey}`;
}

async function computeProfileSettingsFingerprint(profile: AgyProfile): Promise<string> {
  const [settingsRaw, mcpRaw] = await Promise.all([
    readFile(profile.settingsPath, 'utf8').catch(() => ''),
    readFile(profile.mcpConfigPath, 'utf8').catch(() => ''),
  ]);
  return createHash('sha256').update(settingsRaw).update('\0').update(mcpRaw).digest('hex').slice(0, 24);
}

/** `initialize` advertises `_meta.antigravity.systemPrompt.append === true` when session setup accepts a prompt extension. */
export function agySupportsSystemPromptAppend(init: AcpInitializeResult | undefined): boolean {
  const extension = init?.agentCapabilities?._meta?.antigravity;
  const systemPrompt =
    extension && typeof extension === 'object' ? (extension as Record<string, unknown>).systemPrompt : undefined;
  return (
    !!systemPrompt &&
    typeof systemPrompt === 'object' &&
    (systemPrompt as Record<string, unknown>).append === true
  );
}

/** `_meta` for `session/new` only; omitted on `session/resume`/`session/load` so `agy` does not stack duplicate appends. */
export function agySessionMeta(
  init: AcpInitializeResult | undefined,
  systemPromptAppend: string | undefined,
): { antigravity: { systemPrompt: { append: string } } } | undefined {
  return systemPromptAppend && agySupportsSystemPromptAppend(init)
    ? { antigravity: { systemPrompt: { append: systemPromptAppend } } }
    : undefined;
}

export type SessionOpenMethod = 'session/resume' | 'session/load' | 'session/new';

/** Saved conversations reopen with session/resume when advertised, else session/load, else start fresh. */
export function chooseSessionOpenMethod(
  init: AcpInitializeResult | undefined,
  hasSavedConversation: boolean,
): SessionOpenMethod {
  if (!hasSavedConversation) return 'session/new';
  const resume = init?.agentCapabilities?.sessionCapabilities?.resume;
  if (hasAcpCapability(resume)) return 'session/resume';
  if (
    init?.agentCapabilities?.loadSession === true ||
    init?.agentCapabilities?.load_session === true ||
    hasAcpCapability(init?.agentCapabilities?.sessionCapabilities?.load)
  ) {
    return 'session/load';
  }
  return 'session/new';
}

export function truncateToolOutput(output: string | undefined): string | undefined {
  if (output === undefined) return undefined;
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output;
  const keepLen = Math.max(0, MAX_TOOL_OUTPUT_CHARS - TRUNCATED_OUTPUT_PREFIX.length);
  return `${TRUNCATED_OUTPUT_PREFIX}${output.slice(output.length - keepLen)}`;
}

export function truncateToolDiff(diff: string | undefined): string | undefined {
  if (diff === undefined) return undefined;
  if (diff.length <= MAX_TOOL_DIFF_CHARS) return diff;
  const keepLen = Math.max(0, MAX_TOOL_DIFF_CHARS - TRUNCATED_DIFF_SUFFIX.length);
  return `${diff.slice(0, keepLen)}${TRUNCATED_DIFF_SUFFIX}`;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('data:image/')) {
      return '[omitted base64 image]';
    }
    const cleaned = value.replace(
      /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g,
      '[omitted base64 image]',
    );
    if (cleaned.length <= MAX_PARAM_STRING_CHARS) return cleaned;
    const keepLen = Math.max(0, MAX_PARAM_STRING_CHARS - TRUNCATED_PARAM_SUFFIX.length);
    return `${cleaned.slice(0, keepLen)}${TRUNCATED_PARAM_SUFFIX}`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeJsonValue(v);
    }
    return out;
  }
  return value;
}

const PRIORITY_PARAM_KEYS = new Set([
  'CommandLine',
  'command',
  'cmd',
  'Path',
  'TargetFile',
  'filePath',
  'path',
  'Query',
  'query',
  'pattern',
  'file',
]);

export function sanitizeToolParameters(
  params: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!params) return undefined;
  const sanitized = sanitizeJsonValue(params) as Record<string, unknown>;
  const fullJson = JSON.stringify(sanitized);
  if (Buffer.byteLength(fullJson, 'utf8') <= MAX_TOOL_PARAMS_BYTES) {
    return sanitized;
  }

  const entries = Object.entries(sanitized).sort(([a], [b]) => {
    const ap = PRIORITY_PARAM_KEYS.has(a) ? 0 : 1;
    const bp = PRIORITY_PARAM_KEYS.has(b) ? 0 : 1;
    return ap - bp;
  });

  const out: Record<string, unknown> = {};
  const budget = MAX_TOOL_PARAMS_BYTES - 32;
  let usedBytes = 2;
  let truncated = false;

  for (const [k, v] of entries) {
    const valJson = JSON.stringify(v);
    if (valJson === undefined) continue;
    const keyBytes = Buffer.byteLength(JSON.stringify(k), 'utf8') + 2;
    const valBytes = Buffer.byteLength(valJson, 'utf8');

    if (usedBytes + keyBytes + valBytes <= budget) {
      out[k] = v;
      usedBytes += keyBytes + valBytes;
      continue;
    }

    truncated = true;
    const remaining = budget - usedBytes - keyBytes;
    if (typeof v === 'string' && remaining >= 64) {
      let candidate = v.slice(0, Math.max(0, remaining - 32));
      let encoded = JSON.stringify(`${candidate}${TRUNCATED_PARAM_SUFFIX}`);
      while (candidate.length > 0 && Buffer.byteLength(encoded, 'utf8') > remaining) {
        candidate = candidate.slice(0, Math.floor(candidate.length * 0.75));
        encoded = JSON.stringify(`${candidate}${TRUNCATED_PARAM_SUFFIX}`);
      }
      if (Buffer.byteLength(encoded, 'utf8') <= remaining) {
        out[k] = `${candidate}${TRUNCATED_PARAM_SUFFIX}`;
        usedBytes += keyBytes + Buffer.byteLength(encoded, 'utf8');
      }
    }
  }

  if (truncated) {
    out._truncated = true;
  }
  return out;
}

function extractSecurityWarning(rawMeta: unknown): string | undefined {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return undefined;
  const meta = rawMeta as Record<string, unknown>;
  const rawWarning = meta['agy.security.warning'];
  if (!rawWarning) return undefined;

  let text: string | undefined;
  if (typeof rawWarning === 'string') {
    text = rawWarning;
  } else if (typeof rawWarning === 'object' && !Array.isArray(rawWarning)) {
    const w = rawWarning as Record<string, unknown>;
    if (typeof w.message === 'string' && w.message.trim()) {
      text = w.message;
    } else if (typeof w.title === 'string' && w.title.trim()) {
      text = w.title;
    }
  }

  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_SECURITY_WARNING_CHARS
    ? `${trimmed.slice(0, MAX_SECURITY_WARNING_CHARS - 1)}…`
    : trimmed;
}

/**
 * Extracts `autoReview` metadata (agy 1.5.25+) from `_meta.antigravity.autoReview` or `_meta.autoReview`.
 */
export function extractAutoReviewMeta(rawMeta: unknown): ToolAutoReview | undefined {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return undefined;
  const meta = rawMeta as Record<string, unknown>;
  const agyMeta =
    meta.antigravity && typeof meta.antigravity === 'object' && !Array.isArray(meta.antigravity)
      ? (meta.antigravity as Record<string, unknown>)
      : undefined;
  const raw = agyMeta?.autoReview ?? meta.autoReview;
  if (!raw) return undefined;

  const mapDecision = (val: unknown): ToolAutoReview['decision'] => {
    if (typeof val === 'boolean') return val ? 'auto_approved' : 'denied';
    const norm = String(val ?? '').trim().toLowerCase();
    if (
      norm === 'auto_approved' ||
      norm === 'auto-approved' ||
      norm === 'auto_approve' ||
      norm === 'approve' ||
      norm === 'approved' ||
      norm === 'allow' ||
      norm === 'allowed' ||
      norm === 'pass'
    ) {
      return 'auto_approved';
    }
    if (
      norm === 'deny' ||
      norm === 'denied' ||
      norm === 'reject' ||
      norm === 'rejected' ||
      norm === 'block' ||
      norm === 'blocked'
    ) {
      return 'denied';
    }
    if (
      norm === 'escalate' ||
      norm === 'escalated' ||
      norm === 'ask' ||
      norm === 'prompt' ||
      norm === 'review' ||
      norm === 'require_approval' ||
      norm === 'needs_review'
    ) {
      return 'escalated';
    }
    return 'unknown';
  };

  if (typeof raw === 'string') {
    return { decision: mapDecision(raw) };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const decision = mapDecision(obj.decision ?? obj.outcome ?? obj.verdict ?? obj.status ?? obj.approved);
  const rawReason =
    typeof obj.reason === 'string'
      ? obj.reason
      : typeof obj.explanation === 'string'
        ? obj.explanation
        : typeof obj.summary === 'string'
          ? obj.summary
          : typeof obj.message === 'string'
            ? obj.message
            : undefined;
  const trimmedReason = rawReason?.trim();
  const reason = trimmedReason
    ? trimmedReason.length > MAX_SECURITY_WARNING_CHARS
      ? `${trimmedReason.slice(0, MAX_SECURITY_WARNING_CHARS - 1)}…`
      : trimmedReason
    : undefined;
  const trigger =
    typeof obj.trigger === 'string' && obj.trigger.trim() ? obj.trigger.trim() : undefined;
  const mode = typeof obj.mode === 'string' && obj.mode.trim() ? obj.mode.trim() : undefined;
  const model =
    typeof obj.model === 'string' && obj.model.trim()
      ? obj.model.trim()
      : typeof obj.reviewerModel === 'string' && obj.reviewerModel.trim()
        ? obj.reviewerModel.trim()
        : typeof obj.modelId === 'string' && obj.modelId.trim()
          ? obj.modelId.trim()
          : undefined;

  return {
    decision,
    ...(trigger ? { trigger } : {}),
    ...(mode ? { mode } : {}),
    ...(reason ? { reason } : {}),
    ...(model ? { model } : {}),
  };
}

function extractSchemaOptions(prop: Record<string, unknown>): ElicitationFieldOption[] | undefined {
  const options: ElicitationFieldOption[] = [];
  if (Array.isArray(prop.enum)) {
    const enumNames = Array.isArray(prop.enumNames) ? prop.enumNames : undefined;
    prop.enum.forEach((val, idx) => {
      if (typeof val === 'string' || typeof val === 'number') {
        const label = typeof enumNames?.[idx] === 'string' ? (enumNames[idx] as string) : undefined;
        options.push({ value: String(val), ...(label ? { label } : {}) });
      }
    });
  } else if (Array.isArray(prop.oneOf) || Array.isArray(prop.anyOf)) {
    const list = (Array.isArray(prop.oneOf) ? prop.oneOf : prop.anyOf) as unknown[];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const val = obj.const ?? (Array.isArray(obj.enum) ? obj.enum[0] : undefined);
      if (typeof val === 'string' || typeof val === 'number') {
        const label = typeof obj.title === 'string' ? obj.title : undefined;
        options.push({ value: String(val), ...(label ? { label } : {}) });
      }
    }
  }
  return options.length > 0 ? options : undefined;
}

/** Converts an ACP `elicitation/create` JSON Schema into flat UI field descriptors. */
export function parseElicitationFields(
  requestedSchema: AcpElicitationRequestParams['requestedSchema'] | undefined,
): ElicitationFieldSchema[] {
  if (!requestedSchema || typeof requestedSchema !== 'object') return [];
  const props = requestedSchema.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return [];
  const requiredSet = new Set(
    Array.isArray(requestedSchema.required)
      ? requestedSchema.required.filter((k): k is string => typeof k === 'string')
      : [],
  );

  const fields: ElicitationFieldSchema[] = [];
  for (const [name, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object' || Array.isArray(rawProp)) continue;
    const prop = rawProp as Record<string, unknown>;
    const rawType = typeof prop.type === 'string' ? prop.type.toLowerCase() : 'string';
    const title = typeof prop.title === 'string' && prop.title.trim() ? prop.title.trim() : undefined;
    const description =
      typeof prop.description === 'string' && prop.description.trim()
        ? prop.description.trim()
        : undefined;

    let type: ElicitationFieldSchema['type'] = 'string';
    let options: ElicitationFieldOption[] | undefined;
    let multiSelect = false;

    if (rawType === 'boolean') {
      type = 'boolean';
    } else if (rawType === 'integer') {
      type = 'integer';
    } else if (rawType === 'number') {
      type = 'number';
    } else if (rawType === 'array') {
      const items =
        prop.items && typeof prop.items === 'object' && !Array.isArray(prop.items)
          ? (prop.items as Record<string, unknown>)
          : undefined;
      options = items ? extractSchemaOptions(items) : undefined;
      type = 'array';
      multiSelect = true;
    } else {
      options = extractSchemaOptions(prop);
      type = 'string';
    }

    fields.push({
      name,
      type,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      required: requiredSet.has(name),
      ...(prop.default !== undefined ? { defaultValue: prop.default } : {}),
      ...(options ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(typeof prop.format === 'string' ? { format: prop.format } : {}),
      ...(typeof prop.minLength === 'number' ? { minLength: prop.minLength } : {}),
      ...(typeof prop.maxLength === 'number' ? { maxLength: prop.maxLength } : {}),
      ...(typeof prop.minimum === 'number' ? { minimum: prop.minimum } : {}),
      ...(typeof prop.maximum === 'number' ? { maximum: prop.maximum } : {}),
    });
  }
  return fields;
}

function parseAvailableCommands(rawCommands: unknown): SlashCommandDescriptor[] {
  if (!Array.isArray(rawCommands)) return [];
  const seen = new Set<string>();
  const out: SlashCommandDescriptor[] = [];
  for (const item of rawCommands as AcpAvailableCommand[]) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string') continue;
    const cleanName = item.name.trim().replace(/^\/+/, '');
    if (!cleanName) continue;
    const fullName = `/${cleanName}`;
    if (seen.has(fullName)) continue;
    seen.add(fullName);
    const hint =
      item.input && typeof item.input === 'object' && typeof item.input.hint === 'string'
        ? item.input.hint.trim() || undefined
        : undefined;
    out.push({
      command: fullName,
      category: 'Tools & Tasks',
      description:
        typeof item.description === 'string' && item.description.trim()
          ? item.description.trim()
          : 'ACP session command',
      ...(hint ? { argsHint: hint } : {}),
    });
  }
  return out;
}

function makeRpcError(code: number, message: string): AcpRpcError {
  const err = new Error(message) as AcpRpcError;
  err.code = code;
  return err;
}

export function formatAcpRpcError(
  code: number,
  message: string,
  authMethod: AntigravityAuthMethod = 'oauth-personal',
): AcpRpcError {
  const upper = message.toUpperCase();
  const usesBrowser = authMethod === 'oauth-personal' || authMethod === 'oauth-business';
  const hint = authMethod === 'oauth-business' ? ENTERPRISE_SIGN_IN_HINT : SIGN_IN_HINT;
  if (upper.includes('SUBSCRIPTION_REQUIRED')) {
    return makeRpcError(
      code,
      usesBrowser
        ? `This Google account has no eligible Antigravity subscription or quota (SUBSCRIPTION_REQUIRED). Check your plan, or sign in with a different account. ${hint}`
        : 'Antigravity reports that this account has no eligible subscription or quota (SUBSCRIPTION_REQUIRED). Check the plan behind your API key or Google Cloud project.',
    );
  }
  if (
    upper.includes('INSUFFICIENT_CREDITS') ||
    upper.includes('PREPAID') ||
    upper.includes('WALLET') ||
    upper.includes('OUT OF CREDITS') ||
    upper.includes('AI CREDITS') ||
    upper.includes('CREDIT_BALANCE') ||
    upper.includes('CREDIT BALANCE')
  ) {
    return makeRpcError(
      code,
      `Insufficient prepaid / organization AI credits (${message}). Add credits or enable overage billing in your Google Cloud / Antigravity account, or switch profiles in Settings → Account.`,
    );
  }
  if (
    (upper.includes('5H') ||
      upper.includes('5-HOUR') ||
      upper.includes('5 HOUR') ||
      upper.includes('FIVE HOUR') ||
      upper.includes('ROLLING')) &&
    (upper.includes('LIMIT') || upper.includes('QUOTA') || upper.includes('EXHAUSTED') || upper.includes('WINDOW'))
  ) {
    return makeRpcError(
      code,
      authMethod === 'oauth-personal'
        ? `5-hour rolling quota limit reached (${message}). Wait for the rolling window to reset, enable AI credit overages in Settings → Permissions and tools, or switch profiles in Settings → Account.`
        : `5-hour rolling quota limit reached (${message}). Wait for the rolling window to reset or check billing in Settings → Account.`,
    );
  }
  if (upper.includes('RESOURCE_EXHAUSTED') || upper.includes('QUOTA_EXCEEDED')) {
    return makeRpcError(
      code,
      authMethod === 'oauth-personal'
        ? `Account quota reached (${message}). Enable AI credit overages in Settings → Permissions and tools, switch to another signed-in profile in Settings → Account, or use a Gemini API key / Pay As You Go.`
        : `Quota or rate limit reached (${message}). Wait for the window to reset or check billing in Settings → Account.`,
    );
  }
  if (
    upper.includes('403') ||
    upper.includes('FORBIDDEN') ||
    upper.includes('PERMISSION_DENIED') ||
    upper.includes('ACCOUNT_SUSPENDED') ||
    upper.includes('BILLING_DISABLED')
  ) {
    return makeRpcError(
      code,
      usesBrowser
        ? `Account access or billing error (403 Forbidden: ${message}). Verify your Antigravity account standing, organization policy, or billing status, or re-sign in via Settings → Account.`
        : `Access or billing error (403 Forbidden: ${message}). Check API key permissions, IAM roles, and Google Cloud billing status in Settings → Account.`,
    );
  }
  if (code === -32000) {
    return makeRpcError(
      code,
      usesBrowser
        ? `Antigravity is not signed in. ${hint}`
        : 'Antigravity rejected the configured credentials. Check the API key or Google Cloud settings in Settings → Account.',
    );
  }
  if (code === -32002) {
    return makeRpcError(
      code,
      `ACP session is no longer active on the backend (${message}). Graviton will start a fresh ACP session on retry.`,
    );
  }
  if (code === -32603 && message.includes('No browser is available here')) {
    return makeRpcError(
      code,
      authMethod === 'oauth-business'
        ? `agy could not open a browser on this server to sign in. ${hint}`
        : `agy could not open a browser on this server to sign in. ${SIGN_IN_HINT} You will get a link to open on any device.`,
    );
  }
  const overflow = classifyContextOverflowError(message);
  if (overflow.isOverflow) {
    const err = makeRpcError(
      code,
      `Context window limit reached (${message}). Compacting the conversation frees space to continue.`,
    );
    err.kind = 'context_overflow';
    if (overflow.observedContextWindow) {
      err.observedContextWindow = overflow.observedContextWindow;
    }
    return err;
  }
  return makeRpcError(code, `${message} (code ${code})`);
}

function inferToolKind(name: string): ToolCallItem['kind'] {
  const lower = name.toLowerCase();
  if (lower.includes('read') || lower.includes('view') || lower.includes('cat')) return 'read';
  if (lower.includes('write') || lower.includes('edit') || lower.includes('replace') || lower.includes('patch')) return 'edit';
  if (
    lower.includes('execute') ||
    lower.includes('run') ||
    lower.includes('cmd') ||
    lower.includes('bash') ||
    lower.includes('shell') ||
    lower.includes('terminal')
  ) {
    return 'command';
  }
  if (
    lower.includes('search') ||
    lower.includes('grep') ||
    lower.includes('find') ||
    lower.includes('glob') ||
    lower.startsWith('rg_') ||
    lower.includes('_rg_')
  ) {
    return 'search';
  }
  if (lower.includes('subagent') || lower.includes('swarm') || lower.includes('team')) return 'subagent';
  if (lower.includes('mcp')) return 'mcp';
  return 'other';
}

function extractRawOutputText(rawOutput: unknown): string | undefined {
  if (typeof rawOutput === 'string') return rawOutput;
  if (!rawOutput || typeof rawOutput !== 'object') return undefined;
  const obj = rawOutput as Record<string, unknown>;
  for (const key of ['output', 'stdout', 'text', 'result', 'error']) {
    if (typeof obj[key] === 'string' && obj[key]) return obj[key] as string;
  }
  if (obj.content) {
    const text = extractTextFromAcpContent(obj.content);
    if (text) return text;
  }
  return undefined;
}

function extractToolFilePath(
  update: Record<string, unknown>,
  rawParameters: Record<string, unknown> | undefined,
): string | undefined {
  if (Array.isArray(update.locations)) {
    for (const loc of update.locations) {
      if (loc && typeof loc === 'object' && typeof (loc as Record<string, unknown>).path === 'string') {
        const p = ((loc as Record<string, unknown>).path as string).trim();
        if (p) return p;
      }
    }
  }
  if (rawParameters) {
    for (const key of ['Path', 'TargetFile', 'filePath', 'path', 'file']) {
      const val = rawParameters[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
  }
  return undefined;
}

function mapToolStatus(raw?: string): ToolCallItem['status'] {
  switch ((raw ?? '').toLowerCase()) {
    case 'completed':
    case 'done':
    case 'success':
      return 'done';
    case 'failed':
    case 'error':
      return 'error';
    case 'denied':
    case 'rejected':
      return 'denied';
    case 'waiting_permission':
    case 'pending_permission':
      return 'waiting_permission';
    default:
      return 'running';
  }
}

export function extractDiffFromAcpContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const order: string[] = [];
  const byPath = new Map<string, string[]>();
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'diff' && typeof obj.path === 'string') {
      const oldText = typeof obj.oldText === 'string' ? obj.oldText : '';
      const newText = typeof obj.newText === 'string' ? obj.newText : '';
      const oldLines = oldText ? oldText.split('\n').map((l) => `-${l}`).join('\n') : '';
      const newLines = newText ? newText.split('\n').map((l) => `+${l}`).join('\n') : '';
      const hunk = `@@ -1 +1 @@\n${oldLines}${oldLines && newLines ? '\n' : ''}${newLines}`;
      let list = byPath.get(obj.path);
      if (!list) {
        list = [];
        byPath.set(obj.path, list);
        order.push(obj.path);
      }
      list.push(hunk);
    }
  }
  if (order.length === 0) return undefined;
  return order
    .map((filePath) => `--- a/${filePath}\n+++ b/${filePath}\n${byPath.get(filePath)!.join('\n')}`)
    .join('\n');
}

/**
 * Parses a mid-turn usage object reported by the agent (per-message `usage`, `token_usage`,
 * `_meta.usage`, ...). Returns `undefined` when the payload carries no usable token counts.
 */
export function parseAcpTurnUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const num = (...keys: string[]): number => {
    for (const key of keys) {
      const val = u[key];
      if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, Math.round(val));
    }
    return 0;
  };
  const cacheReadTokens = num(
    'cachedReadTokens',
    'cached_read_tokens',
    'cacheReadTokens',
    'cache_read_tokens',
    'cachedInputTokens',
    'cached_input_tokens',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
    'cached_tokens',
  );
  const rawInput = num(
    'inputTokens',
    'input_tokens',
    'promptTokens',
    'prompt_tokens',
    'promptTokenCount',
    'prompt_token_count',
  );
  // ACP inputTokens is uncached input; OpenAI-style prompt tokens include the cached portion.
  const includesCache = rawInput > 0 && cacheReadTokens > 0 && rawInput >= cacheReadTokens &&
    (u.prompt_tokens !== undefined || u.promptTokens !== undefined || u.promptTokenCount !== undefined);
  const inputTokens = includesCache ? Math.max(0, rawInput - cacheReadTokens) : rawInput;
  const outputTokens = num(
    'outputTokens',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
    'candidatesTokenCount',
    'candidates_token_count',
  );
  const thinkingTokens = num(
    'thoughtTokens',
    'thought_tokens',
    'thinkingTokens',
    'thinking_tokens',
    'thoughtsTokenCount',
    'thoughts_token_count',
    'reasoningTokens',
    'reasoning_tokens',
  );
  const reportedTotal = num(
    'totalTokens',
    'total_tokens',
    'totalTokenCount',
    'total_token_count',
  );
  const totalTokens =
    reportedTotal > 0
      ? reportedTotal
      : inputTokens + cacheReadTokens + outputTokens + thinkingTokens;
  if (totalTokens <= 0) return undefined;
  return { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, totalTokens };
}

/** Context occupancy (`used`/`size`) embedded in a mid-turn usage payload, when present. */
export function parseAcpContextUsage(raw: unknown): ContextUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const used = Number(u.used ?? u.contextUsed ?? u.context_used ?? NaN);
  const size = Number(u.size ?? u.contextSize ?? u.context_size ?? NaN);
  if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return undefined;
  return { used: Math.max(0, used), size };
}

function extractTextFromAcpContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  if (Array.isArray(content)) {
    return content
      .map((entry) => extractTextFromAcpContent(entry))
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (obj.content) return extractTextFromAcpContent(obj.content);
  }
  return '';
}

/**
 * Drives `agy acp` using the official Agent Client Protocol (ACP) v1 JSON-RPC 2.0 over stdio.
 * Supports streaming chunks, thoughts, inline diffs, tool calls, subagent updates,
 * bidirectional interactive permission requests, session config options, and mid-turn cancellation.
 */
export class AcpCliDriver implements CliDriver {
  private readonly slots = new Map<string, AcpSessionSlot>();
  private readonly hosts = new Set<AcpHostProcess>();
  private readonly initInFlight = new Map<string, Promise<AcpSessionSlot>>();
  private readonly hostInitInFlight = new Map<string, Promise<AcpHostProcess>>();
  private readonly promptStartInFlight = new Map<string, Promise<void>>();
  private readonly idleSlotTimeoutMs: number;
  private readonly maxIdleSlots: number;
  private readonly maxIdleHosts: number;
  private readonly shareHostProcesses: boolean;
  private nextHostId = 1;
  private multiplexingSupported?: boolean;
  private idleSweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly agyBin: string,
    private readonly options: AcpDriverOptions,
  ) {
    const envTimeout = Number(process.env.GRAVITON_IDLE_SLOT_TIMEOUT_MS);
    const defaultTimeout =
      Number.isFinite(envTimeout) && envTimeout >= 0 ? envTimeout : DEFAULT_IDLE_SLOT_TIMEOUT_MS;
    this.idleSlotTimeoutMs =
      options.idleSlotTimeoutMs !== undefined
        ? Math.max(0, options.idleSlotTimeoutMs)
        : defaultTimeout;
    this.maxIdleSlots =
      options.maxIdleSlots !== undefined ? options.maxIdleSlots : DEFAULT_MAX_IDLE_SLOTS;
    this.maxIdleHosts =
      options.maxIdleHosts !== undefined
        ? options.maxIdleHosts
        : this.maxIdleSlots <= 0
          ? 0
          : DEFAULT_MAX_IDLE_HOSTS;
    this.shareHostProcesses = options.shareHostProcesses !== false;
  }

  getActiveSlotCount(): number {
    return this.slots.size;
  }

  getActiveHostCount(): number {
    return this.hosts.size;
  }

  private ensureIdleSweepTimer(): void {
    if (this.idleSlotTimeoutMs <= 0 || this.idleSweepTimer) return;
    const intervalMs = Math.max(
      100,
      Math.min(IDLE_SWEEP_INTERVAL_MS, Math.floor(this.idleSlotTimeoutMs / 2) || 100),
    );
    this.idleSweepTimer = setInterval(() => {
      void this.sweepIdleSlots();
    }, intervalMs);
    this.idleSweepTimer.unref?.();
  }

  private stopIdleSweepTimerIfEmpty(): void {
    if (this.slots.size === 0 && this.hosts.size === 0 && this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = undefined;
    }
  }

  private async sweepIdleSlots(): Promise<void> {
    if (this.idleSlotTimeoutMs <= 0) return;
    const now = Date.now();
    const toClose: Array<[string, AcpSessionSlot]> = [];
    for (const [sessionId, slot] of this.slots) {
      if (slot.closed || slot.closing || this.isSlotBusy(sessionId, slot)) continue;
      if (now - slot.lastActivityAt >= this.idleSlotTimeoutMs) {
        toClose.push([sessionId, slot]);
      }
    }
    if (toClose.length > 0) {
      await Promise.all(toClose.map(([id, slot]) => this.closeSlot(id, slot)));
    }
    // Also clean up any stray empty hosts whose sessions all closed
    for (const host of [...this.hosts]) {
      if (
        host.initialized &&
        !host.closed &&
        !host.closing &&
        host.slotsBySessionId.size === 0 &&
        host.openingCount === 0
      ) {
        void this.terminateHost(host);
      }
    }
    this.stopIdleSweepTimerIfEmpty();
  }

  /** Starting up counts as busy: closing a slot before its first prompt goes out fails the turn. */
  private isSlotBusy(sessionId: string, slot: AcpSessionSlot): boolean {
    return (
      Boolean(slot.activeTurnPromise) ||
      this.initInFlight.has(sessionId) ||
      this.promptStartInFlight.has(sessionId)
    );
  }

  private isHostIdle(host: AcpHostProcess): boolean {
    if (host.closed || host.closing || host.openingCount > 0) return false;
    for (const [sid, slot] of host.slotsBySessionId) {
      if (slot.closed || slot.closing) continue;
      if (this.isSlotBusy(sid, slot)) return false;
    }
    return true;
  }

  private hostLastActivityAt(host: AcpHostProcess): number {
    let latest = 0;
    for (const slot of host.slotsBySessionId.values()) {
      if (slot.lastActivityAt > latest) latest = slot.lastActivityAt;
    }
    return latest;
  }

  private evictExcessIdleSlots(keepSessionId?: string): void {
    const closingSlotIds = new Set<string>();
    if (this.maxIdleSlots > 0) {
      const idleEntries: Array<[string, AcpSessionSlot]> = [];
      for (const [sessionId, slot] of this.slots) {
        if (sessionId === keepSessionId) continue;
        if (slot.closed || slot.closing || this.isSlotBusy(sessionId, slot)) continue;
        idleEntries.push([sessionId, slot]);
      }
      // Keep up to `maxIdleSlots` total idle slots (including `keepSessionId` if it is currently idle).
      const keepSlot = keepSessionId ? this.slots.get(keepSessionId) : undefined;
      const keepCountsAsIdle = Boolean(
        keepSessionId &&
          keepSlot &&
          !keepSlot.closed &&
          !keepSlot.closing &&
          !this.isSlotBusy(keepSessionId, keepSlot),
      );
      const allowedOthers = Math.max(0, this.maxIdleSlots - (keepCountsAsIdle ? 1 : 0));
      if (idleEntries.length > allowedOthers) {
        idleEntries.sort((a, b) => a[1].lastActivityAt - b[1].lastActivityAt);
        const excess = idleEntries.length - allowedOthers;
        for (let i = 0; i < excess; i += 1) {
          const [id, slot] = idleEntries[i]!;
          closingSlotIds.add(id);
          void this.closeSlot(id, slot);
        }
      }
    }

    // Cap distinct idle OS processes (`agy acp` hosts) across workspaces / dedicated OpenAI sessions.
    if (this.maxIdleHosts > 0) {
      const keepHost = keepSessionId ? this.slots.get(keepSessionId)?.host : undefined;
      const keepHostCountsAsIdle = Boolean(keepHost && this.isHostIdle(keepHost));
      const idleHosts: AcpHostProcess[] = [];
      for (const host of this.hosts) {
        if (host === keepHost) continue;
        if (!this.isHostIdle(host)) continue;
        // Skip hosts whose remaining slots are already being closed above
        let remaining = 0;
        for (const sid of host.slotsBySessionId.keys()) {
          if (!closingSlotIds.has(sid)) remaining += 1;
        }
        if (remaining === 0) continue;
        idleHosts.push(host);
      }
      const allowedOtherHosts = Math.max(0, this.maxIdleHosts - (keepHostCountsAsIdle ? 1 : 0));
      if (idleHosts.length > allowedOtherHosts) {
        idleHosts.sort((a, b) => this.hostLastActivityAt(a) - this.hostLastActivityAt(b));
        const excessHosts = idleHosts.length - allowedOtherHosts;
        for (let i = 0; i < excessHosts; i += 1) {
          const host = idleHosts[i]!;
          for (const [sid, slot] of [...host.slotsBySessionId.entries()]) {
            if (!closingSlotIds.has(sid)) {
              closingSlotIds.add(sid);
              void this.closeSlot(sid, slot);
            }
          }
        }
      }
    }
  }

  private currentAuth(): AgyAuthConfig {
    return this.options.getAuth ? this.options.getAuth() : PERSONAL_AUTH;
  }

  private resolveSessionAuth(modelId?: string): {
    baseAuth: AgyAuthConfig;
    auth: AgyAuthConfig;
    usesOpenAiBridge: boolean;
  } {
    const baseAuth = this.currentAuth();
    const usesOpenAiBridge =
      baseAuth.authMethod === 'openai-compatible' ||
      Boolean(
        modelId &&
          (this.options.isOpenAiModel
            ? this.options.isOpenAiModel(modelId)
            : isOpenAiModelId(modelId)),
      );
    if (!usesOpenAiBridge) {
      return { baseAuth, auth: baseAuth, usesOpenAiBridge: false };
    }
    return {
      baseAuth,
      auth:
        baseAuth.authMethod === 'openai-compatible'
          ? baseAuth
          : { ...baseAuth, authMethod: 'openai-compatible' },
      usesOpenAiBridge: true,
    };
  }

  private sendHostRpcWithId(
    host: AcpHostProcess,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): { id: number; promise: Promise<unknown> } {
    if (host.closed) {
      return { id: -1, promise: Promise.reject(new Error('ACP session process is closed')) };
    }
    const id = host.nextId++;
    const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
    const line = JSON.stringify(req);
    const promise = new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          if (host.pending.delete(id)) {
            reject(new Error(`${method} timed out`));
          }
        }, timeoutMs);
        timer.unref?.();
      }
      host.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      try {
        host.proc.stdin.write(`${line}\n`, (err) => {
          if (err && host.pending.delete(id)) {
            cleanup();
            reject(err);
          }
        });
      } catch (err) {
        if (host.pending.delete(id)) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
    return { id, promise };
  }

  private sendHostRpc(
    host: AcpHostProcess,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    return this.sendHostRpcWithId(host, method, params, timeoutMs).promise;
  }

  private sendRpcWithId(
    slot: AcpSessionSlot,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): { id: number; promise: Promise<unknown> } {
    if (slot.closed || slot.host.closed) {
      return { id: -1, promise: Promise.reject(new Error('ACP session process is closed')) };
    }
    return this.sendHostRpcWithId(slot.host, method, params, timeoutMs);
  }

  private sendRpc(
    slot: AcpSessionSlot,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    return this.sendRpcWithId(slot, method, params, timeoutMs).promise;
  }

  private sendNotification(
    slot: AcpSessionSlot,
    method: string,
    params?: Record<string, unknown>,
  ): void {
    const host = slot.host;
    if (slot.closed || host.closed || host.proc.stdin.destroyed || !host.proc.stdin.writable) return;
    const msg = { jsonrpc: '2.0' as const, method, ...(params ? { params } : {}) };
    const line = JSON.stringify(msg);
    try {
      host.proc.stdin.write(`${line}\n`, () => {});
    } catch {
      // ignore EPIPE on closing process
    }
  }

  private sendHostResponse(
    host: AcpHostProcess,
    id: number | string,
    result?: unknown,
    error?: { code: number; message: string },
  ): void {
    if (host.closed || host.proc.stdin.destroyed || !host.proc.stdin.writable) return;
    const msg = error
      ? { jsonrpc: '2.0' as const, id, error }
      : { jsonrpc: '2.0' as const, id, result: result ?? {} };
    const line = JSON.stringify(msg);
    try {
      host.proc.stdin.write(`${line}\n`, () => {});
    } catch {
      // ignore EPIPE on closing process
    }
  }

  private sendResponse(
    slot: AcpSessionSlot,
    id: number | string,
    result?: unknown,
    error?: { code: number; message: string },
  ): void {
    if (slot.closed) return;
    this.sendHostResponse(slot.host, id, result, error);
  }

  private async prepareProfileForSession(
    baseAuth: AgyAuthConfig,
    auth: AgyAuthConfig,
    usesOpenAiBridge: boolean,
  ): Promise<{ profile: AgyProfile; rawProfileDir: string; settingsFingerprint: string }> {
    const configIssue = agyAuthConfigIssue(auth);
    if (configIssue) throw new Error(configIssue);
    const baseEnv = this.options.baseEnv ?? process.env;
    const primaryProfileDir =
      typeof this.options.profileDir === 'function' ? this.options.profileDir() : this.options.profileDir;
    const useDedicatedOpenAiProfile =
      usesOpenAiBridge &&
      baseAuth.authMethod !== 'openai-compatible' &&
      Boolean(this.options.openaiProfileDir);
    const rawProfileDir = useDedicatedOpenAiProfile
      ? this.options.openaiProfileDir!
      : primaryProfileDir;
    const profile = resolveAgyProfile(rawProfileDir, baseEnv);
    await prepareAgyProfile({ profile, auth, userHome: this.options.userHome });

    // Mirror non-managed user CLI preferences (permissions, MCP servers, verbosity) from the
    // active primary profile so coexisting OpenAI sessions inherit Turbo/tool/MCP settings without
    // touching the primary profile's OAuth settings.json.
    if (useDedicatedOpenAiProfile) {
      const sourceProfile = resolveAgyProfile(primaryProfileDir, baseEnv);
      const sourceSettings = await readProfileSettingsFile(sourceProfile.settingsPath);
      const nonManaged: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(sourceSettings)) {
        if (!(MANAGED_SETTINGS_KEYS as readonly string[]).includes(k)) {
          nonManaged[k] = v;
        }
      }
      await writeProfileSettings(profile.settingsPath, auth, nonManaged);
      await mirrorProfileMcpConfig(sourceProfile.mcpConfigPath, profile.mcpConfigPath);
    }

    const settingsFingerprint = await computeProfileSettingsFingerprint(profile);
    return { profile, rawProfileDir, settingsFingerprint };
  }

  private findReusableHost(hostKey: string, settingsFingerprint: string): AcpHostProcess | undefined {
    for (const host of this.hosts) {
      if (host.closed || host.closing || host.draining || !host.initialized || !host.shared) continue;
      if (host.hostKey !== hostKey) continue;
      if (host.settingsFingerprint === settingsFingerprint) {
        return host;
      }
      // Profile settings or MCP config changed on disk: drain stale host and recycle if idle.
      host.draining = true;
      if (this.isHostIdle(host)) {
        for (const [sid, slot] of [...host.slotsBySessionId.entries()]) {
          void this.closeSlot(sid, slot);
        }
      }
    }
    return undefined;
  }

  private async spawnAndInitHost(input: {
    sessionId: string;
    cwd: string;
    profile: AgyProfile;
    hostKey: string;
    settingsFingerprint: string;
    auth: AgyAuthConfig;
    usesOpenAiBridge: boolean;
    allowSharing: boolean;
  }): Promise<AcpHostProcess> {
    const baseEnv = this.options.baseEnv ?? process.env;
    const bridgeBaseUrl = input.usesOpenAiBridge
      ? this.options.getSessionBridgeBaseUrl?.(input.sessionId)
      : undefined;
    const spawnEnv = buildAgySpawnEnv(baseEnv, input.profile, input.auth, bridgeBaseUrl);

    const proc = spawn(this.agyBin, buildAcpArgs(input.profile), {
      cwd: input.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: spawnEnv,
    });
    // Prevent unhandled EPIPE errors if the child exits while a write is in flight.
    proc.stdin.on('error', () => {});

    const rl = readline.createInterface({ input: proc.stdout });
    const host: AcpHostProcess = {
      id: this.nextHostId++,
      hostKey: input.hostKey,
      settingsFingerprint: input.settingsFingerprint,
      shared: false,
      proc,
      rl,
      usesOpenAiBridge: input.usesOpenAiBridge,
      nextId: 1,
      pending: new Map(),
      slotsBySessionId: new Map(),
      slotsByAcpId: new Map(),
      // Start with openingCount=0; acquireHost increments synchronously when reserving for a slot.
      openingCount: 0,
      draining: false,
      initialized: false,
      closing: false,
      closed: false,
    };

    this.hosts.add(host);

    const handleHostExit = (reasonErr: Error) => {
      host.closed = true;
      this.hosts.delete(host);
      try {
        rl.close();
      } catch {
        // ignore
      }
      for (const [, pending] of host.pending) {
        pending.reject(
          host.signInRequired
            ? new Error(`Antigravity is not signed in. ${SIGN_IN_HINT}`)
            : reasonErr,
        );
      }
      host.pending.clear();
      for (const [sid, slot] of [...host.slotsBySessionId.entries()]) {
        slot.closed = true;
        slot.activeCallbacks = undefined;
        slot.sessionHooks = undefined;
        slot.toolMap.clear();
        slot.subagentMap.clear();
        if (this.slots.get(sid) === slot) {
          this.slots.delete(sid);
          this.options.onSessionClosed?.(sid);
        }
      }
      host.slotsBySessionId.clear();
      host.slotsByAcpId.clear();
      this.stopIdleSweepTimerIfEmpty();
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed.startsWith(AUTH_STDOUT_PREFIX)) {
        // agy wants an interactive sign-in this process cannot complete.
        host.signInRequired = true;
        const err = new Error(`Antigravity is not signed in. ${SIGN_IN_HINT}`);
        for (const [, pending] of host.pending) pending.reject(err);
        host.pending.clear();
        host.closed = true;
        try {
          rl.close();
        } catch {
          // ignore
        }
        try {
          proc.kill('SIGTERM');
          scheduleSigkillEscalation(proc);
        } catch {
          // already gone
        }
        return;
      }
      this.handleHostIncomingLine(host, trimmed);
    });

    // Drain stderr so the child never blocks on a full pipe
    proc.stderr.resume();

    proc.on('exit', (code, signal) => {
      handleHostExit(new Error(`agy acp exited unexpectedly (code=${code}, signal=${signal})`));
    });

    proc.on('error', (err) => {
      handleHostExit(err);
    });

    try {
      const initResult = (await this.sendHostRpc(host, 'initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'graviton', title: 'Graviton', version: SERVER_VERSION },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
      })) as AcpInitializeResult;

      host.initResult = initResult;

      // The configured method is authoritative: agy accepts methods (API key, Vertex) it does not list.
      const authResult = (await this.sendHostRpc(host, 'authenticate', {
        methodId: resolveAgyWireAuthMethod(input.auth.authMethod),
      })) as Record<string, unknown> | undefined;

      host.authResult = authResult;
      const canMultiplex =
        input.allowSharing &&
        !input.usesOpenAiBridge &&
        this.shareHostProcesses &&
        agySupportsSessionMultiplexing(initResult);
      if (input.allowSharing && !input.usesOpenAiBridge && this.shareHostProcesses) {
        this.multiplexingSupported = canMultiplex;
      }
      host.shared = canMultiplex;
      host.initialized = true;
      return host;
    } catch (err) {
      await this.terminateHost(host);
      throw err;
    }
  }

  private async acquireHost(input: {
    sessionId: string;
    cwd: string;
    profile: AgyProfile;
    hostKey: string;
    settingsFingerprint: string;
    auth: AgyAuthConfig;
    usesOpenAiBridge: boolean;
    forceDedicated?: boolean;
  }): Promise<AcpHostProcess> {
    const allowSharing = !input.forceDedicated && !input.usesOpenAiBridge && this.shareHostProcesses;

    if (allowSharing) {
      const existing = this.findReusableHost(input.hostKey, input.settingsFingerprint);
      if (existing) {
        existing.openingCount += 1;
        return existing;
      }

      // Coalesce concurrent cold starts for the same workspace when multiplexing is supported or unknown.
      if (this.multiplexingSupported !== false) {
        const inflight = this.hostInitInFlight.get(input.hostKey);
        if (inflight) {
          const waited = await inflight.catch(() => undefined);
          if (
            waited &&
            waited.shared &&
            waited.initialized &&
            !waited.closed &&
            !waited.closing &&
            !waited.draining &&
            waited.settingsFingerprint === input.settingsFingerprint
          ) {
            waited.openingCount += 1;
            return waited;
          }
          const reusableAfterWait = this.findReusableHost(input.hostKey, input.settingsFingerprint);
          if (reusableAfterWait) {
            reusableAfterWait.openingCount += 1;
            return reusableAfterWait;
          }
        }
      }
    }

    const spawnPromise = this.spawnAndInitHost({
      sessionId: input.sessionId,
      cwd: input.cwd,
      profile: input.profile,
      hostKey: input.hostKey,
      settingsFingerprint: input.settingsFingerprint,
      auth: input.auth,
      usesOpenAiBridge: input.usesOpenAiBridge,
      allowSharing,
    });

    if (allowSharing && this.multiplexingSupported !== false) {
      this.hostInitInFlight.set(input.hostKey, spawnPromise);
      try {
        const spawned = await spawnPromise;
        spawned.openingCount += 1;
        return spawned;
      } finally {
        if (this.hostInitInFlight.get(input.hostKey) === spawnPromise) {
          this.hostInitInFlight.delete(input.hostKey);
        }
      }
    }

    const spawned = await spawnPromise;
    spawned.openingCount += 1;
    return spawned;
  }

  private async ensureSlot(config: DriverSessionConfig, callbacks: DriverCallbacks): Promise<AcpSessionSlot> {
    const inflight = this.initInFlight.get(config.sessionId);
    if (inflight) {
      await inflight.catch(() => undefined);
    }

    const { baseAuth, auth, usesOpenAiBridge } = this.resolveSessionAuth(config.model);
    const additionalDirsKey = canonicalAdditionalDirsKey(config.additionalDirectories);
    const resolvedCwd = path.resolve(config.cwd);
    const existing = this.slots.get(config.sessionId);
    if (existing && !existing.closed && !existing.host.closed) {
      const sameWorkspace =
        !existing.host.draining &&
        existing.usesOpenAiBridge === usesOpenAiBridge &&
        path.resolve(existing.cwd) === resolvedCwd &&
        existing.additionalDirsKey === additionalDirsKey;
      if (sameWorkspace) {
        // Verify profile settings / MCP config have not changed since this host started.
        let settingsStillFresh = true;
        if (!usesOpenAiBridge) {
          const baseEnv = this.options.baseEnv ?? process.env;
          const primaryProfileDir =
            typeof this.options.profileDir === 'function'
              ? this.options.profileDir()
              : this.options.profileDir;
          const profile = resolveAgyProfile(primaryProfileDir, baseEnv);
          const currentFp = await computeProfileSettingsFingerprint(profile);
          if (currentFp !== existing.host.settingsFingerprint) {
            settingsStillFresh = false;
            existing.host.draining = true;
          }
        }
        if (settingsStillFresh) {
          existing.sessionHooks = pickSessionHooks(callbacks);
          existing.lastActivityAt = Date.now();
          return existing;
        }
      }
      // Provider, workspace, additional dirs, or profile settings changed: recycle slot cleanly.
      await this.closeSlot(config.sessionId, existing);
    }

    const createPromise = this.spawnAndInitSlot(
      config,
      callbacks,
      baseAuth,
      auth,
      usesOpenAiBridge,
      additionalDirsKey,
    );
    this.initInFlight.set(config.sessionId, createPromise);
    try {
      const slot = await createPromise;
      this.ensureIdleSweepTimer();
      this.evictExcessIdleSlots(config.sessionId);
      return slot;
    } finally {
      if (this.initInFlight.get(config.sessionId) === createPromise) {
        this.initInFlight.delete(config.sessionId);
      }
    }
  }

  private async spawnAndInitSlot(
    config: DriverSessionConfig,
    callbacks: DriverCallbacks,
    baseAuth: AgyAuthConfig,
    auth: AgyAuthConfig,
    usesOpenAiBridge: boolean,
    additionalDirsKey: string,
    forceDedicated = false,
  ): Promise<AcpSessionSlot> {
    const { profile, rawProfileDir, settingsFingerprint } = await this.prepareProfileForSession(
      baseAuth,
      auth,
      usesOpenAiBridge,
    );

    if (usesOpenAiBridge) {
      this.options.onSessionTarget?.(config.sessionId, {
        model: stripOpenAiModelPrefix(config.model),
        effort: config.effort,
      });
    }

    const hostKey = computeHostKey(rawProfileDir, auth, config.cwd, additionalDirsKey);
    const host = await this.acquireHost({
      sessionId: config.sessionId,
      cwd: config.cwd,
      profile,
      hostKey,
      settingsFingerprint,
      auth,
      usesOpenAiBridge,
      forceDedicated,
    });

    const slot: AcpSessionSlot = {
      sessionId: config.sessionId,
      host,
      initResult: host.initResult,
      cwd: config.cwd,
      additionalDirsKey,
      mode: config.mode,
      usesOpenAiBridge,
      currentModel: config.model,
      currentEffort: config.effort,
      // Do not bind activeCallbacks until sendPrompt dispatches session/prompt,
      // so session/load replay and startup notifications cannot leak into a turn.
      sessionHooks: pickSessionHooks(callbacks),
      toolMap: new Map(),
      subagentMap: new Map(),
      availableModes: [],
      configOptions: [],
      initialized: false,
      closed: false,
      lastActivityAt: Date.now(),
    };

    let openingReleased = false;
    const releaseOpening = () => {
      if (!openingReleased) {
        openingReleased = true;
        host.openingCount = Math.max(0, host.openingCount - 1);
      }
    };

    // acquireHost already incremented host.openingCount synchronously before returning.
    this.slots.set(config.sessionId, slot);
    host.slotsBySessionId.set(config.sessionId, slot);

    try {
      const initResult = host.initResult;
      const sessionMeta = agySessionMeta(initResult, config.systemPromptAppend);
      const httpMcp = agySupportsHttpMcp(initResult);
      const mcpServers =
        this.options.getSessionMcpServers?.(config.sessionId, config.cwd, { httpMcp }) ?? [];
      const supportsAdditionalDirs = hasAcpCapability(
        initResult?.agentCapabilities?.sessionCapabilities?.additionalDirectories,
      );
      const additionalDirs =
        supportsAdditionalDirs &&
        Array.isArray(config.additionalDirectories) &&
        config.additionalDirectories.length > 0
          ? config.additionalDirectories
          : undefined;
      const baseSessionParams = {
        cwd: config.cwd,
        mcpServers,
        ...(additionalDirs ? { additionalDirectories: additionalDirs } : {}),
      };
      const newSessionParams = {
        ...baseSessionParams,
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      };

      let sessionResult: AcpSessionNewResult | undefined;
      const openMethod = chooseSessionOpenMethod(initResult, Boolean(config.cliConversationId));
      if (openMethod !== 'session/new' && config.cliConversationId) {
        const preBound = !host.slotsByAcpId.has(config.cliConversationId);
        if (preBound) {
          host.slotsByAcpId.set(config.cliConversationId, slot);
        }
        if (openMethod === 'session/load') {
          slot.replaying = true;
        }
        try {
          // Do not re-send `_meta.antigravity.systemPrompt.append` on resume/load: agy persists the
          // initial append on the conversation and appends again on top of it, causing duplicates.
          sessionResult = (await this.sendRpc(slot, openMethod, {
            sessionId: config.cliConversationId,
            ...baseSessionParams,
          })) as AcpSessionNewResult | undefined;
          slot.acpSessionId = sessionResult?.sessionId || config.cliConversationId;
        } catch (err) {
          if (preBound && host.slotsByAcpId.get(config.cliConversationId) === slot) {
            host.slotsByAcpId.delete(config.cliConversationId);
          }
          // A conversation agy no longer has falls back to a fresh one; auth/process failures surface as-is.
          if (slot.closed || host.closed) throw err;
          sessionResult = undefined;
        } finally {
          slot.replaying = false;
        }
      }
      if (!sessionResult && !slot.acpSessionId) {
        sessionResult = (await this.sendRpc(slot, 'session/new', newSessionParams)) as AcpSessionNewResult;
        slot.acpSessionId = sessionResult.sessionId;
        slot.createdFreshSession = true;
      }

      if (slot.acpSessionId) {
        const existingOwner = host.slotsByAcpId.get(slot.acpSessionId);
        if (existingOwner && existingOwner !== slot) {
          // Safety net: backend returned a duplicate ACP sessionId on a shared host; isolate cleanly.
          host.shared = false;
          host.draining = true;
          throw new Error(ACP_SESSION_ID_COLLISION);
        }
        host.slotsByAcpId.set(slot.acpSessionId, slot);
      }

      if (Array.isArray(sessionResult?.modes?.availableModes)) {
        slot.availableModes = sessionResult.modes.availableModes
          .map((m) => m.id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
      }

      if (Array.isArray(sessionResult?.configOptions)) {
        slot.configOptions = sessionResult.configOptions as AcpConfigOptionEntry[];
      }
      if (sessionResult?.models) {
        slot.sessionModels = sessionResult.models;
      }

      if (sessionResult && !usesOpenAiBridge) {
        const discovery = parseAcpModels(sessionResult, host.authResult);
        if (discovery.models.length > 0) {
          this.options.onAccountModels?.(discovery);
        }
      }

      // Apply initial model, effort, and execution mode if advertised
      await this.applySessionOptions(config.sessionId, slot, {
        model: config.model,
        effort: config.effort,
        mode: config.mode,
      });

      slot.initialized = true;
      slot.lastActivityAt = Date.now();
      releaseOpening();
      callbacks.onInit?.({
        cliConversationId: slot.acpSessionId,
        model: config.model,
        permissionMode: config.mode,
        tools: initResult?.agentCapabilities ? Object.keys(initResult.agentCapabilities) : undefined,
      });

      return slot;
    } catch (err) {
      releaseOpening();
      const isCollision = err instanceof Error && err.message === ACP_SESSION_ID_COLLISION;
      if (isCollision) {
        // Detach without sending session/close (the colliding acpSessionId belongs to existingOwner).
        slot.acpSessionId = undefined;
      }
      await this.closeSlot(config.sessionId, slot);
      if (isCollision && !forceDedicated) {
        return this.spawnAndInitSlot(
          config,
          callbacks,
          baseAuth,
          auth,
          usesOpenAiBridge,
          additionalDirsKey,
          true,
        );
      }
      throw err;
    } finally {
      releaseOpening();
    }
  }

  private async applySessionOptions(
    sessionId: string,
    slot: AcpSessionSlot,
    patch: { model?: string; effort?: ReasoningEffort; mode?: ExecutionMode },
  ): Promise<void> {
    if (patch.mode) {
      slot.mode = patch.mode;
    }
    if (patch.model) {
      const { usesOpenAiBridge: nextUsesOpenAi } = this.resolveSessionAuth(patch.model);
      if (nextUsesOpenAi !== slot.usesOpenAiBridge) {
        // Switching between primary Google/Antigravity account and OpenAI bridge requires recycling
        // the ACP process so the next turn launches with the right profile & bridge environment.
        await this.closeSlot(sessionId, slot);
        return;
      }
      slot.currentModel = patch.model;
    }
    if (patch.effort) {
      slot.currentEffort = patch.effort;
    }
    const auth = this.currentAuth();
    if (slot.usesOpenAiBridge && (patch.model || patch.effort)) {
      this.options.onSessionTarget?.(sessionId, {
        model: stripOpenAiModelPrefix(slot.currentModel ?? auth.openai?.model ?? ''),
        effort: slot.currentEffort,
      });
    }
    if (!slot.acpSessionId) return;
    if (patch.mode) {
      const mappedMode = mapAntigravitySessionMode(patch.mode, slot.availableModes);
      try {
        await this.sendRpc(slot, 'session/set_mode', {
          sessionId: slot.acpSessionId,
          modeId: mappedMode,
        });
      } catch {
        // Optional capability on some ACP versions
      }
    }
    // When routing through the localhost Gemini→OpenAI bridge, agy keeps its internal Gemini
    // model slot while the bridge routes every request to the session's selected OpenAI model.
    if (slot.usesOpenAiBridge) {
      return;
    }
    if (patch.model) {
      const selection = resolveAcpModelSelection(slot.configOptions, {
        model: patch.model,
        effort: patch.effort,
      });
      if (selection.modelValue) {
        try {
          const res = (await this.sendRpc(slot, 'session/set_config_option', {
            sessionId: slot.acpSessionId,
            configId: selection.modelConfigId ?? 'model',
            value: selection.modelValue,
          })) as { configOptions?: AcpConfigOptionEntry[] } | undefined;
          if (Array.isArray(res?.configOptions)) {
            slot.configOptions = res.configOptions;
          }
        } catch {
          // Ignore if agent rejects or uses CLI default
        }
      }
    }
    if (patch.effort || patch.model) {
      const selection = resolveAcpModelSelection(slot.configOptions, {
        model: patch.model,
        effort: patch.effort,
      });
      if (selection.effortConfigId && selection.effortValue) {
        try {
          const res = (await this.sendRpc(slot, 'session/set_config_option', {
            sessionId: slot.acpSessionId,
            configId: selection.effortConfigId,
            value: selection.effortValue,
          })) as { configOptions?: AcpConfigOptionEntry[] } | undefined;
          if (Array.isArray(res?.configOptions)) {
            slot.configOptions = res.configOptions;
          }
        } catch {
          // Ignore if unsupported
        }
      }
    }
  }

  private resolveSlotForMessage(
    host: AcpHostProcess,
    params: Record<string, unknown> | undefined,
    preferActive = false,
  ): AcpSessionSlot | undefined {
    const acpSid = typeof params?.sessionId === 'string' ? params.sessionId : undefined;
    if (acpSid) {
      const direct = host.slotsByAcpId.get(acpSid);
      if (direct) return direct;
    }
    if (host.slotsBySessionId.size === 1) {
      return host.slotsBySessionId.values().next().value;
    }
    if (preferActive) {
      let soleActive: AcpSessionSlot | undefined;
      for (const slot of host.slotsBySessionId.values()) {
        if (slot.activeCallbacks && !slot.replaying) {
          if (soleActive) return undefined;
          soleActive = slot;
        }
      }
      return soleActive;
    }
    return undefined;
  }

  private handleHostIncomingLine(host: AcpHostProcess, line: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    // Response to one of our outgoing requests
    if ('id' in msg && !('method' in msg)) {
      const pending = msg.id !== null ? host.pending.get(msg.id) : undefined;
      if (pending && msg.id !== null) {
        host.pending.delete(msg.id);
        if ('error' in msg) {
          pending.reject(
            formatAcpRpcError(
              msg.error.code,
              msg.error.message,
              host.usesOpenAiBridge ? 'openai-compatible' : this.currentAuth().authMethod,
            ),
          );
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Agent -> Client Request (requires response, e.g. session/request_permission)
    if ('id' in msg && 'method' in msg) {
      const slot = this.resolveSlotForMessage(host, msg.params, true);
      if (!slot) {
        if (msg.method === 'session/request_permission') {
          this.sendHostResponse(host, msg.id, { outcome: { outcome: 'cancelled' } });
        } else if (msg.method === 'elicitation/create') {
          this.sendHostResponse(host, msg.id, { action: 'cancel' });
        } else {
          this.sendHostResponse(host, msg.id, undefined, {
            code: -32601,
            message: `Client method ${msg.method} not implemented`,
          });
        }
        return;
      }
      void this.handleAgentRequest(slot.sessionId, slot, msg);
      return;
    }

    // Agent -> Client Notification (e.g. session/update)
    if ('method' in msg) {
      const slot = this.resolveSlotForMessage(host, msg.params, false);
      if (slot) {
        this.handleAgentNotification(slot.sessionId, slot, msg.method, msg.params ?? {});
      }
    }
  }

  private async handleAgentRequest(
    sessionId: string,
    slot: AcpSessionSlot,
    req: JsonRpcRequest,
  ): Promise<void> {
    if (req.method === 'session/request_permission') {
      const params = (req.params ?? {}) as Record<string, unknown>;
      const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
      const rawOptions = Array.isArray(params.options) ? params.options : [];

      const options: PermissionOption[] = rawOptions.map((opt) => {
        const o = opt as Record<string, unknown>;
        const rawKind = String(o.kind ?? 'allow_once');
        const kind: PermissionOption['kind'] =
          rawKind === 'allow_always' || rawKind === 'reject_once' || rawKind === 'reject_always'
            ? rawKind
            : 'allow_once';
        const warning = extractSecurityWarning(o._meta);
        return {
          optionId: String(o.optionId ?? o.id ?? kind),
          label: String(o.name ?? o.label ?? kind.replace('_', ' ')),
          kind,
          ...(warning ? { warning } : {}),
        };
      });

      if (options.length === 0) {
        options.push(
          { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow_always', label: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' },
        );
      }

      const rawInput = (toolCall.rawInput ?? {}) as Record<string, unknown>;
      const command =
        typeof rawInput.CommandLine === 'string'
          ? rawInput.CommandLine
          : typeof rawInput.command === 'string'
            ? rawInput.command
            : undefined;
      const filePath =
        typeof rawInput.TargetFile === 'string'
          ? rawInput.TargetFile
          : typeof rawInput.path === 'string'
            ? rawInput.path
            : undefined;
      const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined;
      const isUserInput = typeof toolCallId === 'string' && toolCallId.startsWith('interaction_');
      const autoReview =
        extractAutoReviewMeta(params._meta) ?? extractAutoReviewMeta(toolCall._meta);

      // Never auto-approve or prompt while replaying history or when no turn is active.
      if (slot.replaying || !slot.activeCallbacks) {
        this.sendResponse(slot, req.id, { outcome: { outcome: 'cancelled' } });
        return;
      }

      // Turbo mode: auto-approve tool permission requests without prompting (never auto-answer user questions).
      if (slot.mode === 'turbo' && !isUserInput) {
        const allowOpt =
          options.find((o) => o.kind === 'allow_once') ??
          options.find((o) => o.kind === 'allow_always') ??
          options[0];
        if (allowOpt) {
          this.sendResponse(slot, req.id, {
            outcome: {
              outcome: 'selected',
              optionId: allowOpt.optionId,
            },
          });
          return;
        }
      }

      const permissionReq: PermissionRequest = {
        id: randomUUID(),
        sessionId,
        toolCallId,
        toolName: String(toolCall.kind ?? toolCall.title ?? 'tool'),
        title: String(toolCall.title ?? 'Permission required'),
        description: command
          ? `Antigravity CLI wants to run a command`
          : filePath
            ? `Antigravity CLI wants to modify ${filePath}`
            : `Antigravity CLI requests approval to proceed`,
        command,
        filePath,
        diffPreview: truncateToolDiff(extractDiffFromAcpContent(toolCall.content)),
        ...(isUserInput ? { isUserInput: true } : {}),
        ...(autoReview ? { autoReview } : {}),
        options,
        createdAt: Date.now(),
      };

      try {
        const decision = await slot.activeCallbacks.onPermissionRequest(permissionReq);
        this.sendResponse(slot, req.id, {
          outcome: {
            outcome: 'selected',
            optionId: decision.optionId,
          },
        });
      } catch {
        this.sendResponse(slot, req.id, { outcome: { outcome: 'cancelled' } });
      }
      return;
    }

    if (req.method === 'elicitation/create') {
      if (slot.replaying || !slot.activeCallbacks?.onElicitationRequest) {
        this.sendResponse(slot, req.id, { action: 'cancel' });
        return;
      }
      const params = (req.params ?? {}) as unknown as Partial<AcpElicitationRequestParams>;
      const mode: ElicitationRequest['mode'] = params.mode === 'url' ? 'url' : 'form';
      const elicitationReq: ElicitationRequest = {
        id: randomUUID(),
        sessionId,
        ...(typeof params.elicitationId === 'string' && params.elicitationId
          ? { elicitationId: params.elicitationId }
          : {}),
        mode,
        message:
          typeof params.message === 'string' && params.message.trim()
            ? params.message.trim()
            : 'Additional information is needed to continue.',
        ...(typeof params.url === 'string' && params.url.trim() ? { url: params.url.trim() } : {}),
        fields: parseElicitationFields(params.requestedSchema),
        createdAt: Date.now(),
      };

      try {
        const answer = await slot.activeCallbacks.onElicitationRequest(elicitationReq);
        this.sendResponse(slot, req.id, {
          action: answer.action,
          ...(answer.action === 'accept' && answer.content ? { content: answer.content } : {}),
        });
      } catch {
        this.sendResponse(slot, req.id, { action: 'cancel' });
      }
      return;
    }

    // Unsupported client callback method
    this.sendResponse(slot, req.id, undefined, {
      code: -32601,
      message: `Client method ${req.method} not implemented`,
    });
  }

  /**
   * Forwards token usage and/or context occupancy carried by a mid-turn `session/update`.
   * Agents are inconsistent here: some attach `usage` to message chunks, some send a
   * `token_usage`/`context_usage` update, some only report at end of turn.
   */
  private emitMidTurnUsage(callbacks: DriverCallbacks, update: Record<string, unknown>): void {
    const meta =
      update._meta && typeof update._meta === 'object'
        ? (update._meta as Record<string, unknown>)
        : undefined;
    const candidates = [
      update.usage,
      update.token_usage,
      update.tokenUsage,
      update.usage_update,
      meta?.usage,
      meta?.token_usage,
      meta?.tokenUsage,
    ];
    for (const candidate of candidates) {
      const usage = parseAcpTurnUsage(candidate);
      if (usage) {
        callbacks.onTurnUsage?.(usage);
        break;
      }
    }

    const contextCandidate =
      update.context_usage ?? update.contextUsage ?? meta?.context_usage ?? meta?.contextUsage;
    const ctx = parseAcpContextUsage(contextCandidate);
    if (ctx) callbacks.onContextUsage?.(ctx);
  }

  private handleAgentNotification(
    _sessionId: string,
    slot: AcpSessionSlot,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method !== 'session/update') return;

    const update = (params.update ?? params) as Record<string, unknown>;
    const updateType = String(update.sessionUpdate ?? update.type ?? '');
    const sessionHooks = slot.activeCallbacks ?? slot.sessionHooks;

    // Session-level updates remain valid outside an active prompt turn and during session/load setup.
    if (updateType === 'config_option_update' && Array.isArray(update.configOptions)) {
      slot.configOptions = update.configOptions as AcpConfigOptionEntry[];
      if (!slot.usesOpenAiBridge) {
        const discovery = parseAcpModels({
          sessionId: slot.acpSessionId ?? '',
          configOptions: slot.configOptions,
          ...(slot.sessionModels ? { models: slot.sessionModels } : {}),
        });
        if (discovery.models.length > 0) {
          this.options.onAccountModels?.({ ...discovery, fromConfigUpdate: true });
        }
      }
      return;
    }

    if (updateType === 'current_mode_update') {
      const modeId =
        typeof update.currentModeId === 'string'
          ? update.currentModeId
          : typeof update.modeId === 'string'
            ? update.modeId
            : undefined;
      const mapped = mapWireModeToExecutionMode(modeId);
      if (mapped) {
        // Turbo is a client-side auto-approve overlay on wire mode 'default'; don't clobber it.
        if (!(slot.mode === 'turbo' && mapped === 'default')) {
          slot.mode = mapped;
          sessionHooks?.onModeUpdate?.(mapped);
        }
      }
      return;
    }

    if (updateType === 'available_commands_update') {
      const commands = parseAvailableCommands(update.availableCommands ?? update.commands);
      sessionHooks?.onAvailableCommands?.(commands);
      return;
    }

    if (updateType === 'session_info_update' && typeof update.title === 'string') {
      sessionHooks?.onTitleUpdate?.(update.title);
      return;
    }

    // Turn-scoped updates: ignore during session/load replay or when no turn is active.
    const callbacks = slot.activeCallbacks;
    if (!callbacks || slot.replaying) return;

    // Mid-turn usage: agents may attach `usage` (per-message/per-step token counts) and/or a
    // context occupancy to any session update. Forward it immediately so the UI can update live.
    this.emitMidTurnUsage(callbacks, update);

    if (updateType === 'agent_message_chunk') {
      const text = extractTextFromAcpContent(update.content);
      if (text) callbacks.onTextDelta(text);
      return;
    }

    if (updateType === 'agent_thought_chunk') {
      const text = extractTextFromAcpContent(update.content);
      if (text) callbacks.onThinkingDelta?.(text);
      return;
    }

    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      const id = String(update.toolCallId ?? randomUUID());
      const prev = slot.toolMap.get(id);
      const rawName = String(update.name ?? update.kind ?? update.title ?? prev?.name ?? 'tool');
      const kindHint = `${String(update.name ?? '')} ${String(update.kind ?? '')} ${prev?.name ?? ''}`;
      const extractedDiff = extractDiffFromAcpContent(update.content);
      const diff = extractedDiff !== undefined ? truncateToolDiff(extractedDiff) : prev?.diff;
      const outputText = extractTextFromAcpContent(update.content);
      const status = mapToolStatus(typeof update.status === 'string' ? update.status : undefined);
      const now = Date.now();
      const startedAt = prev?.startedAt ?? now;
      const finishedAt = status === 'done' || status === 'error' || status === 'denied' ? now : prev?.finishedAt;

      const rawParameters =
        (update.rawInput as Record<string, unknown> | undefined) ??
        (update.args as Record<string, unknown> | undefined) ??
        undefined;
      const parameters = rawParameters ? sanitizeToolParameters(rawParameters) : prev?.parameters;
      const filePath = extractToolFilePath(update, rawParameters) ?? prev?.filePath;
      const rawOutput = outputText || extractRawOutputText(update.rawOutput);
      const output = rawOutput !== undefined ? truncateToolOutput(rawOutput) : prev?.output;
      const autoReview = extractAutoReviewMeta(update._meta) ?? prev?.autoReview;

      const tool: ToolCallItem = {
        id,
        name: rawName,
        kind: inferToolKind(kindHint),
        status,
        title: typeof update.title === 'string' ? update.title : prev?.title ?? rawName,
        ...(filePath ? { filePath } : {}),
        parameters,
        output,
        diff,
        ...(autoReview ? { autoReview } : {}),
        startedAt,
        finishedAt,
        durationSeconds: finishedAt ? (finishedAt - startedAt) / 1000 : undefined,
      };
      slot.toolMap.set(id, tool);
      callbacks.onToolUpdate(tool);
      return;
    }

    if (updateType === 'plan' && Array.isArray(update.entries)) {
      const steps: PlanStep[] = update.entries.map((entry, idx) => {
        const e = entry as Record<string, unknown>;
        const rawStatus = String(e.status ?? 'pending');
        const status: PlanStep['status'] =
          rawStatus === 'completed' || rawStatus === 'in_progress' ? rawStatus : 'pending';
        return {
          id: String(e.id ?? `plan-${idx}`),
          title: String(e.content ?? e.title ?? ''),
          status,
        };
      });
      callbacks.onPlanUpdate?.(steps);
      return;
    }

    if (updateType === 'subagent_update') {
      const id = String(update.sessionId ?? update.id ?? randomUUID());
      const prev = slot.subagentMap.get(id);
      const rawStatus = String(update.status ?? 'running');
      const status: SubagentActivity['status'] =
        rawStatus === 'done' || rawStatus === 'completed'
          ? 'done'
          : rawStatus === 'error' || rawStatus === 'failed'
            ? 'error'
            : rawStatus === 'canceled' || rawStatus === 'cancelled'
              ? 'canceled'
              : rawStatus === 'waiting'
                ? 'waiting'
                : 'running';

      const subagent: SubagentActivity = {
        id,
        typeName: String(update.typeName ?? prev?.typeName ?? 'subagent'),
        role: String(update.role ?? update.title ?? prev?.role ?? 'Subagent Worker'),
        model: typeof update.model === 'string' ? update.model : prev?.model,
        conversationId: id,
        status,
        summary: typeof update.summary === 'string' ? update.summary : prev?.summary,
        startedAt: prev?.startedAt ?? Date.now(),
        finishedAt: status === 'done' || status === 'error' || status === 'canceled' ? Date.now() : undefined,
      };
      slot.subagentMap.set(id, subagent);
      callbacks.onSubagentUpdate?.(subagent);
      return;
    }

    if (updateType === 'usage_update') {
      const used = Number(update.used ?? 0);
      const rawSize = Number(update.size ?? 0);
      const bridgeSize =
        slot.usesOpenAiBridge && slot.currentModel
          ? this.options.getOpenAiContextWindow?.(slot.currentModel)
          : undefined;
      const size = bridgeSize && bridgeSize > 0 ? bridgeSize : rawSize;
      if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
        callbacks.onContextUsage?.({ used: Math.max(0, used), size });
      }
      return;
    }
  }

  private buildPromptBlocks(
    config: DriverSessionConfig,
    prompt: string,
    attachments: string[] | undefined,
    supportsEmbeddedContext: boolean,
    conversationHandoff?: string,
  ): Array<Record<string, unknown>> {
    const blocks: Array<Record<string, unknown>> = [];
    // Always place the user's new prompt first (block 0) so leading slash commands remain intact
    // and any downstream `<USER_REQUEST>` tail truncation in `agy acp` can never cut off the user's message.
    blocks.push({ type: 'text', text: prompt });
    if (conversationHandoff) {
      blocks.push({ type: 'text', text: conversationHandoff });
    }
    if (config.quotes && config.quotes.length > 0) {
      for (const q of config.quotes) {
        if (supportsEmbeddedContext && q.kind === 'file' && q.filePath) {
          const absPath = path.isAbsolute(q.filePath)
            ? q.filePath
            : path.resolve(config.cwd, q.filePath);
          const baseUri = pathToFileURL(absPath).href;
          const uri = q.lineRange ? `${baseUri}#L${q.lineRange}` : baseUri;
          blocks.push({
            type: 'resource',
            resource: {
              uri,
              mimeType: 'text/plain',
              text: q.text,
            },
          });
          continue;
        }
        const loc = q.filePath
          ? `${q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}`
          : q.source;
        const backtickRuns = q.text.match(/`+/g);
        const maxRun = backtickRuns ? Math.max(...backtickRuns.map((m) => m.length)) : 0;
        const fence = '`'.repeat(Math.max(3, maxRun + 1));
        blocks.push({
          type: 'text',
          text: `\n\nContext from \`${loc}\`:\n${fence}\n${q.text}\n${fence}`,
        });
      }
    }
    if (attachments && attachments.length > 0) {
      for (const relPath of attachments) {
        const absPath = path.isAbsolute(relPath) ? relPath : path.resolve(config.cwd, relPath);
        blocks.push({
          type: 'resource_link',
          uri: pathToFileURL(absPath).href,
          name: relPath,
        });
      }
    }
    if (config.images && config.images.length > 0) {
      for (const img of config.images) {
        blocks.push({
          type: 'image',
          mimeType: img.mimeType,
          data: img.dataBase64,
        });
      }
    }
    return blocks;
  }

  private finalizeRun(
    slot: AcpSessionSlot,
    run: AcpActiveTurnRun,
    result: Parameters<DriverCallbacks['onTurnComplete']>[0],
  ): void {
    if (run.settled) return;
    run.settled = true;
    run.handoffWaiters.clear();
    if (slot.activeRun === run) {
      slot.activeRun = undefined;
      slot.activeTurnPromise = undefined;
    }
    if (slot.activeCallbacks === run.callbacks) {
      slot.activeCallbacks = undefined;
    }
    slot.toolMap.clear();
    slot.subagentMap.clear();
    slot.lastActivityAt = Date.now();
    try {
      run.callbacks.onTurnComplete(result);
    } finally {
      run.resolveDone('settled');
    }
  }

  private attachPromptRpcToRun(
    slot: AcpSessionSlot,
    run: AcpActiveTurnRun,
    rpcId: number,
    rpcPromise: Promise<unknown>,
    opts: { isSteer: boolean; allow32002Retry?: boolean },
  ): void {
    run.promptRpcIds.push(rpcId);
    rpcPromise.then(
      (rawResult) => {
        const idx = run.promptRpcIds.indexOf(rpcId);
        if (idx >= 0) run.promptRpcIds.splice(idx, 1);

        const result = rawResult as Record<string, unknown> | undefined;
        const usage = extractPromptResultUsage(result);
        if (usage) {
          run.accumulatedUsage = run.accumulatedUsage
            ? addTokenUsage(run.accumulatedUsage, usage)
            : usage;
        }

        if (run.settled) return;

        // If a newer concurrent `session/prompt` (soft steer) is still in flight on this run,
        // `agy` resolved the earlier RPC early as a handoff while tools/streams keep running.
        if (run.promptRpcIds.length > 0) {
          for (const notify of run.handoffWaiters) notify();
          run.handoffWaiters.clear();
          if (usage && run.accumulatedUsage) {
            run.callbacks.onTurnUsage?.(run.accumulatedUsage);
          }
          return;
        }

        const stopReason = String(result?.stopReason ?? 'end_turn');
        this.finalizeRun(slot, run, {
          status: stopReason === 'cancelled' ? 'canceled' : 'done',
          usage: run.accumulatedUsage,
          durationSeconds: (Date.now() - run.startedAt) / 1000,
          cliConversationId: slot.acpSessionId,
        });
      },
      (err) => {
        const idx = run.promptRpcIds.indexOf(rpcId);
        if (idx >= 0) run.promptRpcIds.splice(idx, 1);

        if (run.settled) return;

        // If another RPC belonging to this run is still active (e.g., a soft steer rejected with
        // `-32603` while the original prompt is awaiting a permission answer), leave the run intact.
        if (run.promptRpcIds.length > 0) {
          return;
        }

        const rpcErr = err as AcpRpcError | undefined;
        if (opts.allow32002Retry && !run.wasSteered && rpcErr?.code === -32002) {
          run.settled = true;
          run.handoffWaiters.clear();
          if (slot.activeRun === run) slot.activeRun = undefined;
          if (slot.activeCallbacks === run.callbacks) slot.activeCallbacks = undefined;
          slot.activeTurnPromise = undefined;
          slot.toolMap.clear();
          slot.subagentMap.clear();
          run.resolveDone('retry_32002');
          return;
        }

        this.finalizeRun(slot, run, {
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
          ...(rpcErr?.kind ? { errorKind: rpcErr.kind } : {}),
          ...(rpcErr?.observedContextWindow
            ? { observedContextWindow: rpcErr.observedContextWindow }
            : {}),
          durationSeconds: (Date.now() - run.startedAt) / 1000,
        });
      },
    );
  }

  async sendPrompt(
    config: DriverSessionConfig,
    prompt: string,
    attachments: string[] | undefined,
    callbacks: DriverCallbacks,
  ): Promise<void> {
    const startedAt = Date.now();
    let resolveStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });
    this.promptStartInFlight.set(config.sessionId, startGate);

    const releaseStartGate = () => {
      if (this.promptStartInFlight.get(config.sessionId) === startGate) {
        this.promptStartInFlight.delete(config.sessionId);
      }
      resolveStart();
    };

    try {
      const { usesOpenAiBridge } = this.resolveSessionAuth(config.model);
      if (usesOpenAiBridge) {
        this.options.onSessionTarget?.(config.sessionId, {
          model: stripOpenAiModelPrefix(config.model),
          effort: config.effort,
        });
      }

      const dispatchRun = async (
        promptConfig: DriverSessionConfig,
        allow32002Retry: boolean,
      ): Promise<'settled' | 'retry_32002'> => {
        const slot = await this.ensureSlot(promptConfig, callbacks);
        let resolveDone!: (outcome: 'settled' | 'retry_32002') => void;
        const donePromise = new Promise<'settled' | 'retry_32002'>((resolve) => {
          resolveDone = resolve;
        });
        const run: AcpActiveTurnRun = {
          callbacks,
          startedAt,
          promptRpcIds: [],
          wasSteered: false,
          handoffWaiters: new Set(),
          donePromise,
          resolveDone,
          settled: false,
        };
        slot.toolMap.clear();
        slot.subagentMap.clear();
        slot.activeCallbacks = callbacks;
        slot.activeRun = run;
        slot.activeTurnPromise = donePromise.then(() => undefined);

        const supportsEmbeddedContext =
          slot.initResult?.agentCapabilities?.promptCapabilities?.embeddedContext === true;
        let conversationHandoff: string | undefined;
        if (slot.createdFreshSession) {
          slot.createdFreshSession = false;
          conversationHandoff =
            promptConfig.conversationHandoff ?? promptConfig.getConversationHandoff?.();
        }
        const blocks = this.buildPromptBlocks(
          promptConfig,
          prompt,
          attachments,
          supportsEmbeddedContext,
          conversationHandoff,
        );

        const { id, promise } = this.sendRpcWithId(slot, 'session/prompt', {
          sessionId: slot.acpSessionId,
          prompt: blocks,
        });
        this.attachPromptRpcToRun(slot, run, id, promise, {
          isSteer: false,
          allow32002Retry,
        });
        releaseStartGate();
        return donePromise;
      };

      const outcome = await dispatchRun(config, true);
      if (outcome === 'retry_32002') {
        // Stale or evaporated ACP session mid-conversation: recycle slot and retry once fresh.
        await this.closeSession(config.sessionId);
        await dispatchRun({ ...config, cliConversationId: undefined }, false);
      }
    } catch (err) {
      releaseStartGate();
      const rpcErr = err as AcpRpcError | undefined;
      callbacks.onTurnComplete({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        ...(rpcErr?.kind ? { errorKind: rpcErr.kind } : {}),
        ...(rpcErr?.observedContextWindow
          ? { observedContextWindow: rpcErr.observedContextWindow }
          : {}),
        durationSeconds: (Date.now() - startedAt) / 1000,
      });
    } finally {
      releaseStartGate();
      this.evictExcessIdleSlots(config.sessionId);
    }
  }

  /**
   * Injects a mid-turn steering prompt into an active ACP turn without calling `session/cancel`.
   * In `agy acp`, sending a concurrent `session/prompt` lets in-flight tools and streams finish
   * cleanly and delivers the steered message right before the next model invocation.
   */
  async steerPrompt(
    config: DriverSessionConfig,
    prompt: string,
    attachments?: string[],
  ): Promise<SteerPromptResult> {
    const startGate = this.promptStartInFlight.get(config.sessionId);
    if (startGate) {
      await startGate.catch(() => undefined);
    }
    const initGate = this.initInFlight.get(config.sessionId);
    if (initGate) {
      await initGate.catch(() => undefined);
    }

    const slot = this.slots.get(config.sessionId);
    const run = slot?.activeRun;
    if (!slot || slot.closed || slot.closing || !slot.acpSessionId || !run || run.settled) {
      return { outcome: 'not_running' };
    }

    const supportsEmbeddedContext =
      slot.initResult?.agentCapabilities?.promptCapabilities?.embeddedContext === true;
    const blocks = this.buildPromptBlocks(config, prompt, attachments, supportsEmbeddedContext);

    run.wasSteered = true;
    slot.lastActivityAt = Date.now();

    let onHandoff!: () => void;
    const handoffPromise = new Promise<SteerPromptResult>((resolve) => {
      onHandoff = () => resolve({ outcome: 'delivered' });
      run.handoffWaiters.add(onHandoff);
    });

    const { id, promise } = this.sendRpcWithId(slot, 'session/prompt', {
      sessionId: slot.acpSessionId,
      prompt: blocks,
    });
    this.attachPromptRpcToRun(slot, run, id, promise, { isSteer: true });

    const rpcOutcome = promise.then<SteerPromptResult, SteerPromptResult>(
      () => ({ outcome: 'delivered' }),
      (err) => {
        const message = err instanceof Error ? err.message : String(err);
        if (isPermissionWaitSteerError(err)) {
          return { outcome: 'waiting_permission', message };
        }
        return { outcome: 'unsupported', message };
      },
    );

    let ackTimer: NodeJS.Timeout | undefined;
    const ackWindow = new Promise<SteerPromptResult>((resolve) => {
      ackTimer = setTimeout(() => resolve({ outcome: 'delivered' }), STEER_ACK_WINDOW_MS);
      ackTimer.unref?.();
    });

    try {
      return await Promise.race([handoffPromise, rpcOutcome, ackWindow]);
    } finally {
      run.handoffWaiters.delete(onHandoff);
      if (ackTimer) clearTimeout(ackTimer);
    }
  }

  async updateSessionConfig(
    sessionId: string,
    patch: { model?: string; effort?: ReasoningEffort; mode?: ExecutionMode },
  ): Promise<void> {
    const slot = this.slots.get(sessionId);
    if (!slot || slot.closed) return;
    slot.lastActivityAt = Date.now();
    await this.applySessionOptions(sessionId, slot, patch);
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const slot = this.slots.get(sessionId);
    if (!slot || slot.closed || !slot.acpSessionId) return;
    slot.lastActivityAt = Date.now();
    const inflight = slot.activeTurnPromise;
    this.sendNotification(slot, 'session/cancel', {
      sessionId: slot.acpSessionId,
    });
    if (inflight) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          inflight.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, CANCEL_SETTLE_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  async forkSession(config: {
    sourceSessionId: string;
    sourceCliConversationId: string;
    newSessionId: string;
    cwd: string;
    model: string;
    effort: ReasoningEffort;
    mode: ExecutionMode;
    additionalDirectories?: string[];
  }): Promise<{
    cliConversationId: string;
    mode?: ExecutionMode;
    model?: string;
    effort?: ReasoningEffort;
  } | null> {
    // Fast path: reuse an open live slot for the source session if it advertises session/fork.
    const existing = this.slots.get(config.sourceSessionId);
    if (
      existing &&
      !existing.closed &&
      !existing.host.closed &&
      hasAcpCapability(existing.initResult?.agentCapabilities?.sessionCapabilities?.fork)
    ) {
      const httpMcp = agySupportsHttpMcp(existing.initResult);
      const mcpServers =
        this.options.getSessionMcpServers?.(config.newSessionId, config.cwd, { httpMcp }) ?? [];
      const supportsAdditionalDirs = hasAcpCapability(
        existing.initResult?.agentCapabilities?.sessionCapabilities?.additionalDirectories,
      );
      const additionalDirs =
        supportsAdditionalDirs && config.additionalDirectories?.length
          ? config.additionalDirectories
          : undefined;
      try {
        existing.lastActivityAt = Date.now();
        const res = (await this.sendRpc(
          existing,
          'session/fork',
          {
            sessionId: config.sourceCliConversationId,
            cwd: config.cwd,
            mcpServers,
            ...(additionalDirs ? { additionalDirectories: additionalDirs } : {}),
          },
          FORK_RPC_TIMEOUT_MS,
        )) as AcpSessionNewResult | undefined;
        if (res?.sessionId) {
          // Close the newly created handle in the source process so memory is released;
          // the forked conversation stays persisted on disk for session/resume on first turn.
          if (hasAcpCapability(existing.initResult?.agentCapabilities?.sessionCapabilities?.close)) {
            await this.sendRpc(
              existing,
              'session/close',
              { sessionId: res.sessionId },
              CLOSE_RPC_TIMEOUT_MS,
            ).catch(() => undefined);
          }
          const mappedMode = mapWireModeToExecutionMode(res.modes?.currentModeId);
          return {
            cliConversationId: res.sessionId,
            ...(mappedMode ? { mode: mappedMode } : {}),
          };
        }
      } catch {
        return null;
      } finally {
        this.options.onSessionClosed?.(config.newSessionId);
      }
    }

    // Fallback path: spawn a short-lived ACP process to execute session/fork cleanly.
    const { baseAuth, auth, usesOpenAiBridge } = this.resolveSessionAuth(config.model);
    if (agyAuthConfigIssue(auth)) return null;
    const baseEnv = this.options.baseEnv ?? process.env;
    const primaryProfileDir =
      typeof this.options.profileDir === 'function' ? this.options.profileDir() : this.options.profileDir;
    const useDedicatedOpenAiProfile =
      usesOpenAiBridge &&
      baseAuth.authMethod !== 'openai-compatible' &&
      Boolean(this.options.openaiProfileDir);
    const rawProfileDir = useDedicatedOpenAiProfile ? this.options.openaiProfileDir! : primaryProfileDir;
    const profile = resolveAgyProfile(rawProfileDir, baseEnv);
    await prepareAgyProfile({ profile, auth, userHome: this.options.userHome });

    const bridgeBaseUrl = usesOpenAiBridge
      ? this.options.getSessionBridgeBaseUrl?.(config.newSessionId)
      : undefined;
    const spawnEnv = buildAgySpawnEnv(baseEnv, profile, auth, bridgeBaseUrl);

    return new Promise((resolve) => {
      let settled = false;
      let forkResult: { cliConversationId: string; mode?: ExecutionMode } | null = null;
      let initCaps: AcpInitializeResult | undefined;

      const proc = spawn(this.agyBin, buildAcpArgs(profile), {
        cwd: config.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        env: spawnEnv,
      });
      proc.stdin.on('error', () => {});

      const rl = readline.createInterface({ input: proc.stdout });
      let closeTimer: NodeJS.Timeout | undefined;
      const finish = (value: { cliConversationId: string; mode?: ExecutionMode } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (closeTimer) clearTimeout(closeTimer);
        this.options.onSessionClosed?.(config.newSessionId);
        try {
          rl.close();
        } catch {
          // ignore
        }
        try {
          proc.stdin.end();
          proc.kill('SIGTERM');
          scheduleSigkillEscalation(proc);
        } catch {
          // already exited
        }
        resolve(value);
      };

      const timer = setTimeout(() => finish(forkResult), FORK_RPC_TIMEOUT_MS);
      timer.unref?.();
      proc.stderr.resume();

      const send = (id: number, method: string, params?: Record<string, unknown>) => {
        if (settled) return;
        try {
          proc.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
            () => {},
          );
        } catch {
          finish(forkResult);
        }
      };

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed || settled) return;
        if (trimmed.startsWith(AUTH_STDOUT_PREFIX)) {
          finish(null);
          return;
        }
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!('id' in msg) || 'method' in msg) return;
        if ('error' in msg && msg.error) {
          finish(forkResult);
          return;
        }
        if (msg.id === 1) {
          initCaps = msg.result as AcpInitializeResult | undefined;
          if (!hasAcpCapability(initCaps?.agentCapabilities?.sessionCapabilities?.fork)) {
            finish(null);
            return;
          }
          send(2, 'authenticate', { methodId: resolveAgyWireAuthMethod(auth.authMethod) });
        } else if (msg.id === 2) {
          const httpMcp = agySupportsHttpMcp(initCaps);
          const mcpServers =
            this.options.getSessionMcpServers?.(config.newSessionId, config.cwd, { httpMcp }) ?? [];
          const supportsAdditionalDirs = hasAcpCapability(
            initCaps?.agentCapabilities?.sessionCapabilities?.additionalDirectories,
          );
          const additionalDirs =
            supportsAdditionalDirs && config.additionalDirectories?.length
              ? config.additionalDirectories
              : undefined;
          send(3, 'session/fork', {
            sessionId: config.sourceCliConversationId,
            cwd: config.cwd,
            mcpServers,
            ...(additionalDirs ? { additionalDirectories: additionalDirs } : {}),
          });
        } else if (msg.id === 3) {
          const res = msg.result as AcpSessionNewResult | undefined;
          if (!res?.sessionId) {
            finish(null);
            return;
          }
          const mappedMode = mapWireModeToExecutionMode(res.modes?.currentModeId);
          forkResult = {
            cliConversationId: res.sessionId,
            ...(mappedMode ? { mode: mappedMode } : {}),
          };
          send(4, 'session/close', { sessionId: res.sessionId });
          closeTimer = setTimeout(() => finish(forkResult), CLOSE_RPC_TIMEOUT_MS);
          closeTimer.unref?.();
        } else if (msg.id === 4) {
          finish(forkResult);
        }
      });

      proc.on('error', () => finish(forkResult));
      proc.on('exit', () => finish(forkResult));

      send(1, 'initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'graviton', title: 'Graviton', version: SERVER_VERSION },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
    });
  }

  async closeSession(sessionId: string): Promise<void> {
    const slot = this.slots.get(sessionId);
    if (!slot) {
      this.options.onSessionClosed?.(sessionId);
      return;
    }
    await this.closeSlot(sessionId, slot);
  }

  private async closeSlot(sessionId: string, slot: AcpSessionSlot): Promise<void> {
    const host = slot.host;
    if (this.slots.get(sessionId) === slot) {
      this.slots.delete(sessionId);
      this.options.onSessionClosed?.(sessionId);
    }
    if (host.slotsBySessionId.get(sessionId) === slot) {
      host.slotsBySessionId.delete(sessionId);
    }
    if (slot.closing) {
      if (host.slotsBySessionId.size === 0 && host.openingCount === 0) {
        await this.terminateHost(host);
      }
      this.stopIdleSweepTimerIfEmpty();
      return;
    }
    slot.closing = true;
    slot.activeCallbacks = undefined;
    slot.sessionHooks = undefined;
    slot.toolMap.clear();
    slot.subagentMap.clear();
    const acpSessionId = slot.acpSessionId;
    try {
      if (!slot.closed && !host.closed && acpSessionId) {
        const closeAdvertised = hasAcpCapability(
          slot.initResult?.agentCapabilities?.sessionCapabilities?.close,
        );
        const timeoutMs = closeAdvertised
          ? CLOSE_RPC_TIMEOUT_MS
          : CLOSE_RPC_UNADVERTISED_TIMEOUT_MS;
        await this.sendHostRpc(
          host,
          'session/close',
          { sessionId: acpSessionId },
          timeoutMs,
        ).catch(() => undefined);
      }
    } catch {
      // ignore close RPC errors
    }
    if (acpSessionId && host.slotsByAcpId.get(acpSessionId) === slot) {
      host.slotsByAcpId.delete(acpSessionId);
    }
    if (slot.activeRun && !slot.activeRun.settled) {
      const closeErr = new Error('ACP session closed');
      for (const rpcId of [...slot.activeRun.promptRpcIds]) {
        const pending = host.pending.get(rpcId);
        if (pending) {
          host.pending.delete(rpcId);
          pending.reject(closeErr);
        }
      }
    }
    slot.closed = true;

    // Terminate the underlying `agy acp` process once its last session closes.
    if (host.slotsBySessionId.size === 0 && host.openingCount === 0) {
      await this.terminateHost(host);
    }
    this.stopIdleSweepTimerIfEmpty();
  }

  private async terminateHost(host: AcpHostProcess): Promise<void> {
    this.hosts.delete(host);
    if (host.closing || host.closed) {
      this.stopIdleSweepTimerIfEmpty();
      return;
    }
    host.closing = true;
    host.closed = true;
    try {
      host.rl.close();
    } catch {
      // ignore
    }
    for (const [, pending] of host.pending) {
      pending.reject(new Error('ACP session closed'));
    }
    host.pending.clear();
    for (const [sid, slot] of [...host.slotsBySessionId.entries()]) {
      slot.closed = true;
      slot.activeCallbacks = undefined;
      slot.sessionHooks = undefined;
      slot.toolMap.clear();
      slot.subagentMap.clear();
      if (this.slots.get(sid) === slot) {
        this.slots.delete(sid);
        this.options.onSessionClosed?.(sid);
      }
    }
    host.slotsBySessionId.clear();
    host.slotsByAcpId.clear();
    try {
      const waitExit =
        host.proc.exitCode === null && host.proc.signalCode === null
          ? new Promise<void>((resolve) => {
              const onExit = () => {
                clearTimeout(exitTimer);
                resolve();
              };
              const exitTimer = setTimeout(() => {
                host.proc.off('exit', onExit);
                host.proc.off('close', onExit);
                resolve();
              }, PROCESS_TERM_WAIT_MS);
              exitTimer.unref?.();
              host.proc.once('exit', onExit);
              host.proc.once('close', onExit);
            })
          : undefined;
      host.proc.stdin.end();
      host.proc.kill('SIGTERM');
      scheduleSigkillEscalation(host.proc);
      if (waitExit) {
        await waitExit;
      }
    } catch {
      // ignore cleanup errors
    }
    this.stopIdleSweepTimerIfEmpty();
  }

  async dispose(): Promise<void> {
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = undefined;
    }
    await Promise.all([...this.slots.keys()].map((id) => this.closeSession(id)));
    await Promise.all([...this.hosts].map((host) => this.terminateHost(host)));
  }
}

/**
 * Invokes the native ACP `logout` JSON-RPC request (`method: "logout"`, introduced in agy 1.5.16+)
 * against a specific isolated profile directory.
 */
export async function runAcpLogout(input: {
  agyBin: string;
  profileDir: string;
  auth: AgyAuthConfig;
  cwd: string;
  userHome?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): Promise<{ ok: boolean; unsupported?: boolean; error?: string }> {
  const baseEnv = input.baseEnv ?? process.env;
  const profile = resolveAgyProfile(input.profileDir, baseEnv);
  await prepareAgyProfile({ profile, auth: input.auth, userHome: input.userHome });
  const spawnEnv = buildAgySpawnEnv(baseEnv, profile, input.auth);

  return new Promise((resolve) => {
    let settled = false;
    const proc = spawn(input.agyBin, buildAcpArgs(profile), {
      cwd: input.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: spawnEnv,
    });
    proc.stdin.on('error', () => {});

    const rl = readline.createInterface({ input: proc.stdout });
    const finish = (result: { ok: boolean; unsupported?: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rl.close();
      } catch {
        // ignore
      }
      try {
        proc.stdin.end();
        proc.kill('SIGTERM');
        scheduleSigkillEscalation(proc);
      } catch {
        // already exited
      }
      resolve(result);
    };

    const timer = setTimeout(
      () => finish({ ok: false, error: 'ACP logout request timed out.' }),
      LOGOUT_RPC_TIMEOUT_MS,
    );
    timer.unref?.();
    proc.stderr.resume();

    const send = (id: number, method: string, params?: Record<string, unknown>) => {
      if (settled) return;
      try {
        proc.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
          () => {},
        );
      } catch (err) {
        finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || settled) return;
      if (trimmed.startsWith(AUTH_STDOUT_PREFIX)) {
        // Already logged out
        finish({ ok: true });
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!('id' in msg) || 'method' in msg) return;

      if ('error' in msg && msg.error && typeof msg.error === 'object') {
        const err = msg.error as { code?: number; message?: string };
        if (err.code === -32601) {
          finish({
            ok: false,
            unsupported: true,
            error:
              'Installed agy CLI does not support native ACP logout (requires agy 1.5.16+).',
          });
          return;
        }
        finish({
          ok: false,
          error: typeof err.message === 'string' ? err.message : `ACP error (${err.code})`,
        });
        return;
      }

      if (msg.id === 1) {
        send(2, 'logout', {});
      } else if (msg.id === 2) {
        finish({ ok: true });
      }
    });

    proc.on('error', (err) => finish({ ok: false, error: err.message }));
    proc.on('exit', (code) => {
      if (!settled) {
        finish({
          ok: false,
          error: `agy acp exited before completing logout (code=${code ?? 'null'}).`,
        });
      }
    });

    send(1, 'initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'graviton', title: 'Graviton', version: SERVER_VERSION },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
  });
}

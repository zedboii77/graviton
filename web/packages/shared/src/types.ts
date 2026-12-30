export type AntigravityAuthMethod =
  | 'oauth-personal'
  | 'oauth-business'
  | 'gemini-api-key'
  | 'agent-platform'
  | 'openai-compatible';

export interface OpenAiModelCapabilities {
  reasoning?: boolean;
  vision?: boolean;
  tools?: boolean;
}

export interface OpenAiModelConfig {
  /** Upstream model ID sent to the OpenAI-compatible provider. */
  id: string;
  /** Optional friendly display name shown in the model picker (defaults to `id`). */
  label?: string;
  /** Whether this model is visible in the Composer / Command Palette model picker. */
  visible: boolean;
  /** Context window size in tokens (discovered from provider, inferred, or customized). */
  contextWindow?: number;
  /** How `contextWindow` was determined. */
  contextWindowSource?: 'provider' | 'custom' | 'estimated' | 'observed';
  /** Optional per-model max output tokens cap (overrides provider-level `maxTokens`). */
  maxOutputTokens?: number;
  /** Supported reasoning efforts for this model (empty hides the effort selector). */
  efforts?: ReasoningEffort[];
  /** Default reasoning effort when selecting this model. */
  defaultEffort?: ReasoningEffort;
  /** Optional model capability flags. */
  capabilities?: OpenAiModelCapabilities;
  /** Provider owner/org reported by `/models` (e.g. `openai`, `anthropic`, `deepseek`). */
  ownedBy?: string;
  /** Short description shown in the picker / command palette. */
  description?: string;
  /** Whether discovered from `/models` or added manually. */
  source?: 'fetched' | 'manual';
}

export type OpenAiWebSearchProvider =
  | 'auto'
  | 'tavily'
  | 'brave'
  | 'serper'
  | 'exa'
  | 'searxng'
  | 'passthrough';

/** How custom text modifies Antigravity's incoming system prompt on the OpenAI bridge. */
export type OpenAiSystemPromptMode = 'off' | 'append' | 'prepend' | 'replace';

/** Find-and-replace rule applied to Antigravity's incoming system prompt on the OpenAI bridge. */
export interface OpenAiSystemPromptReplaceRule {
  /** Text or regular expression pattern to match inside the incoming system prompt. */
  find: string;
  /** Replacement string (empty string removes matches). */
  replace: string;
  /** Interpret `find` as a JavaScript regular expression (`gm` flags). */
  regex?: boolean;
  /** Whether this rule is active (defaults to true). */
  enabled?: boolean;
}

/** System prompt modification configuration for Graviton's localhost Gemini→OpenAI bridge. */
export interface OpenAiSystemPromptConfig {
  /** How custom `text` modifies Antigravity's incoming system prompt (`'off'` keeps original text before rules). */
  mode: OpenAiSystemPromptMode;
  /** Custom system prompt text appended, prepended, or replacing Antigravity's system prompt. */
  text?: string;
  /** Optional ordered find-and-replace rules applied to Antigravity's incoming system prompt. */
  replacements?: OpenAiSystemPromptReplaceRule[];
}

/** Non-secret web search configuration powering `agy`'s `search_web` tool on OpenAI-compatible models. */
export interface OpenAiWebSearchPublicConfig {
  /** Search backend (`'auto'` uses built-in zero-config Exa + Bing RSS fallback). */
  provider: OpenAiWebSearchProvider;
  /** Optional base URL for self-hosted providers like SearXNG. */
  baseUrl?: string;
  /** True when a search API key is stored privately on the server (`0600`, never returned to clients). */
  hasApiKey: boolean;
}

/** Non-secret configuration for Graviton's localhost Gemini→OpenAI bridge (`openai-compatible`). */
export interface OpenAiProviderPublicConfig {
  /** Whether the OpenAI-compatible provider is active alongside the primary sign-in method. */
  enabled?: boolean;
  /** Optional friendly provider label shown in the model picker (e.g. "OpenRouter", "Ollama"). */
  name?: string;
  /** Base URL of the OpenAI-compatible API (e.g. https://openrouter.ai/api/v1). */
  baseUrl: string;
  /** Default model ID used when OpenAI-compatible is active. */
  model: string;
  /** Visible model IDs offered in the Composer model picker (kept in sync with `modelCatalog`). */
  models: string[];
  /** Full managed catalog of OpenAI-compatible models (fetched + manual, with visibility and metadata). */
  modelCatalog?: OpenAiModelConfig[];
  /** Automatically fetch `/models` from the provider on startup and runtime refresh. */
  autoFetchModels?: boolean;
  /** Unix timestamp (ms) of the last successful `/models` fetch. */
  lastFetchedAt?: number;
  /** Optional lightweight model used for auxiliary non-tool calls (such as title generation). */
  fastModel?: string;
  /** True when an upstream API key is configured on the server (stored privately with 0600 permissions, never returned to clients). */
  hasApiKey: boolean;
  /** Optional non-secret custom headers forwarded to the upstream provider. */
  extraHeaders?: Record<string, string>;
  /** Optional max_tokens limit; omitted by default so the upstream model uses its default. */
  maxTokens?: number;
  /** Forward reasoning effort as OpenAI `reasoning_effort` (auto-retries without if unsupported). */
  sendReasoningEffort?: boolean;
  /** Optional system prompt modification rules applied by the Gemini→OpenAI bridge. */
  systemPrompt?: OpenAiSystemPromptConfig;
  /** Web search backend configuration powering `search_web` for custom provider models. */
  webSearch?: OpenAiWebSearchPublicConfig;
}

export type ExecutionMode = 'default' | 'accept-edits' | 'auto' | 'plan' | 'turbo';
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ToolPermissionPreset =
  | 'request-review'
  | 'proceed-in-sandbox'
  | 'always-proceed'
  | 'strict';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

export type ContextUsageSource = 'acp' | 'bridge' | 'turn_usage' | 'estimate';

export interface ContextUsage {
  /** Tokens currently occupying the active model context window (from ACP `usage_update` or bridge). */
  used: number;
  /** Active model context window capacity in tokens. */
  size: number;
  /** True when `used` was derived from streamed characters instead of an agent-reported count. */
  estimated?: boolean;
  /** Authoritative source that produced this occupancy reading. */
  source?: ContextUsageSource;
  /** Timestamp (ms) when this occupancy reading was recorded. */
  updatedAt?: number;
}

export interface ModelDescriptor {
  id: string;
  label: string;
  family: 'Gemini 4' | 'Orchestrator' | 'Gemini 3' | 'Claude' | 'OpenAI' | 'Custom';
  /** Which backend serves this model (primary account, OpenAI-compatible bridge, or the local Claude CLI). */
  provider?: 'antigravity' | 'openai-compatible' | 'claude';
  /** Human-readable provider label (e.g. "OpenRouter", "cpa.zcoding.my.id"). */
  providerName?: string;
  /** Raw upstream model ID sent to an OpenAI-compatible provider when `id` is namespaced (`openai:<id>`). */
  upstreamModelId?: string;
  contextWindow: number;
  /** Source of `contextWindow`: live ACP observation, provider metadata, user override, or estimate. */
  contextWindowSource?: 'observed' | 'estimated' | 'provider' | 'custom';
  /** Optional per-model max output tokens cap. */
  maxOutputTokens?: number;
  /** Optional capability flags (primarily for custom OpenAI-compatible models). */
  capabilities?: OpenAiModelCapabilities;
  efforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
  description: string;
  badge?: string;
}

export interface SlashCommandDescriptor {
  command: string;
  category: 'Planning' | 'Reasoning' | 'Conversations' | 'Tools & Tasks' | 'Utilities' | 'Configurations';
  description: string;
  standaloneOnly?: boolean;
  argsHint?: string;
}

export interface WorkspaceProject {
  id: string;
  name: string;
  path: string;
  addedAt: number;
}

export interface DirectoryBrowseEntry {
  name: string;
  path: string;
  hidden: boolean;
  isWorkspace: boolean;
}

export interface DirectoryBrowseResult {
  path: string;
  parent: string | null;
  roots: Array<{ label: string; path: string }>;
  entries: DirectoryBrowseEntry[];
  alreadyAdded: boolean;
}

export type ToolCallStatus = 'running' | 'waiting_permission' | 'done' | 'error' | 'denied';

/** Metadata reported by agy 1.5.25+ `_meta.antigravity.autoReview` on tool calls and permissions. */
export interface ToolAutoReview {
  decision?: 'auto_approved' | 'escalated' | 'denied' | 'unknown';
  trigger?: string;
  reason?: string;
  mode?: string;
  model?: string;
}

export interface ToolCallItem {
  id: string;
  name: string;
  kind: 'read' | 'edit' | 'command' | 'search' | 'subagent' | 'mcp' | 'other';
  status: ToolCallStatus;
  title: string;
  parameters?: Record<string, unknown>;
  output?: string;
  diff?: string;
  diffStats?: { add: number; del: number };
  hasOutput?: boolean;
  hasDiff?: boolean;
  hasParameters?: boolean;
  filePath?: string;
  autoReview?: ToolAutoReview;
  error?: { type: string; message: string };
  startedAt: number;
  finishedAt?: number;
  durationSeconds?: number;
}

export interface ToolCallDetails {
  id: string;
  output?: string;
  diff?: string;
  parameters?: Record<string, unknown>;
  error?: { type: string; message: string };
}

export type SubagentWorkspaceMode = 'inherit' | 'worktree';

export type SubagentModelProvider = 'google' | 'openai-compatible';

export interface SubagentPreset {
  /** Short slug used by coordinator in tool calls, e.g. "coder", "researcher", "reviewer". */
  id: string;
  /** Human-readable label shown in Settings & UI badges. */
  label: string;
  /** Model ID (primary Google model ID or Custom Provider model ID without "openai:" prefix). */
  model: string;
  /** Explicit model backend ('google' for primary Google account/Gemini, 'openai-compatible' for custom provider). */
  provider?: SubagentModelProvider;
  /** Optional reasoning effort forwarded to the model backend. */
  effort?: ReasoningEffort;
  /** Optional workspace override for this preset; omit to inherit `defaultWorkspace`. */
  workspace?: SubagentWorkspaceMode;
  /** Optional standing instructions appended to this worker's system prompt. */
  systemPrompt?: string;
}

export interface SubagentBridgeConfig {
  /** Master toggle to attach graviton-subagents MCP + coordinator guidance. */
  enabled: boolean;
  /** Default worker model used when coordinator omits `preset`. */
  defaultModel: string;
  /** Explicit provider for `defaultModel` ('google' or 'openai-compatible'). */
  defaultProvider?: SubagentModelProvider;
  /** Default reasoning effort for `defaultModel`. */
  defaultEffort?: ReasoningEffort;
  /** Default workspace isolation when coordinator omits `workspace`. */
  defaultWorkspace: SubagentWorkspaceMode;
  /** Named specialist role presets (strictly enforced: Presets + Default only). */
  presets: SubagentPreset[];
  /** Max concurrently running workers per parent session (default: 4, range: 1–8). */
  maxConcurrent: number;
  /** Default timeout for `subagent_wait` in ms (default: 300_000 = 5 min, max: 1_800_000). */
  defaultTimeoutMs: number;
  /** Automatically close idle workers & remove worktrees when parent session closes. */
  autoCleanup: boolean;
}

export interface SubagentBridgeStatus {
  config: SubagentBridgeConfig;
  providerReady: boolean;
  providerName?: string;
  providerIssue?: string;
  /** True when the primary Google/Gemini account models are available for subagent presets. */
  googleReady?: boolean;
  googleProviderLabel?: string;
  /** True when the custom OpenAI-compatible provider is configured and ready. */
  customProviderReady?: boolean;
  availableModels: Array<{
    id: string;
    label: string;
    provider?: SubagentModelProvider;
    providerLabel?: string;
    efforts: ReasoningEffort[];
    defaultEffort: ReasoningEffort;
  }>;
}

export interface SubagentBoardEntry {
  id: string;
  author: string;
  message: string;
  createdAt: number;
  seq?: number;
  kind?: 'brief' | 'post' | 'system';
}

export interface SubagentActivity {
  id: string;
  typeName: string;
  role: string;
  model?: string;
  conversationId?: string;
  status: 'running' | 'waiting' | 'done' | 'error' | 'canceled';
  summary?: string;
  logUri?: string;
  startedAt: number;
  finishedAt?: number;

  // --- Custom-provider bridge metadata (optional) ---
  /** True when managed by Graviton's SubagentBridgeService. */
  managed?: boolean;
  /** Roster name, e.g. "coder-1". */
  workerName?: string;
  /** Model backend provider ('google' | 'openai-compatible'). */
  modelProvider?: SubagentModelProvider;
  /** Provider display name, e.g. "Google" or "ZCoding". */
  providerName?: string;
  /** Matched preset ID, e.g. "coder", or "default". */
  presetId?: string;
  /** Reasoning effort applied to this worker. */
  effort?: ReasoningEffort;
  workspaceMode?: SubagentWorkspaceMode;
  worktreePath?: string;
  worktreeBranch?: string;
  /** Live human-readable current action, e.g. "Running npm test". */
  currentStep?: string;
  toolCallCount?: number;
  usage?: TokenUsage;
  error?: string;
  hasTranscript?: boolean;
}

export type SteeredMessageStatus = 'delivered' | 'pending_permission';

export interface SteeredMessage {
  id: string;
  content: string;
  attachments?: string[];
  images?: ImageAttachment[];
  quotes?: QuoteContext[];
  /** Timestamp (ms) when the user sent this mid-turn steering directive. */
  createdAt: number;
  /**
   * 'delivered' once injected into the active ACP session via concurrent `session/prompt`;
   * 'pending_permission' while waiting for a permission or elicitation prompt to resolve.
   */
  status: SteeredMessageStatus;
  /** Timestamp (ms) when this steering directive was delivered into the active ACP session. */
  deliveredAt?: number;
}

export interface SubagentWorkerTurn {
  prompt: string;
  response: string;
  thinking?: string;
  toolCalls: ToolCallItem[];
  /** Mid-turn steering messages injected without canceling this worker turn. */
  steeredMessages?: SteeredMessage[];
  startedAt: number;
  finishedAt?: number;
  status: 'running' | 'done' | 'error' | 'canceled';
  error?: string;
  usage?: TokenUsage;
}

export interface SubagentWorkerDetail {
  worker: SubagentActivity;
  turns: SubagentWorkerTurn[];
  gitSummary?: {
    branch?: string;
    changedFiles: string[];
    diffStat?: string;
    diff?: string;
  };
}

// ---------------------------------------------------------------------------
// Unified Interactive Swarm Board (/swarm native + /cswarm custom-provider)
// ---------------------------------------------------------------------------

export type SwarmSource = 'cswarm' | 'swarm';

export type SwarmWorkerStatus =
  | 'running'
  | 'waiting'
  | 'done'
  | 'error'
  | 'canceled'
  | 'stopped'
  | 'killed';

export interface SwarmBoardMessage {
  id: string;
  source: SwarmSource;
  seq?: number;
  author: string;
  text: string;
  createdAt: number;
  kind?: 'brief' | 'post' | 'system' | 'control';
  channel?: string;
  mentions?: string[];
  control?: {
    op: string;
    channel?: string;
    topic?: string;
    members?: string[];
  };
}

export interface SwarmPlanThread {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface SwarmPlan {
  goal?: {
    title?: string;
    line?: string;
  };
  tasks?: Record<string, string>;
  threads?: SwarmPlanThread[];
}

export interface SwarmWorker {
  id: string;
  source: SwarmSource;
  name: string;
  role: string;
  status: SwarmWorkerStatus;
  model?: string;
  modelProvider?: SubagentModelProvider;
  providerName?: string;
  presetId?: string;
  effort?: ReasoningEffort;
  workspaceMode?: 'inherit' | 'worktree' | 'share' | 'branch';
  worktreePath?: string;
  worktreeBranch?: string;
  conversationId?: string;
  currentStep?: string;
  summary?: string;
  error?: string;
  task?: string;
  brief?: string;
  startedAt?: number;
  finishedAt?: number;
  toolCallCount?: number;
  turnCount?: number;
  postCount?: number;
  usage?: TokenUsage;
  /** Live context-window occupancy for this worker, when available. */
  contextUsage?: ContextUsage;
  /** Number of auto-compactions completed for this worker. */
  compactionCount?: number;
  /** Native swarm telemetry */
  phase?: string;
  wakeMode?: string;
  lastReadSeq?: number;
  channels?: string[];
  /** Interactive capabilities */
  canMessage: boolean;
  canKill: boolean;
  canRespawn: boolean;
  canInspectTranscript: boolean;
  canInspectDiff: boolean;
  hasWorktree: boolean;
}

export interface SwarmChannelSummary {
  name: string;
  topic?: string;
  messageCount: number;
  archived?: boolean;
}

export interface SwarmPresetOption {
  id: string;
  label: string;
  model: string;
  provider?: SubagentModelProvider;
  providerName?: string;
  effort?: ReasoningEffort;
  workspace?: SubagentWorkspaceMode;
}

export interface SwarmSnapshot {
  sessionId: string;
  sources: SwarmSource[];
  title?: string;
  titles?: Partial<Record<SwarmSource, string>>;
  runningCount: number;
  waitingCount: number;
  totalWorkers: number;
  cswarmAvailable: boolean;
  cswarmProviderName?: string;
  cswarmPresets?: SwarmPresetOption[];
  cswarmDefaultModel?: string;
  cswarmDefaultProvider?: SubagentModelProvider;
  cswarmDefaultProviderName?: string;
  cswarmDefaultWorkspace?: SubagentWorkspaceMode;
  workers: SwarmWorker[];
  messages: SwarmBoardMessage[];
  channels: SwarmChannelSummary[];
  plan?: SwarmPlan;
  totalTokens: number;
  updatedAt: number;
}

export interface SwarmTranscriptStep {
  index: number;
  type: string;
  source?: string;
  status?: string;
  createdAt?: string;
  model?: string;
  thinking?: string;
  content?: string;
  toolCalls?: Array<{
    name: string;
    title?: string;
    args?: string;
    status?: string;
  }>;
  usage?: TokenUsage;
}

export interface SwarmWorkerDetail {
  worker: SwarmWorker;
  turns: SubagentWorkerTurn[];
  gitSummary?: {
    branch?: string;
    changedFiles: string[];
    diffStat?: string;
    diff?: string;
  };
  recentSteps?: SwarmTranscriptStep[];
}

export interface SwarmActionResult {
  ok: boolean;
  routedVia?: 'bridge' | 'coordinator';
  mode?: 'direct' | 'steered' | 'prompted';
  worker?: SwarmWorker;
  snapshot?: SwarmSnapshot;
  note?: string;
}

export interface SubagentUsageRecord {
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  toolCalls: number;
  timestamp: number;
}

export interface PermissionOption {
  optionId: string;
  label: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
  warning?: string;
}

export interface PermissionRequest {
  id: string;
  sessionId: string;
  toolCallId?: string;
  toolName: string;
  title: string;
  description: string;
  command?: string;
  filePath?: string;
  diffPreview?: string;
  isUserInput?: boolean;
  autoReview?: ToolAutoReview;
  options: PermissionOption[];
  createdAt: number;
  resolved?: {
    optionId: string;
    kind: PermissionOption['kind'];
    resolvedAt: number;
  };
}

export interface ElicitationFieldOption {
  value: string;
  label?: string;
}

export interface ElicitationFieldSchema {
  name: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  title?: string;
  description?: string;
  required?: boolean;
  defaultValue?: unknown;
  options?: ElicitationFieldOption[];
  multiSelect?: boolean;
  format?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

export interface ElicitationRequest {
  id: string;
  sessionId: string;
  elicitationId?: string;
  mode: 'form' | 'url';
  message: string;
  url?: string;
  fields: ElicitationFieldSchema[];
  createdAt: number;
  resolved?: {
    action: ElicitationAnswerPayload['action'];
    content?: Record<string, unknown>;
    resolvedAt: number;
  };
}

export interface ElicitationAnswerPayload {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export type SecretRequestKind = 'run' | 'request' | 'forget';

export interface SecretInputField {
  env: string;
  label: string;
  placeholder?: string;
}

export interface PendingSecretRequest {
  id: string;
  sessionId: string;
  kind: SecretRequestKind;
  title: string;
  reason: string;
  program?: string;
  commandPreview?: string;
  inputs?: SecretInputField[];
  missingEnvs?: string[];
  reusedEnvs?: string[];
  savedEnvs?: string[];
  savedGlobalEnvs?: string[];
  placeholder?: string;
  canSaveProject?: boolean;
  canSaveGlobal?: boolean;
  createdAt: number;
}

export interface SecretAnswerPayload {
  declined?: boolean;
  value?: string;
  values?: Record<string, string>;
  /** Env names to remember in this chat for 10 minutes. */
  remember?: string[];
  /** Env names to remember in server memory for the whole session (until forgotten, deleted, or restart). */
  rememberSession?: string[];
  save?: string[];
  saveGlobally?: string[];
  saved?: string[];
}

export interface PlanStep {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface ThinkingBlock {
  id: string;
  content: string;
  startedAt: number;
  finishedAt?: number;
}

export type AutoCompactionTiming = 'both' | 'post_turn' | 'pre_turn';
export type SessionAutoCompactionOverride = 'inherit' | 'on' | 'off';

export interface AutoCompactionSettings {
  /** Master toggle for proactive auto-compaction (default: true). */
  enabled: boolean;
  /** Trigger when context usage reaches this percentage of the model window (50..95, default: 80). */
  thresholdPercent: number;
  /** Reserve headroom tokens for compaction + next reply (4_000..128_000, default: 24_000). */
  reserveTokens: number;
  /** Optional absolute soft token ceiling (e.g. 250_000 on 1M models). */
  maxContextTokens?: number;
  /** When proactive compaction runs (default: 'both' — post-turn + pre-turn guard). */
  timing: AutoCompactionTiming;
  /** Automatically attempt compaction & recovery when a turn fails with context overflow (default: true). */
  recoverOnOverflow: boolean;
  /** Auto-retry the failed user prompt after overflow recovery when 0 mutating tools ran (default: true). */
  autoRetryOnOverflow: boolean;
  /** Include structured preservation hints (plan, edited files, active subagents) in /compact prompt (default: true). */
  preserveWorkContext: boolean;
  /** Optional user-defined instructions appended to auto-compaction prompts (max 1000 chars). */
  customInstructions?: string;
  /** Also apply auto-compaction to custom-provider subagent workers (/cswarm) (default: true). */
  applyToSubagents: boolean;
  /** Optional separate threshold percentage for OpenAI-compatible bridge models (50..95). */
  openaiThresholdPercent?: number;
}

export type CompactionTrigger =
  | 'manual'
  | 'auto_post_turn'
  | 'auto_pre_turn'
  | 'auto_overflow'
  | 'subagent_auto';

export type CompactionStrategy =
  | 'native_acp'
  | 'bridge_trimmed_compact'
  | 'session_handoff';

export interface CompactionSummary {
  trigger?: CompactionTrigger;
  strategy?: CompactionStrategy;
  reason?: string;
  beforeTokens?: number;
  afterTokens?: number;
  contextSize?: number;
  summaryTokens?: number;
  thresholdPercent?: number;
  /** True when overflow recovery also auto-retried the failed user prompt. */
  retriedPrompt?: boolean;
  /** True when overflow occurred after mutating tools ran and user confirmation is required before retrying. */
  needsManualContinue?: boolean;
  /** Original prompt text that hit overflow (enables one-click retry/continue in the UI). */
  failedPrompt?: string;
}

export interface MessageTurn {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  thinking?: string;
  /** Individual reasoning blocks emitted between tool/subagent steps, ordered by `startedAt`. */
  thinkingBlocks?: ThinkingBlock[];
  /** Present when a `/compact` turn completed silently as a context checkpoint. */
  compaction?: CompactionSummary;
  toolCalls: ToolCallItem[];
  subagents: SubagentActivity[];
  /** Mid-turn user steering directives injected into this running assistant turn without canceling it. */
  steeredMessages?: SteeredMessage[];
  plan?: PlanStep[];
  attachments?: string[];
  images?: ImageAttachment[];
  quotes?: QuoteContext[];
  model?: string;
  effort?: ReasoningEffort;
  mode?: ExecutionMode;
  status: 'streaming' | 'done' | 'error' | 'canceled';
  error?: string;
  usage?: TokenUsage;
  durationSeconds?: number;
  createdAt: number;
  finishedAt?: number;
}

export type SessionStatus = 'idle' | 'running' | 'compacting' | 'waiting_permission' | 'error';

export type SessionBackend = 'primary' | 'openai-compatible' | 'claude';

export interface Session {
  id: string;
  cliConversationId?: string;
  /** Backend owning `cliConversationId` so switching providers triggers a safe full-context handoff. */
  cliConversationBackend?: SessionBackend;
  workspaceId: string;
  cwd: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  model: string;
  effort: ReasoningEffort;
  mode: ExecutionMode;
  /** Ask agy to render visual reports (sent as a system-prompt extension, never in the prompt). */
  injectUiGuidance?: boolean;
  /** Per-session auto-compaction override (`inherit` follows global settings). */
  autoCompaction?: SessionAutoCompactionOverride;
  /** Optional per-session compaction threshold percentage override (50..95). */
  autoCompactionThresholdPercent?: number;
  /** Non-empty when the anti-loop circuit breaker paused auto-compaction for this session. */
  compactionPausedReason?: string;
  status: SessionStatus;
  turns: MessageTurn[];
  pendingPermissions: PermissionRequest[];
  pendingElicitations?: ElicitationRequest[];
  /** Live slash commands advertised by ACP `available_commands_update` for this session. */
  availableCommands?: SlashCommandDescriptor[];
  /** Optional extra workspace directories forwarded via ACP `additionalDirectories`. */
  additionalDirectories?: string[];
  queuedPrompts?: QueuedPrompt[];
  /** Live context-window occupancy reported by ACP `usage_update`. */
  contextUsage?: ContextUsage;
  /**
   * Live token usage accumulated for the in-flight turn. Folded into `cumulativeUsage` when the
   * turn finishes, so consumers must add it (see `effectiveSessionUsage`) rather than replace.
   */
  liveUsage?: TokenUsage;
  /** True when `liveUsage` is a streamed-character estimate rather than agent-reported usage. */
  liveUsageEstimated?: boolean;
  /** Live mid-turn context occupancy estimate used when the agent has not reported `contextUsage`. */
  liveContextUsage?: ContextUsage;
  cumulativeUsage: TokenUsage;
  /** Per-turn usage records attributed to managed custom-provider subagent workers. */
  subagentUsage?: SubagentUsageRecord[];
  numTurns: number;
  parentSessionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SessionSummary {
  id: string;
  workspaceId: string;
  cwd: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  model: string;
  effort: ReasoningEffort;
  mode: ExecutionMode;
  status: SessionStatus;
  numTurns: number;
  pendingPermissionCount: number;
  totalTokens: number;
  createdAt: number;
  updatedAt: number;
}

export interface FileTreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  children?: FileTreeNode[];
}

export interface AntigravityCliSettings {
  toolPermission?: ToolPermissionPreset;
  /** Default execution mode used by agy CLI/ACP (`default`, `accept-edits`, `auto`, `plan`). */
  agentMode?: '' | 'default' | 'accept-edits' | 'auto' | 'plan';
  allowNonWorkspaceAccess?: boolean;
  enableTerminalSandbox?: boolean;
  /** Official Antigravity setting: draw from purchased AI credits after plan quota runs out. */
  useG1Credits?: boolean;
  model?: string;
  modelProvider?: string;
  verbosity?: 'low' | 'medium' | 'high';
  notifications?: boolean;
  permissions?: {
    allow?: string[];
    ask?: string[];
    deny?: string[];
  };
  [key: string]: unknown;
}

export interface AccountProfileSummary {
  id: string;
  name: string;
  /** True for the built-in primary profile (`<dataDir>/agy-profile`). */
  isPrimary: boolean;
  /** True when this profile is currently active for `agy acp`. */
  active: boolean;
  /** Isolated `--gemini-dir` path owned by this profile. */
  profilePath: string;
  /** Plan tier last observed while this profile was active, if known. */
  accountTier?: string;
  /** Timestamp of the last completed remote Google sign-in for this profile, if any. */
  lastSignedInAt?: number;
  createdAt: number;
}

export interface AcpCapabilitiesSummary {
  load?: boolean;
  resume?: boolean;
  fork?: boolean;
  autoReview?: boolean;
  logout?: boolean;
  embeddedContext?: boolean;
  additionalDirectories?: boolean;
  systemPromptAppend?: boolean;
  close?: boolean;
  list?: boolean;
}

export interface RuntimeStatus {
  agyInstalled: boolean;
  agyPath?: string;
  agyVersion?: string;
  agyVersionCompatible?: boolean;
  agyVersionWarning?: string;
  acpSupported: boolean;
  authMethod?: AntigravityAuthMethod;
  /** Non-secret GCP settings used by Gemini Enterprise and Agent Platform. */
  gcpProject?: string;
  gcpLocation?: string;
  /** Non-secret OpenAI-compatible provider settings when using the localhost Gemini→OpenAI bridge. */
  openaiProvider?: OpenAiProviderPublicConfig;
  /** Claude provider, driven through the Claude CLI installed on the server. */
  claudeProvider?: ClaudeProviderStatus;
  /** Custom-provider subagent bridge (/cswarm) settings. */
  subagentBridge?: SubagentBridgeConfig;
  /** Global Graviton auto-compaction settings. */
  autoCompaction?: AutoCompactionSettings;
  /** Why the configured sign-in method cannot start yet (missing key, project, ...). */
  authConfigIssue?: string;
  /** Isolated agy profile directory owned by Graviton for the active profile. */
  profilePath: string;
  /** The settings.json agy reads from the active profile. */
  settingsPath: string;
  /** The config/mcp_config.json agy reads from the active profile for MCP servers. */
  mcpConfigPath?: string;
  /** Active account profile ID (defaults to `default`). */
  activeProfileId?: string;
  /** Display name of the active account profile. */
  activeProfileName?: string;
  /** Configured isolated account profiles (manual switching only; inactive profiles are never polled). */
  profiles?: AccountProfileSummary[];
  minAgyVersion: string;
  recommendedAgyVersion: string;
  authRequired: boolean;
  authHint?: string;
  availableModels: ModelDescriptor[];
  /** Whether `availableModels` was discovered live from the active account or fell back to defaults. */
  modelsSource?: 'account' | 'fallback';
  /** Account default model ID reported by ACP, when available. */
  defaultModelId?: string;
  /** Account default reasoning effort reported by ACP, when available. */
  defaultEffort?: ReasoningEffort;
  /** Execution modes advertised by the current agy runtime (e.g. default, accept-edits, auto, plan). */
  availableModes?: string[];
  /** Optional ACP capabilities discovered from `initialize` on the active agy runtime. */
  acpCapabilities?: AcpCapabilitiesSummary;
  /** Plan / subscription tier name reported by agy (e.g. "Google AI Pro"), when available. */
  accountTier?: string;
  serverPort: number;
  hostname: string;
  platform: string;
}

export interface UpdateSettings {
  autoUpdateAgy: boolean;
  autoUpdateGraviton: boolean;
}

export interface AgyUpdateInfo {
  installed: boolean;
  currentVersion?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  updating: boolean;
  lastCheckedAt?: number;
  lastUpdatedAt?: number;
  error?: string;
}

export interface GravitonUpdateInfo {
  currentVersion: string;
  latestVersion?: string;
  source: 'git' | 'package';
  branch?: string;
  currentCommit?: string;
  latestCommit?: string;
  latestSummary?: string;
  behindCount?: number;
  aheadCount?: number;
  dirty?: boolean;
  updateAvailable: boolean;
  canUpdate: boolean;
  cannotUpdateReason?: string;
  updating: boolean;
  restarting?: boolean;
  lastCheckedAt?: number;
  lastUpdatedAt?: number;
  error?: string;
}

export interface UpdatesStatus {
  settings: UpdateSettings;
  checking: boolean;
  lastCheckedAt?: number;
  agy: AgyUpdateInfo;
  graviton: GravitonUpdateInfo;
}

export interface TelemetryPayload {
  /** Anonymous per-install UUID generated once and stored in runtime.json. */
  installId: string;
  /** Running Graviton version (e.g. "0.3.2"). */
  version: string;
  /** Operating system platform (e.g. "linux", "darwin", "win32"). */
  os: string;
  /** CPU architecture (e.g. "x64", "arm64"). */
  arch: string;
  /** Major Node.js version (e.g. "22", "24"). */
  node: string;
}

export interface TelemetrySettings {
  enabled: boolean;
}

export interface TelemetryStatus {
  /** Persisted opt-out preference (defaults to true). */
  enabled: boolean;
  /** True only when enabled, not disabled by env/CI, and an endpoint URL is configured. */
  active: boolean;
  /** Environment variable or mode overriding telemetry off (e.g. "DO_NOT_TRACK", "GRAVITON_TELEMETRY=0", "CI"). */
  disabledByEnv?: string;
  /** True when a collector endpoint URL is configured. */
  endpointConfigured: boolean;
  /** Exact anonymous payload this server sends on heartbeat. */
  previewPayload: TelemetryPayload;
  /** Timestamp (ms) of the last successful heartbeat in this process, if any. */
  lastSentAt?: number;
}

export type QuotaWindow = '5h' | 'weekly' | 'other';

export interface QuotaBucket {
  id: string;
  name: string;
  window: QuotaWindow;
  /** Fraction remaining in [0, 1] (e.g. 0.85 means 85% remaining). */
  remainingFraction: number;
  /** ISO-8601 UTC timestamp when this window resets; omitted if untouched/full. */
  resetTime?: string;
  description?: string;
}

export interface QuotaGroup {
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface AccountQuotaSnapshot {
  available: boolean;
  accountTier?: string;
  description?: string;
  groups: QuotaGroup[];
  fetchedAt: number;
  error?: string;
}

export interface CpuUsageMetrics {
  /** Overall CPU utilization percentage in [0, 100]. */
  usagePercent: number;
  /** Number of logical CPU cores. */
  cores: number;
  /** 1-minute load average on POSIX systems (omitted on Windows). */
  loadAvg1m?: number;
}

export interface MemoryUsageMetrics {
  /** Bytes currently in use (excluding reclaimable buffers/cache on Linux). */
  usedBytes: number;
  /** Total physical memory in bytes. */
  totalBytes: number;
  /** Available memory in bytes. */
  availableBytes: number;
  /** Utilization percentage in [0, 100]. */
  usagePercent: number;
}

export interface StorageUsageMetrics {
  /** Mount point or root path measured (e.g. "/" or "C:\\"). */
  path: string;
  /** Bytes currently used on the filesystem. */
  usedBytes: number;
  /** Total filesystem capacity in bytes. */
  totalBytes: number;
  /** Available bytes for non-privileged users. */
  availableBytes: number;
  /** Utilization percentage in [0, 100]. */
  usagePercent: number;
}

export interface SystemResourcesSnapshot {
  cpu: CpuUsageMetrics;
  memory: MemoryUsageMetrics;
  storage?: StorageUsageMetrics;
  /** Timestamp (ms) when this snapshot was sampled. */
  sampledAt: number;
}

export type ServerEvent =
  | { type: 'connected'; runtime: RuntimeStatus }
  | { type: 'session:updated'; session: Session }
  | {
      type: 'session:patch';
      sessionId: string;
      patch: Partial<
        Pick<
          Session,
          | 'title'
          | 'pinned'
          | 'archived'
          | 'model'
          | 'effort'
          | 'mode'
          | 'injectUiGuidance'
          | 'autoCompaction'
          | 'autoCompactionThresholdPercent'
          | 'compactionPausedReason'
          | 'status'
          | 'cliConversationId'
          | 'contextUsage'
          | 'cumulativeUsage'
          | 'numTurns'
          | 'pendingPermissions'
          | 'pendingElicitations'
          | 'availableCommands'
          | 'additionalDirectories'
          | 'queuedPrompts'
          | 'updatedAt'
        >
      >;
    }
  | {
      type: 'turn:added';
      sessionId: string;
      turns: MessageTurn[];
      status: SessionStatus;
      numTurns: number;
      title?: string;
      updatedAt: number;
    }
  | {
      type: 'turn:finished';
      sessionId: string;
      turn: MessageTurn;
      status: SessionStatus;
      cumulativeUsage: TokenUsage;
      contextUsage?: ContextUsage;
      updatedAt: number;
    }
  | {
      /**
       * Throttled mid-turn usage tick (≤ 4/s). Carries the live turn usage and the latest context
       * occupancy so the context panel can update while the agent is still streaming.
       */
      type: 'session:usage';
      sessionId: string;
      turnId?: string;
      /** Token usage accumulated so far in the running turn (not yet in `cumulativeUsage`). */
      liveUsage?: TokenUsage;
      /** True when `liveUsage` is a streamed-character estimate. */
      liveUsageEstimated?: boolean;
      /** Latest agent-reported context occupancy. */
      contextUsage?: ContextUsage;
      /** Live context occupancy estimate while streaming. */
      liveContextUsage?: ContextUsage;
    }
  | {
      type: 'turn:plan';
      sessionId: string;
      turnId: string;
      plan: PlanStep[];
      updatedAt: number;
    }
  | {
      /** Upserts an inline mid-turn steering directive on the active assistant turn. */
      type: 'turn:steered';
      sessionId: string;
      turnId: string;
      steeredMessage: SteeredMessage;
      updatedAt: number;
    }
  | { type: 'session:deleted'; sessionId: string }
  | {
      type: 'turn:delta';
      sessionId: string;
      turnId: string;
      textDelta?: string;
      thinkingDelta?: string;
      thinkingBlockId?: string;
      thinkingBlockStartedAt?: number;
    }
  | { type: 'tool:update'; sessionId: string; turnId: string; toolCall: ToolCallItem }
  | { type: 'subagent:update'; sessionId: string; turnId: string; subagent: SubagentActivity }
  | { type: 'subagent:board'; sessionId: string; title?: string; entries: SubagentBoardEntry[] }
  | { type: 'swarm:updated'; sessionId: string; snapshot: SwarmSnapshot }
  | { type: 'permission:requested'; sessionId: string; permission: PermissionRequest }
  | { type: 'permission:resolved'; sessionId: string; permissionId: string; optionId: string }
  | { type: 'elicitation:requested'; sessionId: string; elicitation: ElicitationRequest }
  | {
      type: 'elicitation:resolved';
      sessionId: string;
      elicitationId: string;
      action: ElicitationAnswerPayload['action'];
    }
  | { type: 'secret:requested'; request: PendingSecretRequest }
  | { type: 'secret:updated'; request: PendingSecretRequest }
  | { type: 'secret:resolved'; sessionId: string; requestId: string }
  | { type: 'ssh:hosts'; hosts: SshHost[] }
  | { type: 'updates:status'; updates: UpdatesStatus }
  | { type: 'system:resources'; resources: SystemResourcesSnapshot }
  | { type: 'compaction:settings'; settings: AutoCompactionSettings }
  | {
      type: 'compaction:notice';
      sessionId: string;
      level: 'info' | 'warning' | 'error';
      message: string;
      action?: 'compact_now' | 'reset_breaker' | 'continue';
    }
  | { type: 'pong'; ts?: number }
  | { type: 'terminal:output'; terminalId: string; data: string; stream: 'stdout' | 'stderr' | 'system' }
  | { type: 'terminal:exit'; terminalId: string; code: number | null; cwd?: string };

export type ClientEvent =
  | { type: 'subscribe'; sessionId?: string }
  | { type: 'ping'; ts?: number }
  | { type: 'terminal:exec'; terminalId: string; cwd: string; command: string }
  | { type: 'terminal:kill'; terminalId: string; close?: boolean };

export type ChatWidth = 'standard' | 'wider' | 'full';

export interface SkillDescriptor {
  id: string;
  name: string;
  description: string;
  source: 'global' | 'workspace' | 'builtin';
  filePath?: string;
  /** True when frontmatter declares `disable-slash-command: true` (agent-invoked only). */
  disableSlashCommand?: boolean;
  /** Name of the plugin supplying this skill, when discovered inside an enabled plugin. */
  pluginName?: string;
}

export interface McpServerDescriptor {
  name: string;
  transport: 'stdio' | 'http';
  commandOrUrl: string;
  enabled: boolean;
  /** Where the server entry was loaded from. */
  source?: 'profile' | 'plugin' | 'legacy';
  /** Name of the plugin supplying this server when `source === 'plugin'`. */
  pluginName?: string;
  /** Source config file path where this server is defined. */
  filePath?: string;
}

export interface WorkspaceStats {
  totalSessions: number;
  activeSessions: number;
  archivedSessions: number;
  deletedSessions?: number;
  totalTurns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  totalToolCalls: number;
  byModel: Array<{ model: string; sessions: number; turns: number; tokens: number }>;
  byWorkspace?: Array<{ workspaceId: string; sessions: number; turns: number; tokens: number }>;
  byDay: Array<{ date: string; turns: number; tokens: number }>;
}

export interface QueuedPrompt {
  id: string;
  prompt: string;
  attachments?: string[];
  images?: ImageAttachment[];
  quotes?: QuoteContext[];
  createdAt: number;
}

export interface MessageSearchHit {
  sessionId: string;
  sessionTitle: string;
  workspaceId: string;
  turnId: string;
  role: 'user' | 'assistant';
  snippet: string;
  updatedAt: number;
}

export interface QuoteContext {
  id: string;
  source: string;
  filePath?: string;
  lineRange?: string;
  text: string;
  /** Visual attachment kind: workspace note, uploaded text/markdown file, or file selection quote. */
  kind?: 'note' | 'file' | 'quote';
  /** Optional MIME type for attached text/markdown files (e.g. text/markdown, text/plain). */
  mimeType?: string;
}

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  /** Authenticated binary URL for lazy loading when `dataBase64` is omitted in compact payloads. */
  url?: string;
}

export type GoogleSignInPhase =
  | 'idle'
  | 'starting'
  | 'awaiting-code'
  | 'verifying'
  | 'success'
  | 'error'
  | 'canceled';

/** State of the remote `agy acp --login` flow (Google account sign-in without a local browser). */
export interface GoogleSignInStatus {
  phase: GoogleSignInPhase;
  /** Account profile ID targeted by this sign-in flow (defaults to `default`). */
  profileId?: string;
  /** Google authorization link to open in a browser (awaiting-code and later). */
  authorizationUrl?: string;
  error?: string;
  startedAt?: number;
  /** Milliseconds until the flow times out, when active. */
  expiresInMs?: number;
}

export type ClaudeSignInMethod = 'claudeai' | 'console' | 'sso';

/** One Claude sign-in. Each has its own `CLAUDE_CONFIG_DIR`; Claude keeps the credentials there itself. */
export interface ClaudeAccountSummary {
  id: string;
  name: string;
  /** The server user's own Claude setup (`~/.claude`), shared with Claude in the terminal. */
  isDefault: boolean;
  active: boolean;
  configDir: string;
  /** Names of the environment variables set for this account. Values never leave the server. */
  envNames: string[];
  createdAt: number;
}

export interface ClaudeProviderStatus {
  enabled: boolean;
  /** True when Claude can take a prompt: enabled, installed, recent enough and signed in. */
  ready: boolean;
  installed: boolean;
  checking: boolean;
  /** Configured command or path; empty means `claude` from PATH. */
  binaryPath: string;
  resolvedPath?: string;
  version?: string;
  minVersion: string;
  versionOk: boolean;
  signedIn: boolean;
  /** What pays for the models, e.g. "Claude Team" or "API key". */
  authLabel?: string;
  /** Account email reported by the CLI, so the right account can be recognised. */
  email?: string;
  /** Why Claude cannot be used right now. */
  issue?: string;
  accounts: ClaudeAccountSummary[];
  activeAccountId: string;
  /** Extra model IDs offered besides the ones the CLI lists. */
  customModels: string[];
  /** Ask for fast mode on models that support it. Uses limits faster or costs more. */
  fastMode: boolean;
  modelCount: number;
  /** Command that installs the CLI on the server's platform. */
  installCommand: string;
  /** The installation Graviton runs itself when the CLI is missing or too old. */
  install: ClaudeInstallStatus;
  checkedAt?: number;
}

export interface ClaudeInstallStatus {
  phase: 'idle' | 'downloading' | 'installing' | 'success' | 'error' | 'canceled';
  version?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  error?: string;
}

/** State of `claude auth login` running on the server. */
export interface ClaudeSignInStatus {
  phase: GoogleSignInPhase;
  accountId?: string;
  method?: ClaudeSignInMethod;
  authorizationUrl?: string;
  error?: string;
  startedAt?: number;
  expiresInMs?: number;
}

export type SshAuthType = 'key' | 'key_path' | 'password' | 'agent';
export type SshStrictHostKeyChecking = 'accept-new' | 'yes' | 'no';

/**
 * Public (non-secret) descriptor for a saved VM SSH connection.
 * Raw private keys, passphrases, and passwords remain server-side in 0600 storage.
 */
export interface SshHost {
  id: string;
  /** Short unique alias used in `@vm:<name>` mentions and natural prompts (e.g. "connect to prod-api"). */
  name: string;
  host: string;
  port: number;
  username: string;
  authType: SshAuthType;
  /** Server-local path to a private key file when `authType === 'key_path'`. */
  keyPath?: string;
  hasPrivateKey: boolean;
  hasPassword: boolean;
  hasPassphrase: boolean;
  /** Optional ProxyJump target (another saved VM name or `user@host[:port]`). */
  jumpHost?: string;
  /** Optional default remote working directory when running commands. */
  defaultDir?: string;
  /** Optional short labels (e.g. `prod`, `gpu`, `docker`). */
  tags?: string[];
  /** Non-secret notes shared with agents (OS, services, sudo conventions, etc.). */
  notes?: string;
  strictHostKeyChecking: SshStrictHostKeyChecking;
  createdAt: number;
  updatedAt: number;
  lastTestedAt?: number;
  lastTestOk?: boolean;
  lastTestLatencyMs?: number;
  lastTestError?: string;
}

export interface SshHostInput {
  name: string;
  host: string;
  port?: number;
  username: string;
  authType: SshAuthType;
  /** Pasted/imported PEM or OpenSSH private key content (when `authType === 'key'`). Omit on update to keep existing. */
  privateKey?: string;
  /** Path to an existing key file on the Graviton host (when `authType === 'key_path'`). */
  keyPath?: string;
  /** SSH login password (when `authType === 'password'`). Omit on update to keep existing. */
  password?: string;
  /** Optional passphrase for an encrypted private key. Omit on update to keep existing. */
  passphrase?: string;
  /** Set true on update to remove a stored key passphrase. */
  clearPassphrase?: boolean;
  jumpHost?: string;
  defaultDir?: string;
  tags?: string[];
  notes?: string;
  strictHostKeyChecking?: SshStrictHostKeyChecking;
}

export interface SshHostTestResult {
  ok: boolean;
  latencyMs: number;
  output?: string;
  error?: string;
  testedAt: number;
  host: SshHost;
}

export interface SshConfigImportCandidate {
  name: string;
  host: string;
  port: number;
  username: string;
  authType: 'key_path' | 'agent';
  keyPath?: string;
  jumpHost?: string;
  alreadyExists: boolean;
}

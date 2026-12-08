import type {
  ContextUsage,
  ElicitationAnswerPayload,
  ElicitationRequest,
  ExecutionMode,
  ImageAttachment,
  PermissionRequest,
  PlanStep,
  QuoteContext,
  ReasoningEffort,
  SlashCommandDescriptor,
  SubagentActivity,
  TokenUsage,
  ToolCallItem,
} from '@graviton/shared';

export interface DriverSessionConfig {
  sessionId: string;
  cwd: string;
  model: string;
  effort: ReasoningEffort;
  mode: ExecutionMode;
  cliConversationId?: string;
  /**
   * Text for the Antigravity system-prompt extension (`_meta.antigravity.systemPrompt.append`).
   * The driver sends it only when the runtime advertises support; prompts are never modified.
   */
  systemPromptAppend?: string;
  /**
   * Context-budgeted prior conversation transcript injected once into the first `session/prompt`
   * when the driver opens a fresh ACP conversation (`session/new`) for an existing session
   * (e.g. cross-provider switch, partial fork, rewind, or `session/resume` fallback).
   * Kept in conversation history (not the immutable system prompt) so future `/compact` works normally.
   */
  conversationHandoff?: string;
  /**
   * Lazy counterpart to `conversationHandoff` when `cliConversationId` is set, invoked only if
   * `session/resume`/`session/load` falls back to `session/new` or on a `-32002` retry.
   */
  getConversationHandoff?: () => string | undefined;
  images?: ImageAttachment[];
  quotes?: QuoteContext[];
  /** Extra directories granted to the ACP session via `additionalDirectories` (1.5.16+). */
  additionalDirectories?: string[];
}

export interface DriverCallbacks {
  onInit?: (info: {
    cliConversationId?: string;
    tools?: string[];
    permissionMode?: string;
    model?: string;
  }) => void;
  onTextDelta: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  onToolUpdate: (tool: ToolCallItem) => void;
  onSubagentUpdate?: (subagent: SubagentActivity) => void;
  onPlanUpdate?: (plan: PlanStep[]) => void;
  onTitleUpdate?: (title: string) => void;
  /** Live execution-mode update pushed by the agent (`current_mode_update`). */
  onModeUpdate?: (mode: ExecutionMode) => void;
  /** Live session slash commands pushed by the agent (`available_commands_update`). */
  onAvailableCommands?: (commands: SlashCommandDescriptor[]) => void;
  /** Latest agent-reported context-window occupancy (ACP `usage_update`). */
  onContextUsage?: (usage: ContextUsage) => void;
  /**
   * Mid-turn token usage reported by the agent (e.g. per-message `usage` attached to a
   * `session/update`). Replaces any previously reported usage for the running turn.
   */
  onTurnUsage?: (usage: TokenUsage) => void;
  onPermissionRequest: (request: PermissionRequest) => Promise<{
    optionId: string;
    kind: PermissionRequest['options'][number]['kind'];
  }>;
  /** Interactive ACP elicitation form/URL request (`elicitation/create`). */
  onElicitationRequest?: (request: ElicitationRequest) => Promise<ElicitationAnswerPayload>;
  onTurnComplete: (result: {
    status: 'done' | 'error' | 'canceled';
    response?: string;
    error?: string;
    errorKind?: 'context_overflow';
    observedContextWindow?: number;
    usage?: TokenUsage;
    durationSeconds?: number;
    cliConversationId?: string;
  }) => void;
}

export type SteerPromptResult =
  | { outcome: 'delivered' }
  | { outcome: 'waiting_permission'; message: string }
  | { outcome: 'not_running' }
  | { outcome: 'unsupported'; message: string };

export interface CliDriver {
  sendPrompt(
    config: DriverSessionConfig,
    prompt: string,
    attachments: string[] | undefined,
    callbacks: DriverCallbacks,
  ): Promise<void>;
  /**
   * Injects a mid-turn steering prompt into an already-running session without canceling
   * in-flight tool calls or model streams (ACP concurrent `session/prompt`).
   */
  steerPrompt?(
    config: DriverSessionConfig,
    prompt: string,
    attachments?: string[],
  ): Promise<SteerPromptResult>;
  cancelTurn(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  updateSessionConfig?(
    sessionId: string,
    patch: { model?: string; effort?: ReasoningEffort; mode?: ExecutionMode },
  ): Promise<void>;
  forkSession?(config: {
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
  } | null>;
  dispose(): Promise<void>;
}

import type {
  ContextUsage,
  ExecutionMode,
  ImageAttachment,
  PermissionRequest,
  PlanStep,
  QuoteContext,
  ReasoningEffort,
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
  images?: ImageAttachment[];
  quotes?: QuoteContext[];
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
  onTurnComplete: (result: {
    status: 'done' | 'error' | 'canceled';
    response?: string;
    error?: string;
    usage?: TokenUsage;
    durationSeconds?: number;
    cliConversationId?: string;
  }) => void;
}

export interface CliDriver {
  sendPrompt(
    config: DriverSessionConfig,
    prompt: string,
    attachments: string[] | undefined,
    callbacks: DriverCallbacks,
  ): Promise<void>;
  cancelTurn(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  updateSessionConfig?(
    sessionId: string,
    patch: { model?: string; effort?: ReasoningEffort; mode?: ExecutionMode },
  ): Promise<void>;
  dispose(): Promise<void>;
}

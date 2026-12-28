/**
 * Wire protocol definitions for the Agent Client Protocol (ACP) v1 JSON-RPC 2.0 over stdio
 * (`agy acp`), the only backend Graviton speaks.
 */

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: number | string;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse;

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name: string; version?: string; title?: string };
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: Array<{ id: string; name: string; description?: string }>;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  load_session?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
    [key: string]: unknown;
  };
  sessionCapabilities?: {
    resume?: unknown;
    close?: unknown;
    load?: unknown;
    list?: unknown;
    fork?: unknown;
    additionalDirectories?: unknown;
    [key: string]: unknown;
  };
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
    [key: string]: unknown;
  };
  mcp_capabilities?: {
    http?: boolean;
    sse?: boolean;
    [key: string]: unknown;
  };
  auth?: {
    logout?: unknown;
    [key: string]: unknown;
  };
  /** `_meta.antigravity` advertises Antigravity-specific ACP extensions (tier, systemPrompt, autoReview). */
  _meta?: {
    antigravity?: {
      tier?: unknown;
      systemPrompt?: { append?: unknown };
      autoReview?: unknown;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface AcpAvailableCommand {
  name: string;
  description?: string;
  input?: {
    hint?: string;
    [key: string]: unknown;
  };
}

export interface AcpElicitationRequestParams {
  sessionId?: string;
  elicitationId?: string;
  mode?: 'form' | 'url' | string;
  message: string;
  url?: string;
  requestedSchema?: {
    type?: string;
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
    [key: string]: unknown;
  };
  _meta?: Record<string, unknown>;
}

export interface AcpElicitationResponse {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export interface AcpSessionNewResult {
  sessionId: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{
      modelId: string;
      name?: string;
      description?: string;
    }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name: string; description?: string }>;
  };
  configOptions?: Array<{
    id: string;
    name: string;
    category?: string;
    type?: string;
    currentValue?: string;
    options?: Array<{ value: string; name?: string; description?: string } | string>;
  }>;
  _meta?: {
    antigravity?: {
      tier?: {
        id?: string;
        name?: string;
        upgradeUri?: string;
      };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
}

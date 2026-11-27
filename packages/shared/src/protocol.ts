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
  sessionCapabilities?: {
    resume?: unknown;
    [key: string]: unknown;
  };
  /** `_meta.antigravity.systemPrompt.append === true` means `session/new` accepts a prompt extension. */
  _meta?: {
    antigravity?: {
      systemPrompt?: { append?: unknown };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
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

import type {
  AccountProfileSummary,
  AccountQuotaSnapshot,
  AntigravityAuthMethod,
  AntigravityCliSettings,
  ClientEvent,
  DirectoryBrowseResult,
  ExecutionMode,
  FileTreeNode,
  GoogleSignInStatus,
  ImageAttachment,
  McpServerDescriptor,
  MessageSearchHit,
  OpenAiModelConfig,
  OpenAiProviderPublicConfig,
  OpenAiWebSearchProvider,
  PendingSecretRequest,
  QuoteContext,
  ReasoningEffort,
  RuntimeStatus,
  SecretAnswerPayload,
  ServerEvent,
  Session,
  SessionSummary,
  SkillDescriptor,
  SubagentActivity,
  SubagentBoardEntry,
  SubagentBridgeConfig,
  SubagentBridgeStatus,
  SubagentWorkerDetail,
  SubagentWorkspaceMode,
  SwarmActionResult,
  SwarmSnapshot,
  SwarmSource,
  SwarmWorkerDetail,
  TelemetrySettings,
  TelemetryStatus,
  ToolCallDetails,
  UpdateSettings,
  UpdatesStatus,
  WorkspaceProject,
  WorkspaceStats,
} from '@graviton/shared';

const unauthorizedListeners = new Set<() => void>();

export function subscribeUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function notifyUnauthorized(): void {
  for (const listener of unauthorizedListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/login')) {
      notifyUnauthorized();
    }
    let msg = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  authStatus: () => request<{ required: boolean; authenticated: boolean }>('/api/auth/status'),
  login: (password: string) =>
    request<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  logout: () =>
    request<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
      body: '{}',
    }),

  getRuntime: () => request<RuntimeStatus>('/api/runtime'),
  getQuota: (refresh = false) =>
    request<AccountQuotaSnapshot>(
      refresh ? '/api/runtime/quota?refresh=1' : '/api/runtime/quota',
    ),
  getUpdatesStatus: () => request<UpdatesStatus>('/api/runtime/updates'),
  checkForUpdates: () =>
    request<UpdatesStatus>('/api/runtime/updates/check', {
      method: 'POST',
      body: '{}',
    }),
  saveUpdateSettings: (settings: Partial<UpdateSettings>) =>
    request<UpdatesStatus>('/api/runtime/updates/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  applyUpdate: (target: 'agy' | 'graviton') =>
    request<UpdatesStatus>('/api/runtime/updates/apply', {
      method: 'POST',
      body: JSON.stringify({ target }),
    }),
  getTelemetryStatus: () => request<TelemetryStatus>('/api/runtime/telemetry'),
  saveTelemetrySettings: (settings: TelemetrySettings) =>
    request<TelemetryStatus>('/api/runtime/telemetry', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  refreshRuntime: () =>
    request<RuntimeStatus>('/api/runtime/refresh', {
      method: 'POST',
      body: '{}',
    }),
  saveAgyBin: (agyBin?: string) =>
    request<RuntimeStatus>('/api/runtime/agy', {
      method: 'POST',
      body: JSON.stringify({ agyBin }),
    }),
  getRuntimeEnv: () =>
    request<{
      hasGeminiApiKey: boolean;
      authMethod?: AntigravityAuthMethod;
      gcpProject?: string;
      gcpLocation?: string;
    }>('/api/runtime/env'),
  saveRuntimeEnv: (payload: {
    geminiApiKey?: string;
    authMethod?: AntigravityAuthMethod;
    gcpProject?: string;
    gcpLocation?: string;
  }) =>
    request<{
      hasGeminiApiKey: boolean;
      authMethod?: AntigravityAuthMethod;
      gcpProject?: string;
      gcpLocation?: string;
      runtime?: RuntimeStatus;
    }>('/api/runtime/env', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getOpenAiProvider: () => request<OpenAiProviderPublicConfig>('/api/runtime/openai'),
  saveOpenAiProvider: (payload: {
    enabled?: boolean;
    name?: string;
    baseUrl?: string;
    model?: string;
    models?: string[];
    modelCatalog?: OpenAiModelConfig[];
    autoFetchModels?: boolean;
    fastModel?: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    maxTokens?: number | null;
    sendReasoningEffort?: boolean;
    webSearch?: {
      provider?: OpenAiWebSearchProvider;
      baseUrl?: string;
      apiKey?: string;
    };
    activate?: boolean;
  }) =>
    request<{
      openaiProvider: OpenAiProviderPublicConfig;
      runtime: RuntimeStatus;
    }>('/api/runtime/openai', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  fetchOpenAiModels: (payload?: {
    baseUrl?: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
  }) =>
    request<{ models: string[] }>('/api/runtime/openai/models', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),
  discoverOpenAiModels: (payload?: {
    baseUrl?: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
  }) =>
    request<{ models: string[]; catalog: OpenAiModelConfig[]; fetchedAt: number }>(
      '/api/runtime/openai/models',
      {
        method: 'POST',
        body: JSON.stringify({ ...(payload ?? {}), detailed: true }),
      },
    ),

  // Custom-provider Subagent Bridge (/cswarm)
  getSubagentConfig: () => request<SubagentBridgeStatus>('/api/runtime/subagents'),
  saveSubagentConfig: (config: SubagentBridgeConfig) =>
    request<SubagentBridgeStatus & { runtime: RuntimeStatus }>('/api/runtime/subagents', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  listSessionSubagents: (sessionId: string) =>
    request<{ title?: string; entries: SubagentBoardEntry[]; workers: SubagentActivity[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents`,
    ),
  getSubagentWorkerDetail: (sessionId: string, workerId: string) =>
    request<SubagentWorkerDetail>(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(workerId)}`,
    ),
  killSubagentWorker: (
    sessionId: string,
    workerId: string,
    opts?: { removeWorktree?: boolean; deleteBranch?: boolean },
  ) =>
    request<{ ok: boolean; worker: SubagentActivity }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(workerId)}/kill`,
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      },
    ),

  // Unified Interactive Swarm Board (/swarm + /cswarm)
  getSessionSwarm: (sessionId: string) =>
    request<SwarmSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/swarm`),
  getSwarmWorkerDetail: (sessionId: string, workerId: string, source?: SwarmSource) =>
    request<SwarmWorkerDetail>(
      `/api/sessions/${encodeURIComponent(sessionId)}/swarm/workers/${encodeURIComponent(workerId)}${
        source ? `?source=${encodeURIComponent(source)}` : ''
      }`,
    ),
  postSwarmBoard: (
    sessionId: string,
    payload: {
      source: SwarmSource;
      message?: string;
      title?: string;
      targetWorker?: string;
    },
  ) =>
    request<SwarmActionResult>(`/api/sessions/${encodeURIComponent(sessionId)}/swarm/board`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  spawnSwarmWorker: (
    sessionId: string,
    payload: {
      source: SwarmSource;
      name: string;
      brief: string;
      preset?: string;
      role?: string;
      workspace?: 'inherit' | 'worktree' | 'share' | 'branch';
      model?: string;
    },
  ) =>
    request<SwarmActionResult>(`/api/sessions/${encodeURIComponent(sessionId)}/swarm/workers`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  messageSwarmWorker: (
    sessionId: string,
    workerId: string,
    payload: { source: SwarmSource; message: string; workerName?: string; steer?: boolean },
  ) =>
    request<SwarmActionResult>(
      `/api/sessions/${encodeURIComponent(sessionId)}/swarm/workers/${encodeURIComponent(workerId)}/message`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  killSwarmWorker: (
    sessionId: string,
    workerId: string,
    payload: {
      source: SwarmSource;
      workerName?: string;
      removeWorktree?: boolean;
      deleteBranch?: boolean;
    },
  ) =>
    request<SwarmActionResult>(
      `/api/sessions/${encodeURIComponent(sessionId)}/swarm/workers/${encodeURIComponent(workerId)}/kill`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  respawnSwarmWorker: (
    sessionId: string,
    workerId: string,
    payload?: {
      preset?: string;
      workspace?: SubagentWorkspaceMode;
      brief?: string;
    },
  ) =>
    request<SwarmActionResult>(
      `/api/sessions/${encodeURIComponent(sessionId)}/swarm/workers/${encodeURIComponent(workerId)}/respawn`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    ),
  killAllSwarmWorkers: (
    sessionId: string,
    payload?: { removeWorktree?: boolean; deleteBranch?: boolean },
  ) =>
    request<SwarmActionResult>(`/api/sessions/${encodeURIComponent(sessionId)}/swarm/kill-all`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  listProfiles: () =>
    request<{ activeProfileId: string; profiles: AccountProfileSummary[] }>('/api/agy/profiles'),
  createProfile: (name: string, activate = false) =>
    request<{
      profile: AccountProfileSummary;
      activeProfileId: string;
      profiles: AccountProfileSummary[];
      runtime: RuntimeStatus;
    }>('/api/agy/profiles', {
      method: 'POST',
      body: JSON.stringify({ name, activate }),
    }),
  renameProfile: (id: string, name: string) =>
    request<{
      profile: AccountProfileSummary;
      activeProfileId: string;
      profiles: AccountProfileSummary[];
      runtime: RuntimeStatus;
    }>(`/api/agy/profiles/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  activateProfile: (id: string) =>
    request<{
      activeProfileId: string;
      profiles: AccountProfileSummary[];
      runtime: RuntimeStatus;
    }>(`/api/agy/profiles/${encodeURIComponent(id)}/activate`, {
      method: 'POST',
      body: '{}',
    }),
  deleteProfile: (id: string) =>
    request<{
      ok: boolean;
      activeProfileId: string;
      profiles: AccountProfileSummary[];
      runtime: RuntimeStatus;
    }>(`/api/agy/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  googleSignInStatus: () => request<GoogleSignInStatus>('/api/agy/signin/status'),
  googleSignInStart: (profileId?: string) =>
    request<GoogleSignInStatus>('/api/agy/signin/start', {
      method: 'POST',
      body: JSON.stringify(profileId ? { profileId } : {}),
    }),
  googleSignInSubmit: (code: string) =>
    request<GoogleSignInStatus>('/api/agy/signin/submit', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  googleSignInCancel: () =>
    request<GoogleSignInStatus>('/api/agy/signin/cancel', { method: 'POST', body: '{}' }),

  getCliSettings: () => request<AntigravityCliSettings>('/api/cli-settings'),
  saveCliSettings: (settings: AntigravityCliSettings) =>
    request<AntigravityCliSettings>('/api/cli-settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  listWorkspaces: () => request<WorkspaceProject[]>('/api/workspaces'),
  browseDirectories: (dirPath?: string, showHidden = false) => {
    const params = new URLSearchParams();
    if (dirPath) params.set('path', dirPath);
    if (showHidden) params.set('showHidden', '1');
    const qs = params.toString();
    return request<DirectoryBrowseResult>(qs ? `/api/workspaces/browse?${qs}` : '/api/workspaces/browse');
  },
  createDirectory: (parentPath: string, name: string) =>
    request<{ path: string; name: string }>('/api/workspaces/mkdir', {
      method: 'POST',
      body: JSON.stringify({ parentPath, name }),
    }),
  addWorkspace: (path: string, name?: string) =>
    request<WorkspaceProject>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ path, name }),
    }),
  removeWorkspace: (id: string) =>
    request<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listSessions: (workspaceId?: string) =>
    request<SessionSummary[]>(
      workspaceId ? `/api/sessions?workspaceId=${encodeURIComponent(workspaceId)}` : '/api/sessions',
    ),
  searchMessages: (q: string) =>
    request<MessageSearchHit[]>(`/api/sessions/search?q=${encodeURIComponent(q)}`),
  getSession: (id: string) => request<Session>(`/api/sessions/${encodeURIComponent(id)}?compact=1`),
  getToolDetails: (sessionId: string, turnId: string, toolId: string) =>
    request<ToolCallDetails>(
      `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/tools/${encodeURIComponent(toolId)}`,
    ),
  exportSession: (id: string) =>
    request<{ filename: string; markdown: string }>(
      `/api/sessions/${encodeURIComponent(id)}/export`,
    ),
  createSession: (payload: {
    workspaceId?: string;
    cwd?: string;
    title?: string;
    model?: string;
    effort?: ReasoningEffort;
    mode?: ExecutionMode;
    injectUiGuidance?: boolean;
  }) =>
    request<Session>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateSession: (
    id: string,
    patch: Partial<{
      title: string;
      pinned: boolean;
      archived: boolean;
      model: string;
      effort: ReasoningEffort;
      mode: ExecutionMode;
      injectUiGuidance: boolean;
    }>,
  ) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}?compact=1`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSession: (id: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  forkSession: (id: string, upToTurnId?: string) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      body: JSON.stringify({ upToTurnId }),
    }),
  rewindSession: (id: string, upToTurnId: string) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/rewind`, {
      method: 'POST',
      body: JSON.stringify({ upToTurnId }),
    }),
  sendPrompt: (
    id: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
  ) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/prompt?compact=1`, {
      method: 'POST',
      body: JSON.stringify({ prompt, attachments, images, quotes }),
    }),
  enqueuePrompt: (
    id: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
  ) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/queue?compact=1`, {
      method: 'POST',
      body: JSON.stringify({ prompt, attachments, images, quotes }),
    }),
  removeQueuedPrompt: (id: string, queueId: string) =>
    request<Session>(
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}?compact=1`,
      { method: 'DELETE' },
    ),
  steerPrompt: (
    id: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
  ) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/steer?compact=1`, {
      method: 'POST',
      body: JSON.stringify({ prompt, attachments, images, quotes }),
    }),
  cancelTurn: (id: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  resolvePermission: (sessionId: string, permissionId: string, optionId: string) =>
    request<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ optionId }),
      },
    ),

  // Private Secret Ask cards
  listPendingSecrets: (sessionId?: string) =>
    request<PendingSecretRequest[]>(
      sessionId
        ? `/api/secrets/pending?sessionId=${encodeURIComponent(sessionId)}`
        : '/api/secrets/pending',
    ),
  answerSecretRequest: (requestId: string, payload: SecretAnswerPayload) =>
    request<{ status: string }>(`/api/secrets/${encodeURIComponent(requestId)}/answer`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  forgetSavedSecret: (requestId: string, env: string) =>
    request<PendingSecretRequest>(`/api/secrets/${encodeURIComponent(requestId)}/forget-saved`, {
      method: 'POST',
      body: JSON.stringify({ env }),
    }),

  // Stats, Skills, MCP & Notes
  getStats: (workspaceId?: string) =>
    request<WorkspaceStats>(
      workspaceId ? `/api/stats?workspaceId=${encodeURIComponent(workspaceId)}` : '/api/stats',
    ),
  listSkills: (cwd?: string) =>
    request<SkillDescriptor[]>(
      cwd ? `/api/extensions/skills?cwd=${encodeURIComponent(cwd)}` : '/api/extensions/skills',
    ),
  listMcpServers: () => request<McpServerDescriptor[]>('/api/extensions/mcp'),
  getNote: (workspaceId: string) =>
    request<{ workspaceId: string; content: string; updatedAt: number | null }>(
      `/api/notes?workspaceId=${encodeURIComponent(workspaceId)}`,
    ),
  saveNote: (workspaceId: string, content: string) =>
    request<{ workspaceId: string; content: string; updatedAt: number }>('/api/notes', {
      method: 'PUT',
      body: JSON.stringify({ workspaceId, content }),
    }),

  // Files
  getFileTree: (cwd: string) =>
    request<FileTreeNode[]>(`/api/files/tree?cwd=${encodeURIComponent(cwd)}`),
  readFile: (cwd: string, path: string) =>
    request<{ path: string; content: string; size: number; truncated: boolean }>(
      `/api/files/read?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    ),
  writeFile: (cwd: string, path: string, content: string) =>
    request<{ path: string; size: number }>('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ cwd, path, content }),
    }),
  searchFiles: (cwd: string, q: string) =>
    request<string[]>(`/api/files/search?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(q)}`),
};

export class HarnessSocket {
  private ws?: WebSocket;
  private reconnectTimer?: number;
  private disposed = false;

  constructor(
    private readonly onEvent: (event: ServerEvent) => void,
    private readonly onConnectionChange: (connected: boolean) => void,
    private readonly onUnauthorized?: () => void,
  ) {}

  connect(): void {
    if (this.disposed) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;
    let opened = false;

    const scheduleReconnect = () => {
      if (this.disposed) return;
      this.reconnectTimer = window.setTimeout(() => this.connect(), 1800);
    };

    ws.onopen = () => {
      opened = true;
      this.onConnectionChange(true);
    };

    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as ServerEvent;
        this.onEvent(parsed);
      } catch {
        // ignore
      }
    };

    ws.onclose = (ev) => {
      this.onConnectionChange(false);
      if (this.disposed) return;
      if (ev.code === 1008) {
        this.onUnauthorized?.();
        return;
      }
      if (!opened) {
        // Pre-handshake HTTP 401/403 closes with 1006; check auth status before reconnecting endlessly.
        void api
          .authStatus()
          .then((st) => {
            if (this.disposed) return;
            if (!st.authenticated) {
              this.onUnauthorized?.();
            } else {
              scheduleReconnect();
            }
          })
          .catch(() => {
            scheduleReconnect();
          });
        return;
      }
      scheduleReconnect();
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  send(event: ClientEvent): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(event));
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }
}

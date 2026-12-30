import type {
  AccountProfileSummary,
  AccountQuotaSnapshot,
  AntigravityAuthMethod,
  AntigravityCliSettings,
  AutoCompactionSettings,
  ClaudeAccountSummary,
  ClaudeProviderStatus,
  ClaudeSignInMethod,
  ClaudeSignInStatus,
  ClientEvent,
  DirectoryBrowseResult,
  ElicitationAnswerPayload,
  ExecutionMode,
  FileTreeNode,
  GoogleSignInStatus,
  ImageAttachment,
  McpServerDescriptor,
  MessageSearchHit,
  OpenAiModelConfig,
  OpenAiProviderPublicConfig,
  OpenAiSystemPromptConfig,
  OpenAiWebSearchProvider,
  PendingSecretRequest,
  QuoteContext,
  ReasoningEffort,
  RuntimeStatus,
  SecretAnswerPayload,
  ServerEvent,
  Session,
  SessionAutoCompactionOverride,
  SessionSummary,
  SkillDescriptor,
  SshConfigImportCandidate,
  SshHost,
  SshHostInput,
  SshHostTestResult,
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
  SystemResourcesSnapshot,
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

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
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
    let msg =
      res.status === 413
        ? 'Request too large (HTTP 413). Try smaller or fewer attachments.'
        : `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {
      // ignore
    }
    throw new ApiError(msg, res.status);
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
  getSystemResources: (refresh = false) =>
    request<SystemResourcesSnapshot>(
      refresh ? '/api/runtime/resources?refresh=1' : '/api/runtime/resources',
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
    systemPrompt?: OpenAiSystemPromptConfig | null;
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
  logoutProfile: (id: string) =>
    request<{
      ok: boolean;
      activeProfileId: string;
      profiles: AccountProfileSummary[];
      runtime: RuntimeStatus;
    }>(`/api/agy/profiles/${encodeURIComponent(id)}/logout`, {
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

  // Claude, through the Claude CLI on the server
  saveClaude: (patch: { enabled?: boolean; binaryPath?: string; customModels?: string[]; fastMode?: boolean }) =>
    request<ClaudeProviderStatus>('/api/claude', { method: 'POST', body: JSON.stringify(patch) }),
  getClaude: () => request<ClaudeProviderStatus>('/api/claude'),
  installClaude: () => request<ClaudeProviderStatus>('/api/claude/install', { method: 'POST', body: '{}' }),
  cancelClaudeInstall: () => request<ClaudeProviderStatus>('/api/claude/install/cancel', { method: 'POST', body: '{}' }),
  refreshClaude: () => request<ClaudeProviderStatus>('/api/claude/refresh', { method: 'POST', body: '{}' }),
  createClaudeAccount: (name: string) =>
    request<{ account: ClaudeAccountSummary; status: ClaudeProviderStatus }>('/api/claude/accounts', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  renameClaudeAccount: (id: string, name: string) =>
    request<ClaudeProviderStatus>(`/api/claude/accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  removeClaudeAccount: (id: string) =>
    request<ClaudeProviderStatus>(`/api/claude/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  activateClaudeAccount: (id: string) =>
    request<ClaudeProviderStatus>(`/api/claude/accounts/${encodeURIComponent(id)}/activate`, { method: 'POST', body: '{}' }),
  signOutClaudeAccount: (id: string) =>
    request<ClaudeProviderStatus>(`/api/claude/accounts/${encodeURIComponent(id)}/signout`, { method: 'POST', body: '{}' }),
  /** `null` removes the variable. */
  setClaudeEnv: (id: string, name: string, value: string | null) =>
    request<ClaudeProviderStatus>(`/api/claude/accounts/${encodeURIComponent(id)}/env`, {
      method: 'POST',
      body: JSON.stringify({ name, value }),
    }),
  claudeSignInStatus: () => request<ClaudeSignInStatus>('/api/claude/signin/status'),
  claudeSignInStart: (accountId: string, method: ClaudeSignInMethod) =>
    request<ClaudeSignInStatus>('/api/claude/signin/start', { method: 'POST', body: JSON.stringify({ accountId, method }) }),
  claudeSignInSubmit: (code: string) =>
    request<ClaudeSignInStatus>('/api/claude/signin/submit', { method: 'POST', body: JSON.stringify({ code }) }),
  claudeSignInCancel: () => request<ClaudeSignInStatus>('/api/claude/signin/cancel', { method: 'POST', body: '{}' }),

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
  getSession: (id: string, opts?: { signal?: AbortSignal }) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}?compact=1`, {
      cache: 'no-cache',
      ...(opts?.signal ? { signal: opts.signal } : {}),
    }),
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
      autoCompaction: SessionAutoCompactionOverride;
      autoCompactionThresholdPercent: number | null;
    }>,
  ) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}?compact=1`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSession: (id: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  forkSession: (id: string, upToTurnId?: string) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/fork?compact=1`, {
      method: 'POST',
      body: JSON.stringify({ upToTurnId }),
    }),
  rewindSession: (id: string, upToTurnId: string) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/rewind?compact=1`, {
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
  compactSession: (id: string, instructions?: string) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/compact?compact=1`, {
      method: 'POST',
      body: JSON.stringify(instructions ? { instructions } : {}),
    }),
  resetCompactionBreaker: (id: string) =>
    request<Session>(`/api/sessions/${encodeURIComponent(id)}/compaction/reset?compact=1`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getAutoCompactionSettings: () =>
    request<AutoCompactionSettings>('/api/settings/compaction'),
  saveAutoCompactionSettings: (settings: Partial<AutoCompactionSettings>) =>
    request<{ settings: AutoCompactionSettings; runtime: RuntimeStatus }>(
      '/api/settings/compaction',
      {
        method: 'PUT',
        body: JSON.stringify(settings),
      },
    ),
  resolvePermission: (sessionId: string, permissionId: string, optionId: string) =>
    request<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ optionId }),
      },
    ),
  resolveElicitation: (
    sessionId: string,
    elicitationId: string,
    payload: ElicitationAnswerPayload,
  ) =>
    request<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/elicitations/${encodeURIComponent(elicitationId)}`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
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
  listMcpServers: (cwd?: string) =>
    request<McpServerDescriptor[]>(
      cwd ? `/api/extensions/mcp?cwd=${encodeURIComponent(cwd)}` : '/api/extensions/mcp',
    ),
  getNote: (workspaceId: string) =>
    request<{ workspaceId: string; content: string; updatedAt: number | null }>(
      `/api/notes?workspaceId=${encodeURIComponent(workspaceId)}`,
    ),
  /** `baseUpdatedAt` is the version the edit started from; leave it out to overwrite. */
  saveNote: (workspaceId: string, content: string, baseUpdatedAt?: number | null) =>
    request<{ workspaceId: string; content: string; updatedAt: number }>('/api/notes', {
      method: 'PUT',
      body: JSON.stringify({ workspaceId, content, baseUpdatedAt }),
    }),

  // SSH Hosts (VM Credential Manager)
  listSshHosts: () => request<SshHost[]>('/api/ssh-hosts'),
  createSshHost: (input: SshHostInput) =>
    request<SshHost>('/api/ssh-hosts', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateSshHost: (id: string, input: SshHostInput) =>
    request<SshHost>(`/api/ssh-hosts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  deleteSshHost: (id: string) =>
    request<{ deleted: true; id: string }>(`/api/ssh-hosts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  testSshHost: (id: string) =>
    request<SshHostTestResult>(`/api/ssh-hosts/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: '{}',
    }),
  discoverSshConfig: () => request<SshConfigImportCandidate[]>('/api/ssh-hosts/discover-config'),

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

const WS_HEARTBEAT_INTERVAL_MS = 25_000;
const WS_HEARTBEAT_IDLE_MS = 20_000;
const WS_HEARTBEAT_PONG_TIMEOUT_MS = 5_000;
const WS_RESUME_PONG_TIMEOUT_MS = 2_500;
const WS_STUCK_CONNECTING_MS = 4_000;
const WS_HIDDEN_RECONNECT_MS = 15_000;
const WS_BACKOFF_STEPS_MS = [500, 1000, 1800, 3000, 5000];

export class HarnessSocket {
  private ws?: WebSocket;
  private reconnectTimer?: number;
  private heartbeatTimer?: number;
  private pongTimer?: number;
  private connectStartedAt = 0;
  private lastActivityAt = 0;
  private hasConnectedOnce = false;
  private hadDisconnectOrError = false;
  private reconnectAttempt = 0;
  private disposed = false;

  constructor(
    private readonly onEvent: (event: ServerEvent) => void,
    private readonly onConnectionChange: (connected: boolean) => void,
    private readonly onUnauthorized?: () => void,
    private readonly onReconnect?: () => void,
  ) {}

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== undefined) {
      window.clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (this.disposed) return;
      // Pause active probing while backgrounded so mobile suspension doesn't waste battery.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastActivityAt >= WS_HEARTBEAT_IDLE_MS) {
        this.probeLiveness(WS_HEARTBEAT_PONG_TIMEOUT_MS);
      }
    }, WS_HEARTBEAT_INTERVAL_MS);
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== undefined) return;
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const baseDelay = isHidden
      ? WS_HIDDEN_RECONNECT_MS
      : WS_BACKOFF_STEPS_MS[Math.min(this.reconnectAttempt, WS_BACKOFF_STEPS_MS.length - 1)];
    if (!isHidden) {
      this.reconnectAttempt += 1;
    }
    const jitter = isHidden ? 0 : Math.floor(Math.random() * 250);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, baseDelay + jitter);
  }

  private probeLiveness(timeoutMs: number): void {
    const ws = this.ws;
    if (this.disposed || !ws || ws.readyState !== WebSocket.OPEN) return;
    this.clearPongTimer();
    this.pongTimer = window.setTimeout(() => {
      this.pongTimer = undefined;
      if (this.disposed || this.ws !== ws) return;
      this.forceReconnectNow();
    }, timeoutMs);
    try {
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() } satisfies ClientEvent));
    } catch {
      this.forceReconnectNow();
    }
  }

  /**
   * Immediately closes any stale/half-open socket and starts a fresh WebSocket connection.
   */
  forceReconnectNow(): void {
    if (this.disposed) return;
    const stale = this.ws;
    this.ws = undefined;
    this.stopHeartbeat();
    this.clearPongTimer();
    this.clearReconnectTimer();
    this.hadDisconnectOrError = true;
    this.reconnectAttempt = 0;
    if (stale) {
      try {
        stale.close();
      } catch {
        // ignore close errors on dead sockets
      }
    }
    this.onConnectionChange(false);
    this.connect();
  }

  /**
   * Verifies socket liveness when returning from background/sleep or network recovery.
   * Reconnects immediately if closed/wedged, or sends an active ping probe to catch
   * half-open mobile TCP sockets whose `readyState` still reads OPEN.
   */
  verifyOrReconnect(opts?: { forceProbe?: boolean; probeTimeoutMs?: number }): void {
    if (this.disposed) return;
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      if (ws && ws.readyState === WebSocket.CLOSING) {
        this.ws = undefined;
        this.stopHeartbeat();
        this.clearPongTimer();
        this.hadDisconnectOrError = true;
      }
      this.connect();
      return;
    }
    if (ws.readyState === WebSocket.CONNECTING) {
      if (Date.now() - this.connectStartedAt >= WS_STUCK_CONNECTING_MS) {
        this.forceReconnectNow();
      }
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      const idleMs = Date.now() - this.lastActivityAt;
      if (opts?.forceProbe || idleMs >= 3_000) {
        this.probeLiveness(opts?.probeTimeoutMs ?? WS_RESUME_PONG_TIMEOUT_MS);
      }
    }
  }

  isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  connect(): void {
    if (this.disposed) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.clearReconnectTimer();

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;
    this.connectStartedAt = Date.now();
    let opened = false;

    ws.onopen = () => {
      if (this.disposed || this.ws !== ws) return;
      opened = true;
      const shouldNotifyReconnect = this.hasConnectedOnce || this.hadDisconnectOrError;
      this.hasConnectedOnce = true;
      this.hadDisconnectOrError = false;
      this.reconnectAttempt = 0;
      this.lastActivityAt = Date.now();
      this.clearPongTimer();
      this.startHeartbeat();
      this.onConnectionChange(true);
      if (shouldNotifyReconnect) {
        this.onReconnect?.();
      }
    };

    ws.onmessage = (ev) => {
      if (this.disposed || this.ws !== ws) return;
      this.lastActivityAt = Date.now();
      this.clearPongTimer();
      try {
        const parsed = JSON.parse(String(ev.data)) as ServerEvent;
        if (parsed.type === 'pong') return;
        this.onEvent(parsed);
      } catch {
        // ignore
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.stopHeartbeat();
      this.clearPongTimer();
      this.hadDisconnectOrError = true;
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
            if (this.disposed || this.ws) return;
            if (!st.authenticated) {
              this.onUnauthorized?.();
            } else {
              this.scheduleReconnect();
            }
          })
          .catch(() => {
            if (this.disposed || this.ws) return;
            this.scheduleReconnect();
          });
        return;
      }
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }

  /** False when there is no connection to send on. */
  send(event: ClientEvent): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(event));
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.clearPongTimer();
    const current = this.ws;
    this.ws = undefined;
    try {
      current?.close();
    } catch {
      // ignore
    }
  }
}

# Frontend contract — original Graviton WebUI → Blood backend

Master's direction (2026-12-31): **keep the original UI, rewrite the backend.**
This file is the exact contract the original frontend (`packages/web`, React+Vite)
expects from the server, inventoried from the read-only original at
`~/workspace/graviton` (v0.11.0): `packages/web/src/lib/api.ts` (104 client
methods), `packages/web/src/lib/files-api.ts` (15 methods),
`packages/shared/src/types.ts` (wire types, incl. WS events), and cross-checked
against `packages/server/src/index.ts` + `file-routes.ts` +
`services/auth-service.ts`. It is the checklist that drives the Blood backend.
The embedded `ui.blood` page is only a minimal fallback.

**Counts:** ~115 distinct frontend HTTP route bindings (119 client methods;
a few share a route), 1 WebSocket endpoint (`/ws`, 29 server→client event
types, 4 client→server types), no SSE/EventSource anywhere in the frontend.
All ids are **strings** (UUID-like), all timestamps epoch **milliseconds**.

**Priority:** ★ = core (app won't boot / chat won't work without it),
☆ = important (a visible panel/feature), ○ = optional/advanced (settings,
swarm, ssh, secrets, updates, telemetry — can stub honestly at first).

## 1. Transport conventions

- Same-origin only. Every fetch uses `credentials: 'same-origin'`,
  `cache: 'no-store'`, JSON bodies with `Content-Type: application/json`
  (even empty POSTs send `{}`). Responses are JSON; errors are
  `{ "error": string }` with a non-2xx status. The client reads `error`
  for its toast; 413 gets a canned "request too large" message.
- Any `401` (except from `/api/auth/login`) flips the whole UI to the
  password screen via `subscribeUnauthorized`. So: **never 401 a route the
  UI is allowed to see**; conversely 401 is the correct signal when the
  cookie is missing/expired.
- Mutating `/api/*` requests (POST/PUT/PATCH/DELETE) must pass a
  **same-origin check** server-side (Origin/Referer host == Host, honoring
  trust-proxy); cross-origin → `403 {error:"Cross-origin request rejected"}`.
  `OPTIONS` → bare `204` (no CORS headers — the UI is same-origin).
- Unknown `/api/*` route → `404 {error:"Unknown API route: METHOD /path"}`.
- Body limits in the original: JSON 10 MiB default, prompt/queue/steer
  25 MiB (base64 images), login 4 KiB, ssh-host writes 256 KiB. File
  routes require JSON content-type (`415` otherwise) except upload chunks.
- Query flag `?compact=1` (also `true`) on session-returning routes:
  return the **compact projection** — same `Session` shape, but tool calls
  strip `output`/`diff`/`parameters` (replaced by `hasOutput`/`hasDiff`/
  `hasParameters` booleans + `diffStats`) and images strip `dataBase64`
  in favor of `url: /api/sessions/:id/images/:imageId`. The frontend
  almost always asks for compact; full tool detail is fetched lazily.

## 2. Auth / password flow ★

Not a header: a **cookie session**. (`x-graviton-password` is the old
Blood-slice scheme; the original UI never sends it.)

| Route | Req | Res |
|---|---|---|
| ★ `GET /api/auth/status` | — (always public) | `{required:boolean, authenticated:boolean}`; `429 {error}` + `Retry-After` when rate-limited |
| ★ `POST /api/auth/login` | `{password:string}` | `200 {ok:true}` + `Set-Cookie`; `401 {error:"Invalid UI password"}`; `429` + `Retry-After` |
| ★ `POST /api/auth/logout` | `{}` | `{ok:true}` + clearing `Set-Cookie`; server also closes that session's WebSockets |

- Cookie: `graviton_auth=<opaque token>; Path=/; HttpOnly; SameSite=Strict;
  Max-Age=604800` (7 d), plus `Secure` when the request is HTTPS (or via
  trusted proxy). Server stores only SHA-256(token); 7 d absolute TTL,
  24 h idle timeout. If no UI password is configured, login is a no-op
  `{ok:true}` with no cookie and everything is authorized.
- Programmatic alternative: `Authorization: Bearer <password>` (the raw
  password), constant-time compared, rate-limited. The web UI doesn't use
  it, but API clients/tests may.
- Rate limit: 5 failures / 15 min per IP → exponential lockout 15 s → 30 s
  → … capped 15 min, `429` with `Retry-After` seconds.
- Boot flow: UI calls `GET /api/auth/status`; if `required && !authenticated`
  it shows the login screen and does not boot the app or open `/ws`.
  After login it re-runs boot. Logout returns to the login screen.
- All other `/api/*` routes and `/ws` require auth when a password is set
  (`401 {error:"Authentication required"}`). **Static files are public**
  (the login screen itself must load); only API + WS are gated.

## 3. Static / PWA serving ★

- `GET /` and any non-asset path (no extension, not `/assets/*`) →
  `index.html` (SPA fallback). Missing asset-like paths (extension or
  `/assets/*`, or hidden segments other than `.well-known`) → `404`
  text, `Cache-Control: no-store`. Path traversal outside the dist dir
  must 404, never serve.
- Hashed `/assets/*`: `Cache-Control: public, max-age=31536000, immutable`.
  `index.html`: `no-cache, no-store, must-revalidate`. Other files
  (icons, manifest): `no-cache` + weak `ETag: W/"<size-hex>-<mtime-hex>"`,
  `If-None-Match` → `304` (except HTML). Gzip when `Accept-Encoding`
  allows, with `Vary: Accept-Encoding`. `HEAD` supported.
- MIME types needed: `.html .js .css .json .webmanifest .svg .png .ico
  .woff2` (+ octet-stream fallback). JS must be a JS MIME or modules break.
- PWA: `/manifest.webmanifest` (in dist; `display:standalone`, icons
  192/512 + maskable), `/favicon.svg`, `/icon-192.png`, `/icon-512.png`,
  `/apple-touch-icon.png`. **No service worker** — no offline support to
  implement. `index.html` also pulls Google Fonts (external; UI degrades
  gracefully offline).
- Base path is `/` (absolute `/assets/...` URLs). The Blood server must
  serve the dist at the root; sub-path hosting would need a rebuild with
  Vite `base`. Dev-mode proxy expectations: `/api` and `/ws` same origin.
- Stale-tab resilience: the build retains previous hashed assets
  (see §9); serving a 404 for a lazy chunk makes the UI re-fetch `/`
  and reload if the entry script changed. Keep old `assets/` generations
  around across deploys if possible.

## 4. WebSocket protocol ★

- URL: `ws(s)://<host>/ws` (same origin, cookie auth, same-origin check;
  upgrade failures: 404 wrong path, 403 cross-origin, 401/429 auth).
  Frames are JSON text, one event per frame, discriminated by `type`.
  Max payload 2 MiB in the original. No subprotocol.
- On connect the server immediately sends `{type:'connected', runtime}`.
  The client sends `{type:'subscribe', sessionId?}` to scope session
  events (also re-sent when the active session changes); terminal output
  goes only to the owning socket. Server also does WS-protocol ping/pong
  every 30 s and terminates dead sockets; the client additionally sends
  app-level `{type:'ping', ts}` after 20 s idle and expects
  `{type:'pong', ts}` within 5 s, else it reconnects (backoff
  0.5/1/1.8/3/5 s + jitter; 15 s while tab hidden). Close code **1008**
  means "unauthorized" → login screen, no reconnect loop. After any
  reconnect the client re-fetches runtime/workspaces/sessions/secrets,
  so events are **not** required to be replayable — but state must be
  re-readable over HTTP.
- Client → server (complete list):
  `{type:'subscribe', sessionId?}` · `{type:'ping', ts?}` ·
  `{type:'terminal:exec', terminalId, cwd, command}` ·
  `{type:'terminal:kill', terminalId, close?}`
- Server → client (29 types; ★ = needed for core chat):
  - ★ `connected {runtime:RuntimeStatus}`
  - ★ `session:updated {session:Session}` (compact projection)
  - ★ `session:patch {sessionId, patch:Partial<Pick<Session, title|pinned|archived|model|effort|mode|injectUiGuidance|autoCompaction|autoCompactionThresholdPercent|compactionPausedReason|status|cliConversationId|contextUsage|cumulativeUsage|numTurns|pendingPermissions|pendingElicitations|availableCommands|additionalDirectories|queuedPrompts|updatedAt>>}`
  - ★ `turn:added {sessionId, turns:MessageTurn[], status, numTurns, title?, updatedAt}`
  - ★ `turn:delta {sessionId, turnId, textDelta?, thinkingDelta?, thinkingBlockId?, thinkingBlockStartedAt?}`
  - ★ `tool:update {sessionId, turnId, toolCall:ToolCallItem}`
  - ★ `turn:plan {sessionId, turnId, plan:PlanStep[], updatedAt}`
  - ★ `turn:finished {sessionId, turn:MessageTurn, status, cumulativeUsage:TokenUsage, contextUsage?, updatedAt}`
  - ★ `permission:requested {sessionId, permission:PermissionRequest}`
  - ★ `permission:resolved {sessionId, permissionId, optionId}`
  - ★ `elicitation:requested {sessionId, elicitation:ElicitationRequest}`
  - ★ `elicitation:resolved {sessionId, elicitationId, action}`
  - ★ `session:deleted {sessionId}`
  - ☆ `session:usage {sessionId, turnId?, liveUsage?, liveUsageEstimated?, contextUsage?, liveContextUsage?}` (throttled ≤4/s)
  - ☆ `turn:steered {sessionId, turnId, steeredMessage, updatedAt}`
  - ☆ `terminal:output {terminalId, data, stream:'stdout'|'stderr'|'system'}` (batched)
  - ☆ `terminal:exit {terminalId, code:number|null, cwd?}`
  - ☆ `pong {ts?}`
  - ○ `subagent:update {sessionId, turnId, subagent}` ·
    `subagent:board {sessionId, title?, entries}` ·
    `swarm:updated {sessionId, snapshot}` ·
    `secret:requested|secret:updated {request}` ·
    `secret:resolved {sessionId, requestId}` · `ssh:hosts {hosts}` ·
    `updates:status {updates}` · `system:resources {resources}` ·
    `compaction:settings {settings}` ·
    `compaction:notice {sessionId, level, message, action?}`

## 5. Core wire shapes (shared types)

Full definitions live in `packages/shared/src/types.ts` — the Blood
backend should mirror them field-for-field. The load-bearing ones:

```ts
RuntimeStatus { agyInstalled, agyPath?, agyVersion?, agyVersionCompatible?,
  agyVersionWarning?, acpSupported, authMethod?, gcpProject?, gcpLocation?,
  openaiProvider?, claudeProvider?, subagentBridge?, autoCompaction?,
  authConfigIssue?, profilePath, settingsPath, mcpConfigPath?,
  activeProfileId?, activeProfileName?, profiles?, minAgyVersion,
  recommendedAgyVersion, authRequired, authHint?,
  availableModels: ModelDescriptor[], modelsSource?, defaultModelId?,
  defaultEffort?, availableModes?, acpCapabilities?, accountTier?,
  serverPort, hostname, platform }
ModelDescriptor { id, label, family, provider?, providerName?,
  upstreamModelId?, contextWindow, contextWindowSource?, maxOutputTokens?,
  capabilities?, efforts: ReasoningEffort[], defaultEffort, description, badge? }
WorkspaceProject { id, name, path, addedAt }
SessionSummary { id, workspaceId, cwd, title, pinned, archived, model,
  effort, mode, status, numTurns, pendingPermissionCount, totalTokens,
  createdAt, updatedAt }
Session { id, cliConversationId?, workspaceId, cwd, title, pinned, archived,
  model, effort, mode, injectUiGuidance?, autoCompaction?,
  autoCompactionThresholdPercent?, compactionPausedReason?, status,
  turns: MessageTurn[], pendingPermissions: PermissionRequest[],
  pendingElicitations?, availableCommands?, additionalDirectories?,
  queuedPrompts?, contextUsage?, liveUsage?, liveUsageEstimated?,
  liveContextUsage?, cumulativeUsage: TokenUsage, numTurns,
  parentSessionId?, createdAt, updatedAt }
MessageTurn { id, role:'user'|'assistant'|'system', content, thinking?,
  thinkingBlocks?, compaction?, toolCalls: ToolCallItem[], subagents,
  steeredMessages?, plan?, attachments?, images?, quotes?, model?, effort?,
  mode?, status:'streaming'|'done'|'error'|'canceled', error?, usage?,
  durationSeconds?, createdAt, finishedAt? }
ToolCallItem { id, name, kind:'read'|'edit'|'command'|'search'|'subagent'|'mcp'|'other',
  status, title, parameters?, output?, diff?, diffStats?{add,remove},
  hasOutput?, hasDiff?, hasParameters?, error?, … }
PermissionRequest { id, sessionId, toolCallId?, toolName, title, description,
  command?, filePath?, diffPreview?, isUserInput?, options:
  [{optionId, label, kind:'allow_once'|'allow_always'|'reject_once'|'reject_always', warning?}],
  createdAt, resolved?{optionId, kind, resolvedAt} }
ElicitationRequest { id, sessionId, elicitationId?, mode:'form'|'url',
  message, url?, fields: ElicitationFieldSchema[], createdAt, resolved? }
TokenUsage { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, totalTokens }
ContextUsage { used, size, estimated?, source?, updatedAt? }
PlanStep { id, title, status:'pending'|'in_progress'|'completed' }
ImageAttachment { id, name, mimeType, dataBase64, url? }
QuoteContext { id, source, filePath?, lineRange?, text, kind?, mimeType? }
SessionStatus = 'idle'|'running'|'compacting'|'waiting_permission'|'error'
ReasoningEffort = 'low'|'medium'|'high'|'xhigh'|'max'
ExecutionMode = 'default'|'accept-edits'|'auto'|'plan'|'turbo'
```

## 6. HTTP routes

Auth column: all routes below require the cookie/Bearer when a password is
set, except §2 status/login/logout and static files. `:id` segments are
URL-encoded strings. `→` gives the success JSON shape (200 unless noted).

### 6.1 Boot / runtime / settings

| Pri | Route | Request | Response |
|---|---|---|---|
| ★ | `GET /api/runtime` | — | `RuntimeStatus` |
| ☆ | `POST /api/runtime/refresh` | `{}` | `RuntimeStatus` (re-probe agy/models) |
| ☆ | `GET /api/runtime/env` | — | `{hasGeminiApiKey, authMethod?, gcpProject?, gcpLocation?}` (never the key) |
| ☆ | `POST /api/runtime/env` | `{geminiApiKey?, authMethod?, gcpProject?, gcpLocation?}` | same + `runtime?` |
| ☆ | `POST /api/runtime/agy` | `{agyBin?}` (alias `POST /api/runtime/driver` server-side) | `RuntimeStatus` |
| ☆ | `GET /api/runtime/quota[?refresh=1]` | — | `AccountQuotaSnapshot {available, accountTier?, description?, groups:[{name, buckets:[{id,name,window:'5h'\|'weekly'\|'other',remainingFraction,resetTime?}]}], fetchedAt, error?}` |
| ○ | `GET /api/runtime/resources[?refresh=1]` | — | `SystemResourcesSnapshot {cpu, memory, storage?, sampledAt}` |
| ☆ | `GET /api/cli-settings` | — | `AntigravityCliSettings {toolPermission?, agentMode?, allowNonWorkspaceAccess?, enableTerminalSandbox?, useG1Credits?, model?, verbosity?, allow?/ask?/deny?[], …}` |
| ☆ | `PUT /api/cli-settings` | `AntigravityCliSettings` | same |
| ○ | `GET /api/settings/compaction` | — | `AutoCompactionSettings` |
| ○ | `PUT /api/settings/compaction` | `Partial<AutoCompactionSettings>` | `{settings, runtime}` |
| ○ | `GET /api/runtime/updates` · `POST /api/runtime/updates/check {}` · `PUT /api/runtime/updates/settings Partial<UpdateSettings>` · `POST /api/runtime/updates/apply {target:'agy'\|'graviton'}` | | `UpdatesStatus {settings, checking, agy, graviton}` |
| ○ | `GET /api/runtime/telemetry` · `PUT /api/runtime/telemetry {enabled}` | | `TelemetryStatus {enabled, active, disabledByEnv?, endpointConfigured, previewPayload, lastSentAt?}` |

Boot sequence the UI runs (all ★ unless noted): `auth/status` →
`runtime`, `runtime/env` (failure tolerated), `workspaces`,
`cli-settings`, `secrets/pending` (tolerated), `sessions`, then opens
`/ws`, then `runtime/resources` ☆. If there are no sessions it creates
one in the home workspace. So a minimal backend must answer those six
GETs with well-formed shapes before anything else matters.

### 6.2 Workspaces

| Pri | Route | Request | Response |
|---|---|---|---|
| ★ | `GET /api/workspaces` | — | `WorkspaceProject[]` |
| ☆ | `POST /api/workspaces` | `{path, name?}` | `WorkspaceProject` |
| ☆ | `DELETE /api/workspaces/:id` | — | `{ok:true}` |
| ☆ | `GET /api/workspaces/browse[?path=&showHidden=1]` | — | `DirectoryBrowseResult {path, parent, roots, entries…}` (folder picker; may browse outside workspaces) |
| ☆ | `POST /api/workspaces/mkdir` | `{parentPath, name}` | `{path, name}` |

### 6.3 Sessions & chat (the core)

| Pri | Route | Request | Response |
|---|---|---|---|
| ★ | `GET /api/sessions[?workspaceId=]` | — | `SessionSummary[]` |
| ★ | `POST /api/sessions` | `{workspaceId?, cwd?, title?, model?, effort?, mode?, injectUiGuidance?}` | `Session` |
| ★ | `GET /api/sessions/:id?compact=1` | — | `Session` (404 `{error}` if gone) |
| ★ | `PATCH /api/sessions/:id?compact=1` | `Partial<{title,pinned,archived,model,effort,mode,injectUiGuidance,autoCompaction,autoCompactionThresholdPercent}>` | `Session` |
| ★ | `DELETE /api/sessions/:id` | — | `{ok:true}` (+ WS `session:deleted`) |
| ★ | `POST /api/sessions/:id/prompt?compact=1` | `{prompt, attachments?:string[], images?:ImageAttachment[], quotes?:QuoteContext[]}` | `Session` immediately (turn streaming arrives over WS; 25 MiB body cap) |
| ★ | `POST /api/sessions/:id/cancel` | `{}` | `{ok:true}` |
| ★ | `POST /api/sessions/:id/permissions/:permissionId` | `{optionId}` | `{ok:true}` |
| ★ | `POST /api/sessions/:id/elicitations/:elicitationId` | `{action:'accept'\|'decline'\|'cancel', content?}` | `{ok:true}` |
| ☆ | `POST /api/sessions/:id/queue?compact=1` | same as prompt | `Session` (queued while running) |
| ☆ | `DELETE /api/sessions/:id/queue/:queueId?compact=1` | — | `Session` |
| ☆ | `POST /api/sessions/:id/steer?compact=1` | same as prompt | `Session` (mid-turn steering) |
| ☆ | `POST /api/sessions/:id/fork?compact=1` | `{upToTurnId?}` | new `Session` |
| ☆ | `POST /api/sessions/:id/rewind?compact=1` | `{upToTurnId}` | `Session` |
| ☆ | `GET /api/sessions/search?q=` | — | `MessageSearchHit[] {sessionId, sessionTitle, workspaceId, turnId, role, snippet, updatedAt}` |
| ☆ | `GET /api/sessions/:id/export` | — | `{filename, markdown}` |
| ☆ | `GET /api/sessions/:id/turns/:turnId/tools/:toolId` | — | `ToolCallDetails {id, output?, diff?, parameters?, error?}` (lazy full detail behind compact) |
| ☆ | `GET /api/sessions/:id/images/:imageId` | — | raw image bytes; safe inline image MIMEs only, else attachment; `ETag "img-<sid>-<iid>"`, `Cache-Control: private, max-age=31536000, immutable`, `Vary: Cookie`, CSP sandbox; 304 on `If-None-Match` |
| ○ | `POST /api/sessions/:id/compact?compact=1` | `{instructions?}` | `Session` |
| ○ | `POST /api/sessions/:id/compaction/reset?compact=1` | `{}` | `Session` |

Note: there is **no** `/api/chat` or SSE stream in the original contract —
prompt is a POST that returns the session, and all streaming is WS events
(§4). The earlier Blood slice's `/api/chat`, `/api/health`, `/api/config`,
`/api/notes` (old shape), `/api/providers`, `/api/quota`, `/api/terminal`,
`/api/files?path=`, `/api/file` do **not** exist in this contract.

### 6.4 Files (two generations, both used)

Legacy (chat attachments / explorer tree; `cwd` = absolute workspace path):

| Pri | Route | Request | Response |
|---|---|---|---|
| ☆ | `GET /api/files/tree?cwd=` | — | `FileTreeNode[] {name,path,type,size?,children?}` |
| ☆ | `GET /api/files/read?cwd=&path=` | — | `{path, content, size, truncated}` |
| ☆ | `POST /api/files/write` | `{cwd, path, content}` | `{path, size}` |
| ★ | `GET /api/files/search?cwd=&q=` | — | `string[]` (paths containing q; composer @-mention) |

File manager (`files-api.ts`; paths relative to `cwd`, must not escape it):

| Pri | Route | Request | Response |
|---|---|---|---|
| ☆ | `GET /api/files/list?cwd=&path=` | — | `{path, entries: FsEntry[]}` `FsEntry{name,path,type:'file'\|'directory',size,mtimeMs,hidden,symlink?}` |
| ☆ | `GET /api/files/open?cwd=&path=` | — | `FsOpenResult {path,name,size,mtimeMs,etag,mime,binary,tooLarge,content}` |
| ☆ | `GET /api/files/preview?path=` | absolute path outside workspace | `FsOpenResult` |
| ☆ | `POST /api/files/save` | `{cwd,path,content,etag?,overwrite?}` | `{path,size,mtimeMs,etag}`; stale etag → conflict error with `code` in body |
| ☆ | `POST /api/files/create` | `{cwd,path,type,content?}` | `201 FsEntry` |
| ☆ | `POST /api/files/rename` | `{cwd,from,to,overwrite?}` | `FsEntry` |
| ☆ | `POST /api/files/delete` | `{cwd,path,confirm:true}` | `{path}` |
| ☆ | `GET\|HEAD /api/files/download?cwd=&path=[&inline=1]` | plain `<a href>`/`<img src>` URL, cookie auth | file bytes (directory → `.zip`); `Content-Disposition`, `Accept-Ranges: bytes` + `Range` → `206`/`416`, nosniff, CSP sandbox |
| ☆ | `GET\|HEAD /api/files/preview/raw?path=[&inline=1]` | absolute external path | same streaming semantics |
| ○ | `POST /api/files/upload/init` | `{cwd,dir,name,size,overwrite}` | `201 {uploadId, chunkSize, maxBytes}` |
| ○ | `PUT /api/files/upload/chunk?cwd=&uploadId=&offset=` | raw bytes (XHR, `withCredentials`, progress) | JSON ack |
| ○ | `GET /api/files/upload/status?cwd=&uploadId=` | — | `{received, size}` |
| ○ | `POST /api/files/upload/finish` | `{cwd,uploadId,overwrite?}` | `FsEntry` |
| ○ | `DELETE /api/files/upload?cwd=&uploadId=` | — | `{ok:true}` |
| ○ | `GET /api/files/stat?cwd=&path=` | server-only (frontend doesn't call it) | entry stat |

File-manager errors carry `{error, code?, …}` — the client surfaces
`code` (e.g. conflict/already-exists) to drive overwrite prompts.

### 6.5 Notes, stats, extensions

| Pri | Route | Request | Response |
|---|---|---|---|
| ☆ | `GET /api/notes?workspaceId=` | — | `{workspaceId, content, updatedAt:number\|null}` (one note doc per workspace) |
| ☆ | `PUT /api/notes` | `{workspaceId, content, baseUpdatedAt?}` | `{workspaceId, content, updatedAt}`; stale base → conflict error |
| ○ | `GET /api/stats[?workspaceId=]` | — | `WorkspaceStats {totalSessions, activeSessions, totalTurns, totalTokens, cacheHitRate, totalToolCalls, byModel[], …}` |
| ☆ | `GET /api/extensions/skills[?cwd=]` | — | `SkillDescriptor[] {id,name,description,source,filePath?,…}` |
| ☆ | `GET /api/extensions/mcp[?cwd=]` | — | `McpServerDescriptor[] {name,transport,commandOrUrl,enabled,source?,…}` |

### 6.6 Providers: Google profiles/sign-in, Claude, OpenAI-compatible

| Pri | Route | Request | Response |
|---|---|---|---|
| ☆ | `GET /api/agy/profiles` | — | `{activeProfileId, profiles: AccountProfileSummary[]}` |
| ☆ | `POST /api/agy/profiles` | `{name, activate?}` | `{profile, activeProfileId, profiles, runtime}` |
| ☆ | `PATCH /api/agy/profiles/:id` | `{name}` | same |
| ☆ | `POST /api/agy/profiles/:id/activate` | `{}` | `{activeProfileId, profiles, runtime}` |
| ☆ | `POST /api/agy/profiles/:id/logout` | `{}` | `{ok, activeProfileId, profiles, runtime}` |
| ☆ | `DELETE /api/agy/profiles/:id` | — | `{ok, activeProfileId, profiles, runtime}` |
| ☆ | `GET /api/agy/signin/status` | — | `GoogleSignInStatus {phase, profileId?, authorizationUrl?, error?, startedAt?, expiresInMs?}` |
| ☆ | `POST /api/agy/signin/start` | `{profileId?}` | `GoogleSignInStatus` (UI shows `authorizationUrl` as a link) |
| ☆ | `POST /api/agy/signin/submit` | `{code}` | `GoogleSignInStatus` |
| ☆ | `POST /api/agy/signin/cancel` | `{}` | `GoogleSignInStatus` |
| ○ | `GET /api/claude` · `POST /api/claude {enabled?,binaryPath?,customModels?,fastMode?}` | | `ClaudeProviderStatus` |
| ○ | `POST /api/claude/install` · `POST /api/claude/install/cancel` · `POST /api/claude/refresh` | `{}` | `ClaudeProviderStatus` |
| ○ | `POST /api/claude/accounts {name}` → `{account, status}` · `PATCH /api/claude/accounts/:id {name}` · `DELETE …/:id` · `POST …/:id/activate` · `POST …/:id/signout` · `POST …/:id/env {name, value:string\|null}` | | `ClaudeProviderStatus` |
| ○ | `GET /api/claude/signin/status` · `POST /api/claude/signin/start {accountId, method}` · `POST /api/claude/signin/submit {code}` · `POST /api/claude/signin/cancel {}` | | `ClaudeSignInStatus` |
| ○ | `GET /api/runtime/openai` | — | `OpenAiProviderPublicConfig` (key never echoed) |
| ○ | `POST /api/runtime/openai` | `{enabled?,name?,baseUrl?,model?,models?,modelCatalog?,autoFetchModels?,fastModel?,apiKey?,extraHeaders?,maxTokens?,sendReasoningEffort?,systemPrompt?,webSearch?,activate?}` | `{openaiProvider, runtime}` |
| ○ | `POST /api/runtime/openai/models` | `{baseUrl?,apiKey?,extraHeaders?,detailed?}` | `{models:string[]}` or with `detailed:true` `{models, catalog, fetchedAt}` |

### 6.7 Advanced (○ — stub honestly until ported)

- **Subagent bridge:** `GET|PUT /api/runtime/subagents` →
  `SubagentBridgeStatus` (PUT also returns `runtime`);
  `GET /api/sessions/:id/subagents` → `{title?, entries, workers}`;
  `GET /api/sessions/:id/subagents/:workerId` → `SubagentWorkerDetail`;
  `POST …/subagents/:workerId/kill {removeWorktree?,deleteBranch?}` →
  `{ok, worker}`.
- **Swarm board:** `GET /api/sessions/:id/swarm` → `SwarmSnapshot`;
  `GET …/swarm/workers/:workerId[?source=]` → `SwarmWorkerDetail`;
  `POST …/swarm/board {source,message?,title?,targetWorker?}`,
  `POST …/swarm/workers {source,name,brief,preset?,role?,workspace?,model?}`,
  `POST …/swarm/workers/:workerId/message {source,message,workerName?,steer?}`,
  `POST …/swarm/workers/:workerId/kill {source,workerName?,removeWorktree?,deleteBranch?}`,
  `POST …/swarm/workers/:workerId/respawn {preset?,workspace?,brief?}`,
  `POST …/swarm/kill-all {removeWorktree?,deleteBranch?}` →
  all `SwarmActionResult`.
- **Secrets:** `GET /api/secrets/pending[?sessionId=]` →
  `PendingSecretRequest[]`; `POST /api/secrets/:requestId/answer`
  `SecretAnswerPayload` → `{status}`; `POST /api/secrets/:requestId/forget-saved
  {env}` → `PendingSecretRequest`. (Boot tolerates failure → `[]`.)
- **SSH hosts:** `GET|POST /api/ssh-hosts` (`SshHost[]` / `SshHost` from
  `SshHostInput`); `PUT|DELETE /api/ssh-hosts/:id`;
  `POST /api/ssh-hosts/:id/test {}` → `SshHostTestResult`;
  `GET /api/ssh-hosts/discover-config` → `SshConfigImportCandidate[]`.

### 6.8 Server-internal (not frontend contract)

The original also runs a localhost OpenAI/Gemini bridge and a builtin-MCP
HTTP endpoint for the agent subprocess, plus ACP JSON-RPC over stdio to
`agy acp` (`packages/shared/src/protocol.ts`). Those are backend-internal;
the frontend never calls them. The Blood backend needs equivalents only
insofar as agent features require them.

## 7. Core checklist (minimum viable backend for the real UI)

1. Static dist serving + SPA fallback + cache headers (§3).
2. Auth status/login/logout + cookie + same-origin mutating check (§2).
3. `GET /api/runtime`, `GET /api/runtime/env`, `GET /api/workspaces`,
   `GET /api/cli-settings`, `GET /api/secrets/pending` (may return `[]`),
   `GET /api/sessions` — well-formed even when empty/stubbed.
4. `POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/:id`,
   `POST …/prompt`, `POST …/cancel`, permission + elicitation resolve.
5. `/ws` with `connected`, `subscribe`, `ping/pong`, and the ★ events:
   `turn:added`, `turn:delta`, `tool:update`, `turn:plan`,
   `turn:finished`, `session:patch/updated/deleted`,
   `permission:requested/resolved`, `elicitation:requested/resolved`.
6. `GET /api/files/search` (@-mentions), then the ☆ file manager,
   notes, profiles/sign-in, quota, terminal-over-WS.

Everything ○ can initially return a well-formed empty/stub payload or a
clean `{error}` — panels degrade, the app still boots and chats.

## 8. Verification of this inventory

Grepped `packages/web/src` for `fetch(`, `WebSocket`, `EventSource`,
`XMLHttpRequest`, and literal `` `/api/…` `` constructions: all network
calls funnel through `lib/api.ts` (`request()` + `HarnessSocket`),
`lib/files-api.ts` (`call()` + URL builders), one XHR upload chunk
(`components/files/useUploads.ts` → `PUT /api/files/upload/chunk`), one
image URL builder (`ChatTimeline.tsx` → `GET /api/sessions/:id/images/:id`),
download/preview `<a href>`/`<img src>` URLs from `files-api.ts`, and a
`fetch('/')` stale-build probe (`lib/lazy-retry.ts`). No `EventSource`,
no service worker, no other origins except Google Fonts in `index.html`.
Every route above was cross-checked against the server's route table in
`packages/server/src/index.ts` / `file-routes.ts`; the only server route
the frontend never calls is `GET /api/files/stat` (plus the
`/api/runtime/driver` alias).

## 9. Frontend build (verified 2026-12-31)

- Build: `scripts/build-web.sh` stages a copy of the original repo
  (root manifests + `packages/` + `tools/`) under
  `~/workspace/.tmp-ui-build` (never modifies `~/workspace/graviton`),
  `npm ci` with `TMPDIR`/npm-cache under `~/workspace` (`/tmp` is 512 MB),
  builds `@graviton/shared` (tsc) then `@graviton/web` (Vite 6).
  Node 24 / npm 10 in this environment; install added 215 packages.
- Result: **30 files, 1.4 MB** total dist (index.html 1.7 kB; JS+CSS
  assets ~1.27 MB, ~307 kB gzipped JS). Lazy chunks per panel
  (Settings 160 kB, FileExplorer 35 kB, Swarm 39 kB, …), vendor splits
  react/icons/openui-engine. No env vars or `base` config: absolute
  `/assets/…` paths, API/WS same-origin — the Blood server just serves
  the dist at `/` and implements §§2–6 on the same origin/port.
  `GRAVITON_CLEAN_DIST=1` disables the retain-previous-assets plugin for
  reproducible clean builds (otherwise up to 6 generations of hashed
  assets accumulate in `dist/assets`).
- Vendoring recommendation: **practical and preferred.** 1.4 MB / 30
  files can be committed as `web-dist/` in graviton-blood (hashed names
  churn per frontend change, but that's the price of a self-contained
  binary/repo) or produced by `scripts/build-web.sh` in CI/release and
  embedded/served from disk. Decide at integration; this branch
  deliberately does not commit `node_modules` or the dist.

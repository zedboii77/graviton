import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * A configurable fake `agy`. It records everything it observes as JSON lines in `<dir>/fake-agy.log`:
 *   { kind: 'spawn', args, env }          one per process start
 *   { kind: 'rpc', method, params }       every JSON-RPC request the client sends
 *   { kind: 'login-input', line }         what `agy acp --login` read from stdin
 *
 * Behavior is driven by env vars so tests can pass them through the driver's `baseEnv`:
 *   FAKE_AGY_LOG   path of the log file (required)
 *   FAKE_AGY_CAPS  JSON for initialize's agentCapabilities (default {})
 *   FAKE_AGY_ERROR JSON {method, code, message}: answer that method with an error
 *   FAKE_AGY_LOGIN_CODE  the code `--login` accepts (default 'good-code')
 */
export const FAKE_AGY_SCRIPT = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const logFile = process.env.FAKE_AGY_LOG;
const log = (entry) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n'); };

if (args[0] === '--version') { console.log('agy 1.5.14-test'); process.exit(0); }
const emitUsage = () => {
  if (process.env.FAKE_AGY_USAGE_ERR) {
    console.error(process.env.FAKE_AGY_USAGE_ERR);
    process.exit(1);
  }
  if (process.env.FAKE_AGY_USAGE) {
    console.log(process.env.FAKE_AGY_USAGE);
    process.exit(0);
  }
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.92, reset_time: '2026-12-03T12:00:00Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.75, reset_time: '2026-11-27T07:00:00Z' },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
};
if (args[0] === 'usage') {
  log({ kind: 'spawn', args, env: process.env, cwd: process.cwd() });
  if (process.env.FAKE_AGY_USAGE_SUBCMD_UNSUPPORTED === '1') {
    console.error('Unknown command: usage');
    process.exit(2);
  }
  emitUsage();
}
if (args[0] === '-p' && args[1] === '/usage') {
  log({ kind: 'spawn', args, env: process.env, cwd: process.cwd() });
  emitUsage();
}
if (args[0] !== 'acp') process.exit(args[0] === 'models' ? 1 : 0);
if (args.includes('--help')) process.exit(0);

log({ kind: 'spawn', args, env: process.env, cwd: process.cwd() });

if (args.includes('--login')) {
  const state = 'state-' + process.pid;
  console.log('Starting sign-in...');
  console.log('https://accounts.google.com/o/oauth2/auth?client_id=x&response_type=code&redirect_uri=' +
    encodeURIComponent('https://antigravity.google/oauth-callback') + '&state=' + state);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    log({ kind: 'login-input', line });
    if (line === (process.env.FAKE_AGY_LOGIN_CODE || 'good-code')) process.exit(0);
    process.exit(3);
  });
  rl.on('close', () => process.exit(4));
} else {
  const caps = JSON.parse(process.env.FAKE_AGY_CAPS || '{}');
  const forced = process.env.FAKE_AGY_ERROR ? JSON.parse(process.env.FAKE_AGY_ERROR) : undefined;
  const extraSession = process.env.FAKE_AGY_SESSION_NEW ? JSON.parse(process.env.FAKE_AGY_SESSION_NEW) : undefined;
  const usageUpdate = process.env.FAKE_AGY_USAGE_UPDATE ? JSON.parse(process.env.FAKE_AGY_USAGE_UPDATE) : undefined;
  const promptEmit = process.env.FAKE_AGY_PROMPT_EMIT ? JSON.parse(process.env.FAKE_AGY_PROMPT_EMIT) : undefined;
  const loadReplay = process.env.FAKE_AGY_LOAD_REPLAY === '1';
  const failFirstPrompt32002 = process.env.FAKE_AGY_FAIL_FIRST_PROMPT_32002 === '1';
  const createProbeDb = process.env.FAKE_AGY_CREATE_PROBE_DB === '1';
  const steerMode = process.env.FAKE_AGY_STEER_MODE || '';
  const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
  const SESSION = process.env.FAKE_AGY_SESSION_ID || 'fake-sess-1';
  let pendingElicitation = null;
  let pendingSteerPromptId = null;
  let pendingPermReq = null;
  const markerPath = process.env.FAKE_AGY_32002_MARKER;
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method) log({ kind: 'rpc', id: msg.id, method: msg.method, params: msg.params });
    if (!msg.method && 'id' in msg && pendingPermReq && msg.id === pendingPermReq.reqId) {
      log({ kind: 'client-response', id: msg.id, result: msg.result, error: msg.error });
      const activeId = pendingPermReq.promptId;
      pendingPermReq = null;
      pendingSteerPromptId = activeId;
      send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'tool_call_update', toolCallId: 'fc-perm-1', status: 'in_progress' } } });
      setTimeout(() => {
        const finalId = pendingSteerPromptId;
        pendingSteerPromptId = null;
        send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'tool_call_update', toolCallId: 'fc-perm-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'perm tool done' } }] } } });
        send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-perm-ok' } } } });
        if (finalId !== null) send({ id: finalId, result: { stopReason: 'end_turn', usage: { inputTokens: 150, outputTokens: 25, totalTokens: 175 } } });
      }, 120);
      return;
    }
    if (!msg.method && 'id' in msg && pendingElicitation && msg.id === pendingElicitation.reqId) {
      log({ kind: 'client-response', id: msg.id, result: msg.result, error: msg.error });
      const { promptId } = pendingElicitation;
      pendingElicitation = null;
      send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'elicited:' + JSON.stringify(msg.result) } } } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
      return;
    }
    if (forced && msg.method === forced.method) {
      send({ id: msg.id, error: { code: forced.code, message: forced.message } });
      return;
    }
    switch (msg.method) {
      case 'initialize':
        send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' }, agentCapabilities: caps } });
        break;
      case 'session/new': {
        if (createProbeDb && process.env.GEMINI_HOME) {
          const acpDir = process.env.GEMINI_HOME + '/antigravity-acp';
          fs.mkdirSync(acpDir + '/conversations', { recursive: true });
          fs.writeFileSync(acpDir + '/conversations/' + SESSION + '.db', 'sqlite');
          fs.mkdirSync(acpDir + '/brain/' + SESSION, { recursive: true });
          fs.writeFileSync(acpDir + '/brain/' + SESSION + '/meta.txt', 'probe');
        }
        send({ id: msg.id, result: { sessionId: SESSION, modes: { availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept Edits' }, { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] }, ...(extraSession || {}) } });
        break;
      }
      case 'session/fork': {
        const forkedId = 'fork-' + (msg.params?.sessionId || SESSION);
        send({ id: msg.id, result: { sessionId: forkedId, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept Edits' }, { id: 'plan', name: 'Plan' }] } } });
        break;
      }
      case 'session/load': {
        if (loadReplay) {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED_OLD_TEXT' } } } });
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'replay-tc-1', kind: 'read', title: 'Replayed read', status: 'completed' } } });
        }
        send({ id: msg.id, result: { modes: { availableModes: [{ id: 'default', name: 'Default' }] } } });
        break;
      }
      case 'session/resume':
        send({ id: msg.id, result: { modes: { availableModes: [{ id: 'default', name: 'Default' }] } } });
        break;
      case 'session/prompt': {
        if (steerMode === 'handoff') {
          if (pendingSteerPromptId === null) {
            pendingSteerPromptId = msg.id;
            send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part1 ' } } } });
            send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'tool_call', toolCallId: 'fc-steer-1', kind: 'command', title: 'Run slow test', status: 'in_progress', rawInput: { CommandLine: 'npm test' } } } });
            break;
          }
          // Mirror real agy acp 1.5.26 wire behavior: immediately resolve P1 with end_turn + Call #1 usage,
          // then let the in-flight tool finish cleanly and resolve P2 with Call #2 usage.
          const prevId = pendingSteerPromptId;
          pendingSteerPromptId = msg.id;
          send({ id: prevId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } });
          const steeredText = (msg.params?.prompt?.[0]?.text) || '';
          setTimeout(() => {
            if (pendingSteerPromptId !== msg.id) return;
            pendingSteerPromptId = null;
            send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'tool_call_update', toolCallId: 'fc-steer-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'TOOL_OK' } }] } } });
            send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered:' + steeredText } } } });
            send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 15, totalTokens: 215 } } });
          }, 40);
          break;
        }
        if (steerMode === 'permission') {
          if (pendingPermReq) {
            send({ id: msg.id, error: { code: -32603, message: "Can't add this prompt to session " + SESSION + ": the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again" } });
            break;
          }
          if (pendingSteerPromptId !== null) {
            const prevId = pendingSteerPromptId;
            pendingSteerPromptId = msg.id;
            send({ id: prevId, result: { stopReason: 'end_turn' } });
            break;
          }
          pendingPermReq = { reqId: 777, promptId: msg.id };
          send({ method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'tool_call', toolCallId: 'fc-perm-1', kind: 'command', title: 'Needs approval', status: 'pending' } } });
          send({ id: 777, method: 'session/request_permission', params: { sessionId: SESSION, toolCall: { toolCallId: 'fc-perm-1', kind: 'command', title: 'Needs approval' }, options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }] } });
          break;
        }
        if (failFirstPrompt32002 && markerPath && !fs.existsSync(markerPath)) {
          fs.writeFileSync(markerPath, 'failed-once');
          send({ id: msg.id, error: { code: -32002, message: 'Session not found' } });
          break;
        }
        if (Array.isArray(promptEmit)) {
          for (const item of promptEmit) {
            if (item.method === 'elicitation/create') {
              pendingElicitation = { reqId: item.id || 999, promptId: msg.id };
              send({ id: pendingElicitation.reqId, method: 'elicitation/create', params: item.params });
              return;
            }
            send(item);
          }
        }
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        if (usageUpdate && typeof usageUpdate.size === 'number') {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used: usageUpdate.used ?? 1000, size: usageUpdate.size } } });
        }
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        break;
      }
      case 'logout':
        send({ id: msg.id, result: {} });
        break;
      default:
        if (msg.id !== undefined) send({ id: msg.id, result: {} });
    }
  });
}
`;

export async function writeFakeAgy(dir: string, name = 'fake-agy.mjs'): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, FAKE_AGY_SCRIPT, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

export interface FakeAgyLogEntry {
  kind: 'spawn' | 'rpc' | 'login-input' | 'client-response';
  id?: number | string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
  line?: string;
}

export async function readFakeAgyLog(logPath: string): Promise<FakeAgyLogEntry[]> {
  try {
    const raw = await readFile(logPath, 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as FakeAgyLogEntry);
  } catch {
    return [];
  }
}

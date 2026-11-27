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
if (args[0] === '-p' && args[1] === '/usage') {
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
  const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
  const SESSION = 'fake-sess-1';
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method) log({ kind: 'rpc', method: msg.method, params: msg.params });
    if (forced && msg.method === forced.method) {
      send({ id: msg.id, error: { code: forced.code, message: forced.message } });
      return;
    }
    switch (msg.method) {
      case 'initialize':
        send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' }, agentCapabilities: caps } });
        break;
      case 'session/new':
        send({ id: msg.id, result: { sessionId: SESSION, modes: { availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }] }, ...(extraSession || {}) } });
        break;
      case 'session/load':
      case 'session/resume':
        send({ id: msg.id, result: { modes: { availableModes: [{ id: 'default', name: 'Default' }] } } });
        break;
      case 'session/prompt': {
        const text = (msg.params.prompt || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        if (usageUpdate && typeof usageUpdate.size === 'number') {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used: usageUpdate.used ?? 1000, size: usageUpdate.size } } });
        }
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        break;
      }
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
  kind: 'spawn' | 'rpc' | 'login-input';
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  method?: string;
  params?: Record<string, unknown>;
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

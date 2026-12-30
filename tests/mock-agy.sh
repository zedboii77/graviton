#!/usr/bin/env node
// Mock `agy acp` for smoke tests: NDJSON ACP (JSON-RPC 2.0) over stdio.
// Named .sh per the workstream brief; executed directly via its shebang.
// Behavior is keyed by prompt text:
//   (default)      thought + plan + tool_call(diff) + deltas + usage, end_turn
//   "permission"   tool_call + session/request_permission; echoes the decision
//   "elicit"       elicitation/create (form); echoes the answer
//   "slow"         one delta, then waits for session/cancel -> cancelled
//   "crash"        exits mid-prompt (restart-on-crash smoke)
// Set MOCK_AGY_LOG=/path to append spawn/rpc JSON lines for assertions.
const fs = require('fs');
const readline = require('readline');

const logFile = process.env.MOCK_AGY_LOG;
const log = (entry) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\n'); };
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const chunk = (sessionId, kind, text) =>
  update(sessionId, { sessionUpdate: kind, content: { type: 'text', text } });

log({ kind: 'spawn', pid: process.pid, args: process.argv.slice(2) });

let sessionCounter = 0;
let pendingPermission = null; // { reqId, promptId, sessionId }
let pendingElicitation = null;
const slowPrompts = new Map(); // sessionId -> { promptId, timer } (multi-session swarm)

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method) log({ kind: 'rpc', id: msg.id, method: msg.method, params: msg.params });

  // Client responses to our requests.
  if (!msg.method && 'id' in msg && pendingPermission && msg.id === pendingPermission.reqId) {
    log({ kind: 'client-response', id: msg.id, result: msg.result, error: msg.error });
    const { promptId, sessionId } = pendingPermission;
    pendingPermission = null;
    const outcome = (msg.result && msg.result.outcome) || {};
    const allowed = outcome.outcome === 'selected' && String(outcome.optionId || '').startsWith('allow');
    update(sessionId, {
      sessionUpdate: 'tool_call_update', toolCallId: 'mock-perm-1',
      status: allowed ? 'completed' : 'failed',
      content: [{ type: 'content', content: { type: 'text', text: allowed ? 'perm tool done' : 'perm tool denied' } }],
    });
    chunk(sessionId, 'agent_message_chunk',
      `decision:${outcome.outcome || 'none'}:${outcome.optionId || ''}`);
    send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
    return;
  }
  if (!msg.method && 'id' in msg && pendingElicitation && msg.id === pendingElicitation.reqId) {
    log({ kind: 'client-response', id: msg.id, result: msg.result, error: msg.error });
    const { promptId, sessionId } = pendingElicitation;
    pendingElicitation = null;
    chunk(sessionId, 'agent_message_chunk', 'elicited:' + JSON.stringify(msg.result || {}));
    send({ id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }

  switch (msg.method) {
    case 'initialize':
      send({ id: msg.id, result: {
        protocolVersion: 1,
        agentInfo: { name: 'Mock Antigravity ACP', version: '0.0.0-mock' },
        agentCapabilities: { loadSession: false },
        authMethods: [{ id: 'oauth-personal', name: 'Google' }],
      } });
      break;
    case 'authenticate':
      send({ id: msg.id, result: {} });
      break;
    case 'session/new': {
      sessionCounter += 1;
      const sessionId = `mock-sess-${sessionCounter}`;
      send({ id: msg.id, result: {
        sessionId,
        modes: { currentModeId: 'default', availableModes: [
          { id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept Edits' },
          { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] },
        models: { currentModelId: 'mock-model', availableModels: [{ modelId: 'mock-model', name: 'Mock Model' }] },
      } });
      break;
    }
    case 'session/cancel': {
      log({ kind: 'cancel', params: msg.params });
      const slow = msg.params && slowPrompts.get(msg.params.sessionId);
      if (slow) {
        clearTimeout(slow.timer);
        const { promptId } = slow;
        const sessionId = msg.params.sessionId;
        slowPrompts.delete(sessionId);
        chunk(sessionId, 'agent_message_chunk', 'cancelled-ok');
        send({ id: promptId, result: { stopReason: 'cancelled' } });
      }
      break;
    }
    case 'session/prompt': {
      const sessionId = msg.params.sessionId;
      const text = ((msg.params.prompt || []).map((b) => b.text || '').join(' '));
      if (text.includes('crash')) {
        chunk(sessionId, 'agent_message_chunk', 'before-crash');
        setTimeout(() => process.exit(3), 30);
        break;
      }
      if (text.includes('slow')) {
        chunk(sessionId, 'agent_message_chunk', 'slow-start');
        const timer = setTimeout(() => {
          const cur = slowPrompts.get(sessionId);
          if (cur && cur.promptId === msg.id) {
            slowPrompts.delete(sessionId);
            chunk(sessionId, 'agent_message_chunk', 'slow-finished');
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
          }
        }, 30000);
        slowPrompts.set(sessionId, { promptId: msg.id, timer });
        break;
      }
      if (text.includes('permission')) {
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'mock-perm-1', kind: 'execute',
          title: 'Run mock command', status: 'pending', rawInput: { CommandLine: 'echo mock' } });
        pendingPermission = { reqId: 777, promptId: msg.id, sessionId };
        send({ id: 777, method: 'session/request_permission', params: {
          sessionId,
          toolCall: { toolCallId: 'mock-perm-1', kind: 'execute', title: 'Run mock command',
            rawInput: { CommandLine: 'echo mock' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        } });
        break;
      }
      if (text.includes('elicit')) {
        pendingElicitation = { reqId: 778, promptId: msg.id, sessionId };
        send({ id: 778, method: 'elicitation/create', params: {
          sessionId, elicitationId: 'mock-elic-1', mode: 'form',
          message: 'Mock needs a name',
          requestedSchema: { type: 'object', required: ['name'], properties: {
            name: { type: 'string', title: 'Name' },
            count: { type: 'integer', title: 'Count' },
          } },
        } });
        break;
      }
      chunk(sessionId, 'agent_thought_chunk', 'thinking about it');
      update(sessionId, { sessionUpdate: 'plan', entries: [
        { content: 'Inspect workspace', status: 'completed', priority: 'high' },
        { content: 'Edit file', status: 'in_progress', priority: 'medium' },
        { content: 'Run tests', status: 'pending', priority: 'low' },
      ] });
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'mock-tool-1', kind: 'edit',
        title: 'Edit hello.txt', status: 'in_progress', rawInput: { TargetFile: 'hello.txt' },
        content: [{ type: 'diff', path: 'hello.txt', oldText: 'hello\n', newText: 'hello mock\n' }] });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'mock-tool-1', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'edited hello.txt' } }] });
      chunk(sessionId, 'agent_message_chunk', `mock pid=${process.pid} session=${sessionId}: Hello `);
      chunk(sessionId, 'agent_message_chunk', 'from mock');
      update(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 100000 });
      send({ id: msg.id, result: { stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } });
      break;
    }
    default:
      if (msg.id !== undefined) send({ id: msg.id, result: {} });
  }
});

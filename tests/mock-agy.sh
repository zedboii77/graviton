#!/usr/bin/env node
// Mock `agy acp` for smoke tests: NDJSON ACP (JSON-RPC 2.0) over stdio.
// Named .sh per the workstream brief; executed directly via its shebang.
// Behavior is keyed by prompt text:
//   (default)      thought + plan + tool_call(diff) + deltas + usage, end_turn
//   "permission"   tool_call + session/request_permission; echoes the decision
//   "elicit"       elicitation/create (form); echoes the answer
//   "slow"         one delta, then waits for session/cancel -> cancelled
//   "[long work]"  like agy: another prompt ends this one early (usage 10/1)
//                  and is answered 700 ms later; "[long work] ask" first asks
//                  for permission and refuses other prompts meanwhile
//   "crash"        exits mid-prompt (restart-on-crash smoke)
//   "bigcontext"   usage_update at 90% (auto-compaction trigger)
//   "overflow-once" first prompt per session errors context-overflow
//   "/compact ..." summary chunk + usage_update shrinks to 500
//                  (MOCK_AGY_COMPACT_FAIL=1 -> unknown-command error)
//   "[bridge-trimmed]..." summary chunk + usage shrinks to 600
// MOCK_AGY_MCP_HTTP=0 advertises stdio-only MCP (pre-1.6 agy).
// session/new advertises models/modes/configOptions + available commands;
// session/set_mode, session/set_model, session/set_config_option supported
// (unknown model/mode/config value -> JSON-RPC error). A concurrent
// session/prompt (steer) is answered like a normal prompt.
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

// `agy --version`, `agy update` and `agy models`, kept in MOCK_AGY_HOME.
const versionFile = process.env.MOCK_AGY_HOME && `${process.env.MOCK_AGY_HOME}/version`;
if (versionFile && process.argv[2] !== 'acp') {
  if (process.argv[2] === '--version') console.log(`agy ${fs.readFileSync(versionFile, 'utf8')}`);
  if (process.argv[2] === 'update') fs.writeFileSync(versionFile, '2.0.0');
  // An agy without `usage`: the older question answers with a table.
  if (process.argv[2] === 'usage') { console.error('Error: unknown command "usage"'); process.exit(1); }
  if (process.argv[2] === '-p') {
    fs.appendFileSync(`${process.env.MOCK_AGY_HOME}/asked`, `${process.env.HOME}\n`);
    setTimeout(() => { console.log(JSON.stringify({ status: 'SUCCESS', response: 'Gemini 4\tWeekly limit\t40%\nGemini 4\t5-hour limit\t75%\t2030-01-01T00:00:00Z' })); process.exit(0); }, 1200);
    return;
  }
  if (process.argv[2] === 'models') console.log('Available models\n  cli-1-low   Cli One (Low)\n  cli-1-high  Cli One (High)');
  process.exit(0);
}

let sessionCounter = 0;
let pendingPermission = null; // { reqId, promptId, sessionId }
let pendingElicitation = null;
const sessionState = new Map(); // sessionId -> { model, mode, effort }
const MODELS = [
  { modelId: 'mock-model', name: 'Mock Model', description: 'Default mock model' },
  { modelId: 'mock-model-fast', name: 'Mock Fast', description: 'Faster mock model' },
];
// MOCK_AGY_MODELS=variants lists one model once per effort; none names none.
const SHAPE = process.env.MOCK_AGY_MODELS;
if (SHAPE === 'variants') {
  MODELS.push({ modelId: 'fam-1-low', name: 'Fam 1 (Low)' }, { modelId: 'fam-1-high', name: 'Fam 1 (High)' });
}
const modelList = SHAPE === 'none' ? [] : MODELS;
const modelOptions = () => SHAPE === 'variants'
  ? [{ value: 'mock-model', name: 'Mock Model' }, { value: 'fam-1', name: 'Fam 1' }]
  : modelList.map((m) => ({ value: m.modelId, name: m.name, description: m.description }));
const MODES = [
  { id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' },
];
const configOptionsFor = (st) => ([
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: SHAPE === 'none' ? '' : st.model,
    options: modelOptions() },
  { id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: st.effort,
    options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
]);
const slowPrompts = new Map(); // sessionId -> { promptId, timer } (multi-session swarm)
let overflowDone = false;
const longWork = new Map(); // sessionId -> { promptId, asking, timer }
const HANDED = { inputTokens: 10, outputTokens: 1, totalTokens: 11 };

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
    if (longWork.has(sessionId)) {
      longWork.get(sessionId).asking = false;
      chunk(sessionId, 'agent_message_chunk', 'allowed ');
      return;
    }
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
        agentInfo: { name: 'Mock Antigravity ACP', version: versionFile ? fs.readFileSync(versionFile, 'utf8') : '0.0.0-mock' },
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: process.env.MOCK_AGY_MCP_HTTP !== '0', sse: false, stdio: true }, ...(process.env.MOCK_AGY_APPEND ? { _meta: { antigravity: { systemPrompt: { append: true } } }, sessionCapabilities: { resume: {}, fork: {}, close: {}, additionalDirectories: {} } } : {}) },
        authMethods: [{ id: 'oauth-personal', name: 'Google' }],
      } });
      break;
    case 'authenticate':
      send({ id: msg.id, result: {} });
      break;
    case 'session/new': {
      sessionCounter += 1;
      const sessionId = `mock-sess-${sessionCounter}`;
      const st = { model: 'mock-model', mode: 'default', effort: 'medium' };
      sessionState.set(sessionId, st);
      send({ id: msg.id, result: {
        sessionId,
        modes: { currentModeId: st.mode, availableModes: MODES },
        ...(SHAPE === 'none' ? {} : { models: { currentModelId: st.model, availableModels: modelList } }),
        configOptions: configOptionsFor(st),
        availableCommands: [
          { name: 'compact', description: 'Compact conversation context' },
          { name: 'plan', description: 'Plan mode' },
        ],
      } });
      setTimeout(() => {
        update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [
          { name: 'compact', description: 'Compact conversation context' },
          { name: 'plan', description: 'Plan mode' },
          { name: 'mock-cmd', description: 'Mock command' },
        ] });
        update(sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptionsFor(st) });
      }, 15);
      break;
    }
    case 'session/resume': case 'session/close':
      send({ id: msg.id, result: {} });
      break;
    case 'session/fork':
      sessionState.set(`${msg.params.sessionId}-copy`, { ...sessionState.get(msg.params.sessionId) });
      send({ id: msg.id, result: { sessionId: `${msg.params.sessionId}-copy` } });
      break;
    case 'session/set_mode': {
      const st = sessionState.get(msg.params.sessionId);
      if (!st || !MODES.some((m) => m.id === msg.params.modeId)) {
        send({ id: msg.id, error: { code: -32602, message: 'unknown mode' } });
        break;
      }
      st.mode = msg.params.modeId;
      update(msg.params.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: st.mode });
      send({ id: msg.id, result: {} });
      break;
    }
    case 'session/set_model': {
      const st = sessionState.get(msg.params.sessionId);
      if (!st || !MODELS.some((m) => m.modelId === msg.params.modelId)) {
        send({ id: msg.id, error: { code: -32602, message: 'unknown model' } });
        break;
      }
      st.model = msg.params.modelId;
      send({ id: msg.id, result: { configOptions: configOptionsFor(st) } });
      break;
    }
    case 'session/set_config_option': {
      const st = sessionState.get(msg.params.sessionId);
      const { configId, value } = msg.params;
      const ok = st && ((configId === 'model' && modelOptions().some((m) => m.value === value))
        || (configId === 'thought_level' && ['low', 'medium', 'high'].includes(value)));
      if (!ok) {
        send({ id: msg.id, error: { code: -32602, message: 'unknown config option value' } });
        break;
      }
      if (configId === 'model') st.model = value; else st.effort = value;
      update(msg.params.sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptionsFor(st) });
      send({ id: msg.id, result: { configOptions: configOptionsFor(st) } });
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
      const blocks = msg.params.prompt || [];
      const text = blocks.map((b) => b.text || (b.resource && b.resource.text) || '').join(' ');
      const imageBlocks = blocks.filter((b) => b.type === 'image');
      const linkBlocks = blocks.filter((b) => b.type === 'resource_link');
      const resourceBlocks = blocks.filter((b) => b.type === 'resource');
      const work = longWork.get(sessionId);
      if (work && work.asking) {
        send({ id: msg.id, error: { code: -32603, message: 'session is waiting for a permission' } });
        break;
      }
      if (work || text.includes('[long work]')) {
        if (work) {
          clearTimeout(work.timer);
          send({ id: work.promptId, result: { stopReason: 'end_turn', usage: HANDED } });
        } else {
          chunk(sessionId, 'agent_message_chunk', 'working ');
        }
        const now = { promptId: msg.id, asking: text.includes('[long work] ask') };
        now.timer = work && setTimeout(() => {
          longWork.delete(sessionId);
          chunk(sessionId, 'agent_message_chunk', `answer to: ${text}`);
          send({ id: msg.id, result: { stopReason: 'end_turn', usage: HANDED } });
        }, 700);
        longWork.set(sessionId, now);
        if (now.asking) {
          pendingPermission = { reqId: '779', promptId: msg.id, sessionId };
          send({ id: '779', method: 'session/request_permission', params: { sessionId,
            toolCall: { toolCallId: 'mock-perm-2', kind: 'execute', title: 'Run', rawInput: { CommandLine: 'echo' } },
            options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }] } });
        }
        break;
      }
      if (text.includes('[edit then overflow]')) {
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'mock-of-1', kind: 'edit', title: 'Edit', status: 'completed' });
        send({ id: msg.id, error: { code: -32000, message: 'prompt is too long: 215432 tokens > 200000 maximum' } });
        break;
      }
      if (text.includes('[two thoughts]')) {
        chunk(sessionId, 'agent_thought_chunk', 'first ');
        chunk(sessionId, 'agent_thought_chunk', 'plan');
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'mock-th-1', kind: 'read', title: 'Read', status: 'in_progress' });
        setTimeout(() => {
          update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'mock-th-1', status: 'completed' });
          chunk(sessionId, 'agent_thought_chunk', 'second');
          chunk(sessionId, 'agent_message_chunk', 'done');
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }, 150);
        break;
      }
      if (text.includes('overflow-once') && !overflowDone
          && !text.includes('[bridge-trimmed]') && !text.includes('graviton-handoff')) {
        overflowDone = true;
        send({ id: msg.id, error: { code: -32000, message: 'prompt is too long: 215432 tokens > 200000 maximum' } });
        break;
      }
      if (text.includes('[bridge-trimmed]')) {
        chunk(sessionId, 'agent_message_chunk', 'bridge-summary: trimmed history internalized');
        update(sessionId, { sessionUpdate: 'usage_update', used: 600, size: 100000 });
        send({ id: msg.id, result: { stopReason: 'end_turn',
          usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48 } } });
        break;
      }
      if (text.trim().startsWith('/compact')) {
        if (process.env.MOCK_AGY_COMPACT_FAIL === '1') {
          send({ id: msg.id, error: { code: -32601, message: 'unknown command: compact unsupported' } });
          break;
        }
        chunk(sessionId, 'agent_message_chunk', 'compact-summary: preserved goal, decisions, files');
        update(sessionId, { sessionUpdate: 'usage_update', used: 500, size: 100000 });
        send({ id: msg.id, result: { stopReason: 'end_turn',
          usage: { inputTokens: 50, outputTokens: 10, thinkingTokens: 2, cacheReadTokens: 5, totalTokens: 60 } } });
        break;
      }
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
        pendingPermission = { reqId: '777', promptId: msg.id, sessionId };
        send({ id: '777', method: 'session/request_permission', params: {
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
      if (text.includes('[subagent]')) {
        update(sessionId, { sessionUpdate: 'subagent_update', sessionId: 'child-1', typeName: 'research', role: 'Look around', status: 'running' });
        update(sessionId, { sessionUpdate: 'subagent_update', sessionId: 'child-1', status: 'completed', summary: 'Found it' });
        chunk(sessionId, 'agent_message_chunk', 'subagent done');
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      if (text.includes('elicit')) {
        pendingElicitation = { reqId: '778', promptId: msg.id, sessionId };
        send({ id: '778', method: 'elicitation/create', params: {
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
      if (text.includes('graviton-handoff')) {
        chunk(sessionId, 'agent_message_chunk', 'handoff-seen ');
      }
      chunk(sessionId, 'agent_message_chunk', `mock pid=${process.pid} session=${sessionId}: Hello `);
      chunk(sessionId, 'agent_message_chunk', 'from mock');
      if (imageBlocks.length || linkBlocks.length || resourceBlocks.length) {
        chunk(sessionId, 'agent_message_chunk',
          ` blocks:images=${imageBlocks.map((b) => b.mimeType + ':' + String(b.data || '').length).join(',')}` +
          ` links=${linkBlocks.map((b) => b.name).join(',')}` +
          ` resources=${resourceBlocks.map((b) => b.resource.uri).join(',')}`);
      }
      const big = text.includes('bigcontext');
      update(sessionId, { sessionUpdate: 'usage_update', used: big ? 90000 : 1234, size: 100000,
        usage: { inputTokens: 100, outputTokens: 20, thinkingTokens: 3, cacheReadTokens: 7, totalTokens: 120 } });
      send({ id: msg.id, result: { stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 20, thinkingTokens: 3, cacheReadTokens: 7, totalTokens: 120 } } });
      break;
    }
    default:
      if (msg.id !== undefined) send({ id: msg.id, result: {} });
  }
});

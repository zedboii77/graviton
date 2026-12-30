// Mock Claude CLI. Speaks the parts of the stream-json control protocol
// that Graviton uses. What it does depends on words in the prompt. The
// sign-in is a marker file in the config folder, as with the real CLI.
const fs = require('fs'), os = require('os'), path = require('path'), rl = require('readline');
const args = process.argv.slice(2);
const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const mark = path.join(dir, '.mock-signed-in');
const log = (o) => process.env.MOCK_CLAUDE_LOG && fs.appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify(o) + '\n');
const arg = (n) => (args.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
log({ args });

if (args[0] === '--version') { console.log(`${process.env.MOCK_CLAUDE_VERSION || '2.1.327'} (Claude Code)`); process.exit(0); }
if (args[0] === 'install') process.exit(0);
if (args[0] === 'auth') {
  if (args[1] === 'status') {
    const loggedIn = fs.existsSync(mark);
    console.log(JSON.stringify({ loggedIn, apiProvider: 'firstParty', ...(loggedIn ? { subscriptionType: 'team', email: 'mock@example.com' } : {}) }));
  } else if (args[1] === 'logout') { fs.rmSync(mark, { force: true }); console.log('Signed out.'); }
  else if (args[1] === 'login') {
    console.log('To sign in, open this link:\nhttps://claude.ai/oauth/authorize?mock=1');
    process.stdout.write('Paste the code here: ');
    rl.createInterface({ input: process.stdin }).once('line', (code) => {
      if (code.trim() !== 'mock-code-123') { console.error('Invalid code.'); process.exit(1); }
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(mark, ''); console.log('Signed in.'); process.exit(0);
    });
  }
} else chat();

function chat() {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const resume = arg('resume');
  if (resume === 'lost') { out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: lost'] }); process.exit(1); }
  const session = resume || `mock-${process.pid}-${Date.now()}`;
  let model = arg('model'), mode = arg('permission-mode'), n = 0, stopped = false, busy = false, steer = [];
  const queue = [], asks = new Map(), once = new Set();
  const usage = { input_tokens: 4, cache_creation_input_tokens: 2, cache_read_input_tokens: 4, output_tokens: 5, output_tokens_details: { thinking_tokens: 2 } };
  const ev = (event, parent) => out({ type: 'stream_event', session_id: session, parent_tool_use_id: parent || null, event });
  const ask = (request) => new Promise((resolve) => { const id = `ask-${++n}`; asks.set(id, resolve); out({ type: 'control_request', request_id: id, request }); });
  const begin = () => ev({ type: 'message_start', message: { id: `msg-${++n}`, model: 'claude-mock-1', usage: { input_tokens: 4, cache_creation_input_tokens: 2, cache_read_input_tokens: 4, output_tokens: 1 } } });
  const say = (text) => { ev({ type: 'content_block_start', content_block: { type: 'text' } }); ev({ type: 'content_block_delta', delta: { type: 'text_delta', text } }); };
  const think = (thinking) => ev({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking } });
  const tool = (name, input, parent) => { const id = `tool-${++n}`; out({ type: 'assistant', session_id: session, parent_tool_use_id: parent || null, message: { id: `msg-${n}`, content: [{ type: 'tool_use', id, name, input }] } }); return id; };
  const done = (id, content, extra = {}, bad = false) => out({ type: 'user', session_id: session, parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: bad }] }, tool_use_result: extra });
  const permit = (tool_name, input, id, more = {}) => ask({ subtype: 'can_use_tool', tool_name, input, tool_use_id: id, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: tool_name }], behavior: 'allow', destination: 'localSettings' }], ...more });

  async function turn(message) {
    busy = true; stopped = false; steer = [];
    const content = message.message.content;
    const prompt = typeof content === 'string' ? content : content.map((b) => b.text || `[${b.type}]`).join('\n');
    log({ prompt, model, mode, blocks: typeof content === 'string' ? 0 : content.length });
    out({ type: 'system', subtype: 'init', session_id: session, model, tools: [] });
    const finish = (o = {}) => { busy = false; out({ type: 'result', subtype: 'success', is_error: false, session_id: session, result: '', usage, modelUsage: { 'claude-mock-1': { contextWindow: 300000 } }, terminal_reason: 'completed', user_message_uuids: [message.uuid, ...steer.map((s) => s.uuid)], ...o }); };
    const stop = () => finish({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', errors: ['aborted'] });
    if (prompt.startsWith('/compact')) {
      if (process.env.MOCK_CLAUDE_COMPACT_FAIL) { out({ type: 'system', subtype: 'status', compact_result: 'failed', compact_error: 'nothing to compact' }); return finish(); }
      out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 1234 } });
      return finish();
    }
    if (prompt.includes('[auth]')) {
      out({ type: 'assistant', session_id: session, error: 'authentication_failed', message: { id: 'e', content: [{ type: 'text', text: 'Invalid key' }] } });
      return finish({ is_error: true, result: 'Invalid key' });
    }
    if (prompt.includes('[crash]')) { console.error('mock crashed on purpose'); process.exit(3); }
    begin();
    think('Thinking. ');
    if (prompt.includes('graviton-handoff')) say('handoff-seen ');
    if (prompt.includes('slow')) {
      say('Working');
      for (let i = 0; i < 300 && !stopped; i++) { if (steer.length) { say(`steered: ${JSON.stringify(steer[0].message.content)}`); break; } await wait(50); }
      return stopped ? stop() : finish();
    }
    if (prompt.includes('[perm]')) {
      const input = { command: 'echo hi' };
      const id = tool('Bash', input);
      if (once.has('Bash')) { done(id, 'hi'); say('ran by rule'); return finish(); }
      const answer = await permit('Bash', input, id);
      log({ answer });
      if (stopped || answer.interrupt) return stop();
      if (answer.behavior === 'allow') { if (answer.updatedPermissions) once.add('Bash'); done(id, 'hi'); say('ran it'); } else { done(id, answer.message, {}, true); say('was denied'); }
      return finish();
    }
    if (prompt.includes('[ask]')) {
      const input = { questions: [{ question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] }] };
      const id = tool('AskUserQuestion', input);
      const answer = await permit('AskUserQuestion', input, id);
      done(id, 'ok');
      say(`answer: ${JSON.stringify((answer.updatedInput || {}).answers || null)}`);
      return finish();
    }
    if (prompt.includes('[plan]')) {
      const id = tool('ExitPlanMode', { plan: '# The plan' });
      const answer = await permit('ExitPlanMode', { plan: '# The plan' }, id);
      done(id, 'ok');
      const set = (answer.updatedPermissions || [])[0];
      if (set) mode = set.mode;
      say(`plan ${answer.behavior} ${set ? set.mode : ''}`);
      return finish();
    }
    if (prompt.includes('[edit]')) {
      const id = tool('Edit', { file_path: path.join(process.cwd(), 'a.txt'), old_string: 'x', new_string: 'y' });
      done(id, 'edited', { structuredPatch: [{ oldStart: 7, oldLines: 1, newStart: 7, newLines: 1, lines: ['-x', '+y'] }] });
      const task = tool('TaskCreate', { subject: 'First step' });
      done(task, 'Task #1 created', { task: { id: '1' } });
      done(tool('TaskUpdate', { taskId: '1', status: 'in_progress' }), 'ok');
      say('edited'); return finish();
    }
    if (prompt.includes('[sub]')) {
      const id = tool('Agent', { description: 'Look around', subagent_type: 'Explore', prompt: 'x' });
      tool('Grep', { pattern: 'needle' }, id);
      ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'HIDDEN' } }, id);
      done(id, [{ type: 'text', text: 'found it' }]);
      say('sub done'); return finish();
    }
    if (prompt.includes('[later]')) {
      out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 'b1' }] });
      say('started'); finish();
      await wait(300);
      out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      begin(); say('background finished');
      out({ type: 'result', subtype: 'success', is_error: false, session_id: session, result: '', usage, terminal_reason: 'completed', origin: { kind: 'task-notification' } });
      return;
    }
    say('Hello ');
    done(tool('Read', { file_path: 'README.md' }), 'file body');
    begin();
    say('from mock claude');
    finish();
  }
  async function drain() { while (queue.length && !busy) await turn(queue.shift()); }

  rl.createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.type === 'user') { if (busy) steer.push(msg); else { queue.push(msg); drain(); } return; }
    if (msg.type === 'control_response') { const r = asks.get(msg.response.request_id); asks.delete(msg.response.request_id); if (r) r(msg.response.response); return; }
    if (msg.type !== 'control_request') return;
    const req = msg.request;
    log({ control: req });
    const ok = (response = {}) => out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
    if (req.subtype === 'initialize') {
      if (args.includes('--initialize-fields=settings') && !req.settings) { console.error('Error: --initialize-fields=settings requires initialize.settings to be a JSON object.'); process.exit(1); }
      if (process.env.MOCK_CLAUDE_BAD_INIT) { out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'bad settings' } }); return; }
      ok({ commands: [{ name: 'compact', description: 'Compact', argumentHint: '[focus]' }], account: { subscriptionType: 'Claude Team', email: 'mock@example.com', apiProvider: 'firstParty' },
        models: [{ value: 'default', resolvedModel: 'claude-mock-1', displayName: 'Default' }, { value: 'sonnet', resolvedModel: 'claude-mock-1', displayName: 'Sonnet', description: 'Mock', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'], supportsAdaptiveThinking: true, supportsFastMode: true }, { value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku' }] });
    } else if (req.subtype === 'get_usage') ok({ rate_limits: { five_hour: { utilization: 25, resets_at: '2030-01-01T00:00:00Z' }, seven_day: { utilization: 50 } } });
    else if (req.subtype === 'interrupt') { stopped = true; ok({ still_queued: [] }); for (const [id, r] of asks) { asks.delete(id); r({ interrupt: true }); } }
    else { if (req.subtype === 'set_model') model = req.model; if (req.subtype === 'set_permission_mode') mode = req.mode; ok(); }
  }).on('close', () => process.exit(0));
}

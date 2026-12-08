import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OpenAiModelConfig, OpenAiProviderPublicConfig, RuntimeStatus } from '@graviton/shared';
import {
  OpenAiGeminiBridge,
  applyOpenAiSystemPromptModification,
  buildOpenAiModelDescriptors,
  convertGeminiRequestToOpenAi,
  convertGeminiSchemaToJsonSchema,
  convertOpenAiResponseToGemini,
  createOpenAiStreamTranslator,
  estimateGeminiRequestTokens,
  extractToolNullableKeys,
  extractToolSchemas,
  fetchOpenAiModelCatalog,
  inferOpenAiModelMetadata,
  mergeFetchedOpenAiModels,
  normalizeOpenAiBaseUrl,
  rewriteModelSettingsNotice,
  sanitizeOpenAiSystemPromptConfig,
  type OpenAiProviderConfig,
} from '../services/openai-bridge.js';
import { buildAgySpawnEnv, resolveAgyProfile } from '../services/agy-profile.js';
import { AcpCliDriver } from '../drivers/acp-driver.js';
import { startServer } from '../index.js';
import { writeFakeAgy } from './fake-agy.js';

const execFileAsync = promisify(execFile);

describe('OpenAI-compatible localhost Gemini bridge (Option B)', () => {
  it('validates and normalizes base URLs and builds model descriptors', () => {
    assert.equal(
      normalizeOpenAiBaseUrl('https://openrouter.ai/api/v1/chat/completions/'),
      'https://openrouter.ai/api/v1',
    );
    assert.equal(normalizeOpenAiBaseUrl('http://127.0.0.1:11434/v1///'), 'http://127.0.0.1:11434/v1');
    assert.throws(() => normalizeOpenAiBaseUrl('ftp://example.com/v1'), /http:\/\/ or https:\/\//);
    assert.throws(() => normalizeOpenAiBaseUrl('https://user:pass@example.com/v1'), /credentials/);

    const models = buildOpenAiModelDescriptors({
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-sonnet-4.5',
      models: ['anthropic/claude-sonnet-4.5', 'openai/gpt-4.1', 'qwen2.5-coder:32b'],
      apiKey: '',
    });
    assert.deepEqual(
      models.map((m) => [m.id, m.family]),
      [
        ['anthropic/claude-sonnet-4.5', 'Claude'],
        ['openai/gpt-4.1', 'OpenAI'],
        ['qwen2.5-coder:32b', 'Custom'],
      ],
    );
  });

  it('converts Gemini requests (including agy role:"model" functionResponse and parametersJsonSchema) to OpenAI Chat Completions', () => {
    const schema = convertGeminiSchemaToJsonSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'OBJECT',
      properties: {
        Path: { type: 'STRING', description: 'File path' },
        Lines: { type: 'ARRAY', items: { type: 'INTEGER' } },
      },
      required: ['Path'],
    });
    assert.equal('$schema' in schema, false);
    assert.equal(schema.type, 'object');
    assert.equal((schema.properties as Record<string, { type: string }>).Path.type, 'string');
    assert.equal(
      (schema.properties as Record<string, { type: string; items: { type: string } }>).Lines.items.type,
      'integer',
    );

    const openAiReq = convertGeminiRequestToOpenAi(
      {
        systemInstruction: { parts: [{ text: 'You are helpful.' }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Read hello.txt' },
              { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
            ],
          },
          {
            role: 'model',
            parts: [
              { thought: true, text: 'Internal thought should not be resent' },
              { functionCall: { id: 'call_1', name: 'read_file', args: { Path: '/tmp/hello.txt' } } },
            ],
          },
          // agy acp 1.5 sends functionResponse inside a content item with role: "model"
          {
            role: 'model',
            parts: [
              {
                functionResponse: {
                  id: 'call_1',
                  name: 'read_file',
                  response: { output: '1: hello world' },
                },
              },
            ],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'read_file',
                description: 'Reads a file',
                parametersJsonSchema: {
                  $schema: 'https://json-schema.org/draft/2020-12/schema',
                  type: 'object',
                  properties: { Path: { type: 'string' } },
                  required: ['Path'],
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 65535, // must NOT be forwarded blindly
        },
      },
      {
        model: 'gpt-4.1',
        stream: true,
        effort: 'high',
        sendReasoningEffort: true,
      },
    );

    assert.equal(openAiReq.model, 'gpt-4.1');
    assert.equal(openAiReq.max_tokens, undefined);
    assert.equal(openAiReq.reasoning_effort, 'high');

    const maxEffortReq = convertGeminiRequestToOpenAi(
      { contents: [{ role: 'user', parts: [{ text: 'think hard' }] }] },
      { model: 'o3', stream: true, effort: 'max', sendReasoningEffort: true },
    );
    assert.equal(maxEffortReq.reasoning_effort, 'max');
    assert.equal(openAiReq.temperature, 0.2);
    assert.equal(openAiReq.tools?.length, 1);
    assert.equal('$schema' in (openAiReq.tools?.[0].function.parameters ?? {}), false);

    assert.equal(openAiReq.messages[0].role, 'system');
    assert.equal(openAiReq.messages[1].role, 'user');
    assert.ok(Array.isArray(openAiReq.messages[1].content));
    assert.equal(openAiReq.messages[2].role, 'assistant');
    assert.equal(openAiReq.messages[2].content, null);
    assert.equal(openAiReq.messages[2].tool_calls?.[0].id, 'call_1');
    assert.equal(openAiReq.messages[2].tool_calls?.[0].function.name, 'read_file');
    assert.equal(openAiReq.messages[3].role, 'tool');
    assert.equal(openAiReq.messages[3].tool_call_id, 'call_1');
    assert.equal(openAiReq.messages[3].content, '1: hello world');
  });

  it('translates streamed OpenAI reasoning, text, fragmented tool calls, and trailing usage into Gemini SSE chunks', () => {
    const tr = createOpenAiStreamTranslator();
    const emitted: Array<Record<string, unknown>> = [];
    for (const ev of [
      JSON.stringify({ choices: [{ delta: { reasoning_content: 'Thinking...' } }] }),
      JSON.stringify({ choices: [{ delta: { content: 'Checking file. ' } }] }),
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'call_xyz', type: 'function', function: { name: 'read_file', arguments: '{"Pa' } },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: 'th":"/a.ts"}' } }],
            },
          },
        ],
      }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 30,
          total_tokens: 150,
          completion_tokens_details: { reasoning_tokens: 10 },
          prompt_tokens_details: { cached_tokens: 40 },
        },
      }),
      '[DONE]',
    ]) {
      emitted.push(...tr.pushEvent(ev));
    }

    const parts = emitted.flatMap(
      (c) =>
        ((c.candidates as Array<{ content?: { parts?: Array<Record<string, unknown>> } }> | undefined)?.[0]
          ?.content?.parts ?? []),
    );
    assert.deepEqual(parts[0], { thought: true, text: 'Thinking...' });
    assert.deepEqual(parts[1], { text: 'Checking file. ' });
    assert.deepEqual(parts[2], {
      functionCall: { id: 'call_xyz', name: 'read_file', args: { Path: '/a.ts' } },
    });

    const usageChunk = emitted.find((c) => Boolean(c.usageMetadata));
    assert.deepEqual(usageChunk?.usageMetadata, {
      promptTokenCount: 120,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 10,
      cachedContentTokenCount: 40,
      totalTokenCount: 150,
    });

    // Non-streaming conversion
    const nonStream = convertOpenAiResponseToGemini({
      choices: [
        {
          finish_reason: 'stop',
          message: { reasoning: 'plan', content: 'done' },
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
    assert.deepEqual(
      (nonStream.candidates as Array<{ content: { parts: unknown[] } }>)[0].content.parts,
      [
        { thought: true, text: 'plan' },
        { text: 'done' },
      ],
    );
  });

  it('enforces bridge token auth, routes per-session models + fast title model, retries without unsupported stream_options, and never leaks upstream API keys into agy env', async () => {
    const receivedReqs: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    let lastModelsAuth: string | undefined;
    let failStreamOptsOnce = true;

    const mockOpenAi = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');

      if (req.url === '/v1/models' && req.method === 'GET') {
        lastModelsAuth = req.headers.authorization;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-4.1' }, { id: 'o3-mini' }] }));
        return;
      }

      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      receivedReqs.push({ auth: req.headers.authorization, body });

      if (failStreamOptsOnce && body.stream_options) {
        failStreamOptsOnce = false;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `Model=${body.model}` }, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((r) => mockOpenAi.listen(0, '127.0.0.1', () => r()));
    const mockPort = (mockOpenAi.address() as { port: number }).port;

    const cfg: OpenAiProviderConfig = {
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: 'gpt-4.1',
      models: ['gpt-4.1', 'o3-mini'],
      fastModel: 'gpt-4.1-nano',
      apiKey: 'upstream-secret-key',
    };
    const bridge = new OpenAiGeminiBridge(() => cfg);
    await bridge.start();

    try {
      // 1. Rejects requests with wrong or missing bridge token
      const unauth = await fetch(
        `${bridge.getBaseUrl()}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`,
        { method: 'POST', body: '{}' },
      );
      assert.equal(unauth.status, 401);

      // 2. Per-session model routing + auto-retry without stream_options
      bridge.setSessionTarget('sess-42', { model: 'o3-mini', effort: 'high' });
      const sessRes = await fetch(
        `${bridge.getBaseUrl('sess-42')}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
            tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
          }),
        },
      );
      assert.equal(sessRes.status, 200);
      const sseText = await sessRes.text();
      assert.match(sseText, /Model=o3-mini/);
      // Retried cleanly after 400 stream_options
      assert.equal(receivedReqs.length, 2);
      assert.equal(receivedReqs[1].auth, 'Bearer upstream-secret-key');
      assert.equal(receivedReqs[1].body.stream_options, undefined);

      // 3. Auxiliary flash-lite non-tool request routes to fastModel
      const titleRes = await fetch(
        `${bridge.getBaseUrl('sess-42')}/v1beta/models/gemini-3.1-flash-lite-preview:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Title this' }] }] }),
        },
      );
      assert.equal(titleRes.status, 200);
      assert.match(await titleRes.text(), /Model=gpt-4\.1-nano/);

      // 4. Spawn env sets bridge token & GOOGLE_GEMINI_BASE_URL, never upstream API key
      const profile = resolveAgyProfile('/tmp/gc-oai-prof', {});
      const env = buildAgySpawnEnv(
        { PATH: '/usr/bin', GOOGLE_GEMINI_BASE_URL: 'https://evil.example' },
        profile,
        {
          authMethod: 'openai-compatible',
          apiKey: 'should-not-leak',
          gcpProject: '',
          gcpLocation: '',
          openai: cfg,
          bridge: { baseUrl: bridge.getBaseUrl(), token: bridge.token },
        },
        bridge.getBaseUrl('sess-42'),
      );
      assert.equal(env.GEMINI_API_KEY, bridge.token);
      assert.equal(env.GOOGLE_GEMINI_BASE_URL, bridge.getBaseUrl('sess-42'));
      assert.notEqual(env.GEMINI_API_KEY, 'upstream-secret-key');

      // 5. HTTP API persistence & model discovery (API key never written to runtime.json)
      const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-oai-api-'));
      const ws = path.join(tmp, 'ws');
      const dataDir = path.join(tmp, 'data');
      await mkdir(ws);
      const fakeBin = await writeFakeAgy(tmp);
      let srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        defaultCwd: ws,
        dataDir,
        agyBin: fakeBin,
        userHome: tmp,
      });
      try {
        let base = `http://127.0.0.1:${srv.port}`;
        const discRes = await fetch(`${base}/api/runtime/openai/models`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: cfg.baseUrl, apiKey: 'upstream-secret-key' }),
        });
        assert.equal(discRes.status, 200);
        assert.deepEqual((await discRes.json()) as { models: string[] }, {
          models: ['gpt-4.1', 'o3-mini'],
        });

        const saveRes = await fetch(`${base}/api/runtime/openai`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            baseUrl: cfg.baseUrl,
            model: 'gpt-4.1',
            models: ['gpt-4.1', 'o3-mini'],
            fastModel: 'gpt-4.1-nano',
            apiKey: 'upstream-secret-key',
            activate: true,
          }),
        });
        assert.equal(saveRes.status, 200);
        const saved = (await saveRes.json()) as {
          openaiProvider: OpenAiProviderPublicConfig;
          runtime: RuntimeStatus;
        };
        assert.equal(saved.openaiProvider.hasApiKey, true);
        assert.equal('apiKey' in saved.openaiProvider, false);
        assert.equal(saved.runtime.authMethod, 'openai-compatible');
        assert.deepEqual(
          saved.runtime.availableModels.map((m) => m.id),
          ['gpt-4.1', 'o3-mini'],
        );

        // Verify runtime.json remains free of secrets while private 0600 provider-credentials.json preserves the key
        const rawRuntimeJson = await readFile(path.join(dataDir, 'runtime.json'), 'utf8');
        assert.doesNotMatch(rawRuntimeJson, /upstream-secret-key/);
        const credsPath = path.join(dataDir, 'provider-credentials.json');
        const credsStat = await stat(credsPath);
        assert.equal(credsStat.mode & 0o777, 0o600);

        await srv.close();
        srv = await startServer({
          port: 0,
          host: '127.0.0.1',
          defaultCwd: ws,
          dataDir,
          agyBin: fakeBin,
          userHome: tmp,
        });
        base = `http://127.0.0.1:${srv.port}`;
        const reloaded = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
        assert.equal(reloaded.authMethod, 'openai-compatible');
        assert.equal(reloaded.openaiProvider?.baseUrl, cfg.baseUrl);
        assert.equal(reloaded.openaiProvider?.hasApiKey, true);

        // Verify the reloaded server uses the persisted Bearer key on upstream requests
        lastModelsAuth = undefined;
        const modelsAfterRestartRes = await fetch(`${base}/api/runtime/openai/models`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(modelsAfterRestartRes.status, 200);
        assert.equal(lastModelsAuth, 'Bearer upstream-secret-key');

        // Clearing the key removes provider-credentials.json and resets hasApiKey across restart
        const clearRes = await fetch(`${base}/api/runtime/openai`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: '' }),
        });
        assert.equal(clearRes.status, 200);
        const cleared = (await clearRes.json()) as { openaiProvider: OpenAiProviderPublicConfig };
        assert.equal(cleared.openaiProvider.hasApiKey, false);
        await assert.rejects(stat(credsPath));
      } finally {
        await srv.close();
        await rm(tmp, { recursive: true, force: true });
      }
    } finally {
      await bridge.close();
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
    }
  });

  it('drives the real unmodified agy acp binary end-to-end through the OpenAI bridge with tool calling when agy is installed', async (t) => {
    let agyPath = '';
    try {
      const { stdout } = await execFileAsync('which', ['agy'], { timeout: 3000 });
      agyPath = stdout.trim();
    } catch {
      t.skip('agy binary not installed in this environment');
      return;
    }
    if (!agyPath) {
      t.skip('agy binary not installed in this environment');
      return;
    }

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-real-agy-oai-'));
    const ws = path.join(tmp, 'ws');
    const profileDir = path.join(tmp, 'profile');
    await mkdir(ws, { recursive: true });
    await writeFile(path.join(ws, 'secret.txt'), 'bridge-verified-99\n', 'utf8');

    let toolTurn = 0;
    const mockOpenAi = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        model: string;
        tools?: unknown[];
        messages: Array<{ role: string; content: unknown }>;
      };

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (!body.tools?.length) {
        // Title generation call
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Read secret' }, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      toolTurn++;
      if (toolTurn === 1) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Reading secret.txt via agy.' } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_read_1',
                      type: 'function',
                      function: {
                        name: 'read_file',
                        arguments: JSON.stringify({ Path: path.join(ws, 'secret.txt') }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        const toolMsg = body.messages.find((m) => m.role === 'tool');
        const snippet = typeof toolMsg?.content === 'string' && toolMsg.content.includes('bridge-verified-99')
          ? `Confirmed (${body.model}): bridge-verified-99`
          : 'Missing tool output';
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: snippet }, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 90, completion_tokens: 15, total_tokens: 105 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }
    });

    await new Promise<void>((r) => mockOpenAi.listen(0, '127.0.0.1', () => r()));
    const mockPort = (mockOpenAi.address() as { port: number }).port;

    const oaiCfg: OpenAiProviderConfig = {
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: 'custom/demo-coder',
      models: ['custom/demo-coder'],
      fastModel: 'custom/demo-fast',
      apiKey: 'demo-key',
    };
    const bridge = new OpenAiGeminiBridge(() => oaiCfg);
    await bridge.start();

    const driver = new AcpCliDriver(agyPath, {
      profileDir,
      userHome: tmp,
      getAuth: () => ({
        authMethod: 'openai-compatible',
        apiKey: '',
        gcpProject: '',
        gcpLocation: '',
        openai: oaiCfg,
        bridge: { baseUrl: bridge.getBaseUrl(), token: bridge.token },
      }),
      getSessionBridgeBaseUrl: (sid) => bridge.getBaseUrl(sid),
      onSessionTarget: (sid, target) => bridge.setSessionTarget(sid, target),
      onSessionClosed: (sid) => bridge.clearSessionTarget(sid),
    });

    try {
      let text = '';
      let thinking = '';
      const toolsSeen: string[] = [];
      let doneResult: { status: string; error?: string } = { status: 'none' };

      await driver.sendPrompt(
        {
          sessionId: 'real-oai-sess',
          cwd: ws,
          model: 'custom/demo-coder',
          effort: 'medium',
          mode: 'turbo',
        },
        'Read secret.txt',
        undefined,
        {
          onTextDelta: (d) => {
            text += d;
          },
          onThinkingDelta: (d) => {
            thinking += d;
          },
          onToolUpdate: (tc) => {
            toolsSeen.push(tc.title);
          },
          onPermissionRequest: async (req) => ({
            optionId: req.options[0]?.optionId ?? 'allow_once',
            kind: req.options[0]?.kind ?? 'allow_once',
          }),
          onTurnComplete: (r) => {
            doneResult = r;
          },
        },
      );

      assert.equal(doneResult.status, 'done', doneResult.error);
      assert.match(thinking, /Reading secret\.txt/);
      assert.ok(toolsSeen.length > 0, 'Expected agy read_file tool call update');
      assert.match(text, /Confirmed \(custom\/demo-coder\): bridge-verified-99/);
    } finally {
      await driver.dispose();
      await bridge.close();
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('supports coexisting OpenAI models alongside primary Google account, rich /models metadata fetch, visibility toggles, and isolated OpenAI profile', async () => {
    const mockOpenAi = http.createServer(async (req, res) => {
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'anthropic/claude-sonnet-4.5',
                name: 'Claude Sonnet 4.5',
                owned_by: 'anthropic',
                context_length: 200000,
                top_provider: { context_length: 200000, max_completion_tokens: 64000 },
                architecture: { input_modalities: ['text', 'image'] },
                supported_parameters: ['tools', 'reasoning'],
              },
              {
                id: 'gemini-4-neon',
                owned_by: 'proxy',
                context_window: 1048576,
              },
              {
                id: 'deepseek/deepseek-r1',
                owned_by: 'deepseek',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        }),
      );
    });
    await new Promise<void>((r) => mockOpenAi.listen(0, '127.0.0.1', () => r()));
    const mockPort = (mockOpenAi.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${mockPort}/v1`;

    // 1. Rich metadata discovery & smart merge preserving custom overrides + visibility
    const fetched = await fetchOpenAiModelCatalog({ baseUrl });
    const claude = fetched.find((m) => m.id === 'anthropic/claude-sonnet-4.5');
    assert.ok(claude);
    assert.equal(claude.label, 'Claude Sonnet 4.5');
    assert.equal(claude.contextWindow, 200_000);
    assert.equal(claude.contextWindowSource, 'provider');
    assert.equal(claude.maxOutputTokens, 64_000);
    assert.equal(claude.capabilities?.vision, true);
    assert.equal(claude.capabilities?.reasoning, true);
    assert.equal(claude.capabilities?.tools, true);

    const deepseek = fetched.find((m) => m.id === 'deepseek/deepseek-r1');
    assert.ok(deepseek);
    assert.equal(deepseek.contextWindow, 131_072);
    assert.equal(deepseek.contextWindowSource, 'estimated');
    assert.equal(deepseek.capabilities?.reasoning, true);

    const existing: OpenAiModelConfig[] = [
      {
        id: 'anthropic/claude-sonnet-4.5',
        label: 'My Sonnet',
        visible: true,
        contextWindow: 180_000,
        contextWindowSource: 'custom',
      },
    ];
    const merged = mergeFetchedOpenAiModels(existing, fetched);
    const mergedClaude = merged.find((m) => m.id === 'anthropic/claude-sonnet-4.5');
    assert.equal(mergedClaude?.label, 'My Sonnet');
    assert.equal(mergedClaude?.visible, true);
    assert.equal(mergedClaude?.contextWindow, 180_000);
    assert.equal(mergedClaude?.contextWindowSource, 'custom');
    // Newly discovered models stay hidden when user already curated models
    const mergedDeepseek = merged.find((m) => m.id === 'deepseek/deepseek-r1');
    assert.equal(mergedDeepseek?.visible, false);

    // 2. Coexisting with oauth-personal over HTTP API
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-oai-coexist-'));
    const ws = path.join(tmp, 'ws');
    const dataDir = path.join(tmp, 'data');
    await mkdir(ws);
    const fakeBin = await writeFakeAgy(tmp);
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: ws,
      dataDir,
      agyBin: fakeBin,
      userHome: tmp,
    });

    try {
      const apiBase = `http://127.0.0.1:${srv.port}`;

      // Detailed discovery endpoint returns rich catalog
      const detailedRes = await fetch(`${apiBase}/api/runtime/openai/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl, detailed: true }),
      });
      assert.equal(detailedRes.status, 200);
      const detailed = (await detailedRes.json()) as {
        models: string[];
        catalog: OpenAiModelConfig[];
        fetchedAt: number;
      };
      assert.equal(detailed.catalog.length, 3);
      assert.ok(detailed.fetchedAt > 0);

      // Save OpenAI provider with activate: false (coexisting alongside primary oauth-personal)
      // Mark two visible (including one colliding name `gemini-4-neon`) and one hidden
      const saveRes = await fetch(`${apiBase}/api/runtime/openai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          name: 'My Proxy',
          baseUrl,
          model: 'anthropic/claude-sonnet-4.5',
          autoFetchModels: true,
          modelCatalog: [
            {
              id: 'anthropic/claude-sonnet-4.5',
              label: 'Claude Sonnet 4.5',
              visible: true,
              contextWindow: 200_000,
              contextWindowSource: 'provider',
              maxOutputTokens: 64_000,
              capabilities: { reasoning: true, vision: true, tools: true },
            },
            {
              id: 'gemini-4-neon',
              visible: true,
              contextWindow: 1_048_576,
              contextWindowSource: 'provider',
            },
            {
              id: 'deepseek/deepseek-r1',
              visible: false,
              contextWindow: 131_072,
              contextWindowSource: 'estimated',
            },
          ],
          activate: false,
        }),
      });
      assert.equal(saveRes.status, 200);
      const saved = (await saveRes.json()) as {
        openaiProvider: OpenAiProviderPublicConfig;
        runtime: RuntimeStatus;
      };

      // Primary auth stays oauth-personal!
      assert.equal(saved.runtime.authMethod, 'oauth-personal');
      // Both primary Antigravity models AND visible namespaced OpenAI models are present!
      const primaryModels = saved.runtime.availableModels.filter((m) => m.provider !== 'openai-compatible');
      const openAiModels = saved.runtime.availableModels.filter((m) => m.provider === 'openai-compatible');
      assert.ok(primaryModels.length >= 1, 'Primary Google/Antigravity models must remain visible');
      assert.deepEqual(
        openAiModels.map((m) => [m.id, m.upstreamModelId, m.providerName, m.contextWindow]),
        [
          ['openai:anthropic/claude-sonnet-4.5', 'anthropic/claude-sonnet-4.5', 'My Proxy', 200_000],
          ['openai:gemini-4-neon', 'gemini-4-neon', 'My Proxy', 1_048_576],
        ],
      );
      // Hidden model is excluded from availableModels, but kept in openaiProvider.modelCatalog
      assert.equal(
        saved.runtime.availableModels.some((m) => m.upstreamModelId === 'deepseek/deepseek-r1'),
        false,
      );
      assert.equal(saved.openaiProvider.modelCatalog?.length, 3);

      // Primary agy profile settings.json still has oauth-personal (never clobbered)
      const primarySettings = JSON.parse(
        await readFile(path.join(dataDir, 'agy-profile', 'antigravity-acp', 'settings.json'), 'utf8'),
      ) as { auth?: { type?: string } };
      assert.equal(primarySettings.auth?.type, 'oauth-personal');

      // Disabling coexisting provider removes OpenAI models from picker while keeping config
      const disableRes = await fetch(`${apiBase}/api/runtime/openai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(disableRes.status, 200);
      const disabled = (await disableRes.json()) as { runtime: RuntimeStatus };
      assert.equal(
        disabled.runtime.availableModels.some((m) => m.provider === 'openai-compatible'),
        false,
      );
      assert.equal(disabled.runtime.openaiProvider?.enabled, false);
      assert.equal(disabled.runtime.openaiProvider?.modelCatalog?.length, 3);
    } finally {
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
    }
  });

  it('preserves reasoning_content on assistant tool_calls, rewrites USER_SETTINGS_CHANGE model identity, handles contiguous tool images and allowedFunctionNames, and infers GLM-5/MiniMax-M2 metadata', () => {
    // 1. reasoning_content preserved on assistant tool_calls, omitted on plain assistant replies
    const req = convertGeminiRequestToOpenAi(
      {
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: '<USER_REQUEST>\nWho are you?\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 3.1 Pro (Low). No need to comment on this change.\n</USER_SETTINGS_CHANGE>',
              },
            ],
          },
          {
            role: 'model',
            parts: [
              { thought: true, text: 'Let me inspect both files in parallel.' },
              { functionCall: { id: 'c1', name: 'read_file', args: { Path: '/a.png' } } },
              { functionCall: { id: 'c2', name: 'read_file', args: { Path: '/b.txt' } } },
            ],
          },
          // Two contiguous functionResponse contents where the first returns an image
          {
            role: 'model',
            parts: [
              {
                functionResponse: {
                  id: 'c1',
                  name: 'read_file',
                  response: { output: 'image loaded' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0=' } }],
                },
              },
            ],
          },
          {
            role: 'model',
            parts: [
              {
                functionResponse: {
                  id: 'c2',
                  name: 'read_file',
                  response: { output: 'text loaded' },
                },
              },
            ],
          },
          {
            role: 'model',
            parts: [
              { thought: true, text: 'Final reasoning not needed on non-tool turn' },
              { text: 'All done.' },
            ],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              { name: 'read_file', parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING' } } } },
              { name: 'finish', parameters: { type: 'OBJECT', properties: { summary: { type: 'STRING' } } } },
            ],
          },
        ],
        toolConfig: {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: ['finish'],
          },
        },
      },
      {
        model: 'glm-5.3-flash',
        providerName: 'ZCoding',
        stream: true,
      },
    );

    // Model identity rewrite inside <USER_SETTINGS_CHANGE>
    assert.equal(typeof req.messages[0].content, 'string');
    assert.match(req.messages[0].content as string, /from None to glm-5\.3-flash via ZCoding\./);
    assert.doesNotMatch(req.messages[0].content as string, /Gemini 3\.1 Pro/);

    // Plain user text outside <USER_SETTINGS_CHANGE> is untouched
    assert.equal(
      rewriteModelSettingsNotice('I like Gemini 3.1 Pro (Low).', 'glm-5.3-flash'),
      'I like Gemini 3.1 Pro (Low).',
    );

    // reasoning_content attached to tool_calls assistant message
    assert.equal(req.messages[1].role, 'assistant');
    assert.equal(req.messages[1].reasoning_content, 'Let me inspect both files in parallel.');

    // Contiguous tool responses precede the deferred tool-image user message (never wedged between tools)
    assert.deepEqual(
      req.messages.map((m) => m.role),
      ['user', 'assistant', 'tool', 'tool', 'user', 'assistant'],
    );
    assert.equal(req.messages[2].tool_call_id, 'c1');
    assert.equal(req.messages[3].tool_call_id, 'c2');
    assert.ok(Array.isArray(req.messages[4].content));

    // Final non-tool assistant message does not resend reasoning_content
    assert.equal(req.messages[5].reasoning_content, undefined);
    assert.equal(req.messages[5].content, 'All done.');

    // allowedFunctionNames filters tools and forces specific function on mode: ANY
    assert.deepEqual(
      req.tools?.map((t) => t.function.name),
      ['finish'],
    );
    assert.deepEqual(req.tool_choice, { type: 'function', function: { name: 'finish' } });

    // 2. GLM-5 / GLM-4.5+ / MiniMax-M2 metadata inference
    const glm5 = inferOpenAiModelMetadata('glm-5.3-flash');
    assert.equal(glm5.capabilities.reasoning, true);
    assert.equal(glm5.contextWindow, 200_000);
    assert.deepEqual(glm5.efforts, ['low', 'medium', 'high']);

    const glm45v = inferOpenAiModelMetadata('glm-4.5v');
    assert.equal(glm45v.capabilities.reasoning, true);
    assert.equal(glm45v.capabilities.vision, true);

    const glm4 = inferOpenAiModelMetadata('glm-4-plus');
    assert.equal(glm4.capabilities.reasoning, false);

    const minimaxM2 = inferOpenAiModelMetadata('minimax/minimax-m2.5');
    assert.equal(minimaxM2.capabilities.reasoning, true);
    assert.equal(minimaxM2.contextWindow, 204_800);
  });

  it('hardens SSE tool_calls (duplicate names, index:0 collisions, missing finish_reason, inline errors), parses <think> tags & reasoning_details, and recursively strips non-nullable nulls', () => {
    const tools = [
      {
        functionDeclarations: [
          {
            name: 'ask_question',
            parametersJsonSchema: {
              type: 'object',
              $defs: {
                Meta: {
                  type: 'object',
                  properties: {
                    note: { type: ['string', 'null'] },
                    tag: { type: 'string' },
                  },
                },
              },
              properties: {
                meta: { $ref: '#/$defs/Meta' },
                questions: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      question: { type: 'string' },
                      is_multi_select: { type: 'boolean' },
                      options: { type: 'array', items: { type: 'string' } },
                    },
                  },
                },
              },
            },
          },
        ],
      },
    ];
    const toolSchemas = extractToolSchemas(tools);
    const nullableKeysByTool = extractToolNullableKeys(tools);

    // 1. Streaming: repeated tool names, index:0 collision with new id, split <think> tags, recursive null stripping
    const tr = createOpenAiStreamTranslator({ nullableKeysByTool, toolSchemas });
    const events = [
      JSON.stringify({ choices: [{ delta: { content: ' \n<th' } }] }),
      JSON.stringify({ choices: [{ delta: { content: 'ink>Plan step 1' } }] }),
      JSON.stringify({ choices: [{ delta: { content: '</th' } }] }),
      JSON.stringify({ choices: [{ delta: { content: 'ink>\n\nUsing <think> in prose stays visible.' } }] }),
      // Tool call 1 at index 0 with repeated name on subsequent chunk
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_a',
                  function: {
                    name: 'ask_question',
                    arguments: '{"meta":{"note":null,"tag":null},',
                  },
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: {
                    name: 'ask_question',
                    arguments: '"questions":[{"question":"Pick","is_multi_select":null,"options":["A",null,"B"]}]}',
                  },
                },
              ],
            },
          },
        ],
      }),
      // Tool call 2 colliding on index: 0 with a brand-new id and token-split function name
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_b',
                  function: { name: 'read_', arguments: '' },
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { name: 'file', arguments: '{"Pa' },
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: 'th":"/x.ts"}' },
                },
              ],
            },
          },
        ],
      }),
      '[DONE]',
    ];

    const emitted = events.flatMap((e) => tr.pushEvent(e));
    // Calling finish() again after [DONE] is idempotent
    assert.deepEqual(tr.finish(), []);

    const parts = emitted.flatMap(
      (c) =>
        ((c.candidates as Array<{ content?: { parts?: Array<Record<string, unknown>> } }> | undefined)?.[0]
          ?.content?.parts ?? []),
    );
    assert.deepEqual(parts[0], { thought: true, text: 'Plan step 1' });
    assert.deepEqual(parts[1], { text: 'Using <think> in prose stays visible.' });
    assert.deepEqual(parts[2], {
      functionCall: {
        id: 'call_a',
        name: 'ask_question',
        args: {
          meta: { note: null }, // nullable preserved, non-nullable `tag` stripped
          questions: [{ question: 'Pick', options: ['A', 'B'] }], // nested null fields & null array element stripped
        },
      },
    });
    assert.deepEqual(parts[3], {
      functionCall: {
        id: 'call_b',
        name: 'read_file',
        args: { Path: '/x.ts' },
      },
    });

    // 2. Stream ending with [DONE] without finish_reason emits terminal finishReason: 'STOP'
    const noFinishTr = createOpenAiStreamTranslator();
    const nf1 = noFinishTr.pushEvent(JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] }));
    const nf2 = noFinishTr.pushEvent('[DONE]');
    assert.equal((nf1[0].candidates as Array<{ finishReason?: string }>)[0].finishReason, undefined);
    assert.equal((nf2[0].candidates as Array<{ finishReason?: string }>)[0].finishReason, 'STOP');
    assert.deepEqual(noFinishTr.finish(), []);

    // 3. OpenRouter reasoning_details + non-streaming <think> parsing
    const orResp = convertOpenAiResponseToGemini({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            reasoning_details: [
              { type: 'reasoning.text', text: 'Step A. ' },
              { type: 'reasoning.summary', summary: 'Step B.' },
            ],
            content: '<think> stays literal when explicit reasoning exists',
          },
        },
      ],
    });
    assert.deepEqual((orResp.candidates as Array<{ content: { parts: unknown[] } }>)[0].content.parts, [
      { thought: true, text: 'Step A. Step B.' },
      { text: '<think> stays literal when explicit reasoning exists' },
    ]);

    const inlineThinkResp = convertOpenAiResponseToGemini({
      choices: [
        {
          finish_reason: 'stop',
          message: { content: '<think>hidden chain</think>\n\nVisible reply' },
        },
      ],
    });
    assert.deepEqual(
      (inlineThinkResp.candidates as Array<{ content: { parts: unknown[] } }>)[0].content.parts,
      [
        { thought: true, text: 'hidden chain' },
        { text: 'Visible reply' },
      ],
    );

    // 4. Mid-stream SSE error payload produces a Gemini error object
    const errTr = createOpenAiStreamTranslator();
    const errChunks = errTr.pushEvent(
      JSON.stringify({ error: { message: 'Upstream overloaded', code: 503 } }),
    );
    assert.deepEqual(errChunks, [
      { error: { code: 503, message: 'Upstream overloaded', status: 'UNAVAILABLE' } },
    ]);
  });

  it('prevents base64 inlineData inflation in countTokens, surfaces HTTP-200 SSE errors, and runs multi-step 400 compatibility retries', async () => {
    // 1. Direct estimateGeminiRequestTokens sanity check with 1MB base64 screenshot
    const bigBase64 = 'A'.repeat(1_200_000);
    const bodyWithScreenshot = JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Describe this screenshot.' },
            { inlineData: { mimeType: 'image/png', data: bigBase64 } },
          ],
        },
      ],
    });
    const est = estimateGeminiRequestTokens(bodyWithScreenshot);
    assert.ok(est > 1000 && est < 3000, `Expected ~1050 tokens for screenshot, got ${est}`);

    // 2. End-to-end bridge test: countTokens, 5-step 400 retry, and HTTP-200 SSE error surfacing
    let mode: 'retry' | 'sse_error_first' | 'sse_error_mid' = 'retry';
    const seenBodies: Array<Record<string, unknown>> = [];

    const mockUpstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      seenBodies.push(body);

      if (mode === 'retry') {
        if (body.stream_options) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unsupported parameter: stream_options' } }));
          return;
        }
        if (body.reasoning_effort === 'max') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid reasoning_effort: max' } }));
          return;
        }
        if (body.reasoning_effort === 'high') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'reasoning_effort not supported' } }));
          return;
        }
        if (body.temperature !== undefined) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unsupported parameter: temperature' } }));
          return;
        }
        if (
          Array.isArray(body.messages) &&
          (body.messages as Array<Record<string, unknown>>).some((m) => 'reasoning_content' in m)
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unknown field: reasoning_content' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered OK' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (mode === 'sse_error_first') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ error: { code: 429, message: 'Rate limited upstream' } })}\n\n`);
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial ' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ error: { code: 503, message: 'Stream died mid-turn' } })}\n\n`);
      res.end();
    });

    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', () => r()));
    const port = (mockUpstream.address() as { port: number }).port;
    const cfg: OpenAiProviderConfig = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'strict-model',
      models: ['strict-model'],
      apiKey: 'k',
      sendReasoningEffort: true,
    };
    const bridge = new OpenAiGeminiBridge(() => cfg);
    await bridge.start();
    bridge.setSessionTarget('s1', { model: 'strict-model', effort: 'max' });

    try {
      // A. countTokens endpoint does not inflate base64 screenshot
      const ctRes = await fetch(
        `${bridge.getBaseUrl('s1')}/v1beta/models/gemini-3.1-pro-preview:countTokens`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: bodyWithScreenshot,
        },
      );
      assert.equal(ctRes.status, 200);
      const ctJson = (await ctRes.json()) as { totalTokens: number };
      assert.ok(ctJson.totalTokens < 3000, `Expected <3000 totalTokens, got ${ctJson.totalTokens}`);

      // B. Multi-step 400 retry recovers across stream_options -> effort max -> effort high -> temperature -> reasoning_content
      const retryRes = await fetch(
        `${bridge.getBaseUrl('s1')}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({
            contents: [
              { role: 'user', parts: [{ text: 'hi' }] },
              {
                role: 'model',
                parts: [
                  { thought: true, text: 'secret thought' },
                  { functionCall: { id: 'c1', name: 'read_file', args: { Path: '/a' } } },
                ],
              },
              {
                role: 'model',
                parts: [{ functionResponse: { id: 'c1', name: 'read_file', response: { output: 'ok' } } }],
              },
            ],
            generationConfig: { temperature: 0.7 },
          }),
        },
      );
      assert.equal(retryRes.status, 200);
      const retryText = await retryRes.text();
      assert.match(retryText, /Recovered OK/);
      assert.match(retryText, /"finishReason":"STOP"/);
      assert.equal(seenBodies.length, 6);

      // C. Immediate HTTP-200 SSE error is promoted to a real HTTP 429 Gemini error response
      mode = 'sse_error_first';
      const firstErrRes = await fetch(
        `${bridge.getBaseUrl('s1')}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        },
      );
      assert.equal(firstErrRes.status, 429);
      const firstErrJson = (await firstErrRes.json()) as { error: { message: string; status: string } };
      assert.match(firstErrJson.error.message, /Rate limited upstream/);
      assert.equal(firstErrJson.error.status, 'RESOURCE_EXHAUSTED');

      // D. Mid-stream HTTP-200 SSE error after text has started emits an SSE error frame
      mode = 'sse_error_mid';
      const midErrRes = await fetch(
        `${bridge.getBaseUrl('s1')}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        },
      );
      assert.equal(midErrRes.status, 200);
      const midErrText = await midErrRes.text();
      assert.match(midErrText, /Partial /);
      assert.match(midErrText, /Stream died mid-turn/);
    } finally {
      await bridge.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  });

  it('deduplicates tool call IDs, suppresses duplicate finishReason/post-finish empty candidates, and reports live onSessionUsage', async () => {
    // 1. Translator hardening: duplicate tool call IDs + duplicate finish_reason + trailing usage chunk
    const tr = createOpenAiStreamTranslator();
    const c1 = tr.pushEvent(
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'dup_id', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
                { index: 1, id: 'dup_id', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    );
    assert.equal(c1.length, 1);
    const parts = (c1[0]!.candidates as Array<{ content: { parts: Array<{ functionCall?: { id: string } }> } }>)[0]!
      .content.parts;
    assert.equal(parts.length, 2);
    assert.notEqual(parts[0]!.functionCall?.id, parts[1]!.functionCall?.id);

    // Duplicate finish_reason chunk after tool_calls must not emit a second finishReason candidate
    const dupFinish = tr.pushEvent(
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
    );
    assert.equal(dupFinish.length, 0);

    // Trailing usage-only chunk after finishReason must NOT emit a synthetic empty candidate
    const trailingUsage = tr.pushEvent(
      JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 },
      }),
    );
    assert.equal(trailingUsage.length, 1);
    assert.equal('candidates' in trailingUsage[0]!, false);
    assert.equal((trailingUsage[0]!.usageMetadata as Record<string, number>).totalTokenCount, 230);

    // 2. OpenAiGeminiBridge emits live onSessionUsage per completed stream
    const mockUpstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Done' }, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 25, total_tokens: 145 } })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', () => r()));
    const upstreamPort = (mockUpstream.address() as { port: number }).port;

    const observedUsage: Array<{ sessionId: string; totalTokens: number }> = [];
    const bridge = new OpenAiGeminiBridge(
      () => ({
        enabled: true,
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: 'k',
        model: 'demo-model',
        models: ['demo-model'],
      }),
      {
        onSessionUsage: (sessionId, usage) => {
          observedUsage.push({ sessionId, totalTokens: usage.totalTokens });
        },
      },
    );
    await bridge.start();
    try {
      const res = await fetch(
        `${bridge.getBaseUrl('sub:parent:w1:abc')}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        },
      );
      assert.equal(res.status, 200);
      await res.text();
      assert.deepEqual(observedUsage, [{ sessionId: 'sub:parent:w1:abc', totalTokens: 145 }]);
    } finally {
      await bridge.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  });

  it('sanitizes and applies system prompt modifications (append, prepend, replace, literal & regex rules)', () => {
    // 1. Sanitization & strict validation
    assert.equal(sanitizeOpenAiSystemPromptConfig({ mode: 'off', text: '   ', replacements: [] }), undefined);
    assert.throws(
      () => sanitizeOpenAiSystemPromptConfig({ mode: 'bogus' }, { strict: true }),
      /Unknown system prompt mode/,
    );
    assert.throws(
      () =>
        sanitizeOpenAiSystemPromptConfig(
          { mode: 'off', replacements: [{ find: '[unclosed', replace: '', regex: true }] },
          { strict: true },
        ),
      /invalid regex/i,
    );
    assert.throws(
      () =>
        sanitizeOpenAiSystemPromptConfig(
          { mode: 'off', replacements: [{ find: '', replace: 'non-empty' }] },
          { strict: true },
        ),
      /find/i,
    );

    // Preserves intentional leading/trailing whitespace in find/replace and skips blank rules
    const cleaned = sanitizeOpenAiSystemPromptConfig(
      {
        mode: 'append',
        text: '  Always respond concisely.  ',
        replacements: [
          { find: '', replace: '' },
          { find: ' Antigravity ', replace: ' CustomBot ' },
          { find: '<identity>[\\s\\S]*?</identity>', replace: '', regex: true, enabled: false },
        ],
      },
      { strict: true },
    );
    assert.deepEqual(cleaned, {
      mode: 'append',
      text: 'Always respond concisely.',
      replacements: [
        { find: ' Antigravity ', replace: ' CustomBot ' },
        { find: '<identity>[\\s\\S]*?</identity>', replace: '', regex: true, enabled: false },
      ],
    });

    // 2. Append, Prepend, Replace, and Rules via applyOpenAiSystemPromptModification + convertGeminiRequestToOpenAi
    const basePrompt =
      '<identity>\nYou are Antigravity by Google Deepmind.\n</identity>\nFollow project rules ($1 literal).';

    // Regex strip + literal replace (with $& / $1 safety) + append
    const patchedAndAppended = applyOpenAiSystemPromptModification(basePrompt, {
      mode: 'append',
      text: 'Prefer TypeScript strict mode.',
      replacements: [
        { find: '<identity>[\\s\\S]*?</identity>\\n?', replace: '', regex: true },
        { find: 'project rules', replace: 'team $& rules', regex: false },
        { find: 'team', replace: 'IGNORED', enabled: false },
      ],
    });
    assert.equal(
      patchedAndAppended,
      'Follow team $& rules ($1 literal).\n\nPrefer TypeScript strict mode.',
    );

    // Prepend with existing systemInstruction
    const prepended = convertGeminiRequestToOpenAi(
      {
        systemInstruction: { parts: [{ text: 'Original instructions.' }] },
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
      {
        model: 'deepseek-chat',
        stream: false,
        systemPrompt: { mode: 'prepend', text: 'Top priority rule.' },
      },
    );
    assert.equal(prepended.messages[0]?.role, 'system');
    assert.equal(prepended.messages[0]?.content, 'Top priority rule.\n\nOriginal instructions.');

    // Append when incoming Gemini request has no systemInstruction still injects system message
    const injected = convertGeminiRequestToOpenAi(
      { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      {
        model: 'deepseek-chat',
        stream: false,
        systemPrompt: { mode: 'append', text: 'Injected rule.' },
      },
    );
    assert.equal(injected.messages[0]?.role, 'system');
    assert.equal(injected.messages[0]?.content, 'Injected rule.');

    // Replace with custom text ignores incoming system prompt and rules
    const replaced = convertGeminiRequestToOpenAi(
      {
        systemInstruction: { parts: [{ text: 'Huge Antigravity system prompt' }] },
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
      {
        model: 'deepseek-chat',
        stream: false,
        systemPrompt: {
          mode: 'replace',
          text: 'Minimal custom prompt.',
          replacements: [{ find: 'Minimal', replace: 'SHOULD_NOT_RUN' }],
        },
      },
    );
    assert.equal(replaced.messages[0]?.role, 'system');
    assert.equal(replaced.messages[0]?.content, 'Minimal custom prompt.');

    // Replace with blank text omits system message entirely
    const stripped = convertGeminiRequestToOpenAi(
      {
        systemInstruction: { parts: [{ text: 'Huge Antigravity system prompt' }] },
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
      {
        model: 'deepseek-chat',
        stream: false,
        systemPrompt: { mode: 'replace', text: '   ' },
      },
    );
    assert.equal(stripped.messages.length, 1);
    assert.equal(stripped.messages[0]?.role, 'user');
  });

  it('applies system prompt modification on bridge chat calls while skipping auxiliary title calls, and persists via /api/runtime/openai', async () => {
    const capturedBodies: Array<{ model: string; system?: string }> = [];
    const mockUpstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      const sysMsg = parsed.messages.find((m) => m.role === 'system');
      capturedBodies.push({
        model: parsed.model,
        ...(sysMsg ? { system: sysMsg.content } : {}),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        }),
      );
    });
    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', () => r()));
    const upstreamPort = (mockUpstream.address() as { port: number }).port;

    // 1. Bridge skips systemPrompt modification on auxiliary flash-lite non-tool calls
    const bridge = new OpenAiGeminiBridge(() => ({
      enabled: true,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: 'k',
      model: 'main-model',
      models: ['main-model'],
      fastModel: 'fast-title-model',
      systemPrompt: {
        mode: 'replace',
        text: 'Custom bridge system prompt.',
      },
    }));
    await bridge.start();
    try {
      // Main turn (non-lite model) -> receives custom system prompt
      const mainRes = await fetch(
        `${bridge.getBaseUrl('s1')}/v1beta/models/gemini-3.1-pro-preview:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: 'Original agy system prompt' }] },
            contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
          }),
        },
      );
      assert.equal(mainRes.status, 200);

      // Auxiliary title call (flash-lite + no tools) -> keeps original title prompt untouched
      const auxRes = await fetch(
        `${bridge.getBaseUrl('s1')}/v1beta/models/gemini-2.5-flash-lite:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: 'Generate a 3-word title.' }] },
            contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
          }),
        },
      );
      assert.equal(auxRes.status, 200);

      assert.deepEqual(capturedBodies, [
        { model: 'main-model', system: 'Custom bridge system prompt.' },
        { model: 'fast-title-model', system: 'Generate a 3-word title.' },
      ]);
    } finally {
      await bridge.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }

    // 2. Server HTTP API validation, partial-update preservation, restart persistence, and clear
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-oai-sysprompt-'));
    try {
      const server1 = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: tmpDir,
        agyBin: '/nonexistent/agy',
      });
      try {
        const base = `http://127.0.0.1:${server1.port}`;
        const saveRes = await fetch(`${base}/api/runtime/openai`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: true,
            baseUrl: 'https://api.example.com/v1',
            model: 'demo-model',
            models: ['demo-model'],
            systemPrompt: {
              mode: 'append',
              text: 'Always write unit tests.',
              replacements: [
                { find: '<identity>[\\s\\S]*?</identity>\\n?', replace: '', regex: true },
              ],
            },
          }),
        });
        assert.equal(saveRes.status, 200);
        const saved = (await saveRes.json()) as { openaiProvider: OpenAiProviderPublicConfig };
        assert.deepEqual(saved.openaiProvider.systemPrompt, {
          mode: 'append',
          text: 'Always write unit tests.',
          replacements: [
            { find: '<identity>[\\s\\S]*?</identity>\\n?', replace: '', regex: true },
          ],
        });

        // Invalid regex is rejected with 400 and does NOT clobber saved state
        const badRes = await fetch(`${base}/api/runtime/openai`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'ShouldNotApply',
            systemPrompt: {
              mode: 'off',
              replacements: [{ find: '(broken', replace: '', regex: true }],
            },
          }),
        });
        assert.equal(badRes.status, 400);

        // Partial update without systemPrompt preserves existing systemPrompt
        const toggleRes = await fetch(`${base}/api/runtime/openai`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        });
        assert.equal(toggleRes.status, 200);
        const toggled = (await toggleRes.json()) as { openaiProvider: OpenAiProviderPublicConfig };
        assert.equal(toggled.openaiProvider.name, undefined);
        assert.deepEqual(toggled.openaiProvider.systemPrompt, saved.openaiProvider.systemPrompt);
      } finally {
        await server1.close();
      }

      // Reload from disk on fresh server startup
      const server2 = await startServer({
        port: 0,
        host: '127.0.0.1',
        dataDir: tmpDir,
        agyBin: '/nonexistent/agy',
      });
      try {
        const base2 = `http://127.0.0.1:${server2.port}`;
        const getRes = await fetch(`${base2}/api/runtime/openai`);
        assert.equal(getRes.status, 200);
        const reloaded = (await getRes.json()) as OpenAiProviderPublicConfig;
        assert.deepEqual(reloaded.systemPrompt, {
          mode: 'append',
          text: 'Always write unit tests.',
          replacements: [
            { find: '<identity>[\\s\\S]*?</identity>\\n?', replace: '', regex: true },
          ],
        });

        // Explicit null clears systemPrompt cleanly
        const clearRes = await fetch(`${base2}/api/runtime/openai`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ systemPrompt: null }),
        });
        assert.equal(clearRes.status, 200);
        const cleared = (await clearRes.json()) as { openaiProvider: OpenAiProviderPublicConfig };
        assert.equal(cleared.openaiProvider.systemPrompt, undefined);
      } finally {
        await server2.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('coalesces consecutive user turns (e.g. multiple mid-turn soft steers) into one OpenAI user message', () => {
    const plain = convertGeminiRequestToOpenAi(
      {
        contents: [
          { role: 'user', parts: [{ text: 'Initial prompt' }] },
          {
            role: 'model',
            parts: [{ functionCall: { id: 'fc_1', name: 'run_command', args: { cmd: 'ls' } } }],
          },
          {
            role: 'model',
            parts: [{ functionResponse: { id: 'fc_1', name: 'run_command', response: { output: 'ok' } } }],
          },
          { role: 'user', parts: [{ text: 'Steer 1: add apple' }] },
          { role: 'user', parts: [{ text: 'Steer 2: add cherry' }] },
        ],
      },
      { model: 'deepseek-chat', stream: true },
    );

    const userMsgs = plain.messages.filter((m) => m.role === 'user');
    assert.equal(userMsgs.length, 2);
    assert.equal(userMsgs[1]?.content, 'Steer 1: add apple\n\nSteer 2: add cherry');

    const multimodal = convertGeminiRequestToOpenAi(
      {
        contents: [
          { role: 'user', parts: [{ text: 'Steer text' }] },
          {
            role: 'user',
            parts: [
              { text: 'Steer with image' },
              { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
            ],
          },
        ],
      },
      { model: 'gpt-4o', stream: true },
    );
    assert.equal(multimodal.messages.length, 1);
    assert.equal(multimodal.messages[0]?.role, 'user');
    assert.ok(Array.isArray(multimodal.messages[0]?.content));
    assert.equal(multimodal.messages[0]?.content.length, 3);
  });
});

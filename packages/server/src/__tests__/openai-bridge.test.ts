import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OpenAiProviderPublicConfig, RuntimeStatus } from '@graviton/shared';
import {
  OpenAiGeminiBridge,
  buildOpenAiModelDescriptors,
  convertGeminiRequestToOpenAi,
  convertGeminiSchemaToJsonSchema,
  convertOpenAiResponseToGemini,
  createOpenAiStreamTranslator,
  normalizeOpenAiBaseUrl,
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
    let failStreamOptsOnce = true;

    const mockOpenAi = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');

      if (req.url === '/v1/models' && req.method === 'GET') {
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

        // Verify runtime.json survives restart without persisting the secret key
        const rawRuntimeJson = await readFile(path.join(dataDir, 'runtime.json'), 'utf8');
        assert.doesNotMatch(rawRuntimeJson, /upstream-secret-key/);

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
        assert.equal(reloaded.openaiProvider?.hasApiKey, false);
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
});

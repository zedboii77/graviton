import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OpenAiProviderPublicConfig, RuntimeStatus } from '@graviton/shared';
import {
  buildGeminiWebSearchResponse,
  clearWebSearchCache,
  executeWebSearch,
  normalizeWebSearchBaseUrl,
  parseBingRssXml,
  parseExaMcpPayload,
  parseSearchQuery,
} from '../services/web-search.js';
import {
  OpenAiGeminiBridge,
  convertOpenAiResponseToGemini,
  createOpenAiStreamTranslator,
  extractGeminiSearchQuery,
  extractToolNullableKeys,
  isGeminiWebSearchRequest,
  type OpenAiProviderConfig,
} from '../services/openai-bridge.js';
import { AcpCliDriver } from '../drivers/acp-driver.js';
import { startServer } from '../index.js';
import { writeFakeAgy } from './fake-agy.js';

const execFileAsync = promisify(execFile);

describe('Web search for OpenAI-compatible custom providers', () => {
  it('parses queries, site: domains, and validates web search base URLs', () => {
    const parsed = parseSearchQuery('  node.js   lts  site:https://nodejs.org/en/  site:NODEJS.ORG ');
    assert.deepEqual(parsed.domains, ['nodejs.org']);
    assert.equal(parsed.cleanQuery, 'node.js lts');
    assert.equal(parsed.fullQuery, 'node.js lts site:nodejs.org');

    const noSite = parseSearchQuery('typescript 5.8 release notes');
    assert.deepEqual(noSite.domains, []);
    assert.equal(noSite.cleanQuery, 'typescript 5.8 release notes');
    assert.equal(noSite.fullQuery, 'typescript 5.8 release notes');

    assert.equal(
      normalizeWebSearchBaseUrl('https://search.example.com/search///'),
      'https://search.example.com',
    );
    assert.throws(() => normalizeWebSearchBaseUrl('ftp://search.example.com'), /http:\/\/ or https:\/\//);
    assert.throws(
      () => normalizeWebSearchBaseUrl('https://user:pass@search.example.com'),
      /credentials/,
    );
  });

  it('parses Exa MCP SSE/JSON payloads safely even when highlights contain markdown tables with ---', () => {
    const sampleText = [
      'Title: Node.js — Releases',
      'URL: https://nodejs.org/en/about/previous-releases',
      'Published: 2026-11-11',
      'Author: N/A',
      'Highlights:',
      '| Node.js | Status |',
      '| --- | --- |',
      '| v26 | LTS |',
      '',
      '---',
      '',
      'Title: Download Node.js',
      'URL: https://nodejs.org/en/download',
      'Published: N/A',
      'Author: N/A',
      'Highlights:',
      'Get Node.js v26.13.1 LTS',
      '',
      '---',
      '',
      'Title: Malicious',
      'URL: javascript:alert(1)',
      'Highlights:',
      'Should be ignored',
    ].join('\n');

    const sseBody = `event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: sampleText }] },
    })}\n\n`;

    const results = parseExaMcpPayload(sseBody, 5);
    assert.equal(results.length, 2);
    assert.equal(results[0].title, 'Node.js — Releases');
    assert.equal(results[0].url, 'https://nodejs.org/en/about/previous-releases');
    assert.equal(results[0].publishedDate, '2026-11-11');
    assert.match(results[0].snippet, /v26 \| LTS/);
    assert.equal(results[1].title, 'Download Node.js');
    assert.equal(results[1].publishedDate, undefined);
  });

  it('parses Bing RSS XML with CDATA, HTML entities, and deduplication', () => {
    const xml = `<?xml version="1.0" encoding="utf-8" ?>
      <rss version="2.0"><channel>
        <item>
          <title><![CDATA[Node.js &amp; npm &#39;Guide&#39;]]></title>
          <link>https://nodejs.org/en/download</link>
          <description>Download &lt;b&gt;Node.js&lt;/b&gt; &amp; npm today.</description>
          <pubDate>Thu, 26 Nov 2026 21:49:00 GMT</pubDate>
        </item>
        <item>
          <title>Duplicate URL</title>
          <link>https://nodejs.org/en/download/</link>
          <description>Duplicate entry should be deduplicated.</description>
        </item>
        <item>
          <title>Second Result</title>
          <link>https://example.com/docs?a=1&amp;b=2</link>
          <description>Second snippet</description>
        </item>
      </channel></rss>`;

    const results = parseBingRssXml(xml, 5);
    assert.equal(results.length, 2);
    assert.equal(results[0].title, "Node.js & npm 'Guide'");
    assert.equal(results[0].snippet, 'Download Node.js & npm today.');
    assert.equal(results[0].publishedDate, 'Thu, 26 Nov 2026 21:49:00 GMT');
    assert.equal(results[1].url, 'https://example.com/docs?a=1&b=2');
  });

  it('runs automatic multi-tier fallback (Exa MCP -> Bing RSS -> DDG/Wikipedia) and caches results', async () => {
    clearWebSearchCache();
    const calls: string[] = [];

    // 1. Exa fails with 429 -> Bing RSS succeeds
    const mockFetch1: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('mcp.exa.ai')) {
        return new Response('rate limited', { status: 429 });
      }
      if (url.includes('bing.com/search')) {
        return new Response(
          '<rss><channel><item><title>Bing Hit</title><link>https://example.org/bing</link><description>From Bing RSS</description></item></channel></rss>',
          { status: 200, headers: { 'Content-Type': 'application/xml' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const res1 = await executeWebSearch('graviton test fallback', { fetchImpl: mockFetch1 });
    assert.equal(res1.providerUsed, 'Bing');
    assert.equal(res1.results.length, 1);
    assert.equal(res1.results[0].url, 'https://example.org/bing');
    assert.equal(calls.length, 2);

    // Cache hit should NOT invoke fetch again
    const res1Cached = await executeWebSearch('graviton test fallback', { fetchImpl: mockFetch1 });
    assert.equal(res1Cached.results[0].url, 'https://example.org/bing');
    assert.equal(calls.length, 2);

    // 2. Both Exa & Bing fail -> Wikipedia + DuckDuckGo succeeds
    const mockFetch2: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('mcp.exa.ai') || url.includes('bing.com')) {
        return new Response('unavailable', { status: 503 });
      }
      if (url.includes('api.duckduckgo.com')) {
        return new Response(
          JSON.stringify({ Answer: 'TypeScript is a typed superset of JavaScript.' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('en.wikipedia.org')) {
        return new Response(
          JSON.stringify({
            query: {
              search: [
                {
                  title: 'TypeScript',
                  snippet: '<span class="searchmatch">TypeScript</span> is a programming language.',
                  timestamp: '2026-10-01T00:00:00Z',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('', { status: 404 });
    };

    const res2 = await executeWebSearch('what is typescript', {
      fetchImpl: mockFetch2,
      bypassCache: true,
    });
    assert.equal(res2.providerUsed, 'DuckDuckGo / Wikipedia');
    assert.equal(res2.answer, 'TypeScript is a typed superset of JavaScript.');
    assert.equal(res2.results.length, 1);
    assert.equal(res2.results[0].url, 'https://en.wikipedia.org/wiki/TypeScript');
    assert.equal(res2.results[0].snippet, 'TypeScript is a programming language.');
  });

  it('supports dedicated search backends (Tavily, Brave, Serper, Exa API, SearXNG) and falls back cleanly on error', async () => {
    // Tavily with domain filter
    let tavilyBody: Record<string, unknown> = {};
    const tavilyRes = await executeWebSearch('release notes site:react.dev', {
      config: { provider: 'tavily', apiKey: 'tvly-test' },
      bypassCache: true,
      fetchImpl: async (input, init) => {
        assert.equal(String(input), 'https://api.tavily.com/search');
        tavilyBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            answer: 'React 19.2 is the latest release.',
            results: [{ title: 'React Blog', url: 'https://react.dev/blog', content: 'Latest React updates.' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.equal(tavilyBody.query, 'release notes');
    assert.deepEqual(tavilyBody.include_domains, ['react.dev']);
    assert.equal(tavilyRes.providerUsed, 'Tavily');
    assert.equal(tavilyRes.answer, 'React 19.2 is the latest release.');
    assert.equal(tavilyRes.results[0].url, 'https://react.dev/blog');

    // Brave
    const braveRes = await executeWebSearch('vite 6', {
      config: { provider: 'brave', apiKey: 'brave-key' },
      bypassCache: true,
      fetchImpl: async (input, init) => {
        assert.match(String(input), /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search/);
        assert.equal((init?.headers as Record<string, string>)['X-Subscription-Token'], 'brave-key');
        return new Response(
          JSON.stringify({
            web: { results: [{ title: 'Vite', url: 'https://vite.dev/', description: 'Next gen frontend tooling' }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.equal(braveRes.providerUsed, 'Brave Search');
    assert.equal(braveRes.results[0].url, 'https://vite.dev/');

    // Serper
    const serperRes = await executeWebSearch('node version', {
      config: { provider: 'serper', apiKey: 'serper-key' },
      bypassCache: true,
      fetchImpl: async (_input, init) => {
        assert.equal((init?.headers as Record<string, string>)['X-API-KEY'], 'serper-key');
        return new Response(
          JSON.stringify({
            answerBox: { answer: 'Node.js 26 LTS' },
            organic: [{ title: 'Node.js', link: 'https://nodejs.org/', snippet: 'Official site' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.equal(serperRes.providerUsed, 'Serper');
    assert.equal(serperRes.answer, 'Node.js 26 LTS');
    assert.equal(serperRes.results[0].url, 'https://nodejs.org/');

    // Exa API
    const exaApiRes = await executeWebSearch('rust async site:rust-lang.org', {
      config: { provider: 'exa', apiKey: 'exa-key' },
      bypassCache: true,
      fetchImpl: async (_input, init) => {
        assert.equal((init?.headers as Record<string, string>)['x-api-key'], 'exa-key');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        assert.deepEqual(body.includeDomains, ['rust-lang.org']);
        return new Response(
          JSON.stringify({
            results: [{ title: 'Rust Async', url: 'https://rust-lang.org/async', highlights: ['Async Rust'] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.equal(exaApiRes.providerUsed, 'Exa API');
    assert.equal(exaApiRes.results[0].snippet, 'Async Rust');

    // SearXNG with fallback when unreachable
    const searxFallback = await executeWebSearch('searxng fallback test', {
      config: { provider: 'searxng', baseUrl: 'https://search.internal.local', apiKey: 'tok' },
      bypassCache: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.startsWith('https://search.internal.local')) {
          return new Response('bad gateway', { status: 502 });
        }
        if (url.includes('mcp.exa.ai')) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                content: [
                  {
                    type: 'text',
                    text: 'Title: Fallback Hit\nURL: https://example.com/fb\nHighlights:\nRecovered via Exa.',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('', { status: 404 });
      },
    });
    assert.equal(searxFallback.providerUsed, 'Exa');
    assert.match(searxFallback.fallbackNote ?? '', /searxng.*502.*Exa/i);
    assert.equal(searxFallback.results[0].url, 'https://example.com/fb');
  });

  it('detects Gemini googleSearch requests, strips null non-nullable tool args, and intercepts in OpenAiGeminiBridge', async () => {
    // 1. Detection helpers
    assert.equal(isGeminiWebSearchRequest({ tools: [{ googleSearch: {} }] }), true);
    assert.equal(isGeminiWebSearchRequest({ tools: [{ google_search: {} }] }), true);
    assert.equal(isGeminiWebSearchRequest({ tools: [{ googleSearchRetrieval: {} }] }), true);
    assert.equal(
      isGeminiWebSearchRequest({
        tools: [{ functionDeclarations: [{ name: 'search_web' }] }, { googleSearch: {} }],
      }),
      false,
    );
    assert.equal(
      extractGeminiSearchQuery({
        contents: [{ role: 'user', parts: [{ text: 'node lts site:nodejs.org' }] }],
      }),
      'node lts site:nodejs.org',
    );

    // 2. Null optional tool argument stripping (prevents agy "at '/domain': got null, want string")
    const nullableMap = extractToolNullableKeys([
      {
        functionDeclarations: [
          {
            name: 'search_web',
            parametersJsonSchema: {
              type: 'object',
              properties: {
                query: { type: 'string' },
                domain: { type: 'string' },
                allowNullField: { type: ['string', 'null'] },
              },
              required: ['query'],
            },
          },
        ],
      },
    ]);

    const nonStream = convertOpenAiResponseToGemini(
      {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'search_web',
                    arguments: JSON.stringify({ query: 'hello', domain: null, allowNullField: null }),
                  },
                },
              ],
            },
          },
        ],
      },
      { nullableKeysByTool: nullableMap },
    );
    const nonStreamCall = (
      nonStream.candidates as Array<{ content: { parts: Array<{ functionCall?: { args: Record<string, unknown> } }> } }>
    )[0].content.parts[0].functionCall;
    assert.deepEqual(nonStreamCall?.args, { query: 'hello', allowNullField: null });

    const tr = createOpenAiStreamTranslator({ nullableKeysByTool: nullableMap });
    const streamChunks = [
      ...tr.pushEvent(
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_2',
                    type: 'function',
                    function: { name: 'search_web', arguments: '{"query":"world","domain":null}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
      ),
      ...tr.pushEvent('[DONE]'),
    ];
    const streamCall = (
      streamChunks[0].candidates as Array<{
        content: { parts: Array<{ functionCall?: { args: Record<string, unknown> } }> };
      }>
    )[0].content.parts[0].functionCall;
    assert.deepEqual(streamCall?.args, { query: 'world' });

    // 3. Bridge intercepts googleSearch cleanly without touching upstream OpenAI server
    let upstreamHits = 0;
    const mockOpenAi = http.createServer((_req, res) => {
      upstreamHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'upstream passthrough answer' } }],
        }),
      );
    });
    await new Promise<void>((r) => mockOpenAi.listen(0, '127.0.0.1', () => r()));
    const mockPort = (mockOpenAi.address() as { port: number }).port;

    const cfg: OpenAiProviderConfig = {
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: 'gpt-4.1',
      models: ['gpt-4.1'],
      apiKey: 'k',
      webSearch: { provider: 'auto' },
    };

    const bridge = new OpenAiGeminiBridge(() => cfg, {
      runWebSearch: async (query) => ({
        query,
        providerUsed: 'MockExa',
        results: [
          {
            title: 'Graviton Docs',
            url: 'https://example.com/graviton',
            snippet: 'Live web search works on custom providers.',
          },
        ],
      }),
    });
    await bridge.start();

    try {
      // Non-streaming generateContent (what agy sends for search_web)
      const res = await fetch(
        `${bridge.getBaseUrl('s1')}/v1beta/models/gemini-3.1-flash-lite-preview:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'graviton docs' }] }],
            tools: [{ googleSearch: {} }],
          }),
        },
      );
      assert.equal(res.status, 200);
      assert.equal(upstreamHits, 0, 'Bridge must not call upstream LLM when handling googleSearch');
      const json = (await res.json()) as {
        candidates: Array<{
          content: { parts: Array<{ text: string }> };
          groundingMetadata?: {
            webSearchQueries?: string[];
            groundingChunks?: Array<{ web: { uri: string; title: string } }>;
          };
        }>;
      };
      assert.match(json.candidates[0].content.parts[0].text, /Live web search works on custom providers/);
      assert.deepEqual(json.candidates[0].groundingMetadata?.groundingChunks, [
        { web: { uri: 'https://example.com/graviton', title: 'Graviton Docs' } },
      ]);

      // Passthrough mode forwards to upstream OpenAI server
      cfg.webSearch = { provider: 'passthrough' };
      const passRes = await fetch(
        `${bridge.getBaseUrl('s1')}/v1beta/models/gemini-3.1-flash-lite-preview:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': bridge.token },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'passthrough query' }] }],
            tools: [{ googleSearch: {} }],
          }),
        },
      );
      assert.equal(passRes.status, 200);
      assert.equal(upstreamHits, 1);
      const passJson = (await passRes.json()) as {
        candidates: Array<{ content: { parts: Array<{ text: string }> } }>;
      };
      assert.equal(passJson.candidates[0].content.parts[0].text, 'upstream passthrough answer');
    } finally {
      await bridge.close();
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
    }

    // Verify Gemini formatter handles empty results gracefully
    const emptyGemini = buildGeminiWebSearchResponse('empty query', {
      query: 'empty query',
      providerUsed: 'auto',
      results: [],
      errors: ['timeout'],
    });
    const emptyText = (
      emptyGemini.candidates as Array<{ content: { parts: Array<{ text: string }> } }>
    )[0].content.parts[0].text;
    assert.match(emptyText, /No live web search results/);
    assert.match(emptyText, /timeout/);
  });

  it('persists webSearch config in runtime.json and webSearchApiKey privately in 0600 provider-credentials.json across restarts', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-ws-persist-'));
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
      const saveRes = await fetch(`${base}/api/runtime/openai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: 'https://openrouter.ai/api/v1',
          model: 'openai/gpt-4.1',
          models: ['openai/gpt-4.1'],
          apiKey: 'oai-secret-123',
          webSearch: {
            provider: 'searxng',
            baseUrl: 'https://search.example.com/search/',
            apiKey: 'ws-secret-456',
          },
        }),
      });
      assert.equal(saveRes.status, 200);
      const saved = (await saveRes.json()) as { openaiProvider: OpenAiProviderPublicConfig };
      assert.deepEqual(saved.openaiProvider.webSearch, {
        provider: 'searxng',
        baseUrl: 'https://search.example.com',
        hasApiKey: true,
      });

      const rawRuntime = await readFile(path.join(dataDir, 'runtime.json'), 'utf8');
      assert.doesNotMatch(rawRuntime, /ws-secret-456/);
      assert.doesNotMatch(rawRuntime, /oai-secret-123/);
      const credsPath = path.join(dataDir, 'provider-credentials.json');
      const credsStat = await stat(credsPath);
      assert.equal(credsStat.mode & 0o777, 0o600);

      // Restart server and verify webSearch config + key survive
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
      assert.deepEqual(reloaded.openaiProvider?.webSearch, {
        provider: 'searxng',
        baseUrl: 'https://search.example.com',
        hasApiKey: true,
      });

      // Clearing webSearch apiKey preserves openaiApiKey
      const clearWsRes = await fetch(`${base}/api/runtime/openai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webSearch: { apiKey: '' } }),
      });
      assert.equal(clearWsRes.status, 200);
      const cleared = (await clearWsRes.json()) as { openaiProvider: OpenAiProviderPublicConfig };
      assert.equal(cleared.openaiProvider.hasApiKey, true);
      assert.equal(cleared.openaiProvider.webSearch?.hasApiKey, false);
    } finally {
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('executes search_web end-to-end through real agy acp and OpenAiGeminiBridge (including null optional domain)', async (t) => {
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

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gc-real-agy-search-'));
    const ws = path.join(tmp, 'ws');
    const profileDir = path.join(tmp, 'profile');
    await mkdir(ws, { recursive: true });

    let toolTurn = 0;
    let receivedToolOutput = '';
    const searchedQueries: string[] = [];

    const mockOpenAi = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        tools?: unknown[];
        messages: Array<{ role: string; content: unknown }>;
      };

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (!body.tools?.length) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Web search test' }, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      toolTurn++;
      if (toolTurn === 1) {
        // Deliberately send `domain: null` (common for GPT/OpenAI-compatible models) to verify stripping
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_sw_1',
                      type: 'function',
                      function: {
                        name: 'search_web',
                        arguments: JSON.stringify({ query: 'graviton release version', domain: null }),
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
        receivedToolOutput = typeof toolMsg?.content === 'string' ? toolMsg.content : '';
        const ok =
          receivedToolOutput.includes('Graviton v9.9') &&
          receivedToolOutput.includes('https://graviton.example/releases');
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: { content: ok ? 'Verified live search_web: Graviton v9.9' : `Unexpected: ${receivedToolOutput}` },
                finish_reason: 'stop',
              },
            ],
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
      model: 'custom/search-coder',
      models: ['custom/search-coder'],
      apiKey: 'demo-key',
      webSearch: { provider: 'auto' },
    };

    const bridge = new OpenAiGeminiBridge(() => oaiCfg, {
      runWebSearch: async (query) => {
        searchedQueries.push(query);
        return {
          query,
          providerUsed: 'Exa',
          results: [
            {
              title: 'Graviton Releases',
              url: 'https://graviton.example/releases',
              snippet: 'Graviton v9.9 adds built-in live web search for custom providers.',
              publishedDate: '2026-11-27',
            },
          ],
        };
      },
    });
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
      let doneResult: { status: string; error?: string } = { status: 'none' };
      await driver.sendPrompt(
        {
          sessionId: 'real-oai-search-sess',
          cwd: ws,
          model: 'custom/search-coder',
          effort: 'medium',
          mode: 'turbo',
        },
        'Search the web for the latest Graviton release',
        undefined,
        {
          onTextDelta: (d) => {
            text += d;
          },
          onToolUpdate: () => undefined,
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
      assert.deepEqual(searchedQueries, ['graviton release version']);
      assert.match(receivedToolOutput, /Sources:\n\[1\] \[Graviton Releases\]\(https:\/\/graviton\.example\/releases\)/);
      assert.match(text, /Verified live search_web: Graviton v9\.9/);
    } finally {
      await driver.dispose();
      await bridge.close();
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

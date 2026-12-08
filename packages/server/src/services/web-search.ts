/**
 * Live web search execution for Graviton's localhost Gemini→OpenAI bridge.
 *
 * When a custom OpenAI-compatible model calls `agy`'s built-in `search_web` tool, `agy` sends
 * a Gemini REST request with `tools: [{ googleSearch: {} }]` to `GOOGLE_GEMINI_BASE_URL`.
 * Standard OpenAI-compatible chat-completion endpoints do not implement Gemini Google Search
 * grounding, so the bridge intercepts those requests and satisfies them via real web search,
 * returning an authentic Gemini response with `groundingMetadata.groundingChunks`.
 *
 * Zero-config default (`auto`):
 *   1. Exa public MCP (`https://mcp.exa.ai/mcp`, `web_search_exa`)
 *   2. Bing Web RSS (`https://www.bing.com/search?format=rss`)
 *   3. DuckDuckGo Instant Answer + Wikipedia Search JSON APIs
 *
 * Optional dedicated backends: Tavily, Brave Search API, Serper.dev, Exa API, SearXNG, or
 * upstream passthrough.
 */
import type { OpenAiWebSearchProvider, OpenAiWebSearchPublicConfig } from '@graviton/shared';
import { SERVER_VERSION } from '../version.js';

export interface OpenAiWebSearchConfig {
  provider: OpenAiWebSearchProvider;
  baseUrl?: string;
  apiKey?: string;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string;
}

export interface WebSearchResponse {
  query: string;
  providerUsed: string;
  results: WebSearchResult[];
  answer?: string;
  fallbackNote?: string;
  errors?: string[];
}

export interface ParsedSearchQuery {
  /** Normalized query preserving cleaned `site:<host>` operators. */
  fullQuery: string;
  /** Query text with `site:...` operators removed (falls back to `fullQuery` if empty). */
  cleanQuery: string;
  /** Extracted unique domain hostnames from `site:...` operators. */
  domains: string[];
}

export interface WebSearchRunOptions {
  config?: OpenAiWebSearchConfig;
  maxResults?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Disable TTL cache (useful in unit tests). */
  bypassCache?: boolean;
}

export const VALID_WEB_SEARCH_PROVIDERS: ReadonlySet<OpenAiWebSearchProvider> = new Set([
  'auto',
  'tavily',
  'brave',
  'serper',
  'exa',
  'searxng',
  'passthrough',
]);

const DEFAULT_MAX_RESULTS = 6;
const MAX_ALLOWED_RESULTS = 8;
const MAX_SNIPPET_CHARS = 1_100;
const MAX_TOTAL_SUMMARY_CHARS = 8_000;
const DEFAULT_PROVIDER_TIMEOUT_MS = 9_000;
const FALLBACK_PROVIDER_TIMEOUT_MS = 7_000;
const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 64;

const GRAVITON_USER_AGENT = `Graviton/${SERVER_VERSION} (+https://github.com/Gemini4Neon/graviton)`;

const EXA_MCP_ENDPOINT = 'https://mcp.exa.ai/mcp';
const BING_RSS_ENDPOINT = 'https://www.bing.com/search';
const DDG_IA_ENDPOINT = 'https://api.duckduckgo.com/';
const WIKIPEDIA_API_ENDPOINT = 'https://en.wikipedia.org/w/api.php';
const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const SERPER_ENDPOINT = 'https://google.serper.dev/search';
const EXA_API_ENDPOINT = 'https://api.exa.ai/search';

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
};

export function normalizeWebSearchProvider(raw: unknown): OpenAiWebSearchProvider {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase() as OpenAiWebSearchProvider;
    if (VALID_WEB_SEARCH_PROVIDERS.has(clean)) return clean;
  }
  return 'auto';
}

/** Validates and normalizes an optional custom search base URL (e.g. SearXNG). */
export function normalizeWebSearchBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Web search Base URL must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Web search Base URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Do not include credentials in the Web search Base URL; use the API key field instead.');
  }
  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/search')) {
    cleanPath = cleanPath.slice(0, -'/search'.length);
  }
  return `${parsed.origin}${cleanPath}`;
}

export function toPublicWebSearchConfig(cfg?: OpenAiWebSearchConfig): OpenAiWebSearchPublicConfig {
  return {
    provider: normalizeWebSearchProvider(cfg?.provider),
    ...(cfg?.baseUrl?.trim() ? { baseUrl: cfg.baseUrl.trim() } : {}),
    hasApiKey: Boolean(cfg?.apiKey?.trim()),
  };
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function cleanText(raw: string, maxChars = MAX_SNIPPET_CHARS): string {
  const withoutCdata = raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1');
  const decodedOnce = decodeHtmlEntities(withoutCdata);
  const withoutBlockTags = decodedOnce.replace(/<\/?(?:br|p|div|li|ul|ol|tr|td|th|h[1-6]|blockquote|section|article)\b[^>]*>/gi, ' ');
  const withoutTags = withoutBlockTags.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  const decoded = decodeHtmlEntities(withoutTags);
  const noCtrl = decoded.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  const normalized = noCtrl
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function sanitizeHttpUrl(raw: string): string | null {
  const trimmed = decodeHtmlEntities(raw.trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')).trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function cleanDomainToken(raw: string): string | null {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!host || !host.includes('.')) return null;
    return host;
  } catch {
    return null;
  }
}

/** Extracts `site:<domain>` operators and normalizes query whitespace. */
export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const collapsed = rawQuery.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return { fullQuery: '', cleanQuery: '', domains: [] };
  }

  const domains: string[] = [];
  const seenDomains = new Set<string>();
  const remainingTokens: string[] = [];

  for (const token of collapsed.split(' ')) {
    const siteMatch = token.match(/^site:(.+)$/i);
    if (siteMatch) {
      const cleaned = cleanDomainToken(siteMatch[1]);
      if (cleaned) {
        if (!seenDomains.has(cleaned)) {
          seenDomains.add(cleaned);
          domains.push(cleaned);
        }
        continue;
      }
    }
    remainingTokens.push(token);
  }

  const cleanQuery = remainingTokens.join(' ').trim();
  const siteSuffix = domains.map((d) => `site:${d}`).join(' ');
  const fullQuery = [cleanQuery, siteSuffix].filter(Boolean).join(' ').trim();

  return {
    fullQuery: fullQuery || collapsed,
    cleanQuery: cleanQuery || fullQuery || collapsed,
    domains,
  };
}

function deduplicateResults(results: WebSearchResult[], maxResults: number): WebSearchResult[] {
  const out: WebSearchResult[] = [];
  const seen = new Set<string>();
  for (const item of results) {
    const url = sanitizeHttpUrl(item.url);
    if (!url) continue;
    const dedupeKey = url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const title = cleanText(item.title || new URL(url).hostname, 220) || new URL(url).hostname;
    const snippet = cleanText(item.snippet || '', MAX_SNIPPET_CHARS);
    const publishedDate = item.publishedDate ? cleanText(item.publishedDate, 64) : undefined;
    out.push({
      title,
      url,
      snippet,
      ...(publishedDate && publishedDate.toLowerCase() !== 'n/a' ? { publishedDate } : {}),
    });
    if (out.length >= maxResults) break;
  }
  return out;
}

function combineSignal(external: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Web search timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort(external?.reason ?? new Error('Aborted'));
  if (external) {
    if (external.aborted) {
      onAbort();
    } else {
      external.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

function looksLikeBotChallenge(status: number, body: string): boolean {
  if (status === 202 || status === 403 || status === 429) return true;
  const head = body.slice(0, 4_000);
  return /anomaly-modal|verify you are human|captcha|cf-challenge|turnstile|access denied/i.test(head);
}

// ---------------------------------------------------------------------------
// Individual search backend parsers & executors
// ---------------------------------------------------------------------------

/** Parses Exa MCP (`web_search_exa`) SSE or JSON-RPC response text into structured results. */
export function parseExaMcpPayload(rawBody: string, maxResults = DEFAULT_MAX_RESULTS): WebSearchResult[] {
  let rpcPayload: Record<string, unknown> | null = null;
  const trimmed = rawBody.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{')) {
    try {
      rpcPayload = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return [];
    }
  } else {
    // SSE stream: collect the last JSON-RPC data line with a `result`
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;
      try {
        const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          rpcPayload = parsed;
        }
      } catch {
        // ignore non-JSON SSE lines
      }
    }
  }

  if (!rpcPayload) return [];
  const resultObj = rpcPayload.result as Record<string, unknown> | undefined;
  const contentArr = Array.isArray(resultObj?.content)
    ? (resultObj.content as Array<Record<string, unknown>>)
    : [];
  const fullText = contentArr
    .map((c) => (typeof c?.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n\n');
  if (!fullText.trim()) return [];

  // Split strictly on entry headers (`Title: ...\nURL: http...`) so markdown tables/rules (`---`)
  // inside highlights never break parsing.
  const blocks = fullText.split(/(?:^|\n)(?:---\s*\n+)?(?=Title:\s*[^\n]+\r?\nURL:\s*https?:\/\/)/);
  const parsedResults: WebSearchResult[] = [];

  for (const block of blocks) {
    const cleanBlock = block.replace(/\n---\s*$/, '').trim();
    if (!cleanBlock) continue;
    const titleMatch = cleanBlock.match(/^Title:\s*(.+)$/m);
    const urlMatch = cleanBlock.match(/^URL:\s*(https?:\/\/\S+)$/m);
    if (!urlMatch) continue;

    const publishedMatch = cleanBlock.match(/^Published:\s*(.+)$/m);
    const bodyMatch = cleanBlock.match(/^(?:Highlights|Text|Summary):\s*([\s\S]*)$/m);
    const rawSnippet = bodyMatch ? bodyMatch[1] : '';
    const rawPublished = publishedMatch ? publishedMatch[1].trim() : undefined;

    parsedResults.push({
      title: titleMatch ? titleMatch[1].trim() : urlMatch[1].trim(),
      url: urlMatch[1].trim(),
      snippet: rawSnippet.trim(),
      ...(rawPublished && rawPublished.toLowerCase() !== 'n/a' ? { publishedDate: rawPublished } : {}),
    });
  }

  return deduplicateResults(parsedResults, maxResults);
}

/** Parses Bing RSS XML (`format=rss`) into structured search results. */
export function parseBingRssXml(xml: string, maxResults = DEFAULT_MAX_RESULTS): WebSearchResult[] {
  if (!xml.includes('<item>')) return [];
  const items: WebSearchResult[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  const extractTag = (block: string, tag: string): string => {
    const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    return m ? m[1].trim() : '';
  };

  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const url = extractTag(block, 'link');
    const title = extractTag(block, 'title');
    const description = extractTag(block, 'description');
    const pubDate = extractTag(block, 'pubDate');
    if (!url) continue;
    items.push({
      title: title || url,
      url,
      snippet: description,
      ...(pubDate ? { publishedDate: pubDate } : {}),
    });
  }

  return deduplicateResults(items, maxResults);
}

async function searchExaMcp(
  parsed: ParsedSearchQuery,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[]> {
  const { signal: reqSignal, cleanup } = combineSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(EXA_MCP_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'User-Agent': GRAVITON_USER_AGENT,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'web_search_exa',
          arguments: {
            query: parsed.fullQuery,
            numResults: maxResults,
          },
        },
      }),
      signal: reqSignal,
    });
    const text = await res.text();
    if (!res.ok || looksLikeBotChallenge(res.status, text)) {
      throw new Error(`Exa MCP returned HTTP ${res.status}`);
    }
    return parseExaMcpPayload(text, maxResults);
  } finally {
    cleanup();
  }
}

async function searchBingRss(
  parsed: ParsedSearchQuery,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[]> {
  const { signal: reqSignal, cleanup } = combineSignal(signal, timeoutMs);
  try {
    const url = `${BING_RSS_ENDPOINT}?q=${encodeURIComponent(parsed.fullQuery)}&format=rss&count=${maxResults}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/rss+xml, application/xml, text/xml;q=0.9',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': GRAVITON_USER_AGENT,
      },
      signal: reqSignal,
    });
    const text = await res.text();
    if (!res.ok || looksLikeBotChallenge(res.status, text)) {
      throw new Error(`Bing RSS returned HTTP ${res.status}`);
    }
    if (!text.includes('<rss') && !text.includes('<item>')) {
      throw new Error('Bing RSS did not return XML feed');
    }
    return parseBingRssXml(text, maxResults);
  } finally {
    cleanup();
  }
}

async function searchDdgAndWikipedia(
  parsed: ParsedSearchQuery,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<{ results: WebSearchResult[]; answer?: string }> {
  const { signal: reqSignal, cleanup } = combineSignal(signal, timeoutMs);
  try {
    const [ddgRes, wikiRes] = await Promise.allSettled([
      fetchImpl(
        `${DDG_IA_ENDPOINT}?q=${encodeURIComponent(parsed.cleanQuery)}&format=json&no_html=1&skip_disambig=1`,
        {
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': GRAVITON_USER_AGENT },
          signal: reqSignal,
        },
      ).then(async (r) => {
        if (!r.ok) {
          await r.body?.cancel().catch(() => {});
          throw new Error(`DuckDuckGo IA HTTP ${r.status}`);
        }
        return (await r.json()) as Record<string, unknown>;
      }),
      fetchImpl(
        `${WIKIPEDIA_API_ENDPOINT}?action=query&list=search&srsearch=${encodeURIComponent(parsed.cleanQuery)}&format=json&srlimit=${Math.min(5, maxResults)}&utf8=1`,
        {
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': GRAVITON_USER_AGENT },
          signal: reqSignal,
        },
      ).then(async (r) => {
        if (!r.ok) {
          await r.body?.cancel().catch(() => {});
          throw new Error(`Wikipedia API HTTP ${r.status}`);
        }
        return (await r.json()) as Record<string, unknown>;
      }),
    ]);

    const combined: WebSearchResult[] = [];
    let answer: string | undefined;

    if (ddgRes.status === 'fulfilled' && ddgRes.value) {
      const ddg = ddgRes.value;
      if (typeof ddg.Answer === 'string' && ddg.Answer.trim()) {
        answer = cleanText(ddg.Answer, 600);
      }
      if (typeof ddg.AbstractText === 'string' && ddg.AbstractText.trim() && typeof ddg.AbstractURL === 'string' && ddg.AbstractURL.trim()) {
        combined.push({
          title: (typeof ddg.Heading === 'string' && ddg.Heading.trim()) || 'DuckDuckGo Summary',
          url: ddg.AbstractURL,
          snippet: ddg.AbstractText,
        });
      }
      const collectTopics = (topics: unknown) => {
        if (!Array.isArray(topics)) return;
        for (const t of topics) {
          if (!t || typeof t !== 'object') continue;
          const obj = t as Record<string, unknown>;
          if (typeof obj.FirstURL === 'string' && typeof obj.Text === 'string') {
            const parts = obj.Text.split(' - ');
            combined.push({
              title: parts[0]?.slice(0, 140) || obj.FirstURL,
              url: obj.FirstURL,
              snippet: obj.Text,
            });
          } else if (Array.isArray(obj.Topics)) {
            collectTopics(obj.Topics);
          }
        }
      };
      collectTopics(ddg.RelatedTopics);
    }

    if (wikiRes.status === 'fulfilled' && wikiRes.value) {
      const queryObj = wikiRes.value.query as { search?: Array<Record<string, unknown>> } | undefined;
      const hits = Array.isArray(queryObj?.search) ? queryObj.search : [];
      for (const hit of hits) {
        const title = typeof hit.title === 'string' ? hit.title.trim() : '';
        if (!title) continue;
        const snippet = typeof hit.snippet === 'string' ? hit.snippet : '';
        const timestamp = typeof hit.timestamp === 'string' ? hit.timestamp.slice(0, 10) : undefined;
        combined.push({
          title: `${title} — Wikipedia`,
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
          snippet,
          ...(timestamp ? { publishedDate: timestamp } : {}),
        });
      }
    }

    const filtered =
      parsed.domains.length > 0
        ? combined.filter((item) => {
            try {
              const host = new URL(item.url).hostname.toLowerCase();
              return parsed.domains.some((d) => host === d || host.endsWith(`.${d}`));
            } catch {
              return false;
            }
          })
        : combined;

    const finalPool = filtered.length > 0 ? filtered : combined;
    return { results: deduplicateResults(finalPool, maxResults), answer };
  } finally {
    cleanup();
  }
}

async function searchTavily(
  parsed: ParsedSearchQuery,
  cfg: OpenAiWebSearchConfig,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<{ results: WebSearchResult[]; answer?: string }> {
  const apiKey = cfg.apiKey?.trim();
  if (!apiKey) throw new Error('Tavily API key is not configured');
  const { signal: reqSignal, cleanup } = combineSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(TAVILY_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': GRAVITON_USER_AGENT,
      },
      body: JSON.stringify({
        api_key: apiKey,
        query: parsed.cleanQuery,
        max_results: maxResults,
        include_answer: true,
        search_depth: 'basic',
        ...(parsed.domains.length > 0 ? { include_domains: parsed.domains } : {}),
      }),
      signal: reqSignal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Tavily returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      answer?: unknown;
      results?: Array<Record<string, unknown>>;
    };
    const items = Array.isArray(json.results)
      ? json.results.map((r) => ({
          title: typeof r.title === 'string' ? r.title : '',
          url: typeof r.url === 'string' ? r.url : '',
          snippet: typeof r.content === 'string' ? r.content : '',
          ...(typeof r.published_date === 'string' && r.published_date
            ? { publishedDate: r.published_date }
            : {}),
        }))
      : [];
    const answer = typeof json.answer === 'string' && json.answer.trim() ? cleanText(json.answer, 1_500) : undefined;
    return { results: deduplicateResults(items, maxResults), answer };
  } finally {
    cleanup();
  }
}

async function searchBrave(
  parsed: ParsedSearchQuery,
  cfg: OpenAiWebSearchConfig,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[]> {
  const apiKey = cfg.apiKey?.trim();
  if (!apiKey) throw new Error('Brave Search API key is not configured');
  const { signal: reqSignal, cleanup } = combineSignal(signal, timeoutMs);
  try {
    const url = `${BRAVE_ENDPOINT}?q=${encodeURIComponent(parsed.fullQuery)}&count=${maxResults}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': apiKey,
        'User-Agent': GRAVITON_USER_AGENT,
      },
      signal: reqSignal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Brave Search returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      web?: { results?: Array<Record<string, unknown>> };
    };
    const rawItems = Array.isArray(json.web?.results) ? json.web.results : [];
    const items: WebSearchResult[] = rawItems.map((r) => {
      const desc = typeof r.description === 'string' ? r.description : '';
      const extras = Array.isArray(r.extra_snippets)
        ? r.extra_snippets.filter((s): s is string => typeof s === 'string')
        : [];
      return {
        title: typeof r.title === 'string' ? r.title : '',
        url: typeof r.url === 'string' ? r.url : '',
        snippet: [desc, ...extras].filter(Boolean).join('\n'),
        ...(typeof r.page_age === 'string' && r.page_age ? { publishedDate: r.page_age } : {}),
      };
    });
    return deduplicateResults(items, maxResults);
  } finally {
    cleanup();
  }
}

async function searchSerper(
  parsed: ParsedSearchQuery,
  cfg: OpenAiWebSearchConfig,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<{ results: WebSearchResult[]; answer?: string }> {
  const apiKey = cfg.apiKey?.trim();
  if (!apiKey) throw new Error('Serper API key is not configured');
  const { signal: reqSignal, cleanup } = combineSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(SERPER_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-KEY': apiKey,
        'User-Agent': GRAVITON_USER_AGENT,
      },
      body: JSON.stringify({ q: parsed.fullQuery, num: maxResults }),
      signal: reqSignal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Serper returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      answerBox?: { answer?: string; snippet?: string; title?: string };
      knowledgeGraph?: { title?: string; description?: string };
      organic?: Array<Record<string, unknown>>;
    };
    const answerParts: string[] = [];
    if (json.answerBox?.answer) answerParts.push(json.answerBox.answer);
    else if (json.answerBox?.snippet) answerParts.push(json.answerBox.snippet);
    if (json.knowledgeGraph?.description) {
      answerParts.push(
        json.knowledgeGraph.title
          ? `${json.knowledgeGraph.title}: ${json.knowledgeGraph.description}`
          : json.knowledgeGraph.description,
      );
    }
    const rawItems = Array.isArray(json.organic) ? json.organic : [];
    const items: WebSearchResult[] = rawItems.map((r) => ({
      title: typeof r.title === 'string' ? r.title : '',
      url: typeof r.link === 'string' ? r.link : '',
      snippet: typeof r.snippet === 'string' ? r.snippet : '',
      ...(typeof r.date === 'string' && r.date ? { publishedDate: r.date } : {}),
    }));
    return {
      results: deduplicateResults(items, maxResults),
      ...(answerParts.length > 0 ? { answer: cleanText(answerParts.join('\n'), 1_200) } : {}),
    };
  } finally {
    cleanup();
  }
}

async function searchExaApi(
  parsed: ParsedSearchQuery,
  cfg: OpenAiWebSearchConfig,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[]> {
  const apiKey = cfg.apiKey?.trim();
  if (!apiKey) throw new Error('Exa API key is not configured');
  const { signal: reqSignal, cleanup } = combineSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(EXA_API_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-api-key': apiKey,
        'User-Agent': GRAVITON_USER_AGENT,
      },
      body: JSON.stringify({
        query: parsed.cleanQuery,
        numResults: maxResults,
        contents: { highlights: { maxCharacters: MAX_SNIPPET_CHARS } },
        ...(parsed.domains.length > 0 ? { includeDomains: parsed.domains } : {}),
      }),
      signal: reqSignal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Exa API returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      results?: Array<Record<string, unknown>>;
    };
    const rawItems = Array.isArray(json.results) ? json.results : [];
    const items: WebSearchResult[] = rawItems.map((r) => {
      const highlights = Array.isArray(r.highlights)
        ? r.highlights.filter((s): s is string => typeof s === 'string').join('\n')
        : typeof r.text === 'string'
          ? r.text
          : '';
      return {
        title: typeof r.title === 'string' ? r.title : '',
        url: typeof r.url === 'string' ? r.url : '',
        snippet: highlights,
        ...(typeof r.publishedDate === 'string' && r.publishedDate
          ? { publishedDate: r.publishedDate }
          : {}),
      };
    });
    return deduplicateResults(items, maxResults);
  } finally {
    cleanup();
  }
}

async function searchSearxng(
  parsed: ParsedSearchQuery,
  cfg: OpenAiWebSearchConfig,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[]> {
  const baseUrl = cfg.baseUrl ? normalizeWebSearchBaseUrl(cfg.baseUrl) : '';
  if (!baseUrl) throw new Error('SearXNG Base URL is not configured');
  const { signal: reqSignal, cleanup } = combineSignal(signal, timeoutMs);
  try {
    const url = `${baseUrl}/search?q=${encodeURIComponent(parsed.fullQuery)}&format=json`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': GRAVITON_USER_AGENT,
    };
    if (cfg.apiKey?.trim()) {
      headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
    }
    const res = await fetchImpl(url, { method: 'GET', headers, signal: reqSignal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`SearXNG returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      results?: Array<Record<string, unknown>>;
    };
    const rawItems = Array.isArray(json.results) ? json.results : [];
    const items: WebSearchResult[] = rawItems.map((r) => ({
      title: typeof r.title === 'string' ? r.title : '',
      url: typeof r.url === 'string' ? r.url : '',
      snippet: typeof r.content === 'string' ? r.content : '',
      ...(typeof r.publishedDate === 'string' && r.publishedDate
        ? { publishedDate: r.publishedDate }
        : {}),
    }));
    return deduplicateResults(items, maxResults);
  } finally {
    cleanup();
  }
}

// ---------------------------------------------------------------------------
// Short-lived in-memory TTL cache
// ---------------------------------------------------------------------------

interface CacheEntry {
  expiresAt: number;
  response: WebSearchResponse;
}

const searchCache = new Map<string, CacheEntry>();

export function clearWebSearchCache(): void {
  searchCache.clear();
}

function getCached(key: string): WebSearchResponse | undefined {
  const entry = searchCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    searchCache.delete(key);
    return undefined;
  }
  return entry.response;
}

function setCached(key: string, response: WebSearchResponse): void {
  if (response.results.length === 0 && !response.answer) return;
  if (searchCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey !== undefined) searchCache.delete(oldestKey);
  }
  searchCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, response });
}

// ---------------------------------------------------------------------------
// Orchestrator with automatic multi-tier fallback
// ---------------------------------------------------------------------------

async function runKeylessFallbackChain(
  parsed: ParsedSearchQuery,
  maxResults: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
  errors: string[],
): Promise<{ providerUsed: string; results: WebSearchResult[]; answer?: string }> {
  // Tier 1: Exa public MCP (fast, clean highlights, supports site:, no CAPTCHA)
  try {
    const results = await searchExaMcp(parsed, maxResults, timeoutMs, signal, fetchImpl);
    if (results.length > 0) {
      return { providerUsed: 'Exa', results };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    errors.push(err instanceof Error ? err.message : String(err));
  }

  // Tier 2: Bing Web RSS (clean XML feed, supports site:, no CAPTCHA)
  try {
    const results = await searchBingRss(parsed, maxResults, Math.min(timeoutMs, FALLBACK_PROVIDER_TIMEOUT_MS), signal, fetchImpl);
    if (results.length > 0) {
      return { providerUsed: 'Bing', results };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    errors.push(err instanceof Error ? err.message : String(err));
  }

  // Tier 3: DuckDuckGo Instant Answer + Wikipedia Search JSON APIs
  try {
    const { results, answer } = await searchDdgAndWikipedia(
      parsed,
      maxResults,
      Math.min(timeoutMs, FALLBACK_PROVIDER_TIMEOUT_MS),
      signal,
      fetchImpl,
    );
    if (results.length > 0 || answer) {
      return { providerUsed: 'DuckDuckGo / Wikipedia', results, answer };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return { providerUsed: 'auto', results: [] };
}

/**
 * Executes a live web search using the configured backend or zero-config automatic fallback chain.
 */
export async function executeWebSearch(
  rawQuery: string,
  opts: WebSearchRunOptions = {},
): Promise<WebSearchResponse> {
  const parsed = parseSearchQuery(rawQuery);
  if (!parsed.fullQuery) {
    return {
      query: '',
      providerUsed: 'none',
      results: [],
      errors: ['Empty web search query.'],
    };
  }

  const cfg = opts.config;
  const provider = normalizeWebSearchProvider(cfg?.provider);
  const maxResults = Math.max(1, Math.min(MAX_ALLOWED_RESULTS, opts.maxResults ?? DEFAULT_MAX_RESULTS));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const cacheKey = `${provider}|${cfg?.baseUrl ?? ''}|${Boolean(cfg?.apiKey)}|${maxResults}|${parsed.fullQuery.toLowerCase()}`;
  if (!opts.bypassCache) {
    const hit = getCached(cacheKey);
    if (hit) return hit;
  }

  const errors: string[] = [];
  let response: WebSearchResponse;

  if (provider === 'auto' || provider === 'passthrough') {
    const res = await runKeylessFallbackChain(parsed, maxResults, timeoutMs, opts.signal, fetchImpl, errors);
    response = {
      query: parsed.fullQuery,
      providerUsed: res.providerUsed,
      results: res.results,
      ...(res.answer ? { answer: res.answer } : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
  } else {
    let primaryErr: string | undefined;
    try {
      let providerUsed: string = provider;
      let results: WebSearchResult[] = [];
      let answer: string | undefined;

      if (provider === 'tavily') {
        providerUsed = 'Tavily';
        const r = await searchTavily(parsed, cfg!, maxResults, timeoutMs, opts.signal, fetchImpl);
        results = r.results;
        answer = r.answer;
      } else if (provider === 'brave') {
        providerUsed = 'Brave Search';
        results = await searchBrave(parsed, cfg!, maxResults, timeoutMs, opts.signal, fetchImpl);
      } else if (provider === 'serper') {
        providerUsed = 'Serper';
        const r = await searchSerper(parsed, cfg!, maxResults, timeoutMs, opts.signal, fetchImpl);
        results = r.results;
        answer = r.answer;
      } else if (provider === 'exa') {
        providerUsed = 'Exa API';
        results = await searchExaApi(parsed, cfg!, maxResults, timeoutMs, opts.signal, fetchImpl);
      } else if (provider === 'searxng') {
        providerUsed = 'SearXNG';
        results = await searchSearxng(parsed, cfg!, maxResults, timeoutMs, opts.signal, fetchImpl);
      }

      response = {
        query: parsed.fullQuery,
        providerUsed,
        results,
        ...(answer ? { answer } : {}),
      };
      if (!opts.bypassCache) setCached(cacheKey, response);
      return response;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      primaryErr = err instanceof Error ? err.message : String(err);
      errors.push(primaryErr);
    }

    // Graceful fallback to built-in keyless search if the configured provider failed
    const fallback = await runKeylessFallbackChain(parsed, maxResults, timeoutMs, opts.signal, fetchImpl, errors);
    response = {
      query: parsed.fullQuery,
      providerUsed: fallback.providerUsed,
      results: fallback.results,
      ...(fallback.answer ? { answer: fallback.answer } : {}),
      fallbackNote: `Configured web search provider (${provider}) failed (${primaryErr}); fell back to ${fallback.providerUsed}.`,
      errors,
    };
  }

  if (!opts.bypassCache) setCached(cacheKey, response);
  return response;
}

// ---------------------------------------------------------------------------
// Gemini REST Grounding Response Formatter (for `agy`'s `search_web` tool)
// ---------------------------------------------------------------------------

/**
 * Formats a `WebSearchResponse` into a Gemini `generateContent` response with authentic
 * `groundingMetadata.groundingChunks`, so `agy` renders both the grounded summary and the
 * numbered `Sources:` citation list identically to native Google Search grounding.
 */
export function buildGeminiWebSearchResponse(
  query: string,
  search: WebSearchResponse,
): Record<string, unknown> {
  const lines: string[] = [];

  if (search.fallbackNote) {
    lines.push(`_${search.fallbackNote}_`, '');
  }

  if (search.answer) {
    lines.push(search.answer, '');
  }

  if (search.results.length > 0) {
    lines.push(`Web search results for "${query}" (via ${search.providerUsed}):`, '');
    let totalLen = lines.join('\n').length;
    for (let i = 0; i < search.results.length; i++) {
      const item = search.results[i];
      const idx = i + 1;
      const dateTag = item.publishedDate ? ` (${item.publishedDate})` : '';
      const header = `${idx}. **${item.title}**${dateTag} [${idx}]`;
      const body = item.snippet ? `   ${item.snippet.replace(/\n+/g, '\n   ')}` : '';
      const block = body ? `${header}\n${body}` : header;
      if (totalLen + block.length > MAX_TOTAL_SUMMARY_CHARS && i > 0) {
        lines.push(`${header}`);
        continue;
      }
      lines.push(block, '');
      totalLen += block.length + 2;
    }
  } else if (!search.answer) {
    const errDetail =
      search.errors && search.errors.length > 0
        ? ` Errors: ${search.errors.slice(0, 3).join('; ')}.`
        : '';
    lines.push(
      `No live web search results were found for "${query}".${errDetail} Try broadening or simplifying the search query.`,
    );
  }

  const summaryText = lines.join('\n').trim();
  const groundingChunks = search.results.map((r) => ({
    web: {
      uri: r.url,
      title: r.title,
    },
  }));

  const approxPromptTokens = Math.max(1, Math.ceil(query.length / 4));
  const approxCompletionTokens = Math.max(1, Math.ceil(summaryText.length / 4));

  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text: summaryText }],
        },
        finishReason: 'STOP',
        ...(groundingChunks.length > 0
          ? {
              groundingMetadata: {
                webSearchQueries: [query],
                groundingChunks,
              },
            }
          : {}),
      },
    ],
    usageMetadata: {
      promptTokenCount: approxPromptTokens,
      candidatesTokenCount: approxCompletionTokens,
      totalTokenCount: approxPromptTokens + approxCompletionTokens,
    },
  };
}

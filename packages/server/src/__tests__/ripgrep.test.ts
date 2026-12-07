import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import {
  getSearchMcpServerSpec,
  getSearchToolGuidance,
  rankFilePaths,
  resolveRipgrepPath,
  ripgrepListFiles,
} from '../services/ripgrep-service.js';
import { WorkspaceService } from '../services/workspace-service.js';

async function makeTempWorkspace(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await fs.mkdir(path.join(dir, '.git'), { recursive: true });
  await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fs.writeFile(path.join(dir, '.gitignore'), 'ignored-dir/\n*.log\n');
  await fs.mkdir(path.join(dir, 'src', 'utils'), { recursive: true });
  await fs.mkdir(path.join(dir, 'ignored-dir'), { recursive: true });
  await fs.mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });

  await fs.writeFile(
    path.join(dir, 'src', 'index.ts'),
    [
      'export function greet(name: string) {',
      '  return `Hello, ${name}!`;',
      '}',
      'export const SPECIAL_TOKEN = "graviton-ripgrep-123";',
    ].join('\n') + '\n',
  );
  await fs.writeFile(
    path.join(dir, 'src', 'utils', 'search.ts'),
    [
      'export function findItems(items: string[], needle: string) {',
      '  return items.filter((item) => item.includes(needle));',
      '}',
      '// literal regex chars: foo[0]+bar(baz)',
    ].join('\n') + '\n',
  );
  await fs.writeFile(path.join(dir, 'search.ts'), 'export const rootSearch = true;\n');
  await fs.writeFile(path.join(dir, '.env.example'), 'SECRET_HINT=example\n');
  await fs.writeFile(path.join(dir, 'ignored-dir', 'secret.ts'), 'export const SPECIAL_TOKEN = "ignored";\n');
  await fs.writeFile(path.join(dir, 'debug.log'), 'SPECIAL_TOKEN in log\n');
  await fs.writeFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'SPECIAL_TOKEN in dep\n');
  return dir;
}

class McpShimClient {
  private child;
  private nextId = 1;
  private pending = new Map<number, (msg: Record<string, unknown>) => void>();

  constructor(command: string, args: string[], env: Record<string, string>) {
    this.child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const id = parsed.id;
      if (typeof id === 'number' && this.pending.has(id)) {
        const resolver = this.pending.get(id)!;
        this.pending.delete(id);
        resolver(parsed);
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response to ${method}`));
      }, 10_000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      this.child.once('close', () => resolve());
      setTimeout(() => {
        this.child.kill('SIGTERM');
        resolve();
      }, 1000);
    });
  }
}

describe('ripgrep-service & graviton-search MCP shim', () => {
  it('resolves bundled @vscode/ripgrep binary and handles invalid overrides', () => {
    const rg = resolveRipgrepPath();
    assert.ok(rg, 'bundled ripgrep path should resolve');
    assert.equal(resolveRipgrepPath('/nonexistent/path/to/rg-bin'), null);
    assert.equal(resolveRipgrepPath(null), null);
  });

  it('ranks file paths with exact basename first, then prefix, substring, and path', () => {
    const ranked = rankFilePaths(
      ['a/b/search/index.ts', 'src/utils/my-search.ts', 'src/search-helper.ts', 'src/search.ts'],
      'search.ts',
      10,
    );
    assert.deepEqual(ranked, ['src/search.ts', 'src/utils/my-search.ts']);
  });

  it('lists files with ripgrep respecting .gitignore and WorkspaceService.searchFiles', async () => {
    const ws = await makeTempWorkspace('graviton-rg-ws-');
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'graviton-rg-data-'));
    try {
      const all = await ripgrepListFiles(ws, '', { limit: 50 });
      assert.ok(all);
      assert.ok(all.includes('src/index.ts'));
      assert.ok(all.includes('src/utils/search.ts'));
      assert.ok(all.includes('search.ts'));
      assert.ok(!all.some((f) => f.includes('ignored-dir')));
      assert.ok(!all.some((f) => f.endsWith('.log')));
      assert.ok(!all.some((f) => f.startsWith('.git/')));

      const ranked = await ripgrepListFiles(ws, 'search.ts', { limit: 10 });
      assert.ok(ranked);
      assert.equal(ranked[0], 'search.ts');
      assert.equal(ranked[1], 'src/utils/search.ts');

      const missingBin = await ripgrepListFiles(ws, '', { rgBin: '/nonexistent/rg-bin' });
      assert.equal(missingBin, null);

      const svc = new WorkspaceService(dataDir, ws);
      const viaSvc = await svc.searchFiles(ws, 'search');
      assert.equal(viaSvc[0], 'search.ts');
      assert.ok(viaSvc.includes('src/utils/search.ts'));
      assert.ok(!viaSvc.some((f) => f.includes('ignored-dir')));
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('exposes graviton-search MCP tools over stdio backed by bundled ripgrep', async () => {
    const ws = await makeTempWorkspace('graviton-rg-mcp-');
    const spec = getSearchMcpServerSpec('sess-1', ws);
    assert.equal(spec.name, 'graviton-search');
    assert.ok(getSearchToolGuidance().includes('rg_search'));

    const envMap: Record<string, string> = {};
    for (const entry of spec.env ?? []) {
      envMap[entry.name] = entry.value;
    }
    assert.ok(envMap.GRAVITON_RG_PATH, 'spec should pass resolved GRAVITON_RG_PATH');

    const client = new McpShimClient(spec.command, spec.args, envMap);
    try {
      const init = await client.request('initialize', { protocolVersion: '2025-11-25' });
      assert.equal(
        ((init.result as Record<string, unknown>).serverInfo as Record<string, unknown>).name,
        'graviton-search',
      );

      const listed = await client.request('tools/list');
      const tools = (
        listed.result as {
          tools: Array<{ name: string; inputSchema: unknown; _meta?: Record<string, unknown> }>;
        }
      ).tools;
      assert.deepEqual(
        tools.map((t) => t.name),
        ['rg_search', 'rg_files'],
      );
      for (const tool of tools) {
        assert.equal(tool._meta?.['antigravity/alwaysLoad'], true);
      }
      // Ensure JSON schemas stay compatible with strict Gemini/OpenAI tool converters (no oneOf).
      assert.ok(!JSON.stringify(tools).includes('"oneOf"'));

      // 1. Default rg_search respects .gitignore and finds src/index.ts only
      const matchRes = await client.request('tools/call', {
        name: 'rg_search',
        arguments: { pattern: 'SPECIAL_TOKEN' },
      });
      const matchPayload = matchRes.result as { content: Array<{ text: string }>; isError: boolean };
      assert.equal(matchPayload.isError, false);
      assert.match(matchPayload.content[0].text, /(?:^|\n)src\/index\.ts:4: .*SPECIAL_TOKEN/);
      assert.doesNotMatch(matchPayload.content[0].text, /ignored-dir|debug\.log/);

      // 2. fixedStrings literal search with regex metacharacters
      const fixedRes = await client.request('tools/call', {
        name: 'rg_search',
        arguments: { pattern: 'foo[0]+bar(baz)', fixedStrings: true },
      });
      const fixedPayload = fixedRes.result as { content: Array<{ text: string }>; isError: boolean };
      assert.equal(fixedPayload.isError, false);
      assert.match(fixedPayload.content[0].text, /src\/utils\/search\.ts:4:/);

      // 3. filesOnly + noIgnore finds gitignored files too
      const noIgnoreRes = await client.request('tools/call', {
        name: 'rg_search',
        arguments: { pattern: 'SPECIAL_TOKEN', filesOnly: true, noIgnore: true },
      });
      const noIgnoreText = (noIgnoreRes.result as { content: Array<{ text: string }> }).content[0].text;
      assert.match(noIgnoreText, /ignored-dir\/secret\.ts/);
      assert.match(noIgnoreText, /debug\.log/);

      // 4. Non-matching search returns clean message (not an error)
      const emptyRes = await client.request('tools/call', {
        name: 'rg_search',
        arguments: { pattern: 'DEFINITELY_NOT_PRESENT_999' },
      });
      const emptyPayload = emptyRes.result as { content: Array<{ text: string }>; isError: boolean };
      assert.equal(emptyPayload.isError, false);
      assert.equal(emptyPayload.content[0].text, 'No matches found.');

      // 5. Invalid regex returns isError: true
      const badRegexRes = await client.request('tools/call', {
        name: 'rg_search',
        arguments: { pattern: '[unclosed' },
      });
      const badRegexPayload = badRegexRes.result as { content: Array<{ text: string }>; isError: boolean };
      assert.equal(badRegexPayload.isError, true);

      // 6. rg_files with glob and hidden flag
      const filesRes = await client.request('tools/call', {
        name: 'rg_files',
        arguments: { glob: ['*.ts'] },
      });
      const filesText = (filesRes.result as { content: Array<{ text: string }> }).content[0].text;
      assert.match(filesText, /src\/index\.ts/);
      assert.match(filesText, /src\/utils\/search\.ts/);
      assert.doesNotMatch(filesText, /\.env\.example/);

      const hiddenRes = await client.request('tools/call', {
        name: 'rg_files',
        arguments: { query: 'env', hidden: true },
      });
      const hiddenText = (hiddenRes.result as { content: Array<{ text: string }> }).content[0].text;
      assert.equal(hiddenText, '.env.example');
    } finally {
      await client.close();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it('falls back cleanly to pure-Node search if GRAVITON_RG_PATH cannot be spawned', async () => {
    const ws = await makeTempWorkspace('graviton-rg-fallback-');
    const spec = getSearchMcpServerSpec('sess-fallback', ws);
    const client = new McpShimClient(spec.command, spec.args, {
      GRAVITON_SESSION_ID: 'sess-fallback',
      GRAVITON_SESSION_CWD: ws,
      GRAVITON_RG_PATH: '/nonexistent/ripgrep-binary',
    });
    try {
      const res = await client.request('tools/call', {
        name: 'rg_search',
        arguments: { pattern: 'graviton-ripgrep-123' },
      });
      const payload = res.result as { content: Array<{ text: string }>; isError: boolean };
      assert.equal(payload.isError, false);
      assert.match(payload.content[0].text, /src\/index\.ts:4:/);

      const filesRes = await client.request('tools/call', {
        name: 'rg_files',
        arguments: { query: 'search.ts' },
      });
      const filesPayload = filesRes.result as { content: Array<{ text: string }>; isError: boolean };
      assert.equal(filesPayload.isError, false);
      assert.match(filesPayload.content[0].text, /search\.ts/);
    } finally {
      await client.close();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

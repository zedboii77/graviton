import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { OpenAiProviderPublicConfig } from '@graviton/shared';
import { startServer } from '../index.js';

/** A model server that remembers which keys it was given. */
async function modelServer() {
  const keys: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    keys.push(req.headers.authorization);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'm-1' }] }));
  });
  await new Promise<void>((r) => server.listen(0, r));
  return { keys, port: (server.address() as AddressInfo).port, close: () => server.close() };
}

describe('Saved provider keys', () => {
  let dir = '';
  let base = '';
  let srv: Awaited<ReturnType<typeof startServer>>;
  let models: Awaited<ReturnType<typeof modelServer>>;

  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { openaiProvider: OpenAiProviderPublicConfig } };
  };
  const save = async (body: unknown) => (await post('/api/runtime/openai', body)).body.openaiProvider;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'gc-keys-'));
    models = await modelServer();
    srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: dir,
      dataDir: dir,
      userHome: dir,
      agyBin: path.join(dir, 'no-agy'),
    });
    base = `http://127.0.0.1:${srv.port}`;
  });
  after(async () => {
    await srv.close();
    models.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('sends the saved key only to the server it was saved for', async () => {
    // Two names for this machine stand in for two different providers.
    const first = `http://127.0.0.1:${models.port}/v1`;
    const other = `http://localhost:${models.port}/v1`;
    assert.equal((await save({ baseUrl: first, apiKey: 'sk-first' })).hasApiKey, true);

    models.keys.length = 0;
    await post('/api/runtime/openai/models', { baseUrl: first });
    assert.deepEqual(models.keys, ['Bearer sk-first']);

    models.keys.length = 0;
    const tried = await post('/api/runtime/openai/models', { baseUrl: other });
    assert.equal(tried.status, 200);
    assert.deepEqual(models.keys, [undefined]);
  });

  it('forgets the key when the provider moves to another server, unless a new one comes along', async () => {
    await save({ baseUrl: 'https://one.example/v1', apiKey: 'sk-one' });
    assert.equal((await save({ baseUrl: 'https://one.example/v2' })).hasApiKey, true);
    assert.equal((await save({ baseUrl: 'https://two.example/v1' })).hasApiKey, false);
    assert.equal((await save({ baseUrl: 'https://three.example/v1', apiKey: 'sk-three' })).hasApiKey, true);
  });

  it('does not pass one search service’s key to another', async () => {
    assert.equal((await save({ webSearch: { provider: 'tavily', apiKey: 'tvly' } })).webSearch?.hasApiKey, true);
    assert.equal((await save({ webSearch: { provider: 'tavily' } })).webSearch?.hasApiKey, true);
    assert.equal((await save({ webSearch: { provider: 'brave' } })).webSearch?.hasApiKey, false);
  });

  it('changes nothing when a save is rejected', async () => {
    await save({ name: 'Before', baseUrl: 'https://one.example/v1', apiKey: 'sk-one', webSearch: { provider: 'auto' } });
    for (const bad of [
      { maxTokens: 1.5 },
      { webSearch: { provider: 'nope' } },
      { webSearch: { provider: 'searxng', baseUrl: 'ftp://x' } },
    ]) {
      const res = await post('/api/runtime/openai', { name: 'After', baseUrl: 'https://two.example/v1', apiKey: 'x', ...bad });
      assert.equal(res.status, 400);
    }
    const now = await save({});
    assert.equal(now.name, 'Before');
    assert.equal(now.baseUrl, 'https://one.example/v1');
    assert.equal(now.webSearch?.provider, 'auto');
  });
});

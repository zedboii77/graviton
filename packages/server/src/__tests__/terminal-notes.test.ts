import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { NoteConflictError, NotesService } from '../services/notes-service.js';
import { TerminalService } from '../services/terminal-service.js';

let dir = '';
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'graviton-panels-'));
  await mkdir(path.join(dir, 'sub folder'));
});
after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

describe('TerminalService', () => {
  const run = (term: TerminalService, id: string, command: string, cwd = dir) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      let out = '';
      term.exec(id, cwd, command, (_stream, data) => (out += data), (code) => resolve({ code, out }));
    });

  it('runs commands, reports exit codes and hides its own bookkeeping', async () => {
    const term = new TerminalService();
    const ok = await run(term, 'a', 'echo "héllo"');
    assert.equal(ok.code, 0);
    assert.equal(ok.out.trim(), 'héllo');
    assert.equal((await run(term, 'a', 'exit 3')).code, 3);
    term.dispose();
  });

  it('remembers the folder per terminal', async () => {
    const term = new TerminalService();
    await run(term, 'a', 'cd "sub folder"');
    assert.equal(path.basename(term.getCwd('a') ?? ''), 'sub folder');
    await run(term, 'a', 'echo hi > made.txt');
    assert.deepEqual(await readdir(path.join(dir, 'sub folder')), ['made.txt']);
    await run(term, 'b', 'echo hi');
    assert.notEqual(path.basename(term.getCwd('b') ?? ''), 'sub folder');
    term.dispose();
  });

  it('explains a missing folder instead of blaming the shell', async () => {
    const term = new TerminalService();
    const res = await run(term, 'a', 'echo hi', path.join(dir, 'gone'));
    assert.equal(res.code, 1);
    assert.match(res.out, /does not exist/);
  });

  it('stops a running command and what it started', async () => {
    const term = new TerminalService();
    const startedAt = Date.now();
    const done = run(term, 'a', 'sleep 30 | cat');
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(term.kill('a'), true);
    await done;
    assert.ok(Date.now() - startedAt < 10_000, 'expected the command to end early');
  });
});

describe('NotesService', () => {
  it('refuses to overwrite notes changed elsewhere, unless told to', async () => {
    const notes = new NotesService(dir);
    const first = await notes.saveNote('ws', 'one', null);
    await new Promise((r) => setTimeout(r, 20));
    await notes.saveNote('ws', 'two', first.updatedAt);
    await assert.rejects(notes.saveNote('ws', 'mine', first.updatedAt), NoteConflictError);
    assert.equal((await notes.getNote('ws')).content, 'two');
    await notes.saveNote('ws', 'mine');
    assert.equal((await notes.getNote('ws')).content, 'mine');
    assert.deepEqual(await readdir(path.join(dir, 'notes')), ['ws.md']);
  });
});

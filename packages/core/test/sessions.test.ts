import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionIndex, claudeProjectsDir } from '../src/sessions.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';

function jsonl(entries: unknown[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'paneherd-sessions-'));
  const proj = path.join(root, 'C--work-app');
  mkdirSync(proj, { recursive: true });
  const cwd = root; // exists
  const files: Record<string, string> = {
    // custom-title wins over a newer ai-title
    [A]: jsonl([
      { type: 'user', cwd, message: { content: 'first prompt' } },
      { type: 'custom-title', customTitle: 'My name' },
      { type: 'ai-title', aiTitle: 'Generated name' },
    ]),
    // no titles: the latest human prompt; tool results, meta and slash-command wrappers are ignored
    [B]: jsonl([
      { type: 'user', cwd: path.join(root, 'gone'), message: { content: 'older prompt' } },
      { type: 'user', cwd: path.join(root, 'gone'), message: { content: [{ type: 'text', text: 'latest   prompt\nwith lines' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } },
      { type: 'user', isMeta: true, message: { content: 'meta' } },
      { type: 'user', message: { content: '<command-name>/exit</command-name>' } },
      { type: 'user', isSidechain: true, message: { content: 'prompt to a subagent' } },
      { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation' } },
    ]),
    // no cwd anywhere: not listed
    [C]: jsonl([{ type: 'summary', summary: 'x' }]),
  };
  for (const [id, body] of Object.entries(files)) writeFileSync(path.join(proj, `${id}.jsonl`), body);
  // a large transcript: cwd and prompt only in the head, title only in the tail
  const filler = jsonl(Array.from({ length: 4000 }, (_, i) => ({ type: 'assistant', message: { content: 'x'.repeat(80) + i } })));
  writeFileSync(
    path.join(proj, `${D}.jsonl`),
    jsonl([{ type: 'user', cwd, message: { content: 'head prompt' } }]) + filler + jsonl([{ type: 'ai-title', aiTitle: 'Tail title' }]),
  );
  writeFileSync(path.join(proj, 'not-a-session.jsonl'), jsonl([{ cwd }]));
  const t = Date.now() / 1000;
  utimesSync(path.join(proj, `${A}.jsonl`), t - 30, t - 30);
  utimesSync(path.join(proj, `${B}.jsonl`), t - 10, t - 10);
  utimesSync(path.join(proj, `${D}.jsonl`), t - 20, t - 20);
  return { root, proj, cwd };
}

test('lists sessions newest first with titles, prompts and cwd existence', async () => {
  const { root, cwd } = fixture();
  try {
    const list = await new SessionIndex(root).list();
    assert.deepEqual(list.map((s) => s.id), [B, D, A]);
    const [b, d, a] = list;
    assert.equal(a!.title, 'My name');
    assert.equal(a!.lastPrompt, 'first prompt');
    assert.equal(a!.cwd, cwd);
    assert.equal(a!.cwdExists, true);
    assert.equal(b!.title, null);
    assert.equal(b!.lastPrompt, 'latest prompt with lines');
    assert.equal(b!.cwdExists, false);
    assert.equal(d!.title, 'Tail title');
    assert.equal(d!.lastPrompt, 'head prompt');
    assert.equal(d!.cwd, cwd);
    assert.equal((await new SessionIndex(root).list(1)).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('re-reads a transcript only when it changes', async () => {
  const { root, proj } = fixture();
  try {
    const index = new SessionIndex(root);
    assert.equal((await index.list()).find((s) => s.id === A)!.title, 'My name');
    writeFileSync(path.join(proj, `${A}.jsonl`), jsonl([{ type: 'user', cwd: root, message: { content: 'p' } }, { type: 'custom-title', customTitle: 'Renamed' }]));
    assert.equal((await index.list()).find((s) => s.id === A)!.title, 'Renamed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hasTranscript and a missing projects dir', async () => {
  const { root } = fixture();
  try {
    const index = new SessionIndex(root);
    assert.equal(await index.hasTranscript(A), true);
    assert.equal(await index.hasTranscript('55555555-5555-4555-8555-555555555555'), false);
    assert.equal(await index.hasTranscript('../../etc/passwd'), false);
    assert.deepEqual(await new SessionIndex(path.join(root, 'nope')).list(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLAUDE_CONFIG_DIR overrides ~/.claude', () => {
  assert.equal(claudeProjectsDir({ CLAUDE_CONFIG_DIR: '/cfg' }, '/home/u'), path.join('/cfg', 'projects'));
  assert.equal(claudeProjectsDir({}, '/home/u'), path.join('/home/u', '.claude', 'projects'));
});

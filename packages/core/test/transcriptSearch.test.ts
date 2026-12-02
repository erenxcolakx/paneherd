import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionIndex } from '../src/sessions.ts';
import { contentMatcher } from '../src/transcriptSearch.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

function jsonl(entries: unknown[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

const user = (text: unknown, extra: object = {}) => ({ type: 'user', message: { role: 'user', content: text }, timestamp: '2026-10-01T10:00:00.000Z', ...extra });
const assistant = (blocks: unknown[], extra: object = {}) => ({ type: 'assistant', message: { role: 'assistant', content: blocks }, ...extra });

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'paneherd-search-'));
  const proj = path.join(root, 'C--work-app');
  mkdirSync(proj, { recursive: true });
  const cwd = root;
  const file = (id: string) => path.join(proj, `${id}.jsonl`);
  writeFileSync(
    file(A),
    jsonl([
      { type: 'user', cwd, message: { role: 'user', content: 'Izgara düzenini nasıl değiştiririm?' } },
      assistant([{ type: 'thinking', thinking: 'secret lighthouse' }, { type: 'text', text: 'Grid ayarı paneherd.gridColumns içinde. ' + 'x'.repeat(200) }]),
      assistant([{ type: 'tool_use', name: 'Read', input: { file_path: '/lighthouse.txt' } }]),
      user([{ type: 'tool_result', content: 'lighthouse in a tool result' }]),
      user('lighthouse in meta', { isMeta: true }),
      user('lighthouse sent to a subagent', { isSidechain: true }),
      user('This session is being continued… lighthouse', { isCompactSummary: true }),
      user('<command-name>/lighthouse</command-name>'),
      { type: 'ai-title', aiTitle: 'Grid question' },
    ]),
  );
  writeFileSync(
    file(B),
    jsonl([
      { type: 'user', cwd, message: { role: 'user', content: [{ type: 'text', text: 'first lighthouse' }] } },
      assistant([{ type: 'text', text: 'The lighthouse\nkeeper answered.' }]),
      user('second lighthouse'),
      user('third lighthouse'),
      user('fourth lighthouse'),
    ]),
  );
  writeFileSync(file(C), jsonl([{ type: 'user', cwd, message: { content: 'nothing relevant' } }]));
  const t = Date.now() / 1000;
  utimesSync(file(A), t - 30, t - 30);
  utimesSync(file(B), t - 10, t - 10);
  utimesSync(file(C), t - 20, t - 20);
  return { root, file };
}

test('contentMatcher folds case, Turkish letters and whitespace, and escapes regex syntax', () => {
  const m = (q: string, text: string) => contentMatcher(q)!.test(text);
  assert.equal(contentMatcher(' a '), null);
  assert.ok(m('izgara', 'IZGARA düzeni'));
  assert.ok(m('ızgara', 'Izgara'));
  assert.ok(m('İstanbul', 'istanbul'));
  assert.ok(m('cok guzel', 'Çok   güzel'));
  assert.ok(m('ÖZEL', 'özel'));
  assert.ok(m('two words', 'two\nwords'));
  assert.ok(m('a-b (c) $d [e] /f', 'x A-B (C) $D [E] /F y'));
  assert.ok(!m('a.b', 'axb'));
});

test('finds text the human typed and Claude wrote, not tool traffic, thinking, meta, subagent or compaction entries', async () => {
  const { root } = fixture();
  try {
    const index = new SessionIndex(root);
    const r = (await index.searchContent('lighthouse'))!;
    assert.deepEqual(r.matches.map((m) => m.session.id), [B]);
    const b = r.matches[0]!;
    assert.equal(b.hitCount, 5);
    assert.equal(b.hits.length, 3);
    assert.deepEqual(
      b.hits.map((h) => [h.role, h.before, h.match, h.after]),
      [
        ['user', 'first ', 'lighthouse', ''],
        ['assistant', 'The ', 'lighthouse', ' keeper answered.'],
        ['user', 'second ', 'lighthouse', ''],
      ],
    );

    const grid = (await index.searchContent('IZGARA'))!.matches;
    assert.deepEqual(grid.map((m) => [m.session.id, m.session.title, m.hits[0]!.role, m.hits[0]!.match]), [[A, 'Grid question', 'user', 'Izgara']]);
    const long = (await index.searchContent('gridColumns'))!.matches[0]!.hits[0]!;
    assert.equal(long.role, 'assistant');
    assert.ok(long.after.endsWith('…') && long.after.length <= 92, long.after);
    assert.equal(await index.searchContent('x'), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('picks up appended lines, a half-written last line once finished, and rewritten transcripts', async () => {
  const { root, file } = fixture();
  try {
    const index = new SessionIndex(root);
    assert.equal((await index.searchContent('zebra'))!.matches.length, 0);

    appendFileSync(file(C), jsonl([user('a zebra appears')]));
    const half = JSON.stringify(user('a pelican appears'));
    appendFileSync(file(C), half.slice(0, 20));
    assert.deepEqual((await index.searchContent('zebra'))!.matches.map((m) => m.session.id), [C]);
    assert.equal((await index.searchContent('pelican'))!.matches.length, 0);
    appendFileSync(file(C), half.slice(20) + '\n');
    assert.deepEqual((await index.searchContent('pelican'))!.matches.map((m) => m.session.id), [C]);

    writeFileSync(file(C), jsonl([{ type: 'user', cwd: root, message: { content: 'short' } }]));
    assert.equal((await index.searchContent('zebra'))!.matches.length, 0);
    rmSync(file(C));
    assert.equal((await index.searchContent('short'))!.matches.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('newest sessions first, truncation, progress and abort', async () => {
  const { root } = fixture();
  try {
    const index = new SessionIndex(root);
    const progress: [number, number][] = [];
    // "ir" is in B ("first") and A ("değiştiririm"); B was modified last.
    const both = (await index.searchContent('ir', { onProgress: (d, t) => progress.push([d, t]) }))!;
    assert.deepEqual(both.matches.map((m) => m.session.id), [B, A]);
    assert.deepEqual(both, { ...both, searched: 3, truncated: false });
    assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);

    const one = (await index.searchContent('ir', { maxSessions: 1 }))!;
    assert.deepEqual(one.matches.map((m) => m.session.id), [B]);
    assert.equal(one.truncated, true);

    const ac = new AbortController();
    ac.abort();
    assert.equal(await index.searchContent('lighthouse', { signal: ac.signal }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

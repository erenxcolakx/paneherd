import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import {
  HistoryReader,
  bufferSource,
  claudeHistoryItems,
  claudeToolLine,
  clipHistoryText,
  codexHistoryItems,
  eachLineBackward,
  findClaudeTranscript,
  findCodexRollout,
  readHistoryPage,
} from '../src/history.ts';
import { HISTORY_TEXT_MAX, parseHostMessage, type HistoryItem } from '../src/remote.ts';

const CODEX_FIXTURE = readFileSync(new URL('./fixtures/codex-rollout.jsonl', import.meta.url));
const ID = '11111111-1111-4111-8111-111111111111';
const CODEX_ID = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000';

function jsonl(entries: unknown[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

const ts = (s: number) => `2026-10-19T12:00:${String(s).padStart(2, '0')}.000Z`;
const strip = (items: HistoryItem[]) => items.map(({ kind, text }) => `${kind}: ${text}`);

const CLAUDE = jsonl([
  { type: 'user', timestamp: ts(1), message: { content: 'add a sum function' } },
  { type: 'assistant', timestamp: ts(2), message: { content: [{ type: 'thinking', thinking: 'hmm' }] } },
  { type: 'assistant', timestamp: ts(3), message: { content: [{ type: 'text', text: 'Adding it now.' }] } },
  { type: 'assistant', timestamp: ts(4), message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/work/app/src/sum.ts', old_string: 'a', new_string: 'b' } }] } },
  { type: 'user', timestamp: ts(5), message: { content: [{ type: 'tool_result', content: 'ok' }] } },
  { type: 'assistant', timestamp: ts(6), message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\nnpm run lint' } }] } },
  { type: 'user', isMeta: true, message: { content: 'Caveat: meta' } },
  { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
  { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent talk' }] } },
  { type: 'user', timestamp: ts(7), message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
  { type: 'assistant', timestamp: ts(8), message: { content: [{ type: 'text', text: 'Done: `sum` adds.' }] } },
]);

test('Claude lines: prompts, replies and one line per tool call', () => {
  const items = CLAUDE.trim()
    .split('\n')
    .flatMap((l) => claudeHistoryItems(l, '/work/app'));
  assert.deepEqual(strip(items as HistoryItem[]), [
    'user: add a sum function',
    'assistant: Adding it now.',
    `tool: Edit: ${path.join('src', 'sum.ts')}`,
    'tool: Bash: npm test …',
    'tool: Interrupted',
    'assistant: Done: `sum` adds.',
  ]);
  assert.equal(items[0]!.time, Date.parse(ts(1)));
});

test('a prompt typed while Claude worked is the user’s, as Claude took it in', () => {
  const queued = (attachment: object) => claudeHistoryItems(JSON.stringify({ type: 'attachment', timestamp: ts(3), attachment }));
  assert.deepEqual(strip(queued({ type: 'queued_command', prompt: [{ type: 'text', text: 'also add tests' }], commandMode: 'prompt', origin: { kind: 'human' } }) as HistoryItem[]), ['user: also add tests']);
  assert.deepEqual(strip(queued({ type: 'queued_command', prompt: 'and docs' }) as HistoryItem[]), ['user: and docs']);
  // Not typed by the user: a task's notice, a slash command, another kind of attachment.
  assert.deepEqual(queued({ type: 'queued_command', prompt: 'task done', commandMode: 'task-notification' }), []);
  assert.deepEqual(queued({ type: 'queued_command', prompt: 'x', origin: { kind: 'task' } }), []);
  assert.deepEqual(queued({ type: 'queued_command', prompt: '<command-name>/clear</command-name>' }), []);
  assert.deepEqual(queued({ type: 'todo', prompt: 'x' }), []);
});

test('Claude tool lines', () => {
  assert.equal(claudeToolLine('Read', { file_path: '/elsewhere/x.ts' }, '/work/app'), 'Read: /elsewhere/x.ts');
  assert.equal(claudeToolLine('Task', { description: 'Find the bug', prompt: 'long' }), 'Task: Find the bug');
  assert.equal(claudeToolLine('TodoWrite', { todos: [] }), 'TodoWrite');
  assert.equal(claudeToolLine('Grep', { pattern: 'TODO' }), 'Grep: TODO');
  assert.equal(claudeToolLine('mcp__x__y', null), 'mcp__x__y');
});

test('Codex rollouts: the user’s prompts, replies and tool calls, not Codex’s own context', () => {
  const items = CODEX_FIXTURE.toString('utf8')
    .trim()
    .split('\n')
    .flatMap((l) => codexHistoryItems(l, '/work/app'));
  assert.deepEqual(strip(items as HistoryItem[]), [
    'user: Run the tests and fix what fails',
    'assistant: Running the test suite first.',
    'tool: Shell: npm test',
    'tool: Shell: cat src/sum.ts',
    `tool: Edit: ${path.join('src', 'sum.ts')}`,
    'tool: Plan updated',
    'tool: Shell: npm test …',
    'assistant: Fixed `sum` in src/sum.ts; the tests pass.',
  ]);
});

test('text is clipped by kind, never splitting a character', () => {
  assert.equal(clipHistoryText('x'.repeat(HISTORY_TEXT_MAX.tool + 10), 'tool').length, HISTORY_TEXT_MAX.tool);
  const emoji = 'a'.repeat(HISTORY_TEXT_MAX.user - 2) + '😀😀';
  const out = clipHistoryText(emoji, 'user');
  assert.ok(out.length <= HISTORY_TEXT_MAX.user);
  assert.ok(out.endsWith('a…'));
  const long = claudeHistoryItems(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'y'.repeat(HISTORY_TEXT_MAX.assistant + 100) }] } }));
  assert.equal(long[0]!.text.length, HISTORY_TEXT_MAX.assistant);
});

test('lines are read backwards across chunks; the line being written is left alone', async () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i} ${'z'.repeat(i % 300)}`);
  const buf = Buffer.from(lines.join('\n') + '\npartial');
  const seen: { text: string; start: number }[] = [];
  await eachLineBackward(bufferSource(buf), buf.length, (line, start) => (seen.push({ text: line!.toString(), start }), true));
  assert.equal(seen.length, 3000);
  assert.deepEqual(
    seen.map((s) => s.text),
    [...lines].reverse(),
  );
  for (const s of seen) assert.equal(buf.subarray(s.start, s.start + s.text.length).toString(), s.text);
});

test('pages end at the cursor and page back to the start', async () => {
  const entries = Array.from({ length: 95 }, (_, i) => ({ type: 'user', timestamp: ts(i % 60), message: { content: `prompt ${i}` } }));
  const src = bufferSource(Buffer.from(jsonl(entries)));
  const first = await readHistoryPage(src, 'claude', { max: 40 });
  assert.equal(first.items.length, 40);
  assert.equal(first.items.at(-1)!.text, 'prompt 94');
  assert.ok(first.more);
  const all = [...first.items];
  let page = first;
  while (page.more) {
    const next = await readHistoryPage(src, 'claude', { max: 40, before: page.cursor });
    assert.ok(next.cursor < page.cursor);
    all.unshift(...next.items);
    page = next;
  }
  assert.deepEqual(
    all.map((i) => i.text),
    entries.map((_, i) => `prompt ${i}`),
  );
  assert.equal(page.cursor, 0);
  // Items carry the offset of their line, in order.
  for (let i = 1; i < all.length; i++) assert.ok(all[i]!.at > all[i - 1]!.at);
});

test('a page stays within its byte budget, and still moves back a line when one item is over it', async () => {
  const entries = Array.from({ length: 30 }, (_, i) => ({ type: 'assistant', message: { content: [{ type: 'text', text: `${i} ${'w'.repeat(3000)}` }] } }));
  const src = bufferSource(Buffer.from(jsonl(entries)));
  const page = await readHistoryPage(src, 'claude', { budget: 10_000 });
  assert.equal(page.items.length, 3);
  const tiny = await readHistoryPage(src, 'claude', { budget: 10 });
  assert.equal(tiny.items.length, 1);
  assert.ok(tiny.more);
});

test('a page fits a sealed frame', async () => {
  // The worst case: every item at its longest, in characters that take three bytes.
  const entries = Array.from({ length: 200 }, () => ({ type: 'assistant', message: { content: [{ type: 'text', text: '界'.repeat(5000) }] } }));
  const page = await readHistoryPage(bufferSource(Buffer.from(jsonl(entries))), 'claude');
  const reply = { t: 'history', ref: 'r', windowId: 'w', pane: 'p', agent: 'Claude Code', items: page.items, cursor: page.cursor, more: page.more, reason: null };
  const json = JSON.stringify(reply);
  // Sealing adds a nonce and a timestamp; base64 makes it 4/3 as long.
  assert.ok(Buffer.byteLength(json) * 1.4 < 512 * 1024, `${Buffer.byteLength(json)} bytes`);
  assert.ok(parseHostMessage(reply), 'the phone accepts it');
});

test('an empty file, or one with only a line being written, has no history', async () => {
  assert.deepEqual(await readHistoryPage(bufferSource(Buffer.alloc(0)), 'claude'), { items: [], cursor: 0, more: false });
  assert.deepEqual(await readHistoryPage(bufferSource(Buffer.from('{"type":"user"')), 'claude'), { items: [], cursor: 0, more: false });
});

test('session files are found by id, and the reader follows a growing transcript', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'paneherd-history-'));
  const claudeDir = path.join(root, 'projects');
  mkdirSync(path.join(claudeDir, 'C--work-app'), { recursive: true });
  const transcript = path.join(claudeDir, 'C--work-app', `${ID}.jsonl`);
  writeFileSync(transcript, CLAUDE);
  const codexDir = path.join(root, 'sessions');
  const day = path.join(codexDir, '2026', '10', '19');
  mkdirSync(day, { recursive: true });
  const rollout = path.join(day, `rollout-2026-10-19T15-00-00-${CODEX_ID}.jsonl`);
  writeFileSync(rollout, CODEX_FIXTURE);
  writeFileSync(path.join(day, 'rollout-2026-10-19T14-00-00-0199aaaa-bbbb-7ccc-8ddd-000000000000.jsonl'), '');

  assert.equal(await findClaudeTranscript(claudeDir, ID), transcript);
  assert.equal(await findClaudeTranscript(claudeDir, '../../etc/passwd'), null);
  assert.equal(await findCodexRollout(codexDir, CODEX_ID), rollout);
  assert.equal(await findCodexRollout(codexDir, '22222222-2222-4222-8222-222222222222'), null);

  const reader = new HistoryReader(claudeDir, codexDir);
  assert.equal(await reader.page('claude', '22222222-2222-4222-8222-222222222222'), null);
  const before = await reader.page('claude', ID, { cwd: '/work/app' });
  assert.equal(before!.items.at(-1)!.text, 'Done: `sum` adds.');
  appendFileSync(transcript, jsonl([{ type: 'user', message: { content: 'and a product' } }]));
  const after = await reader.page('claude', ID, { cwd: '/work/app' });
  assert.equal(after!.items.at(-1)!.text, 'and a product');
  assert.equal(after!.items.length, before!.items.length + 1);

  const codex = await reader.page('codex', CODEX_ID, { cwd: '/work/app' });
  assert.equal(codex!.items.length, 8);
  assert.equal(codex!.more, false);
});

test('an older, compressed Codex session is read when Node can decompress it', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'paneherd-history-'));
  const day = path.join(root, 'sessions', '2025', '09', '16');
  mkdirSync(day, { recursive: true });
  writeFileSync(path.join(day, `rollout-2025-09-16T10-00-00-${CODEX_ID}.jsonl.zst`), zstdCompressSync(CODEX_FIXTURE));
  const reader = new HistoryReader(path.join(root, 'projects'), path.join(root, 'sessions'));
  const page = await reader.page('codex', CODEX_ID);
  assert.equal(page!.items[0]!.text, 'Run the tests and fix what fails');
});

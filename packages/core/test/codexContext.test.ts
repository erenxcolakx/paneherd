import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCodexContext, readCodexContext } from '../src/codexContext.ts';

const ev = (total: number, window: number | null) =>
  JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: total - 10, output_tokens: 10, total_tokens: total }, model_context_window: window } } });

test('parseCodexContext: share of the window, from the latest request', () => {
  const f = parseCodexContext(ev(129200, 258400));
  assert.equal(f?.usedPercent, 50);
  assert.equal(f?.windowSize, 258400);
});

test('parseCodexContext: ignores lines without usage or window', () => {
  assert.equal(parseCodexContext('not json'), null);
  assert.equal(parseCodexContext(ev(100, null)), null);
  assert.equal(parseCodexContext(JSON.stringify({ payload: { type: 'token_count', info: null } })), null);
  assert.equal(parseCodexContext(JSON.stringify({ payload: { type: 'agent_message' } })), null);
});

test('parseCodexContext: caps at 100 and falls back to input + output', () => {
  assert.equal(parseCodexContext(ev(300000, 258400))?.usedPercent, 100);
  const l = JSON.stringify({ payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 }, model_context_window: 300 } } });
  assert.equal(parseCodexContext(l)?.usedPercent, 50);
});

test('readCodexContext: takes the newest token_count in the file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codexctx-'));
  const file = path.join(dir, 'rollout.jsonl');
  await writeFile(file, [ev(1000, 1000), '{"type":"x"}', ev(500, 1000), '{"type":"y"}'].join('\n'));
  assert.equal((await readCodexContext(file))?.usedPercent, 50);
  assert.equal(await readCodexContext(path.join(dir, 'missing.jsonl')), null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseContextFill, shouldAdviseCompact } from '../src/contextWindow.ts';

test('the fill and window size come from context_window', () => {
  assert.deepEqual(parseContextFill({ context_window: { used_percentage: 61, context_window_size: 1000000 } }), { usedPercent: 61, windowSize: 1000000 });
  assert.deepEqual(parseContextFill({ context_window: { used_percentage: 7 } }), { usedPercent: 7, windowSize: null });
});

test('a missing, null or unusable fill is no fill', () => {
  assert.equal(parseContextFill({}), null);
  assert.equal(parseContextFill(null), null);
  assert.equal(parseContextFill({ context_window: { used_percentage: null } }), null);
  assert.equal(parseContextFill({ context_window: { used_percentage: -3 } }), null);
  assert.equal(parseContextFill({ context_window: { used_percentage: 'x' } }), null);
});

test('a fill above 100 is capped', () => {
  assert.equal(parseContextFill({ context_window: { used_percentage: 130 } })!.usedPercent, 100);
});

test('compacting is suggested only when idle, warm and large', () => {
  const big = { usedPercent: 72, windowSize: 1000000 };
  assert.equal(shouldAdviseCompact(big, true, true), true);
  assert.equal(shouldAdviseCompact(big, false, true), false, 'a pane that is working');
  assert.equal(shouldAdviseCompact(big, true, false), false, 'a cold cache makes the compact a full-price request anyway');
  assert.equal(shouldAdviseCompact({ usedPercent: 69, windowSize: null }, true, true), false);
  assert.equal(shouldAdviseCompact(null, true, true), false);
});

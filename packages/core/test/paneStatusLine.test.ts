import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextPercent, meterBar, renderPaneStatusLine, type PaneStatusLineInput } from '../src/paneStatusLine.ts';

const plain = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');
const now = Date.UTC(2026, 10, 10, 12);
const base: PaneStatusLineInput = {
  name: 'Fix flaky upload · web',
  color: 'cyan',
  body: { model: { display_name: 'Opus' } },
  limits: null,
  waiting: [],
  now,
  strings: { waiting: '{0} waiting', session: '5h', week: 'wk', context: 'ctx' },
};

test('the pane name in its own color, the model last', () => {
  const out = renderPaneStatusLine(base);
  assert.equal(plain(out), '▎Fix flaky upload · web │ Opus');
  assert.ok(out.startsWith('\u001b[36m▎'));
});

test('limits colored by how full they are; only the session has a meter and a reset time', () => {
  const out = renderPaneStatusLine({
    ...base,
    limits: { fiveHour: { usedPercent: 34, resetsAt: now + (2 * 60 + 12) * 60000 }, sevenDay: { usedPercent: 92, resetsAt: now + 3 * 86400000 }, observedAt: now },
  });
  assert.equal(plain(out), '▎Fix flaky upload · web │ 5h ━━──── 34% 2h12 │ wk 92% │ Opus');
  assert.match(out, /\u001b\[32m━━\u001b\[0m\u001b\[2m────/);
  assert.match(out, /\u001b\[31m92%/);
});

test('a window that has reset is left out', () => {
  const out = renderPaneStatusLine({ ...base, limits: { fiveHour: { usedPercent: 80, resetsAt: now - 1 }, sevenDay: null, observedAt: now } });
  assert.equal(plain(out), '▎Fix flaky upload · web │ Opus');
});

test('other panes that need you come right after the name, at most two by name', () => {
  const out = renderPaneStatusLine({ ...base, waiting: ['api', 'docs', 'web', 'infra'] });
  assert.equal(plain(out), '▎Fix flaky upload · web │ ▲ 4 waiting: api, docs +2 │ Opus');
  assert.match(out, /\u001b\[1;33m▲ 4 waiting:/);
});

test('no color and no model: still a usable line', () => {
  assert.equal(plain(renderPaneStatusLine({ ...base, color: null, body: null })), '▎Fix flaky upload · web');
});

test('context use from either form Claude Code sends', () => {
  assert.equal(contextPercent({ context_window: { used_percentage: 42 } }), 42);
  assert.equal(contextPercent({ context_window: { total_input_tokens: 50000, context_window_size: 200000 } }), 25);
  assert.equal(contextPercent({ context_window: { total_input_tokens: 5, context_window_size: 0 } }), null);
  assert.equal(contextPercent({}), null);
  assert.equal(plain(renderPaneStatusLine({ ...base, body: { context_window: { used_percentage: 71.6 } } })), '▎Fix flaky upload · web │ ctx 72%');
});

test('meter bar bounds', () => {
  assert.deepEqual(meterBar(0), { full: '', empty: '──────' });
  assert.deepEqual(meterBar(100), { full: '━━━━━━', empty: '' });
  assert.deepEqual(meterBar(140), { full: '━━━━━━', empty: '' });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStoredTasks, storableTasks, tasksForPanes } from '../../src/queueStore.ts';

const task = (over: object = {}) => ({ id: 'a', text: 'do it', paneKeys: ['p1', 'p2'], addedAt: 5, state: 'waiting' as const, ...over });

test('a waiting task is kept as waiting, one being typed in or failed comes back failed', () => {
  const out = storableTasks([task(), task({ id: 'b', state: 'sending' }), task({ id: 'c', state: 'failed' })]);
  assert.deepEqual(out.map((t) => t.state), ['waiting', 'failed', 'failed']);
});

test('what is stored reads back the same', () => {
  const stored = storableTasks([task()]);
  assert.deepEqual(parseStoredTasks(JSON.parse(JSON.stringify(stored))), stored);
});

test('a prompt left for later keeps its start time; a bad one starts as soon as a pane is free', () => {
  const stored = storableTasks([task({ notBefore: 1_800_000_000_000 })]);
  assert.equal(parseStoredTasks(JSON.parse(JSON.stringify(stored)))[0]!.notBefore, 1_800_000_000_000);
  assert.equal(parseStoredTasks([task({ notBefore: 'soon' })])[0]!.notBefore, null);
  assert.equal(parseStoredTasks([task()])[0]!.notBefore, null, 'tasks saved before have none');
});

test('malformed entries are skipped, not trusted', () => {
  const parsed = parseStoredTasks([task(), null, 'x', task({ text: '   ' }), task({ paneKeys: [1] }), task({ addedAt: 'now' }), task({ state: 'sending' }), task({ id: 7 })]);
  assert.equal(parsed.length, 1);
  assert.deepEqual(parseStoredTasks('nope'), []);
});

test('panes that did not come back are dropped, and a task with none left goes', () => {
  const kept = tasksForPanes([task(), task({ id: 'b', paneKeys: ['gone'] })], (k) => k === 'p2');
  assert.deepEqual(kept.map((t) => [t.id, t.paneKeys]), [['a', ['p2']]]);
});

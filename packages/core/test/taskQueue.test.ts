import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignTasks, limitHoldUntil } from '../src/taskQueue.ts';

const task = (id: string, ...paneKeys: string[]) => ({ id, paneKeys });
const ids = (r: { task: { id: string }; paneKey: string }[]) => r.map((x) => `${x.task.id}->${x.paneKey}`);

test('tasks for one pane go one at a time, in queue order', () => {
  const q = [task('a', 'p1'), task('b', 'p1')];
  assert.deepEqual(ids(assignTasks(q, () => true)), ['a->p1']);
  assert.deepEqual(ids(assignTasks(q, () => false)), []);
});

test('a task for several panes goes to the first free one, in the order they were picked', () => {
  assert.deepEqual(ids(assignTasks([task('a', 'p1', 'p2')], (k) => k === 'p2')), ['a->p2']);
  assert.deepEqual(ids(assignTasks([task('a', 'p2', 'p1')], () => true)), ['a->p2']);
});

test('tasks for the same panes are shared out, one per free pane', () => {
  const q = [task('a', 'p1', 'p2'), task('b', 'p1', 'p2'), task('c', 'p1', 'p2')];
  assert.deepEqual(ids(assignTasks(q, () => true)), ['a->p1', 'b->p2']);
});

test('a task waiting for a busy pane does not hold back a task for a free one', () => {
  const q = [task('a', 'p1'), task('b', 'p2')];
  assert.deepEqual(ids(assignTasks(q, (k) => k === 'p2')), ['b->p2']);
});

test('a task with no panes left never starts', () => {
  assert.deepEqual(ids(assignTasks([task('a')], () => true)), []);
});

test('the queue is held from the threshold until the window resets', () => {
  const w = { usedPercent: 99, resetsAt: 5000 };
  assert.equal(limitHoldUntil(w, 98, 1000), 5000);
  assert.equal(limitHoldUntil({ ...w, usedPercent: 98 }, 98, 1000), 5000, 'the threshold itself holds');
  assert.equal(limitHoldUntil({ ...w, usedPercent: 97.9 }, 98, 1000), null);
  assert.equal(limitHoldUntil(w, 98, 5000), null, 'a window that has reset holds nothing');
});

test('no window, no reset time or a threshold of 0 never holds', () => {
  assert.equal(limitHoldUntil(null, 98, 0), null);
  assert.equal(limitHoldUntil(undefined, 98, 0), null);
  assert.equal(limitHoldUntil({ usedPercent: 100, resetsAt: null }, 98, 0), null);
  assert.equal(limitHoldUntil({ usedPercent: 100, resetsAt: 9 }, 0, 0), null);
});

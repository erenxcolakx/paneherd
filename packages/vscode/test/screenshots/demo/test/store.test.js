import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/store.js';

test('adds and lists todos', () => {
  const store = createStore();
  store.add('write docs');
  store.add('ship it');
  assert.deepEqual(store.list().map((t) => t.title), ['write docs', 'ship it']);
});

test('updates a todo', () => {
  const store = createStore();
  const { id } = store.add('write docs');
  assert.equal(store.update(id, { done: true }).done, true);
  assert.equal(store.update(999, { done: true }), null);
});

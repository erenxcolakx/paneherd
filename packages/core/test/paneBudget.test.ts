import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PaneBudget } from '../src/paneBudget.ts';

test('a pane is asked once per step past its budget', () => {
  const b = new PaneBudget();
  assert.equal(b.check('a', 19, 20, 10, 1), null);
  assert.deepEqual(b.check('a', 21, 20, 10, 1), { share: 21, limit: 20 });
  assert.equal(b.check('a', 29, 20, 10, 1), null);
  assert.deepEqual(b.check('a', 30, 20, 10, 1), { share: 30, limit: 30 });
});

test('a jump past several steps moves the budget beyond the share', () => {
  const b = new PaneBudget();
  assert.deepEqual(b.check('a', 47, 20, 10, 1), { share: 47, limit: 20 });
  assert.equal(b.check('a', 49, 20, 10, 1), null);
  assert.deepEqual(b.check('a', 50, 20, 10, 1), { share: 50, limit: 50 });
});

test('off, unknown share, other panes and a new window', () => {
  const b = new PaneBudget();
  assert.equal(b.check('a', 90, 0, 10, 1), null);
  assert.equal(b.check('a', null, 20, 10, 1), null);
  assert.ok(b.check('a', 25, 20, 10, 1));
  assert.ok(b.check('b', 25, 20, 10, 1));
  assert.ok(b.check('a', 25, 20, 10, 2));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeReadiness } from '../src/mergeReadiness.ts';

test('mergeReadiness: nothing new shows nothing', () => {
  assert.equal(mergeReadiness({ commits: 0, changes: 0 }, true), null);
});

test('mergeReadiness: commits and a clean tree are ready, whatever the tests said before', () => {
  assert.equal(mergeReadiness({ commits: 3, changes: 0 }, true)?.kind, 'ready');
  assert.equal(mergeReadiness({ commits: 3, changes: 0 }, null)?.kind, 'ready');
});

test('mergeReadiness: uncommitted files come before a failed test run', () => {
  const r = mergeReadiness({ commits: 2, changes: 4 }, false);
  assert.equal(r?.kind, 'uncommitted');
  assert.equal(r?.changes, 4);
  assert.equal(r?.commits, 2);
});

test('mergeReadiness: a failed last test run on a clean tree is flagged', () => {
  assert.equal(mergeReadiness({ commits: 1, changes: 0 }, false)?.kind, 'testsFailed');
});

test('mergeReadiness: only changes, no commits yet', () => {
  assert.equal(mergeReadiness({ commits: 0, changes: 2 }, null)?.kind, 'uncommitted');
});

test('mergeReadiness: changed tests are counted next to the kind', () => {
  assert.equal(mergeReadiness({ commits: 1, changes: 0, testsChanged: 2 }, true)?.testsChanged, 2);
  assert.equal(mergeReadiness({ commits: 1, changes: 0 }, true)?.testsChanged, 0);
});

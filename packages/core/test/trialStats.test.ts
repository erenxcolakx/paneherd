import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addTrialCount, NO_TRIAL_STATS, parseTrialStats, trialHighlights } from '../src/trialStats.ts';

test('stored counts are read defensively: missing, negative, fractional or non-numeric values count as 0', () => {
  assert.deepEqual(parseTrialStats(undefined), NO_TRIAL_STATS);
  assert.deepEqual(parseTrialStats('37'), NO_TRIAL_STATS);
  assert.deepEqual(parseTrialStats({ answered: 37, conflicts: -1, queued: 2.5 }), { answered: 37, conflicts: 0, queued: 0 });
  assert.deepEqual(parseTrialStats({ answered: 1, conflicts: 2, queued: 3, maxPanes: 6, extra: true }), { answered: 1, conflicts: 2, queued: 3 }, 'older stored counts had maxPanes');
});

test('each count goes up by one without touching the others or the stats passed in', () => {
  let s = NO_TRIAL_STATS;
  s = addTrialCount(s, 'answered');
  s = addTrialCount(s, 'answered');
  s = addTrialCount(s, 'conflicts');
  s = addTrialCount(s, 'queued');
  assert.deepEqual(s, { answered: 2, conflicts: 1, queued: 1 });
  assert.deepEqual(NO_TRIAL_STATS, { answered: 0, conflicts: 0, queued: 0 });
});

test('highlights: only what happened, in a fixed order', () => {
  assert.deepEqual(trialHighlights({ answered: 37, conflicts: 3, queued: 0 }), [
    { kind: 'answered', count: 37 },
    { kind: 'conflicts', count: 3 },
  ]);
  assert.deepEqual(trialHighlights({ answered: 0, conflicts: 0, queued: 5 }), [{ kind: 'queued', count: 5 }]);
  assert.deepEqual(trialHighlights(NO_TRIAL_STATS), []);
});

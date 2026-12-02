import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awayFor, awaySummary, nextClockTime, type PaneAway } from '../src/nightShift.ts';

test('nextClockTime: later today, or tomorrow once it has passed', () => {
  const now = new Date(2026, 10, 16, 22, 15).getTime();
  assert.equal(nextClockTime('23:00', now), new Date(2026, 10, 16, 23, 0).getTime());
  assert.equal(nextClockTime('2:30', now), new Date(2026, 10, 17, 2, 30).getTime());
  assert.equal(nextClockTime('22.15', now), new Date(2026, 10, 17, 22, 15).getTime(), 'now itself is tomorrow');
  for (const bad of ['24:00', '12:60', 'noon', '1230', '']) assert.equal(nextClockTime(bad, now), null, bad);
});

const pane = (p: Partial<PaneAway>): PaneAway => ({ turns: 0, testRuns: 0, testsLastPassed: null, waiting: false, readyToMerge: false, testsChanged: false, ...p });

test('awaySummary: counts what happened; nothing happened is no summary', () => {
  assert.equal(awaySummary([pane({}), pane({ readyToMerge: true })]), null);
  assert.deepEqual(
    awaySummary([
      pane({ turns: 3, testRuns: 2, testsLastPassed: true, readyToMerge: true }),
      pane({ turns: 1, testRuns: 1, testsLastPassed: false }),
      pane({ waiting: true }),
      pane({ turns: 2, readyToMerge: true, testsChanged: true }),
    ]),
    { panes: 4, turns: 6, passed: 1, failed: 1, waiting: 1, ready: 2, testsChanged: 1 },
  );
});

test('awayFor', () => {
  assert.equal(awayFor(45 * 60_000), '45m');
  assert.equal(awayFor(190 * 60_000), '3h 10m');
  assert.equal(awayFor(5_000), '1m');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_REVIEW_STATE, noteAnswer, noteAsked, noteTurn, parseReviewState, shouldAsk, type ReviewState } from '../../src/reviewPrompt.ts';

const DAY = 24 * 3_600_000;
const at = (d: number) => Date.UTC(2026, 9, 1, 12) + d * DAY;

/** Finished turns spread over `days` days, `perDay` each. */
function used(days: number, perDay: number, from = 0): ReviewState {
  let s = NO_REVIEW_STATE;
  for (let d = 0; d < days; d++) for (let i = 0; i < perDay; i++) s = noteTurn(s, at(from + d));
  return s;
}

test('it waits for several days of real use', () => {
  assert.equal(shouldAsk(used(1, 40), at(1)), false, 'one busy day');
  assert.equal(shouldAsk(used(5, 2), at(5)), false, 'five days, few turns');
  assert.equal(shouldAsk(used(4, 5), at(4)), true);
});

test('a day counts once however many turns finish on it', () => {
  const s = used(1, 30);
  assert.equal(s.days.length, 1);
  assert.equal(s.turns, 30);
});

test('asking again waits three weeks and stops after two asks', () => {
  let s = noteAsked(used(5, 5), at(5));
  assert.equal(shouldAsk(s, at(6)), false);
  assert.equal(shouldAsk(s, at(5 + 20)), false);
  assert.equal(shouldAsk(s, at(5 + 21)), true);
  s = noteAsked(noteAnswer(s, 'later'), at(30));
  assert.equal(shouldAsk(s, at(300)), false);
});

test('rating or saying no ends it, and an ignored prompt does not', () => {
  const base = noteAsked(used(5, 5), at(5));
  assert.equal(shouldAsk(noteAnswer(base, 'rate'), at(100)), false);
  assert.equal(shouldAsk(noteAnswer(base, 'never'), at(100)), false);
  assert.equal(shouldAsk(noteAnswer(base, undefined), at(100)), true);
  const done = noteAnswer(base, 'never');
  assert.equal(noteTurn(done, at(101)), done, 'nothing more is counted');
});

test('stored state is read defensively', () => {
  assert.equal(parseReviewState(null), NO_REVIEW_STATE);
  assert.deepEqual(parseReviewState({ days: ['2026-10-01', 7, 'x'], turns: -3, asked: 'a', lastAsk: NaN, done: 'yes' }), { days: ['2026-10-01'], turns: 0, asked: 0, lastAsk: null, done: false });
  const s = used(3, 4);
  assert.deepEqual(parseReviewState(JSON.parse(JSON.stringify(s))), s);
});

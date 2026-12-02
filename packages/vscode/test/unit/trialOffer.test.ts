import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_TRIAL_OFFER, notePermissionPrompt, parseTrialOffer } from '../../src/trialOffer.ts';

test('one prompt alone does not trigger the offer', () => {
  const r = notePermissionPrompt(NO_TRIAL_OFFER, 1);
  assert.equal(r.offer, false);
  assert.equal(r.state.prompts, 1);
});

test('two panes waiting at once triggers it', () => {
  assert.equal(notePermissionPrompt(NO_TRIAL_OFFER, 2).offer, true);
});

test('the third prompt triggers it even one pane at a time', () => {
  let s = NO_TRIAL_OFFER;
  for (let i = 0; i < 2; i++) {
    const r = notePermissionPrompt(s, 1);
    assert.equal(r.offer, false);
    s = r.state;
  }
  assert.equal(notePermissionPrompt(s, 1).offer, true);
});

test('it is offered once and never again', () => {
  const first = notePermissionPrompt(NO_TRIAL_OFFER, 3);
  assert.equal(first.offer, true);
  assert.equal(first.state.offered, true);
  const again = notePermissionPrompt(first.state, 5);
  assert.equal(again.offer, false);
  assert.equal(again.state, first.state);
});

test('odd stored values start over', () => {
  assert.deepEqual(parseTrialOffer(null), NO_TRIAL_OFFER);
  assert.deepEqual(parseTrialOffer({ prompts: -4, offered: 'yes' }), NO_TRIAL_OFFER);
  assert.deepEqual(parseTrialOffer({ prompts: 2, offered: true }), { prompts: 2, offered: true });
});

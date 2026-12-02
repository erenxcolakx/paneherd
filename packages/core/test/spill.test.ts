import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TIERS, doneWhenFailedBrief, spillReason, spillable, spilledSpec, type TierSpec } from '../src/orchestration.ts';

const claude = DEFAULT_TIERS.standard;

test('spillReason: light and standard Claude workers move to Codex at the threshold, while Codex has room', () => {
  assert.match(spillReason('standard', claude, { claude: 92, codex: 10 }, 90, false)!, /92% used/);
  assert.equal(spillReason('standard', claude, { claude: 80, codex: 10 }, 90, false), null, 'below the threshold');
  assert.equal(spillReason('heavy', DEFAULT_TIERS.heavy, { claude: 99, codex: 10 }, 90, false), null, 'heavy stays');
  assert.equal(spillReason('light', claude, { claude: 99, codex: 95 }, 90, false), null, 'Codex has no room');
  assert.equal(spillReason('light', claude, { claude: 99, codex: null }, 90, false), null, 'Codex never seen');
  assert.equal(spillReason('light', claude, { claude: 99, codex: 10 }, 0, false), null, '0: never by itself');
  assert.equal(spillReason('light', claude, { claude: null, codex: 10 }, 90, false), null, 'Claude unknown');
  const codexTier: TierSpec = { agent: 'codex', model: '', effort: 'low' };
  assert.equal(spillReason('light', codexTier, { claude: 99, codex: 10 }, 90, false), null, 'already Codex');
});

test('spillReason: the user\'s choice moves them whatever Claude\'s use, still only with Codex room', () => {
  assert.match(spillReason('light', claude, { claude: 20, codex: 10 }, 0, true)!, /user chose/);
  assert.equal(spillReason('light', claude, { claude: 20, codex: 91 }, 0, true), null);
  assert.equal(spillReason('heavy', DEFAULT_TIERS.heavy, { claude: 20, codex: 10 }, 0, true), null);
});

test('spilledSpec keeps the effort on Codex\'s default model; spillable counts the movable workers', () => {
  assert.deepEqual(spilledSpec({ agent: 'claude', model: 'haiku', effort: 'low' }), { agent: 'codex', model: '', effort: 'low' });
  assert.equal(spillable(['heavy', 'light', 'standard', 'standard'], DEFAULT_TIERS), 3);
  assert.equal(spillable(['light'], { ...DEFAULT_TIERS, light: { agent: 'codex', model: '', effort: 'low' } }), 0);
});

test('doneWhenFailedBrief: the command, the exit or time limit, the output, and not to game the tests', () => {
  const b = doneWhenFailedBrief('npm test', { code: 2, timedOut: false, minutes: 15, tail: 'FAIL a.test.ts' });
  assert.match(b, /`npm test`/);
  assert.match(b, /exit code 2/);
  assert.match(b, /FAIL a\.test\.ts/);
  assert.match(b, /not by changing or skipping the tests/);
  assert.match(doneWhenFailedBrief('npm test', { code: null, timedOut: true, minutes: 15, tail: '' }), /did not finish in 15 minutes/);
});

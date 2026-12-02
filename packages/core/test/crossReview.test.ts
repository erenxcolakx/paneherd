import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REVIEW_DIFF_MAX, defaultReviewer, findingsBrief, parseVerdict, readOnlyArgs, reviewBrief } from '../src/crossReview.ts';

test('defaultReviewer: the other vendor', () => {
  assert.equal(defaultReviewer('claude'), 'codex');
  assert.equal(defaultReviewer('codex'), 'claude');
  assert.equal(defaultReviewer('gemini'), 'codex');
  assert.equal(defaultReviewer(null), 'codex');
});

test('readOnlyArgs: no file tools for Claude Code, a read-only sandbox for Codex', () => {
  assert.deepEqual(readOnlyArgs('codex'), ['--sandbox', 'read-only']);
  const c = readOnlyArgs('claude');
  assert.deepEqual(c.slice(0, 4), ['--disallowedTools', 'Edit', 'Write', 'NotebookEdit']);
  assert.ok(c.includes('Bash(git diff:*)'));
});

test('parseVerdict: the last VERDICT line, in any markdown dress', () => {
  assert.equal(parseVerdict('looks fine\nVERDICT: approve'), 'approve');
  assert.equal(parseVerdict('**VERDICT:** changes requested'), 'changes');
  assert.equal(parseVerdict('> `verdict: Request changes`'), 'changes');
  assert.equal(parseVerdict('VERDICT: changes requested\n...\nVERDICT: approve'), 'approve');
  assert.equal(parseVerdict('no verdict here'), null);
  assert.equal(parseVerdict('VERDICT: maybe'), null);
});

test('reviewBrief: read-only, the diff, the task, tests flagged, cut when long', () => {
  const b = reviewBrief({ authorAgent: 'Claude Code', authorTitle: 'w1 · api', target: 'main', base: 'abc123', task: 'Add rate limits', stat: ' a.ts | 2 +-', diff: '+x', testsChanged: ['a.test.ts'] });
  assert.match(b, /do not edit, create or delete files/);
  assert.match(b, /Add rate limits/);
  assert.match(b, /a\.test\.ts\. Check it did not loosen/);
  assert.match(b, /```diff\n\+x\n```/);
  assert.match(b, /VERDICT: approve, or VERDICT: changes requested\.$/);
  const long = reviewBrief({ authorAgent: 'Codex', authorTitle: 't', target: 'main', base: 'b', task: null, stat: '', diff: 'y'.repeat(REVIEW_DIFF_MAX + 10), testsChanged: [] });
  assert.match(long, /The diff is cut at/);
  assert.ok(!long.includes('What it was asked to do'));
});

test('findingsBrief: quoted, and to be weighed', () => {
  const f = findingsBrief('Codex', 'Blocking: a.ts:3 off by one\nVERDICT: changes requested');
  assert.match(f, /> Blocking: a\.ts:3 off by one\n> VERDICT/);
  assert.match(f, /say why for any you leave/);
});

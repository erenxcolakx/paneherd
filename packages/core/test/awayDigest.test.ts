import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeAway, gistOf, reduceAway, startAway, type AwayDigest } from '../src/awayDigest.ts';
import { checkClaims, findClaims, initialEvidence, reduceEvidence } from '../src/claimCheck.ts';
import { parseHookEvent } from '../src/status.ts';

type Ev = [string, Record<string, unknown>?, number?];

function run(events: Ev[], start: AwayDigest = startAway(0)): AwayDigest {
  let d = start;
  let now = 0;
  for (const [name, body, at] of events) {
    now = at ?? now + 1000;
    d = reduceAway(d, parseHookEvent(name, body ?? {}), now);
  }
  return d;
}

const bash = (command: string, ok = true): Ev => [ok ? 'PostToolUse' : 'PostToolUseFailure', { tool_name: 'Bash', tool_input: { command } }];
const edit = (file: string): Ev => ['PostToolUse', { tool_name: 'Edit', tool_input: { file_path: file } }];

test('turns, time, files, runs and permissions add up while away', () => {
  const d = run([
    ['UserPromptSubmit', { prompt: 'fix it' }, 0],
    edit('/r/src/a.ts'),
    edit('/r/src/b.ts'),
    edit('/r/src/a.ts'),
    bash('npm test', false),
    ['PermissionRequest', { tool_name: 'Bash' }],
    bash('npm test'),
    bash('npx tsc --noEmit'),
    ['Stop', { last_assistant_message: 'Fixed the **parser** bug. All tests pass now.' }, 4 * 60_000],
    ['UserPromptSubmit', { prompt: 'next' }, 5 * 60_000],
    ['Stop', { last_assistant_message: 'Done.' }, 7 * 60_000],
  ]);
  assert.equal(d.turns, 2);
  assert.equal(d.busyMs, 6 * 60_000);
  assert.deepEqual(d.files, ['/r/src/b.ts', '/r/src/a.ts'], 'each file once, the latest last');
  assert.deepEqual(d.tests, { runs: 2, failed: 1, lastPassed: true });
  assert.deepEqual(d.builds, { runs: 1, failed: 0, lastPassed: true });
  assert.equal(d.permissions, 1);
  assert.equal(d.gist, 'Done.');
  const text = describeAway(d)!;
  assert.equal(text.line, 'While you were away: 2 turns, 6 min · 2 files · tests passed · build passed');
  assert.deepEqual(text.detail, [
    'Last: Done.',
    'Files: a.ts, b.ts',
    'Test runs: 2, 1 failed; the last passed',
    'Builds and type checks: 1, 0 failed; the last passed',
    '1 permission prompt',
  ]);
});

test('nothing to show until a turn ends; subagents do not count as turns', () => {
  assert.equal(describeAway(null), null);
  let d = run([['UserPromptSubmit', { prompt: 'go' }], edit('/r/x.ts')]);
  assert.equal(describeAway(d), null);
  d = run([['Stop', { agent_id: 'sub-1', last_assistant_message: 'sub done.' }]], d);
  assert.equal(d.turns, 0);
  d = run([['Stop', {}]], d);
  assert.equal(describeAway(d)?.line, 'While you were away: 1 turn, 1 min · 1 file');
});

test('a closing claim the hooks did not see is noted', () => {
  const d = run([
    ['UserPromptSubmit', { prompt: 'fix' }],
    bash('npm test', false),
    edit('/r/src/a.ts'),
    ['Stop', { last_assistant_message: 'All tests pass.' }],
  ]);
  assert.deepEqual(d.findings, ['tests-failed']);
  const text = describeAway(d, undefined, (k) => `finding ${k}`)!;
  assert.ok(text.line.endsWith('· tests failed · ⚠'));
  assert.ok(text.detail.includes('⚠ finding tests-failed'));
});

test('the gist is the first sentence, without Markdown, cut to one line', () => {
  assert.equal(gistOf('## Summary\n\nI updated `foo.ts` and [the docs](x). Then more.'), 'Summary I updated foo.ts and the docs.');
  assert.equal(gistOf('```\ncode\n```'), null);
  const long = gistOf('a'.repeat(400))!;
  assert.equal(long.length, 160);
  assert.ok(long.endsWith('…'));
});

test('claim check: claims are read from reports only, and checked against the runs', () => {
  assert.deepEqual(findClaims('All 42 tests pass. The build is clean.'), { tests: true, build: true });
  assert.deepEqual(findClaims('Tests should pass once you run them. Can you check whether the tests pass?'), { tests: false, build: false });
  let ev = initialEvidence();
  for (const [name, body] of [
    ['UserPromptSubmit', { prompt: 'x' }],
    ['PostToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' } }],
    ['PostToolUse', { tool_name: 'Edit', tool_input: { file_path: '/r/src/a.ts' } }],
  ] as const) {
    ev = reduceEvidence(ev, parseHookEvent(name, body));
  }
  assert.deepEqual(checkClaims(ev, 'All tests pass.'), [{ kind: 'tests-stale' }]);
  assert.deepEqual(checkClaims(ev, 'I changed a.ts.'), []);
  ev = reduceEvidence(ev, parseHookEvent('UserPromptSubmit', { prompt: 'y' }));
  ev = reduceEvidence(ev, parseHookEvent('PostToolUse', { tool_name: 'Write', tool_input: { file_path: '/r/src/b.ts' } }));
  assert.deepEqual(checkClaims(ev, 'Tests are green.'), [{ kind: 'tests-not-run' }], 'a new prompt starts a new turn');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkStalled, initialActivity, noteActivity, reduceActivity, FAILING_RUN, LOOP_PAIR, LOOP_SAME, type Activity } from '../src/activity.ts';
import { parseHookEvent } from '../src/status.ts';

function run(events: [string, Record<string, unknown>?][], start: Activity = initialActivity(0)): Activity {
  let a = start;
  let t = 1;
  for (const [name, body] of events) a = reduceActivity(a, parseHookEvent(name, body ?? {}), t++);
  return a;
}

const bash = (command: string): [string, Record<string, unknown>] => ['PreToolUse', { tool_name: 'Bash', tool_input: { command } }];

test('the same call repeated raises a loop alarm; a different call clears it', () => {
  let a = run(Array.from({ length: LOOP_SAME - 1 }, () => bash('npm test')));
  assert.equal(a.alarm, null);
  a = run([bash('npm test')], a);
  assert.equal(a.alarm?.kind, 'loop');
  assert.equal(a.alarm?.count, LOOP_SAME);
  assert.equal(a.alarm?.tool, 'Bash');
  const since = a.alarm!.since;
  a = run([bash('npm test')], a);
  assert.equal(a.alarm?.count, LOOP_SAME + 1);
  assert.equal(a.alarm?.since, since, 'a continuing loop keeps its start');
  a = run([bash('git status')], a);
  assert.equal(a.alarm, null);
});

test('two calls alternating raise a loop alarm; work in between does not', () => {
  const read = ['PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a.ts' } }] as [string, Record<string, unknown>];
  const edit = ['PreToolUse', { tool_name: 'Edit', tool_input: { file_path: '/a.ts', old_string: 'x', new_string: 'y' } }] as [string, Record<string, unknown>];
  const pairs = Array.from({ length: LOOP_PAIR }, () => [read, edit]).flat();
  assert.equal(run(pairs.slice(0, -1)).alarm, null);
  assert.equal(run(pairs).alarm?.kind, 'loop');
  // Edit-then-test cycles with different edits are ordinary work.
  const work = Array.from({ length: 4 }, (_, i) => [['PreToolUse', { tool_name: 'Edit', tool_input: { file_path: '/a.ts', new_string: String(i) } }], bash('npm test')]).flat() as [string, Record<string, unknown>][];
  assert.equal(run(work).alarm, null);
});

test('input key order does not hide a repeat', () => {
  const a = run(Array.from({ length: LOOP_SAME }, (_, i) => ['PreToolUse', { tool_name: 'Grep', tool_input: i % 2 ? { pattern: 'x', path: '/p' } : { path: '/p', pattern: 'x' } }] as [string, Record<string, unknown>]));
  assert.equal(a.alarm?.kind, 'loop');
});

test('failures in a row raise a failing alarm; a success clears it', () => {
  const fail: [string, Record<string, unknown>] = ['PostToolUseFailure', { tool_name: 'Bash' }];
  let a = run(Array.from({ length: FAILING_RUN - 1 }, () => fail));
  assert.equal(a.alarm, null);
  a = run([fail], a);
  assert.equal(a.alarm?.kind, 'failing');
  assert.equal(a.alarm?.count, FAILING_RUN);
  a = run([['PostToolUse', { tool_name: 'Bash' }]], a);
  assert.equal(a.alarm, null);
  assert.equal(a.failures, 0);
});

test('a new prompt or the end of the turn clears alarms', () => {
  const looping = run(Array.from({ length: LOOP_SAME }, () => bash('x')));
  for (const ev of ['UserPromptSubmit', 'Stop', 'SessionStart', 'SessionEnd']) {
    const a = run([[ev]], looping);
    assert.equal(a.alarm, null, ev);
    assert.deepEqual(a.recent, [], ev);
  }
});

test('stalled: only a working pane, only after the stall time, cleared by any event', () => {
  const a = run([bash('npm run build')]);
  assert.equal(checkStalled(a, 'working', a.lastEventAt + 999, 1000), a);
  assert.equal(checkStalled(a, 'permission', a.lastEventAt + 5000, 1000), a, 'waiting on the user is not stalling');
  assert.equal(checkStalled(a, 'working', a.lastEventAt + 5000, 0), a, '0 turns it off');
  const s = checkStalled(a, 'working', a.lastEventAt + 1000, 1000);
  assert.equal(s.alarm?.kind, 'stalled');
  assert.equal(s.alarm?.tool, 'Bash');
  assert.equal(s.alarm?.since, a.lastEventAt, 'silent since the last event');
  assert.equal(run([['PostToolUse', { tool_name: 'Bash' }]], s).alarm, null);
  const answered = noteActivity(s, s.lastEventAt + 2000);
  assert.equal(answered.alarm, null, 'an answer from the sidebar clears it too');
  assert.equal(answered.lastEventAt, s.lastEventAt + 2000, 'and the silence starts again');
});

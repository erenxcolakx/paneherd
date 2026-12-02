import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inboxReply, questionReply } from '../src/permissionReplies.ts';

const decision = (out: object | null) => (out as { hookSpecificOutput: { hookEventName: string; decision: Record<string, unknown> } } | null)?.hookSpecificOutput.decision;

test('a tool call is allowed, allowed with its rules, denied or left to the terminal', () => {
  const call = { name: 'Bash', input: { command: 'npm test' } };
  const rules = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'localSettings' }];
  assert.deepEqual(decision(inboxReply(call, rules, 'allow')), { behavior: 'allow' });
  assert.deepEqual(decision(inboxReply(call, rules, 'always')), { behavior: 'allow', updatedPermissions: rules });
  assert.deepEqual(decision(inboxReply(call, null, 'always')), { behavior: 'allow' });
  assert.deepEqual(decision(inboxReply(call, null, 'deny')), { behavior: 'deny', message: 'The user denied this tool call from the Paneherd sidebar.' });
  assert.deepEqual(decision(inboxReply(call, null, 'deny', { from: 'the Paneherd inbox' })), { behavior: 'deny', message: 'The user denied this tool call from the Paneherd inbox.' });
  assert.equal(inboxReply(call, null, 'terminal'), null);
  assert.equal((inboxReply(call, null, 'allow') as { hookSpecificOutput: { hookEventName: string } }).hookSpecificOutput.hookEventName, 'PermissionRequest');
});

test('a plan is approved with its own input, and sent back with or without a note', () => {
  const call = { name: 'ExitPlanMode', input: { plan: '# Plan\n- step' } };
  assert.deepEqual(decision(inboxReply(call, null, 'allow')), { behavior: 'allow', updatedInput: { plan: '# Plan\n- step' } });
  assert.deepEqual(decision(inboxReply(call, null, 'always')), {
    behavior: 'allow',
    updatedInput: { plan: '# Plan\n- step' },
    updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
  });
  assert.match(String(decision(inboxReply(call, null, 'deny'))?.message), /Stay in plan mode/);
  assert.match(String(decision(inboxReply(call, null, 'deny', { note: '  use sqlite ' }))?.message), /Their note: use sqlite$/);
  assert.equal(inboxReply(call, null, 'terminal'), null);
});

test('a question is skipped by a deny and answered with its answers', () => {
  const call = { name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] } };
  assert.match(String(decision(inboxReply(call, null, 'deny'))?.message), /skipped this question/);
  assert.deepEqual(decision(questionReply(call, { 'Which?': 'A' })), { behavior: 'allow', updatedInput: { ...call.input, answers: { 'Which?': 'A' } } });
});

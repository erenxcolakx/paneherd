import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHookEvent } from '@paneherd/core';
import { Inbox } from '../src/inbox.ts';

const decision = (out: object | null) => (out as { hookSpecificOutput: { decision: Record<string, unknown> } } | null)?.hookSpecificOutput.decision ?? null;
const bash = { name: 'Bash', input: { command: 'npm test' } };

test('a decision answers the waiting hook, once', async () => {
  let changes = 0;
  const inbox = new Inbox(() => changes++);
  const waiting = inbox.wait('s1', bash, null, new AbortController().signal);
  const [item] = inbox.items;
  assert.equal(item!.call, bash);
  assert.equal(inbox.decide(item!.id, 'deny'), true);
  assert.deepEqual(decision(await waiting), { behavior: 'deny', message: 'The user denied this tool call from the Paneherd inbox.' });
  assert.equal(inbox.decide(item!.id, 'allow'), false);
  assert.equal(inbox.items.length, 0);
  assert.ok(changes >= 2);
});

test('a prompt answered in the terminal leaves with no decision', async () => {
  const inbox = new Inbox(() => {});
  const a = inbox.wait('s1', bash, null, new AbortController().signal);
  const b = inbox.wait('s2', bash, null, new AbortController().signal);
  inbox.observe('s1', parseHookEvent('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' } }));
  assert.equal(await a, null);
  assert.equal(inbox.items.length, 1);
  inbox.observe('s2', parseHookEvent('Stop', {}));
  assert.equal(await b, null);
});

test('a subagent ending does not drop its session prompts', () => {
  const inbox = new Inbox(() => {});
  void inbox.wait('s1', bash, null, new AbortController().signal);
  inbox.observe('s1', parseHookEvent('Stop', { agent_id: 'sub-1' }));
  assert.equal(inbox.items.length, 1);
  inbox.dispose();
});

test('a hook that gives up, and one that waits too long, get no answer', async () => {
  const inbox = new Inbox(() => {}, 30);
  const ac = new AbortController();
  const gaveUp = inbox.wait('s1', bash, null, ac.signal);
  ac.abort();
  assert.equal(await gaveUp, null);
  assert.equal(await inbox.wait('s1', bash, null, new AbortController().signal), null);
  assert.equal(inbox.items.length, 0);
});

test('a question takes only a skip from the inbox', async () => {
  const inbox = new Inbox(() => {});
  const q = inbox.wait('s1', { name: 'AskUserQuestion', input: { questions: [] } }, null, new AbortController().signal);
  const id = inbox.items[0]!.id;
  assert.equal(inbox.decide(id, 'allow'), false);
  assert.equal(inbox.decide(id, 'deny'), true);
  assert.match(String(decision(await q)?.message), /skipped this question/);
});

test('a plan answered in the terminal leaves once the session goes on', async () => {
  const inbox = new Inbox(() => {});
  const plan = inbox.wait('s1', { name: 'ExitPlanMode', input: { plan: '# Plan' } }, null, new AbortController().signal);
  inbox.observe('s1', parseHookEvent('PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'a.ts' } }));
  assert.equal(await plan, null);
  assert.equal(inbox.items.length, 0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFreshStartBrief, buildHandoffBrief, clip, shouldOfferHandoff, type FreshStartInput, type HandoffInput } from '../../src/handoff.ts';

const stuck: FreshStartInput = {
  stuck: { kind: 'loop', count: 6, tool: 'Bash' },
  task: 'Fix the flaky retry test\nin src/fetch.ts',
  cwd: '/repo/.claude/worktrees/w1',
  branch: 'paneherd/w1',
  changed: [' M src/fetch.ts'],
  lastReply: 'Running npm test again.',
};

test('a fresh start says why the context was cleared and gives the task back', () => {
  const t = buildFreshStartBrief(stuck);
  assert.match(t, /^Your context in this session was cleared because you got stuck: you repeated the same Bash call 6 times\./);
  assert.match(t, /Work in this folder: \/repo\/\.claude\/worktrees\/w1 \(branch paneherd\/w1\)/);
  assert.match(t, /The task you were given:\n> Fix the flaky retry test\n> in src\/fetch\.ts/);
  assert.match(t, /^ {2}M src\/fetch\.ts$/m);
  assert.match(t, /Your last message before the restart:\n> Running npm test again\./);
  assert.match(t, /Do not repeat the approach that got you stuck/);
});

test('a fresh start without an alarm, a task or changes says only what it knows', () => {
  const t = buildFreshStartBrief({ ...stuck, stuck: null, task: null, changed: [], lastReply: null, branch: null });
  assert.match(t, /cleared to start the task fresh\./);
  assert.doesNotMatch(t, /task you were given|Changed and not yet committed|last message/);
  assert.match(buildFreshStartBrief({ ...stuck, stuck: { kind: 'failing', count: 5, tool: null } }), /5 tool calls failed in a row/);
  assert.match(buildFreshStartBrief({ ...stuck, stuck: { kind: 'stalled', count: 0, tool: null } }), /went silent in the middle of a turn/);
});

const base: HandoffInput = {
  fromAgent: 'Claude Code',
  fromTitle: 'api',
  reason: 'limit',
  cwd: '/repo/api',
  branch: 'paneherd/0412-1030',
  changed: [' M src/a.ts', '?? src/b.ts'],
  lastReply: 'I changed the retry in a.ts; next is the test.',
  blockedOn: null,
};

test('the brief names the old session, the folder and the branch', () => {
  const t = buildHandoffBrief(base);
  assert.match(t, /Claude Code session \("api"\) that has reached its usage limit/);
  assert.match(t, /Work in this folder: \/repo\/api \(branch paneherd\/0412-1030\)/);
});

test('changed files are listed, and the last reply is quoted', () => {
  const t = buildHandoffBrief(base);
  assert.match(t, /^ {2}M src\/a\.ts$/m);
  assert.match(t, /^ {2}\?\? src\/b\.ts$/m);
  assert.match(t, /^> I changed the retry in a\.ts; next is the test\.$/m);
});

test('a chosen switch does not claim a limit', () => {
  const t = buildHandoffBrief({ ...base, reason: null });
  assert.match(t, /is being handed over to you/);
  assert.doesNotMatch(t, /usage limit/);
});

test('with nothing uncommitted it says so instead of an empty list', () => {
  const t = buildHandoffBrief({ ...base, changed: [] });
  assert.match(t, /Nothing is uncommitted/);
  assert.doesNotMatch(t, /Changed and not yet committed/);
});

test('a long file list is cut and the rest counted', () => {
  const many = Array.from({ length: 40 }, (_, n) => ` M f${n}.ts`);
  const t = buildHandoffBrief({ ...base, changed: many });
  assert.match(t, /f24\.ts/);
  assert.doesNotMatch(t, /f25\.ts/);
  assert.match(t, /… and 15 more/);
});

test('what it was blocked on is passed on, and no branch or reply is invented', () => {
  const t = buildHandoffBrief({ ...base, branch: null, lastReply: null, blockedOn: 'Run npm test?' });
  assert.match(t, /waiting on this when it stopped: Run npm test\?/);
  assert.doesNotMatch(t, /branch/);
  assert.doesNotMatch(t, /Its last message/);
});

test('every brief ends by sending the new agent to git', () => {
  assert.match(buildHandoffBrief(base), /git status` and `git diff`[^]*Do not redo/);
});

test('clip cuts at a word and marks it', () => {
  assert.equal(clip('short', 10), 'short');
  const c = clip('alpha beta gamma delta epsilon', 20);
  assert.ok(c.endsWith(' …'));
  assert.ok(c.length <= 22);
  assert.doesNotMatch(c, /gamm\b/);
});

test('the handover is offered once per window, when it is nearly used and a Claude pane is open', () => {
  const w = { usedPercent: 96, resetsAt: 1_000_000 };
  assert.equal(shouldOfferHandoff(w, null, 1), true);
  assert.equal(shouldOfferHandoff({ ...w, usedPercent: 94 }, null, 1), false, 'below the threshold');
  assert.equal(shouldOfferHandoff(w, null, 0), false, 'no Claude pane to hand over');
  assert.equal(shouldOfferHandoff({ usedPercent: 99, resetsAt: null }, null, 1), false, 'no reset time to key the window by');
  assert.equal(shouldOfferHandoff(null, null, 1), false);
  assert.equal(shouldOfferHandoff(w, 1_000_000, 1), false, 'already offered for this window');
  assert.equal(shouldOfferHandoff(w, 1_000_000 - 30_000, 1), false, 'the same window reported a moment apart');
  assert.equal(shouldOfferHandoff(w, 1_000_000 - 5 * 3600_000, 1), true, 'the next window is offered again');
});

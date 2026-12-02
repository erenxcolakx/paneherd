import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPANION_PORTS,
  PLAN_TEXT_MAX,
  attentionCount,
  formatPairingCode,
  newPairingCode,
  normalizePairingCode,
  parseClientMessage,
  parseNoticeId,
  parseServerMessage,
  planNotices,
  type CompanionPane,
  type CompanionPermission,
  type CompanionWindow,
} from '../src/companion.ts';

function pane(key: string, over: Partial<CompanionPane> = {}): CompanionPane {
  return { key, title: `pane ${key}`, project: 'api', state: 'working', attention: false, alarm: null, ...over };
}

function permission(id: string, paneKey: string): CompanionPermission {
  return { id, paneKey, title: `pane ${paneKey}`, project: 'api', tool: 'Bash', detail: 'npm test', conflict: null, canAlways: true, since: 1 };
}

function win(over: Partial<CompanionWindow> = {}): CompanionWindow {
  return { id: 'w1', name: 'api', app: 'Visual Studio Code', scheme: 'vscode', focused: false, plan: 'pro', notifications: true, inbox: true, panes: [], permissions: [], ...over };
}

test('ten ports below the ephemeral range', () => {
  assert.equal(COMPANION_PORTS.length, 10);
  assert.ok(COMPANION_PORTS.every((p) => p > 1024 && p < 49152));
});

test('pairing codes: six unambiguous characters, typed loosely, uniform', () => {
  const code = newPairingCode();
  assert.match(code, /^[A-HJKMNP-Z2-9]{6}$/);
  assert.equal(normalizePairingCode(formatPairingCode(code).toLowerCase()), code);
  assert.equal(normalizePairingCode(' abc def '), 'ABCDEF');
  assert.equal(normalizePairingCode('ABC-DE0'), null, '0 is not in the alphabet');
  assert.equal(normalizePairingCode('ABCDE'), null);
  assert.equal(formatPairingCode('ABCDEF'), 'ABC-DEF');
  // Bytes past the last whole alphabet (248..255) are drawn again, not folded onto the first letters.
  let calls = 0;
  const biased = newPairingCode((n) => (calls++ === 0 ? new Uint8Array(n).fill(250) : new Uint8Array(n).fill(0)));
  assert.equal(biased, 'AAAAAA');
  assert.equal(calls, 2);
});

test('client messages: known shapes only', () => {
  assert.deepEqual(parseClientMessage('{"t":"pair","v":1,"code":"ABC-DEF","name":"Chrome"}'), { t: 'pair', v: 1, code: 'ABC-DEF', name: 'Chrome' });
  assert.deepEqual(parseClientMessage('{"t":"hello","v":1,"token":"tok"}'), { t: 'hello', v: 1, token: 'tok' });
  assert.deepEqual(parseClientMessage('{"t":"decide","id":"p1","decision":"always"}'), { t: 'decide', id: 'p1', decision: 'always' });
  assert.deepEqual(parseClientMessage('{"t":"focus","key":"k"}'), { t: 'focus', key: 'k' });
  assert.deepEqual(parseClientMessage('{"t":"ping"}'), { t: 'ping' });
  for (const bad of ['', 'null', '[]', '{"t":"decide","id":"p1","decision":"terminal"}', '{"t":"hello","v":1,"token":""}', '{"t":"pair","code":"x"}', '{"t":"exec"}']) {
    assert.equal(parseClientMessage(bad), null, bad);
  }
});

test('server messages: a state with a malformed pane is refused whole; an odd scheme is dropped', () => {
  const w = win({ panes: [pane('a', { attention: true, state: 'finished' })], permissions: [permission('p', 'a')] });
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: 'state', window: w })), { t: 'state', window: w });
  assert.equal(parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, panes: [{ ...w.panes[0], state: 'sleeping' }] } })), null);
  const asking = { ...w, panes: [pane('q', { state: 'question', attention: true, question: 'MCP server "supabase" requests your input' })] };
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: 'state', window: asking })), { t: 'state', window: asking });
  assert.equal(parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, permissions: [{ id: 'p' }] } })), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, scheme: 'javascript:alert(1)//' } }))?.t, 'state');
  const parsed = parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, scheme: 'javascript:alert(1)//' } }));
  assert.equal(parsed?.t === 'state' && parsed.window.scheme, '');
  assert.deepEqual(parseServerMessage('{"t":"refused","reason":"code"}'), { t: 'refused', reason: 'code' });
  assert.equal(parseServerMessage('{"t":"refused","reason":"other"}'), null);
  assert.deepEqual(parseServerMessage('{"t":"paired","token":"x"}'), { t: 'paired', token: 'x' });
});

test("a pane may say what it did while nobody looked; a malformed digest is left out, not the pane", () => {
  const away = { line: 'While you were away: 1 turn, 3 min', detail: ['Last: Done.', 'Files: a.ts'] };
  const w = win({ panes: [pane('a', { state: 'finished', away })] });
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: 'state', window: w })), { t: 'state', window: w });
  for (const bad of [{ line: '', detail: [] }, { line: 'x' }, 'x']) {
    const parsed = parseServerMessage(JSON.stringify({ t: 'state', window: win({ panes: [{ ...pane('a'), away: bad } as CompanionPane] }) }));
    assert.equal(parsed?.t === 'state' && 'away' in parsed.window.panes[0]!, false, JSON.stringify(bad));
  }
  const odd = parseServerMessage(JSON.stringify({ t: 'state', window: win({ panes: [{ ...pane('a'), away: { line: 'x', detail: ['ok', 3, ...Array(20).fill('y')] } } as unknown as CompanionPane] }) }));
  assert.deepEqual(odd?.t === 'state' && odd.window.panes[0]!.away!.detail.length, 12);
});

test('a window may offer sessions to start and question prompts to answer; malformed ones are dropped or refused', () => {
  const launch = { agents: [{ id: 'claude', label: 'Claude Code' }], agent: 'claude', folders: [{ id: 'f1', name: 'app', parent: 'work' }] };
  const questions = [{ question: 'Run it?', header: 'Run', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: 'skip' }] }];
  const w = win({ panes: [pane('a')], permissions: [{ ...permission('p', 'a'), questions }], launch });
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: 'state', window: w })), { t: 'state', window: w });
  // A bad offer is left out; a bad question refuses the state, as any bad prompt does.
  const noLaunch = parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, launch: { ...launch, folders: [{ id: 'f1' }] } } }));
  assert.equal(noLaunch?.t === 'state' && noLaunch.window.launch, undefined);
  // Lead sessions are on offer only when the window says so with true.
  const lead = (v: unknown) => {
    const m = parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, launch: { ...launch, lead: v } } }));
    return m?.t === 'state' ? m.window.launch?.lead : null;
  };
  assert.deepEqual([lead(true), lead('yes'), lead(undefined)], [true, undefined, undefined]);
  assert.equal(parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, permissions: [{ ...permission('p', 'a'), questions: [{ question: '' }] }] } })), null);
});

test('a plan prompt carries its text, cut at PLAN_TEXT_MAX; an empty or non-text plan refuses the state', () => {
  const w = win({ panes: [pane('a')], permissions: [{ ...permission('p', 'a'), plan: '# Plan\n1. Add a limiter' }] });
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: 'state', window: w })), { t: 'state', window: w });
  const long = parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, permissions: [{ ...permission('p', 'a'), plan: 'x'.repeat(PLAN_TEXT_MAX + 50) }] } }));
  const plan = long?.t === 'state' ? long.window.permissions[0]!.plan! : '';
  assert.equal(plan.length, PLAN_TEXT_MAX);
  assert.ok(plan.endsWith('…'));
  assert.equal(parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, permissions: [{ ...permission('p', 'a'), plan: ' ' }] } })), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: 'state', window: { ...w, permissions: [{ ...permission('p', 'a'), plan: 7 }] } })), null);
});

test('a lead plan may carry its estimated cost; a bad estimate is left out, and one without a plan is ignored', () => {
  const planCost = { low: 2.5, high: 7, left: 40, codex: 1 };
  const cost = (sent: object) => {
    const m = parseServerMessage(JSON.stringify({ t: 'state', window: win({ panes: [pane('a')], permissions: [sent as CompanionPermission] }) }));
    return m?.t === 'state' ? (m.window.permissions[0]?.planCost ?? null) : 'refused';
  };
  assert.deepEqual(cost({ ...permission('p', 'a'), plan: '# Plan', planCost }), planCost);
  assert.deepEqual(cost({ ...permission('p', 'a'), plan: '# Plan', planCost: { ...planCost, left: null } }), { ...planCost, left: null });
  assert.equal(cost({ ...permission('p', 'a'), plan: '# Plan', planCost: { ...planCost, low: -1 } }), null);
  assert.equal(cost({ ...permission('p', 'a'), plan: '# Plan', planCost: { ...planCost, codex: 0.5 } }), null);
  assert.equal(cost({ ...permission('p', 'a'), planCost }), null);
});

test('notices: new waits show once, answered ones clear, a focused window shows nothing new', () => {
  const p1 = win({ panes: [pane('a', { state: 'permission', attention: true })], permissions: [permission('p1', 'a')] });
  let plan = planNotices(null, p1);
  assert.deepEqual(
    plan.show.map((n) => n.id),
    ['permission|w1|p1'],
    'the pane waiting on an answerable prompt gets no notice of its own',
  );
  assert.deepEqual(planNotices(p1, p1), { show: [], clear: [] });

  const done = win({ panes: [pane('a', { state: 'finished', attention: true })] });
  plan = planNotices(p1, done);
  assert.deepEqual(plan.clear, ['permission|w1|p1']);
  assert.deepEqual(
    plan.show.map((n) => n.id),
    ['pane|w1|a|finished'],
  );

  // Looked at: attention goes, so does the notice; the next turn's end shows again.
  const seen = win({ panes: [pane('a', { state: 'finished' })] });
  assert.deepEqual(planNotices(done, seen), { show: [], clear: ['pane|w1|a|finished'] });
  assert.equal(planNotices(seen, done).show.length, 1);

  assert.deepEqual(planNotices(seen, { ...done, focused: true }).show, []);
  assert.deepEqual(planNotices(seen, { ...done, notifications: false }).show, []);
  assert.deepEqual(planNotices(done, null), { show: [], clear: ['pane|w1|a|finished'] });
});

test('free plan: a permission prompt is a pane notice, since it cannot be answered here', () => {
  const free = win({ inbox: false, panes: [pane('a', { state: 'permission', attention: true })], permissions: [] });
  assert.deepEqual(
    planNotices(null, free).show.map((n) => n.id),
    ['pane|w1|a|permission'],
  );
});

test('notice ids name what they refer to', () => {
  assert.deepEqual(parseNoticeId('permission|w1|p1'), { kind: 'permission', windowId: 'w1', id: 'p1' });
  assert.deepEqual(parseNoticeId('pane|w1|a|finished'), { kind: 'pane', windowId: 'w1', key: 'a' });
  assert.equal(parseNoticeId('other|w1|x'), null);
  assert.equal(parseNoticeId('pane'), null);
});

test('the badge counts panes that need the user, in every window', () => {
  assert.equal(attentionCount([win({ panes: [pane('a', { attention: true }), pane('b')] }), win({ id: 'w2', panes: [pane('c', { attention: true })] })]), 2);
  assert.equal(attentionCount([]), 0);
});

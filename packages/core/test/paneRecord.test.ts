import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPaneRecord, isRevivedPane, parseHookEndpoint, parsePaneRecords, type PaneRecord } from '../src/paneRecord.ts';

function record(over: Partial<PaneRecord> = {}): Record<string, unknown> {
  return {
    key: 'k1',
    agent: 'claude',
    launchSessionId: 's1',
    resumed: false,
    cwd: '/work',
    title: null,
    style: { name: null, color: 'blue', icon: null },
    launchedStyle: { name: null, color: 'blue', icon: null },
    status: { state: 'finished', attention: true, sessionId: 's1', cwd: '/work', message: null, since: 5 },
    tracked: true,
    launchedAt: 1,
    sessionStartedAt: 2,
    prompts: 3,
    pid: 4242,
    extra: null,
    ...over,
  };
}

test('records come back as saved', () => {
  const [r] = parsePaneRecords([record()]);
  assert.deepEqual(r, record());
  const lead = record({ extra: { args: ['--mcp-config', '/s/mcp.json'], env: { MCP_TOOL_TIMEOUT: '3300000' } } });
  assert.deepEqual(parsePaneRecords([lead])[0], lead);
  // A record from before 0.15 has no extra; a malformed one is left out, the pane kept.
  assert.equal(parsePaneRecords([{ ...record(), extra: undefined }])[0]!.extra, null);
  assert.equal(parsePaneRecords([record({ extra: { args: [1], env: {} } as never })])[0]!.extra, null);
});

test('a malformed record is dropped, the rest kept; a repeated key counts once', () => {
  const list = parsePaneRecords([
    record({ key: 'a' }),
    record({ key: 'b', agent: 'nope' as never }),
    record({ key: 'c', status: { state: 'dancing', since: 1 } as never }),
    record({ key: 'd', cwd: '' }),
    'junk',
    record({ key: 'a', cwd: '/other' }),
    record({ key: 'e', launchedAt: Number.NaN }),
    record({ key: 'f', agent: 'codex' }),
  ]);
  assert.deepEqual(
    list.map((r) => [r.key, r.cwd]),
    [
      ['a', '/work'],
      ['f', '/work'],
    ],
  );
  assert.deepEqual(parsePaneRecords(null), []);
  assert.deepEqual(parsePaneRecords({ key: 'a' }), []);
});

test('optional fields fall back instead of failing the record', () => {
  const [r] = parsePaneRecords([record({ pid: -1, prompts: -5, title: 7 as never, style: 'red' as never, tracked: 'yes' as never, sessionStartedAt: undefined })]);
  assert.ok(r);
  assert.equal(r.pid, null);
  assert.equal(r.prompts, 0);
  assert.equal(r.title, null);
  assert.deepEqual(r.style, { name: null, color: null, icon: null });
  assert.equal(r.tracked, false);
  assert.equal(r.sessionStartedAt, null);
  assert.equal(parsePaneRecords([record({ pid: 12.5 })])[0]!.pid, null);
});

test('the hook endpoint needs a real port and the server token shape', () => {
  const token = 'ab'.repeat(24);
  assert.deepEqual(parseHookEndpoint({ port: 51234, token }), { port: 51234, token });
  assert.equal(parseHookEndpoint({ port: 0, token }), null);
  assert.equal(parseHookEndpoint({ port: 70000, token }), null);
  assert.equal(parseHookEndpoint({ port: 1.5, token }), null);
  assert.equal(parseHookEndpoint({ port: 51234, token: 'short' }), null);
  assert.equal(parseHookEndpoint({ port: 51234, token: 'AB'.repeat(24) }), null);
  assert.equal(parseHookEndpoint(undefined), null);
});

test('a terminal is matched by the pane key it was started with, else by its process id', () => {
  const records = parsePaneRecords([record({ key: 'a', pid: 100 }), record({ key: 'b', pid: 200 }), record({ key: 'c', pid: null })]);
  assert.equal(findPaneRecord(records, { paneKey: 'a', pid: 100 })?.key, 'a');
  // VS Code has not said the process id yet, or never saw it before the restart.
  assert.equal(findPaneRecord(records, { paneKey: 'a', pid: null })?.key, 'a');
  assert.equal(findPaneRecord(records, { paneKey: 'c', pid: 300 })?.key, 'c');
  // A reconnected terminal that no longer reports its environment.
  assert.equal(findPaneRecord(records, { paneKey: null, pid: 200 })?.key, 'b');
  assert.equal(findPaneRecord(records, { paneKey: null, pid: 999 }), undefined);
  assert.equal(findPaneRecord(records, { paneKey: null, pid: null }), undefined);
  assert.equal(findPaneRecord(records, { paneKey: 'zzz', pid: 100 }), undefined, "another pane's key is not this one, whatever the id");
});

test('a pane key on a new process is a terminal VS Code started again, not the pane', () => {
  const records = parsePaneRecords([record({ key: 'a', pid: 100 })]);
  assert.equal(findPaneRecord(records, { paneKey: 'a', pid: 101 }), undefined);
  assert.equal(isRevivedPane(records, { paneKey: 'a', pid: 101 }), true);
  assert.equal(isRevivedPane(records, { paneKey: 'a', pid: 100 }), false);
  assert.equal(isRevivedPane(records, { paneKey: 'other', pid: 101 }), false, 'a pane this run opened');
  assert.equal(isRevivedPane(records, { paneKey: null, pid: 101 }), false, 'not a Paneherd terminal');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodexLimitsReader, codexSessionsDir, parseCodexLimits } from '../src/codexUsage.ts';

const tokenCount = (timestamp: string, rateLimits: unknown) =>
  JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: {} }, rate_limits: rateLimits } });

test('limits from a token_count event, in ms and clamped', () => {
  const line = tokenCount('2026-10-19T12:00:00.000Z', {
    limit_id: 'codex',
    primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1_800_000_000 },
    secondary: { used_percent: 140, window_minutes: 10080, resets_at: 1_800_500_000 },
    plan_type: 'plus',
  });
  assert.deepEqual(parseCodexLimits(line), {
    windows: [
      { usedPercent: 12.5, resetsAt: 1_800_000_000_000, windowMinutes: 300 },
      { usedPercent: 100, resetsAt: 1_800_500_000_000, windowMinutes: 10080 },
    ],
    observedAt: Date.parse('2026-10-19T12:00:00.000Z'),
  });
});

test('older Codex: resets_in_seconds counts from the event; no windows is no report', () => {
  const at = Date.parse('2026-01-01T00:00:00.000Z');
  assert.deepEqual(parseCodexLimits(tokenCount('2026-01-01T00:00:00.000Z', { primary: { used_percent: 3, window_minutes: 299, resets_in_seconds: 60 }, secondary: null })), {
    windows: [{ usedPercent: 3, resetsAt: at + 60_000, windowMinutes: 299 }],
    observedAt: at,
  });
  assert.equal(parseCodexLimits(tokenCount('2026-01-01T00:00:00.000Z', null)), null, 'API-key sessions have no rate_limits');
  assert.equal(parseCodexLimits(tokenCount('2026-01-01T00:00:00.000Z', { primary: null, secondary: null })), null);
  assert.equal(parseCodexLimits('{"payload":{"type":"agent_message"}}'), null);
  assert.equal(parseCodexLimits('not json'), null);
});

test('a model\'s own bucket is not the account\'s limits', () => {
  const window = { used_percent: 0, window_minutes: 300, resets_at: 1_800_000_000 };
  const at = '2026-11-30T12:00:00.000Z';
  assert.equal(parseCodexLimits(tokenCount(at, { limit_id: 'codex_bengalfox', limit_name: 'GPT-5.3-Codex-Spark', primary: window })), null);
  assert.ok(parseCodexLimits(tokenCount(at, { limit_id: 'codex', primary: window })));
  assert.ok(parseCodexLimits(tokenCount(at, { limit_id: null, primary: window })));
});

test('another bucket after the report, or a newer report in another session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-codex-'));
  try {
    const day = path.join(root, '2026', '11', '30');
    await mkdir(day, { recursive: true });
    const report = (time: string, id: string, pct: number) => tokenCount(`2026-11-30T${time}Z`, { limit_id: id, primary: { used_percent: pct, window_minutes: 300, resets_at: 1_800_000_000 } });
    const write = async (name: string, time: string, lines: string[]) => {
      const file = path.join(day, name);
      await writeFile(file, lines.join('\n') + '\n');
      await utimes(file, new Date(`2026-11-30T${time}Z`), new Date(`2026-11-30T${time}Z`));
    };
    // Changed last, but its own general report is old: only the other bucket since.
    await write('rollout-a.jsonl', '14:00:00', [report('12:00:00', 'codex', 51), report('14:00:00', 'codex_bengalfox', 0)]);
    const reader = new CodexLimitsReader(root);
    assert.equal((await reader.read())?.windows[0]?.usedPercent, 51);

    await write('rollout-b.jsonl', '13:00:00', [report('13:00:00', 'codex', 100)]);
    assert.equal((await reader.read())?.windows[0]?.usedPercent, 100);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('sessions dir follows CODEX_HOME', () => {
  assert.equal(codexSessionsDir({ CODEX_HOME: path.join('x', 'codex') }, 'home'), path.join('x', 'codex', 'sessions'));
  assert.equal(codexSessionsDir({}, 'home'), path.join('home', '.codex', 'sessions'));
});

test('the newest session with limits wins, read again only once it changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-codex-'));
  try {
    const day = (d: string) => path.join(root, '2026', '10', d);
    await mkdir(day('18'), { recursive: true });
    await mkdir(day('19'), { recursive: true });
    const older = path.join(day('18'), 'rollout-a.jsonl');
    const newer = path.join(day('19'), 'rollout-b.jsonl');
    const limits = (pct: number) => tokenCount('2026-10-19T12:00:00.000Z', { primary: { used_percent: pct, window_minutes: 300, resets_at: 1_800_000_000 } });
    // Many lines after the report, so the reader has to look back past its first tail.
    await writeFile(older, [limits(10), limits(20), ...Array.from({ length: 4000 }, () => JSON.stringify({ payload: { type: 'x', pad: 'y'.repeat(100) } }))].join('\n') + '\n');
    await writeFile(newer, tokenCount('2026-10-19T13:00:00.000Z', null) + '\n');
    const t0 = new Date('2026-10-19T12:00:00Z');
    const t1 = new Date('2026-10-19T13:00:00Z');
    await utimes(older, t0, t0);
    await utimes(newer, t1, t1);

    const reader = new CodexLimitsReader(root);
    assert.equal((await reader.read())?.windows[0]?.usedPercent, 20, 'the newest session has no limits, so the one before it');

    await writeFile(newer, limits(55) + '\n');
    const t2 = new Date('2026-10-19T14:00:00Z');
    await utimes(newer, t2, t2);
    assert.equal((await reader.read())?.windows[0]?.usedPercent, 55);

    assert.equal(await new CodexLimitsReader(path.join(root, 'missing')).read(), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

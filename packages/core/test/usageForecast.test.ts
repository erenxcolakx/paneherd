import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { messageUsage } from '../src/transcript.ts';
import { TranscriptSpend, UsagePace, coldCostPercent, forecastPace, forecastSession, usageWeight, type SpendPoint } from '../src/usageForecast.ts';

const H = 3600_000;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function assistant(id: string, time: number, usage: object, model = 'claude-sonnet-4-5'): string {
  return JSON.stringify({ type: 'assistant', timestamp: new Date(time).toISOString(), message: { id, model, usage, content: [] } });
}

test('message usage splits cache writes by lifetime', () => {
  const e = JSON.parse(
    assistant('m1', 1000, { input_tokens: 2, cache_creation_input_tokens: 300, cache_read_input_tokens: 1000, output_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 100 } }),
  );
  assert.deepEqual(messageUsage(e), { id: 'm1', model: 'claude-sonnet-4-5', time: 1000, tokens: { input: 2, cacheWrite5m: 100, cacheWrite1h: 200, cacheRead: 1000, output: 50 } });
  assert.equal(messageUsage({ type: 'user', message: { id: 'x', usage: {} } }), null);
  assert.equal(messageUsage({ type: 'assistant', timestamp: 'bad', message: { id: 'x', usage: {} } }), null);
});

test('weights follow relative API prices', () => {
  const t = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 1 };
  assert.equal(usageWeight('claude-opus-5-5', t), 20);
  assert.equal(usageWeight('claude-sonnet-5-5', t), 10);
  assert.equal(usageWeight('claude-haiku-5-5', t), 0.5);
  assert.equal(usageWeight('claude-haiku-4-5-20251001', t), 5);
  assert.equal(usageWeight('claude-opus-4-8', t), 25);
  assert.equal(usageWeight(null, t), 10);
});

test('cache reads cost 0.05 of input on Opus and Sonnet 5.5, 0.1 elsewhere; Haiku 5.5 costs five times more past 100k', () => {
  const read = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 1000, output: 0 };
  assert.ok(Math.abs(usageWeight('claude-opus-5-5[1m]', read) - 4 * 0.05 * 1000) < 1e-9);
  assert.ok(Math.abs(usageWeight('claude-sonnet-4-6', read) - 3 * 0.1 * 1000) < 1e-9);
  assert.ok(Math.abs(usageWeight('claude-fable-5-1', read) - 10 * 0.025 * 1000) < 1e-9);
  const long = { ...read, cacheRead: 150_000 };
  assert.ok(Math.abs(usageWeight('claude-haiku-5-5', long) - 0.5 * 0.1 * 150_000) < 1e-9);
});

test('spend is read incrementally, deduplicated by message id, with subagents under their session', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ph-spend-'));
  try {
    const project = path.join(dir, 'proj');
    await mkdir(path.join(project, A, 'subagents'), { recursive: true });
    const now = Date.now();
    const u = { input_tokens: 10 };
    const fileA = path.join(project, `${A}.jsonl`);
    // One response written as two entries, plus a line still being written.
    await writeFile(fileA, `${assistant('m1', now - 1000, u)}\n${assistant('m1', now - 1000, u)}\n{"type":"user"}\n${assistant('m2', now, u).slice(0, 20)}`);
    await writeFile(path.join(project, A, 'subagents', 'agent-x.jsonl'), `${assistant('s1', now - 500, u, 'claude-haiku-4-5')}\n`);
    await writeFile(path.join(project, `${B}.jsonl`), `${assistant('old', now - 10 * H, u)}\n`);
    const spend = new TranscriptSpend(dir);
    let got = await spend.read(now - H, now);
    assert.deepEqual(
      got.get(A)?.map((p: SpendPoint) => p.weight).sort((a, b) => a - b),
      [10, 30],
    );
    assert.equal(got.has(B), false, 'nothing in the window');
    await appendFile(fileA, `${assistant('m2', now, u).slice(20)}\n`);
    got = await spend.read(now - H, now);
    assert.equal(got.get(A)?.length, 3, 'the completed line counts once');

    // Between listings, only a new pane's session is looked up; other new transcripts wait for the next listing.
    const C = '33333333-3333-4333-8333-333333333333';
    const D = '44444444-4444-4444-8444-444444444444';
    await writeFile(path.join(project, `${C}.jsonl`), `${assistant('c1', now, u)}\n`);
    await writeFile(path.join(project, `${D}.jsonl`), `${assistant('d1', now, u)}\n`);
    got = await spend.read(now - H, now + 1000, [A, C]);
    assert.equal(got.get(C)?.length, 1, 'the pane session is found');
    assert.equal(got.has(D), false, 'no full listing yet');
    got = await spend.read(now - H, now + 6 * 60_000);
    assert.equal(got.get(D)?.length, 1, 'the next listing finds the rest');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('forecast shares the reported percent by spend and projects the recent pace', () => {
  const now = 10 * H;
  const resetsAt = now + 2 * H; // window started 3 h ago
  const spend = new Map<string, SpendPoint[]>([
    [A, [{ time: now - 2 * H, weight: 300 }, { time: now - 10 * 60_000, weight: 100 }]],
    [B, [{ time: now - 20 * 60_000, weight: 100 }, { time: now - 6 * H, weight: 999 }]],
  ]);
  const f = forecastSession({ usedPercent: 50, resetsAt }, now, spend, now)!;
  assert.equal(f.usedPercent, 50);
  assert.equal(f.bySession.get(A), 40);
  assert.equal(f.bySession.get(B), 10);
  // 200 of 500 weight in the last 30 min = 20 points per half hour.
  assert.equal(f.perHour, 40);
  assert.equal(f.limitAt, now + 1.25 * H);
  assert.equal(f.atReset, null);
});

test('a slow pace ends at reset; spend after the report is added', () => {
  const now = 10 * H;
  const spend = new Map<string, SpendPoint[]>([[A, [{ time: now - 2 * H, weight: 100 }, { time: now - 60_000, weight: 10 }]]]);
  const f = forecastSession({ usedPercent: 20, resetsAt: now + H }, now - 5 * 60_000, spend, now)!;
  assert.equal(f.usedPercent, 22);
  assert.equal(f.limitAt, null);
  assert.equal(f.atReset, 22 + 4);
});

test('no forecast without a reset time, after reset, or without local spend', () => {
  const spend = new Map<string, SpendPoint[]>([[A, [{ time: 0, weight: 1 }]]]);
  assert.equal(forecastSession({ usedPercent: 5, resetsAt: null }, 0, spend, 1), null);
  assert.equal(forecastSession({ usedPercent: 5, resetsAt: 1 }, 0, spend, 1), null);
  assert.equal(forecastSession({ usedPercent: 5, resetsAt: 10 * H }, 0, new Map(), 1), null);
});

test('pace from percentage samples projects the limit or the percent at reset', () => {
  const now = 10 * H;
  const resetsAt = now + 2 * H;
  const samples = [
    { at: now - 30 * 60_000, usedPercent: 40, resetsAt },
    { at: now - 15 * 60_000, usedPercent: 50, resetsAt },
    { at: now, usedPercent: 60, resetsAt },
  ];
  const f = forecastPace({ usedPercent: 60, resetsAt }, samples, now)!;
  assert.equal(f.usedPercent, 60);
  assert.equal(f.perHour, 40);
  assert.equal(f.limitAt, now + H);
  assert.equal(f.atReset, null);

  const slow = forecastPace(
    { usedPercent: 20, resetsAt: now + H },
    [
      { at: now - 30 * 60_000, usedPercent: 18, resetsAt: now + H },
      { at: now, usedPercent: 20, resetsAt: now + H },
    ],
    now,
  )!;
  assert.equal(slow.limitAt, null);
  assert.equal(slow.atReset, 20 + 4);

  assert.equal(forecastPace({ usedPercent: 10, resetsAt }, [{ at: now, usedPercent: 10, resetsAt }], now), null, 'one sample');
  assert.equal(
    forecastPace(
      { usedPercent: 10, resetsAt },
      [
        { at: now - 30_000, usedPercent: 5, resetsAt },
        { at: now, usedPercent: 10, resetsAt },
      ],
      now,
    ),
    null,
    'span too short',
  );
});

const WEEK = 7 * 24 * H;
const close = (a: number | null | undefined, b: number, eps = 1e-9) => assert.ok(a !== null && a !== undefined && Math.abs(a - b) < eps, `${a} is not ${b}`);

test('a week is paced over the last day, not a busy half hour', () => {
  const now = 100 * H;
  const resetsAt = now + 4 * 24 * H; // 3 days in
  const samples = [
    { at: now - 20 * H, usedPercent: 22, resetsAt },
    { at: now - 30 * 60_000, usedPercent: 25, resetsAt },
    { at: now, usedPercent: 30, resetsAt },
  ];
  // The last half hour alone (10 points per hour) would run out in 7 hours, in the middle of the night.
  const f = forecastPace({ usedPercent: 30, resetsAt }, samples, now, WEEK)!;
  close(f.perHour, 8 / 20);
  assert.equal(f.limitAt, null);
  close(f.atReset, 30 + 0.4 * 96);
  assert.equal(forecastPace({ usedPercent: 30, resetsAt }, samples, now)!.limitAt, now + 7 * H, 'without a window length the old pace applies');
});

test('a week without a day of readings uses the average since the window began', () => {
  const now = 100 * H;
  const resetsAt = now + 4 * 24 * H;
  const f = forecastPace({ usedPercent: 30, resetsAt }, [], now, WEEK)!;
  close(f.perHour, 30 / 72);
  close(f.atReset, 30 + (30 / 72) * 96);
  // Two hours of readings are a burst, not a day: still the average.
  const burst = [
    { at: now - 2 * H, usedPercent: 20, resetsAt },
    { at: now, usedPercent: 30, resetsAt },
  ];
  close(forecastPace({ usedPercent: 30, resetsAt }, burst, now, WEEK)!.perHour, 30 / 72);
  // A fast average does reach the limit before the reset.
  const fast = forecastPace({ usedPercent: 60, resetsAt: now + 3 * 24 * H }, [], now, WEEK)!;
  close(fast.perHour, 60 / 96);
  assert.equal(fast.atReset, null);
  close(fast.limitAt! - now, (40 / (60 / 96)) * H);
});

test('a week is not forecast in its first hours', () => {
  const now = 100 * H;
  assert.equal(forecastPace({ usedPercent: 5, resetsAt: now + WEEK - H }, [], now, WEEK), null);
  // Nor from a falling percentage.
  const resetsAt = now + 4 * 24 * H;
  const falling = [
    { at: now - 20 * H, usedPercent: 40, resetsAt },
    { at: now, usedPercent: 30, resetsAt },
  ];
  assert.equal(forecastPace({ usedPercent: 30, resetsAt }, falling, now, WEEK), null);
});

test('short windows keep the half-hour pace when a length is given', () => {
  const now = 10 * H;
  const w = { usedPercent: 20, resetsAt: now + H };
  const samples = [
    { at: now - 30 * 60_000, usedPercent: 18, resetsAt: w.resetsAt },
    { at: now, usedPercent: 20, resetsAt: w.resetsAt },
  ];
  assert.deepEqual(forecastPace(w, samples, now, 5 * H), forecastPace(w, samples, now));
  assert.equal(forecastPace(w, [], now, 5 * H), null, 'still needs two readings');
});

test('UsagePace keeps readings about five minutes apart, so a day fits', () => {
  const pace = new UsagePace();
  const t0 = 1_000_000;
  const resetsAt = t0 + WEEK;
  for (let m = 0; m < 120; m++) pace.note('week', 10 + m * 0.1, resetsAt, t0 + m * 60_000);
  const list = pace.dump().week!;
  assert.ok(list.length <= 32, `${list.length} readings for 2 hours`);
  assert.equal(list[0]!.at, t0);
  assert.equal(list[list.length - 1]!.at, t0 + 119 * 60_000, 'the newest reading is always kept');
  for (let i = 1; i < list.length - 1; i++) assert.ok(list[i]!.at - list[i - 1]!.at >= 4 * 60_000, 'kept readings are spread out');
});

test('UsagePace drops a series on reset or a sharp drop, and restores from dump', () => {
  const pace = new UsagePace();
  const t0 = 1_000_000;
  pace.note('week', 10, t0 + 7 * 24 * H, t0);
  pace.note('week', 10, t0 + 7 * 24 * H, t0 + 30_000);
  assert.equal(pace.dump().week?.length, 1, 'same percent within a minute is ignored');
  pace.note('week', 20, t0 + 7 * 24 * H, t0 + 10 * 60_000);
  assert.equal(pace.dump().week?.length, 2);
  pace.note('week', 5, t0 + 14 * 24 * H, t0 + 20 * 60_000);
  assert.equal(pace.dump().week?.length, 1, 'a later reset starts over');
  pace.note('week', 50, t0 + 14 * 24 * H, t0 + 30 * 60_000);
  pace.note('week', 10, t0 + 14 * 24 * H, t0 + 40 * 60_000);
  assert.equal(pace.dump().week?.length, 1, 'a sharp drop starts over');
  const again = new UsagePace(pace.dump());
  assert.deepEqual(again.dump(), pace.dump());
});

test('a cold cache is priced in points of the limit from the window\'s own rate', () => {
  const clock = { lastAt: 0, ttlMs: 60 * 60_000, expiresAt: 60 * 60_000, contextTokens: 100_000, model: 'claude-sonnet-4-5' };
  // 100k tokens * (2 - 0.1) * Sonnet 3 = 570k weight units; at 1e-6 points each that is 0.57 points.
  assert.ok(Math.abs(coldCostPercent(clock, 1e-6)! - 0.57) < 1e-9);
  assert.equal(coldCostPercent(clock, null), null);
  assert.equal(coldCostPercent({ ...clock, contextTokens: 0 }, 1e-6), null);
  // Opus 5.5: 100k * (2 - 0.05) * 4 = 780k units.
  assert.ok(Math.abs(coldCostPercent({ ...clock, model: 'claude-opus-5-5' }, 1e-6)! - 0.78) < 1e-9);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CACHE_1H_MS, CACHE_5M_MS, cacheClock, cacheState, coldCost, coldSend, latestTranscript, parsePromptCache, readCacheClock, withReportedCache } from '../src/cacheClock.ts';
import type { MessageUsage } from '../src/transcript.ts';

function usage(id: string, time: number, t: Partial<MessageUsage['tokens']> = {}, model = 'claude-opus-4'): MessageUsage {
  return { id, model, time, tokens: { input: 2, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 100, ...t } };
}

test('no responses, no clock', () => {
  assert.equal(cacheClock([]), null);
});

test('a 5-minute cache ends five minutes after the last response; the context is everything it sent', () => {
  const c = cacheClock([usage('a', 1000, { cacheWrite5m: 40_000 }), usage('b', 61_000, { cacheRead: 40_000, cacheWrite5m: 500 })])!;
  assert.equal(c.ttlMs, CACHE_5M_MS);
  assert.equal(c.lastAt, 61_000);
  assert.equal(c.expiresAt, 61_000 + CACHE_5M_MS);
  assert.equal(c.contextTokens, 2 + 500 + 40_000);
});

test('a response that wrote the 1-hour cache makes the lifetime an hour, and reads after it keep it', () => {
  const c = cacheClock([usage('a', 0, { cacheWrite1h: 2000 }), usage('b', 10_000, { cacheRead: 2000 }), usage('c', 20_000, { cacheRead: 2000 })])!;
  assert.equal(c.ttlMs, CACHE_1H_MS);
  assert.equal(c.expiresAt, 20_000 + CACHE_1H_MS);
});

test('with no cache write in sight the lifetime is the short one', () => {
  assert.equal(cacheClock([usage('a', 0, { cacheRead: 9000 })])!.ttlMs, CACHE_5M_MS);
});

test('state: warm, expiring in the last minute, then cold', () => {
  const c = cacheClock([usage('a', 0, { cacheWrite5m: 1000 })])!;
  assert.equal(cacheState(c, 60_000), 'warm');
  assert.equal(cacheState(c, CACHE_5M_MS - 61_000), 'warm');
  assert.equal(cacheState(c, CACHE_5M_MS - 30_000), 'expiring');
  assert.equal(cacheState(c, CACHE_5M_MS), 'cold');
  const h = cacheClock([usage('a', 0, { cacheWrite1h: 1000 })])!;
  assert.equal(cacheState(h, CACHE_1H_MS - 90_000), 'warm');
  assert.equal(cacheState(h, CACHE_1H_MS - 30_000), 'expiring');
});

test('cold cost: a write is 12.5 times a read for 5 minutes and 20 times for an hour', () => {
  const short = coldCost(cacheClock([usage('a', 0, { cacheWrite5m: 100_000 })])!)!;
  assert.equal(short.rewrittenTokens, 100_002);
  assert.equal(short.timesWarm, 12.5);
  assert.ok(Math.abs(short.extraInputTokens - 100_002 * 1.15) < 1e-6);
  const long = coldCost(cacheClock([usage('a', 0, { cacheWrite1h: 100_000 })])!)!;
  assert.equal(long.timesWarm, 20);
  assert.ok(Math.abs(long.extraInputTokens - 100_002 * 1.9) < 1e-6);
  assert.equal(coldCost({ lastAt: 0, ttlMs: CACHE_5M_MS, expiresAt: CACHE_5M_MS, contextTokens: 0, model: null }), null);
});

test('cold cost on Opus and Sonnet 5.5, whose reads cost 0.05: 25 and 40 times', () => {
  assert.equal(coldCost(cacheClock([usage('a', 0, { cacheWrite5m: 1000 }, 'claude-opus-5-5')])!)!.timesWarm, 25);
  assert.equal(coldCost(cacheClock([usage('a', 0, { cacheWrite1h: 1000 }, 'claude-sonnet-5-5')])!)!.timesWarm, 40);
});

test('read from a transcript: one response written as several entries counts once, subagent entries are ignored, a missing file gives null', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cache-clock-'));
  try {
    const entry = (id: string, ts: string, usageBody: object, extra: object = {}) =>
      JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model: 'claude-sonnet-4', usage: usageBody }, ...extra });
    const w5 = { input_tokens: 2, cache_creation_input_tokens: 30_000, cache_read_input_tokens: 0, output_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 30_000, ephemeral_1h_input_tokens: 0 } };
    const r = { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 30_000, output_tokens: 10 };
    const file = path.join(dir, 's.jsonl');
    writeFileSync(
      file,
      [
        entry('m1', '2026-10-26T10:00:00.000Z', w5),
        entry('m1', '2026-10-26T10:00:00.000Z', w5),
        entry('m2', '2026-10-26T10:02:00.000Z', r),
        entry('side', '2026-10-26T10:04:00.000Z', r, { isSidechain: true }),
        'not json',
      ].join('\n'),
    );
    const c = (await readCacheClock(file))!;
    assert.equal(c.lastAt, Date.parse('2026-10-26T10:02:00.000Z'));
    assert.equal(c.ttlMs, CACHE_5M_MS);
    assert.equal(c.contextTokens, 30_002);
    assert.equal(c.model, 'claude-sonnet-4');
    assert.equal(await readCacheClock(path.join(dir, 'missing.jsonl')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the latest transcript is the newest top-level one within the window; subagent files and old ones do not count', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'latest-transcript-'));
  try {
    const put = (rel: string, ageMs: number) => {
      const f = path.join(dir, rel);
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, '{}\n');
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(f, t, t);
      return f;
    };
    put('proj-a/old.jsonl', 10 * 3600_000);
    const mine = put('proj-a/mine.jsonl', 60_000);
    put('proj-b/older.jsonl', 5 * 60_000);
    put('proj-b/session/subagents/sub.jsonl', 1000);
    put('proj-b/notes.txt', 500);
    assert.equal((await latestTranscript(dir))?.file, mine);
    assert.equal(await latestTranscript(dir, Date.now() + 24 * 3600_000), null);
    assert.equal(await latestTranscript(path.join(dir, 'nope')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const REPORT = { prompt_cache: { warm: true, ttl: '1h', expires_at: 1793274964, recache_tokens_if_cold: 69499, last_miss_cause: null } };

test('the status line report gives expiry in ms, the real lifetime and the recache size', () => {
  const r = parsePromptCache(REPORT)!;
  assert.equal(r.expiresAt, 1793274964_000);
  assert.equal(r.ttlMs, CACHE_1H_MS);
  assert.equal(r.warm, true);
  assert.equal(r.recacheTokens, 69499);
  assert.equal(r.lastMissCause, null);
  assert.equal(r.hitRatio, null);
});

test('no report, an unknown lifetime or no expiry is no report', () => {
  assert.equal(parsePromptCache({}), null);
  assert.equal(parsePromptCache(null), null);
  assert.equal(parsePromptCache({ prompt_cache: { ttl: '1h' } }), null);
  assert.equal(parsePromptCache({ prompt_cache: { ttl: '3h', expires_at: 5 } }), null);
});

test('what Claude Code reports wins over the transcript; the transcript stands without a report', () => {
  const t = cacheClock([usage('a', 1000, { cacheWrite5m: 40_000 })]);
  assert.equal(withReportedCache(t, null), t);
  const c = withReportedCache(t, parsePromptCache(REPORT))!;
  assert.equal(c.expiresAt, 1793274964_000);
  assert.equal(c.ttlMs, CACHE_1H_MS);
  assert.equal(c.contextTokens, 69499);
  assert.equal(c.model, 'claude-opus-4');
  const alone = withReportedCache(null, parsePromptCache(REPORT))!;
  assert.equal(alone.model, null);
  assert.equal(alone.contextTokens, 69499);
});

test('a transcript response newer than the report keeps the transcript clock', () => {
  const r = parsePromptCache(REPORT)!;
  const t = cacheClock([usage('a', r.expiresAt - r.ttlMs + 60_000, { cacheRead: 1000 })]);
  assert.equal(withReportedCache(t, r), t);
});

test('a pane whose cache has run out is cold; unknown clocks and warm ones are not, and the cost adds up', () => {
  const r = coldSend(
    [
      { key: 'a', cache: { expiresAt: 100, coldPercent: 2 } },
      { key: 'b', cache: { expiresAt: 900, coldPercent: 3 } },
      { key: 'c', cache: null },
      { key: 'd', cache: { expiresAt: 500, coldPercent: null } },
      { key: 'e', cache: { expiresAt: 400, coldPercent: 1.5 } },
    ],
    500,
  );
  assert.deepEqual(r.cold, ['a', 'd', 'e']);
  assert.deepEqual(r.warm, ['b', 'c']);
  assert.equal(r.percent, 3.5);
  assert.equal(coldSend([{ key: 'x', cache: { expiresAt: 1, coldPercent: null } }], 5).percent, null);
});

test('the report carries the hit ratio, kept between 0 and 1', () => {
  assert.equal(parsePromptCache({ prompt_cache: { ttl: '5m', expires_at: 9, hit_ratio: 0.72 } })!.hitRatio, 0.72);
  assert.equal(parsePromptCache({ prompt_cache: { ttl: '5m', expires_at: 9, hit_ratio: 7 } })!.hitRatio, 1);
});

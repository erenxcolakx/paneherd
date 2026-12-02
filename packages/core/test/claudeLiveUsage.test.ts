import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CLAUDE_USAGE_URL, fetchClaudeUsage, parseClaudeLiveUsage, readClaudeOAuthToken } from '../src/claudeLiveUsage.ts';

const body = {
  five_hour: { utilization: 5, resets_at: '2026-10-25T19:10:00.310058+00:00', limit_dollars: null },
  seven_day: { utilization: 7.5, resets_at: '2026-10-31T00:00:00.310078+00:00' },
  seven_day_opus: null,
};

test('usage in the endpoint shape becomes the status line shape', () => {
  const r = parseClaudeLiveUsage(body, 5)!;
  assert.deepEqual(r.limits, {
    fiveHour: { usedPercent: 5, resetsAt: Math.floor(Date.parse('2026-10-25T19:10:00.310058+00:00') / 1000) * 1000 },
    sevenDay: { usedPercent: 7.5, resetsAt: Math.floor(Date.parse('2026-10-31T00:00:00.310078+00:00') / 1000) * 1000 },
    observedAt: 5,
  });
  assert.deepEqual(r.rateLimits, {
    five_hour: { used_percentage: 5, resets_at: Math.floor(Date.parse('2026-10-25T19:10:00.310058+00:00') / 1000) },
    seven_day: { used_percentage: 7.5, resets_at: Math.floor(Date.parse('2026-10-31T00:00:00.310078+00:00') / 1000) },
  });
});

test('a window without a reset time or a figure still reports what it has', () => {
  assert.deepEqual(parseClaudeLiveUsage({ five_hour: { utilization: 3, resets_at: null }, seven_day: null }, 1)?.limits, {
    fiveHour: { usedPercent: 3, resetsAt: null },
    sevenDay: null,
    observedAt: 1,
  });
  assert.equal(parseClaudeLiveUsage({ five_hour: { utilization: 'x' }, seven_day: {} }, 1), null);
  assert.equal(parseClaudeLiveUsage(null, 1), null);
});

test('the request carries the bearer token; refusals say why', async () => {
  let seen: { url: string; auth: string | null; beta: string | null } | null = null;
  const reply = (status: number, b: unknown = {}): typeof fetch =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen = { url: String(url), auth: h.get('authorization'), beta: h.get('anthropic-beta') };
      return new Response(JSON.stringify(b), { status });
    }) as typeof fetch;
  const ok = await fetchClaudeUsage('tok', () => 9, reply(200, body));
  assert.deepEqual(seen, { url: CLAUDE_USAGE_URL, auth: 'Bearer tok', beta: 'oauth-2025-04-20' });
  assert.ok(ok.ok && ok.usage?.limits.observedAt === 9);
  assert.deepEqual(await fetchClaudeUsage('tok', Date.now, reply(401)), { ok: false, reason: 'auth' });
  assert.deepEqual(await fetchClaudeUsage('tok', Date.now, reply(429)), { ok: false, reason: 'failed' });
  assert.deepEqual(await fetchClaudeUsage('tok', Date.now, reply(200, { nothing: true })), { ok: true, usage: null });
  const offline = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  assert.deepEqual(await fetchClaudeUsage('tok', Date.now, offline), { ok: false, reason: 'failed' });
});

test('the token comes from Claude Code credentials; anything else is no token', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'live-usage-'));
  try {
    assert.equal(await readClaudeOAuthToken(dir), null, 'no file');
    await writeFile(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'abc', expiresAt: 1234, refreshToken: 'no' } }));
    assert.deepEqual(await readClaudeOAuthToken(dir), { accessToken: 'abc', expiresAt: 1234 });
    await writeFile(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'abc' } }));
    assert.deepEqual(await readClaudeOAuthToken(dir), { accessToken: 'abc', expiresAt: null });
    await writeFile(path.join(dir, '.credentials.json'), JSON.stringify({ mcpOAuth: {} }));
    assert.equal(await readClaudeOAuthToken(dir), null, 'signed in with an API key');
    await writeFile(path.join(dir, '.credentials.json'), '{ nope');
    assert.equal(await readClaudeOAuthToken(dir), null, 'unreadable');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

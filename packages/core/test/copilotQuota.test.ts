import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPILOT_USER_URL, fetchCopilotQuota, parseCopilotQuota } from '../src/copilotQuota.ts';

const user = (premium: unknown, extra: Record<string, unknown> = {}) => ({
  login: 'someone',
  copilot_plan: 'individual',
  quota_reset_date: '2026-11-01',
  quota_reset_date_utc: '2026-11-01T00:00:00.000Z',
  quota_snapshots: { chat: { unlimited: true }, completions: { unlimited: true }, premium_interactions: premium },
  ...extra,
});

test('premium requests used, from the entitlement and what remains', () => {
  assert.deepEqual(parseCopilotQuota(user({ entitlement: 300, remaining: 246, percent_remaining: 82, unlimited: false }), 5), {
    premium: { usedPercent: 18, resetsAt: Date.parse('2026-11-01T00:00:00.000Z'), used: 54, entitlement: 300 },
    observedAt: 5,
  });
});

test('over the allowance is 100%; only a percentage still gives one', () => {
  assert.equal(parseCopilotQuota(user({ entitlement: 300, remaining: -20, unlimited: false }), 1)?.premium?.usedPercent, 100);
  const q = parseCopilotQuota(user({ percent_remaining: 75 }, { quota_reset_date_utc: undefined }), 1);
  assert.deepEqual(q?.premium, { usedPercent: 25, resetsAt: Date.parse('2026-11-01'), used: null, entitlement: null });
});

test('unlimited plans have no premium limit; no snapshot is no report', () => {
  assert.deepEqual(parseCopilotQuota(user({ unlimited: true }), 1), { premium: null, observedAt: 1 });
  assert.equal(parseCopilotQuota({ login: 'x' }, 1), null);
  assert.equal(parseCopilotQuota(user({ entitlement: 'x' }), 1), null);
  assert.equal(parseCopilotQuota(null, 1), null);
});

test('the request carries the token; refusals say why', async () => {
  let seen: { url: string; auth: string | null } | null = null;
  const reply = (status: number, body: unknown = {}): typeof fetch =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen = { url: String(url), auth: new Headers(init?.headers).get('authorization') };
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  const ok = await fetchCopilotQuota('tok', () => 9, reply(200, user({ entitlement: 50, remaining: 50 })));
  assert.deepEqual(seen, { url: COPILOT_USER_URL, auth: 'token tok' });
  assert.deepEqual(ok, { ok: true, quota: { premium: { usedPercent: 0, resetsAt: Date.parse('2026-11-01T00:00:00.000Z'), used: 0, entitlement: 50 }, observedAt: 9 } });
  assert.deepEqual(await fetchCopilotQuota('tok', Date.now, reply(401)), { ok: false, reason: 'auth' });
  assert.deepEqual(await fetchCopilotQuota('tok', Date.now, reply(404)), { ok: false, reason: 'none' });
  assert.deepEqual(await fetchCopilotQuota('tok', Date.now, reply(500)), { ok: false, reason: 'failed' });
  const offline = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  assert.deepEqual(await fetchCopilotQuota('tok', Date.now, offline), { ok: false, reason: 'failed' });
});

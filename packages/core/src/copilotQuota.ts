// GitHub Copilot's monthly premium request allowance.
//
// Copilot CLI keeps no usage on disk; its logs say what each call cost, not what
// is left. GitHub reports the allowance at /copilot_internal/user, the endpoint
// the Copilot editor extensions read it from: `quota_snapshots.premium_interactions`
// with `entitlement`, `remaining`, `percent_remaining` and `unlimited`, and the
// month's reset in `quota_reset_date_utc` (or the date alone, `quota_reset_date`).
// The endpoint is not documented, so every field is optional here.

import type { LimitWindow } from './usageLimits.ts';

export const COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user';

export interface CopilotQuota {
  /** Null when the plan has no premium request limit. */
  premium: (LimitWindow & { used: number | null; entitlement: number | null }) | null;
  /** When it was fetched (ms). */
  observedAt: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function resetDate(o: Record<string, unknown>): number | null {
  for (const key of ['quota_reset_date_utc', 'quota_reset_date', 'limited_user_reset_date']) {
    const v = o[key];
    const at = typeof v === 'string' ? Date.parse(v) : NaN;
    if (Number.isFinite(at)) return at;
  }
  return null;
}

/** The allowance in a /copilot_internal/user response, or null when it carries none. */
export function parseCopilotQuota(body: unknown, now: number): CopilotQuota | null {
  if (!body || typeof body !== 'object') return null;
  const o = body as Record<string, unknown>;
  const snapshots = o.quota_snapshots;
  const p = snapshots && typeof snapshots === 'object' ? (snapshots as Record<string, unknown>).premium_interactions : undefined;
  if (!p || typeof p !== 'object') return null;
  const s = p as Record<string, unknown>;
  if (s.unlimited === true) return { premium: null, observedAt: now };
  const entitlement = num(s.entitlement);
  const remaining = num(s.remaining) ?? num(s.quota_remaining);
  const percentRemaining = num(s.percent_remaining);
  let used: number | null = null;
  let usedPercent: number;
  if (entitlement !== null && entitlement > 0 && remaining !== null) {
    used = Math.max(0, entitlement - remaining);
    usedPercent = (used / entitlement) * 100;
  } else if (percentRemaining !== null) usedPercent = 100 - percentRemaining;
  else return null;
  return {
    premium: { usedPercent: Math.min(100, Math.max(0, usedPercent)), resetsAt: resetDate(o), used, entitlement },
    observedAt: now,
  };
}

export type CopilotQuotaResult =
  | { ok: true; quota: CopilotQuota | null }
  /** `auth`: the token was refused; `none`: the account has no Copilot; `failed`: anything else. */
  | { ok: false; reason: 'auth' | 'none' | 'failed' };

/** Ask GitHub for the account's allowance with a GitHub OAuth token. */
export async function fetchCopilotQuota(token: string, now: () => number = Date.now, fetchImpl: typeof fetch = fetch): Promise<CopilotQuotaResult> {
  let res: Response;
  try {
    res = await fetchImpl(COPILOT_USER_URL, {
      headers: { Authorization: `token ${token}`, Accept: 'application/json', 'User-Agent': 'Paneherd' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, reason: 'failed' };
  }
  if (res.status === 401) return { ok: false, reason: 'auth' };
  if (res.status === 403 || res.status === 404) return { ok: false, reason: 'none' };
  if (!res.ok) return { ok: false, reason: 'failed' };
  try {
    return { ok: true, quota: parseCopilotQuota(await res.json(), now()) };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}

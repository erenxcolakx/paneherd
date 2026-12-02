// Claude.ai plan usage limits, asked of Anthropic instead of waited for.
//
// The status line only reports `rate_limits` after a reply (see usageLimits.ts), so between replies
// the figures age. Claude Code's own /usage reads them from /api/oauth/usage with the OAuth token
// it keeps in `<claude config dir>/.credentials.json`. The endpoint is not documented, so every
// field is optional here, and it is only asked when the user turns `paneherd.liveClaudeUsage` on.
// The token is read, sent to api.anthropic.com and forgotten; Claude Code refreshes it, we never do.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseUsageLimits, type UsageLimits } from './usageLimits.ts';

export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

/** The token as it is: Claude Code writes `expiresAt` in ms. */
export interface ClaudeOAuthToken {
  accessToken: string;
  expiresAt: number | null;
}

/** The OAuth token Claude Code keeps, or null when it is signed out or uses an API key. */
export async function readClaudeOAuthToken(configDir: string): Promise<ClaudeOAuthToken | null> {
  try {
    const body: unknown = JSON.parse((await readFile(path.join(configDir, '.credentials.json'), 'utf8')).replace(/^﻿/, ''));
    const o = body && typeof body === 'object' ? (body as Record<string, unknown>).claudeAiOauth : undefined;
    if (!o || typeof o !== 'object') return null;
    const { accessToken, expiresAt } = o as Record<string, unknown>;
    if (typeof accessToken !== 'string' || !accessToken) return null;
    return { accessToken, expiresAt: typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : null };
  } catch {
    return null;
  }
}

/** A window in the endpoint's shape (`utilization`, ISO `resets_at`) as the status line's (`used_percentage`, Unix seconds). */
function statusLineWindow(v: unknown): { used_percentage: number; resets_at?: number } | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.utilization !== 'number' || !Number.isFinite(o.utilization)) return null;
  const at = typeof o.resets_at === 'string' ? Date.parse(o.resets_at) : NaN;
  return Number.isFinite(at) ? { used_percentage: o.utilization, resets_at: Math.floor(at / 1000) } : { used_percentage: o.utilization };
}

/**
 * The limits in a /api/oauth/usage response, or null when it carries none. `rateLimits` is the
 * same object the status line would have reported, so it can be stored and shared like one.
 */
export function parseClaudeLiveUsage(body: unknown, now: number): { limits: UsageLimits; rateLimits: unknown } | null {
  if (!body || typeof body !== 'object') return null;
  const o = body as Record<string, unknown>;
  const five = statusLineWindow(o.five_hour);
  const seven = statusLineWindow(o.seven_day);
  const rateLimits = { ...(five && { five_hour: five }), ...(seven && { seven_day: seven }) };
  const limits = parseUsageLimits({ rate_limits: rateLimits }, now);
  return limits ? { limits, rateLimits } : null;
}

export type ClaudeUsageResult =
  | { ok: true; usage: { limits: UsageLimits; rateLimits: unknown } | null }
  /** `auth`: the token was refused (Claude Code renews it on its next run); `failed`: anything else. */
  | { ok: false; reason: 'auth' | 'failed' };

/** Ask Anthropic for the account's usage with Claude Code's OAuth token. */
export async function fetchClaudeUsage(token: string, now: () => number = Date.now, fetchImpl: typeof fetch = fetch): Promise<ClaudeUsageResult> {
  let res: Response;
  try {
    res = await fetchImpl(CLAUDE_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json', 'User-Agent': 'Paneherd' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, reason: 'failed' };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: 'auth' };
  if (!res.ok) return { ok: false, reason: 'failed' };
  try {
    return { ok: true, usage: parseClaudeLiveUsage(await res.json(), now()) };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}

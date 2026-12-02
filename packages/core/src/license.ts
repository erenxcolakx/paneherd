// Offline license keys: "PH1.<base64url payload>.<base64url Ed25519 signature>".
//
// The vendor signs the payload with a private key that never ships; the product
// embeds only the public key. Verification needs no network.

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

export interface License {
  v: 1;
  plan: 'pro';
  /** Licensee (email or name) shown in the UI. */
  sub: string;
  /** Vendor-side license id, for support and revocation lists. */
  lid: string;
  /** Issued at (ms since epoch). */
  iat: number;
  /** Expiry (ms since epoch), or null for perpetual. */
  exp: number | null;
  /** Set on keys bound to one machine (CLI trials): the hash the CLI's machineId() gives. */
  mid?: string;
}

export type LicenseError = 'malformed' | 'signature' | 'expired' | 'unsupported';

export type LicenseResult = { ok: true; license: License } | { ok: false; error: LicenseError };

const PREFIX = 'PH1';

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function isLicense(v: unknown): v is License {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    o.plan === 'pro' &&
    typeof o.sub === 'string' &&
    typeof o.lid === 'string' &&
    typeof o.iat === 'number' &&
    (o.exp === null || typeof o.exp === 'number') &&
    (o.mid === undefined || typeof o.mid === 'string')
  );
}

export function signLicense(license: License, privateKeyPem: string): string {
  const payload = Buffer.from(JSON.stringify(license), 'utf8');
  const sig = sign(null, payload, createPrivateKey(privateKeyPem));
  return `${PREFIX}.${b64url(payload)}.${b64url(sig)}`;
}

export function verifyLicenseKey(key: string, publicKeyPem: string, now = Date.now()): LicenseResult {
  // Keys are often pasted from email with wrapping or surrounding spaces.
  const compact = key.replace(/\s+/g, '');
  const parts = compact.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, error: 'malformed' };
  const payload = Buffer.from(parts[1]!, 'base64url');
  const sig = Buffer.from(parts[2]!, 'base64url');
  if (!payload.length || sig.length !== 64) return { ok: false, error: 'malformed' };

  let valid = false;
  try {
    valid = verify(null, payload, createPublicKey(publicKeyPem), sig);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, error: 'signature' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    return { ok: false, error: 'malformed' };
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { v?: unknown }).v !== 1) return { ok: false, error: 'unsupported' };
  if (!isLicense(parsed)) return { ok: false, error: 'malformed' };
  if (parsed.exp !== null && parsed.exp <= now) return { ok: false, error: 'expired' };
  return { ok: true, license: parsed };
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/** Length of the one-time Pro trial a user can start from the editor. */
export const TRIAL_DAYS = 7;
export const TRIAL_MS = TRIAL_DAYS * 24 * 60 * 60 * 1000;

/** The editor URI path that activates a key, <scheme>://paneherd.paneherd/activate?key=…, linked from the site's key page. */
export const ACTIVATE_URI_PATH = '/activate';

export interface Entitlements {
  plan: 'free' | 'pro';
  /** Answer every pane's permission prompts from the sidebar. */
  permissionInbox: boolean;
  /** Ask before a pane writes a file another pane just changed. */
  conflictGuard: boolean;
  /** Ask before a pane goes past its share of the 5-hour limit. */
  paneBudget: boolean;
  /** Queue prompts that busy panes take when their turn ends. */
  taskQueue: boolean;
  /** Lead sessions that hand parts of a goal to worker panes. */
  orchestration: boolean;
  /** When the 5-hour session limit runs out at the recent pace. Per-pane usage is free. */
  usageForecast: boolean;
  licensee: string | null;
  /** When the running Pro trial ends (epoch ms); null without a running trial or with a key. */
  trialEndsAt: number | null;
}

/**
 * Every feature is on for everyone since 0.19.0: Paneherd is free. Keys and
 * trials from before still verify, and `plan` / `licensee` / `trialEndsAt`
 * keep their meaning, but nothing is gated on them any more.
 */
export function entitlementsFor(result: LicenseResult | null, trialEndsAt: number | null = null, now = Date.now()): Entitlements {
  const trial = !result?.ok && trialEndsAt !== null && trialEndsAt > now;
  return {
    plan: 'pro',
    permissionInbox: true,
    conflictGuard: true,
    paneBudget: true,
    taskQueue: true,
    orchestration: true,
    usageForecast: true,
    licensee: result?.ok ? result.license.sub : null,
    trialEndsAt: trial ? trialEndsAt : null,
  };
}

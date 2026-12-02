// The Pro key in the terminal. The same offline key the extension takes ("PH1.…"), kept in
// ~/.paneherd/cli/license.json. A key bound to a machine (a trial's `mid`) works only there.

import { unlink } from 'node:fs/promises';
import { entitlementsFor, LICENSE_PUBLIC_KEY_PEM, verifyLicenseKey, type Entitlements, type LicenseError, type LicenseResult } from '@paneherd/core';
import { machineId } from './machineId.ts';
import { readJson, writePrivate, type Paths } from './paths.ts';

export type CliLicenseError = LicenseError | 'machine';

export type CliLicenseResult = LicenseResult | { ok: false; error: 'machine' };

/** A key's result on this machine: a machine-bound key elsewhere is refused. */
export async function checkKey(key: string, now = Date.now(), mid: () => Promise<string | null> = machineId, publicKeyPem = LICENSE_PUBLIC_KEY_PEM): Promise<CliLicenseResult> {
  const r = verifyLicenseKey(key, publicKeyPem, now);
  if (r.ok && r.license.mid !== undefined && r.license.mid !== (await mid())) return { ok: false, error: 'machine' };
  return r;
}

export async function storedKey(p: Paths): Promise<string | null> {
  const o = await readJson<{ key?: unknown }>(p.license);
  return typeof o?.key === 'string' && o.key ? o.key : null;
}

export interface LicenseState {
  entitlements: Entitlements;
  /** The stored key's result, or null when none is stored. */
  result: CliLicenseResult | null;
}

/** `publicKeyPem` is for tests only; the CLI always verifies against the key it ships with. */
export async function loadLicense(p: Paths, now = Date.now(), publicKeyPem = LICENSE_PUBLIC_KEY_PEM): Promise<LicenseState> {
  const key = await storedKey(p);
  const result = key ? await checkKey(key, now, machineId, publicKeyPem) : null;
  return { entitlements: entitlementsFor(result?.ok ? result : null, null, now), result };
}

/** Verifies first; a key that does not work here is never stored. */
export async function storeKey(p: Paths, key: string): Promise<CliLicenseResult> {
  const result = await checkKey(key);
  if (result.ok) await writePrivate(p.license, `${JSON.stringify({ key: key.replace(/\s+/g, '') })}\n`);
  return result;
}

export async function clearKey(p: Paths): Promise<void> {
  await unlink(p.license).catch(() => undefined);
}

export function licenseErrorText(e: CliLicenseError): string {
  switch (e) {
    case 'malformed':
      return 'That is not a Paneherd key. Keys start with "PH1." and come from https://paneherd.com/key.';
    case 'signature':
      return 'That key did not verify. Copy it again from https://paneherd.com/key.';
    case 'expired':
      return 'That key has expired.';
    case 'unsupported':
      return 'That key is from a newer Paneherd. Update with: npm i -g paneherd';
    case 'machine':
      return 'That key belongs to another machine.';
  }
}

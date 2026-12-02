import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { entitlementsFor, signLicense, TRIAL_MS, verifyLicenseKey, type License } from '../src/license.ts';
import { LICENSE_PUBLIC_KEY_PEM } from '../src/licensePublicKey.ts';

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const base: License = { v: 1, plan: 'pro', sub: 'buyer@example.com', lid: 'L-1', iat: 1000, exp: null };

test('a signed key verifies, including when pasted with whitespace and line breaks', () => {
  const k = keys();
  const key = signLicense(base, k.priv);
  assert.deepEqual(verifyLicenseKey(key, k.pub, 2000), { ok: true, license: base });
  const wrapped = `  ${key.slice(0, 40)}\n${key.slice(40, 90)}\r\n ${key.slice(90)}  `;
  assert.equal(verifyLicenseKey(wrapped, k.pub, 2000).ok, true);
});

test('keys from another signer, tampered payloads and garbage are rejected', () => {
  const a = keys();
  const b = keys();
  const key = signLicense(base, a.priv);
  assert.deepEqual(verifyLicenseKey(key, b.pub), { ok: false, error: 'signature' });

  const [prefix, , sig] = key.split('.');
  const forged = Buffer.from(JSON.stringify({ ...base, sub: 'thief' })).toString('base64url');
  assert.deepEqual(verifyLicenseKey(`${prefix}.${forged}.${sig}`, a.pub), { ok: false, error: 'signature' });

  for (const junk of ['', 'PH1', 'PH1..', 'XX1.a.b', 'PH1.e30.c2ln', 'not a key at all']) {
    assert.deepEqual(verifyLicenseKey(junk, a.pub), { ok: false, error: 'malformed' }, junk);
  }
});

test('expiry is enforced and perpetual keys never expire', () => {
  const k = keys();
  const key = signLicense({ ...base, exp: 5000 }, k.priv);
  assert.equal(verifyLicenseKey(key, k.pub, 4999).ok, true);
  assert.deepEqual(verifyLicenseKey(key, k.pub, 5000), { ok: false, error: 'expired' });
  assert.equal(verifyLicenseKey(signLicense(base, k.priv), k.pub, Number.MAX_SAFE_INTEGER).ok, true);
});

test('an unknown payload version is reported as unsupported, not malformed', () => {
  const k = keys();
  const key = signLicense({ ...base, v: 2 } as unknown as License, k.priv);
  assert.deepEqual(verifyLicenseKey(key, k.pub), { ok: false, error: 'unsupported' });
});

test('entitlements: every feature is on with or without a key (free since 0.19.0)', () => {
  for (const e of [entitlementsFor(null), entitlementsFor({ ok: false, error: 'expired' }), entitlementsFor({ ok: true, license: base })]) {
    assert.equal(e.permissionInbox, true);
    assert.equal(e.conflictGuard, true);
    assert.equal(e.paneBudget, true);
    assert.equal(e.taskQueue, true);
    assert.equal(e.orchestration, true);
    assert.equal(e.usageForecast, true);
  }
  assert.equal(entitlementsFor(null).licensee, null);
  assert.equal(entitlementsFor({ ok: true, license: base }).licensee, 'buyer@example.com');
});

test('entitlements: an old trial and an old key still report what they were', () => {
  const now = 1_800_000_000_000;
  const ends = now + TRIAL_MS;
  assert.equal(entitlementsFor(null, ends, now).trialEndsAt, ends);
  assert.equal(entitlementsFor(null, ends, ends).trialEndsAt, null);
  const keyed = entitlementsFor({ ok: true, license: base }, ends, now);
  assert.equal(keyed.licensee, 'buyer@example.com');
  assert.equal(keyed.trialEndsAt, null);
});

test('the shipped public key is a valid Ed25519 key', () => {
  const k = keys();
  // A key signed by someone else must not verify against the shipped key.
  assert.deepEqual(verifyLicenseKey(signLicense(base, k.priv), LICENSE_PUBLIC_KEY_PEM), { ok: false, error: 'signature' });
});

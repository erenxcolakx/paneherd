import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { signLicense, type License } from '@paneherd/core';
import { checkKey } from '../src/license.ts';
import { machineHash } from '../src/machineId.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const base: License = { v: 1, plan: 'pro', sub: 'gh:12345', lid: 'trial_gh12345', iat: 1000, exp: 10_000 };
const here = machineHash('0f1e2d3c4b5a69788796a5b4c3d2e1f0');

test('a machine-bound key works on its machine only', async () => {
  const key = signLicense({ ...base, mid: here }, priv);
  assert.equal((await checkKey(key, 2000, async () => here, pub)).ok, true);
  assert.deepEqual(await checkKey(key, 2000, async () => machineHash('another'), pub), { ok: false, error: 'machine' });
  assert.deepEqual(await checkKey(key, 2000, async () => null, pub), { ok: false, error: 'machine' });
});

test('a trial key expires; a key with no machine works anywhere', async () => {
  assert.deepEqual(await checkKey(signLicense({ ...base, mid: here }, priv), 20_000, async () => here, pub), { ok: false, error: 'expired' });
  assert.equal((await checkKey(signLicense({ ...base, exp: null }, priv), 20_000, async () => null, pub)).ok, true);
});

test('the machine hash is stable and does not reveal the id', () => {
  assert.equal(machineHash(' 0F1E2D3C4B5A69788796A5B4C3D2E1F0\n'), here);
  assert.match(here, /^[0-9a-f]{32}$/);
  assert.ok(!here.includes('0f1e2d3c'));
});

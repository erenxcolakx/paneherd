// Web Push encryption and VAPID against RFC 8291's worked example, and a phone's
// side of the decryption done by hand.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { fromB64url, newSecret, toB64url, type PushSubscriptionKeys } from '@paneherd/core';
import { encryptPush, sendPush, vapidAuthorization, vapidKeys } from '../../src/webPush.ts';

const b = (s: string) => fromB64url(s)!;

test('encryption matches RFC 8291 appendix A', () => {
  const sub: PushSubscriptionKeys = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  };
  const out = encryptPush(new TextEncoder().encode('When I grow up, I want to be a watermelon'), sub, b('DGv6ra1nlYgDCS1FRnbzlw'), b('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'));
  assert.equal(
    toB64url(out),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  );
});

/** What the phone's browser does with a push body. */
function decrypt(body: Buffer, uaPrivate: Buffer, auth: Uint8Array): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const uaPublic = ecdh.getPublicKey();
  const h = (k: Uint8Array, ...d: Uint8Array[]) => d.reduce((m, x) => m.update(x), createHmac('sha256', k)).digest();
  const ikm = h(h(auth, ecdh.computeSecret(asPublic)), Buffer.from('WebPush: info\0'), uaPublic, asPublic, Uint8Array.of(1));
  const prk = h(salt, ikm);
  const cek = h(prk, Buffer.from('Content-Encoding: aes128gcm\0'), Uint8Array.of(1)).subarray(0, 16);
  const nonce = h(prk, Buffer.from('Content-Encoding: nonce\0'), Uint8Array.of(1)).subarray(0, 12);
  const ct = body.subarray(21 + idlen);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2);
  return plain.subarray(0, -1).toString();
}

function phone(): { sub: PushSubscriptionKeys; priv: Buffer; auth: Buffer } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
  return { sub: { endpoint: 'https://web.push.apple.com/abc', p256dh: toB64url(ecdh.getPublicKey()), auth: toB64url(auth) }, priv: ecdh.getPrivateKey(), auth };
}

test('a phone decrypts what it was sent', () => {
  const p = phone();
  const body = encryptPush(new TextEncoder().encode('{"title":"api needs you"}'), p.sub);
  assert.equal(decrypt(body, p.priv, p.auth), '{"title":"api needs you"}');
});

test('VAPID keys come from the device secret, the same in every window', () => {
  const secret = newSecret();
  const k = vapidKeys(secret);
  assert.deepEqual(vapidKeys(secret), k);
  assert.notDeepEqual(vapidKeys(newSecret()), k);
  assert.equal(b(k.publicKey).length, 65);
  assert.equal(b(k.privateKey).length, 32);
});

test('the VAPID header is a valid ES256 JWT for the push service origin', () => {
  const k = vapidKeys(newSecret());
  const now = Date.UTC(2026, 9, 20);
  const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', k, now);
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
  assert.ok(m);
  assert.equal(m[4], k.publicKey);
  const claims = JSON.parse(Buffer.from(b(m[2]!)).toString());
  assert.deepEqual(claims, { aud: 'https://fcm.googleapis.com', exp: now / 1000 + 12 * 3600, sub: 'https://paneherd.com' });
  const pub = b(k.publicKey);
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: toB64url(pub.subarray(1, 33)), y: toB64url(pub.subarray(33)) } });
  assert.ok(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, b(m[3]!)));
});

test('sendPush posts an encrypted body and reads the answer', async () => {
  const p = phone();
  const keys = vapidKeys(newSecret());
  const seen: { url: string; init: RequestInit }[] = [];
  const post = (status: number) => (async (url: string, init: RequestInit) => (seen.push({ url, init }), new Response(null, { status }))) as unknown as typeof fetch;
  assert.equal(await sendPush(p.sub, { title: 'hi' }, keys, { topic: 'pane1' }, post(201)), 'sent');
  const { url, init } = seen[0]!;
  assert.equal(url, p.sub.endpoint);
  const h = init.headers as Record<string, string>;
  assert.equal(h['Content-Encoding'], 'aes128gcm');
  assert.equal(h.Topic, 'pane1');
  assert.equal(decrypt(init.body as Buffer, p.priv, p.auth), '{"title":"hi"}');
  assert.equal(await sendPush(p.sub, {}, keys, {}, post(410)), 'gone');
  assert.equal(await sendPush(p.sub, {}, keys, {}, post(404)), 'gone');
  assert.equal(await sendPush(p.sub, {}, keys, {}, post(500)), 'failed');
  assert.equal(await sendPush(p.sub, {}, keys, {}, (async () => { throw new Error('offline'); }) as unknown as typeof fetch), 'failed');
  assert.equal(await sendPush({ ...p.sub, endpoint: 'https://example.com/x' }, {}, keys, {}, post(201)), 'gone');
});

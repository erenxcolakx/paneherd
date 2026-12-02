// Web Push from the editor straight to a paired phone's browser: no Paneherd
// server in between. The phone subscribes with its push service (Google's, Apple's,
// Mozilla's, Microsoft's) under this device's VAPID key and sends the subscription
// over the sealed remote channel; the editor encrypts each notification for that
// subscription (RFC 8291, aes128gcm) and posts it to the push service, which can
// read neither the text nor who it is about.
//
// The VAPID key comes from the device secret, so every window of the editor signs
// with the same key without sharing anything, and a disconnected phone's key is
// gone with its secret. Node only: WebCrypto cannot derive an EC public key from a
// private one.

import { createECDH, createHmac, createPrivateKey, createCipheriv, randomBytes, sign } from 'node:crypto';
import { fromB64url, isPushEndpoint, toB64url, type PushSubscriptionKeys } from '@paneherd/core';

export interface VapidKeys {
  /** base64url, 65 bytes uncompressed: what the phone subscribes with. */
  publicKey: string;
  /** base64url, 32 bytes. */
  privateKey: string;
}

/** The largest payload every push service takes, before encryption overhead. */
export const PUSH_PAYLOAD_MAX = 3000;
const RECORD_SIZE = 4096;
const VAPID_SUBJECT = 'https://paneherd.com';
const VAPID_TTL_S = 12 * 60 * 60;

const hmac = (key: Uint8Array, ...data: Uint8Array[]): Buffer => {
  const h = createHmac('sha256', key);
  for (const d of data) h.update(d);
  return h.digest();
};
const label = (s: string): Buffer => Buffer.from(s, 'latin1');

/** This device's VAPID key pair, derived from its secret (HKDF-SHA256). */
export function vapidKeys(secret: string): VapidKeys {
  const ikm = fromB64url(secret);
  if (!ikm || ikm.length !== 32) throw new Error('not a remote secret');
  const prk = hmac(new Uint8Array(32), ikm);
  // A scalar outside the curve's range is a 2^-32 chance; the next counter fixes it.
  for (let i = 1; i < 256; i++) {
    const d = hmac(prk, label('paneherd-remote/1/vapid'), Uint8Array.of(i));
    const ecdh = createECDH('prime256v1');
    try {
      ecdh.setPrivateKey(d);
    } catch {
      continue;
    }
    return { publicKey: toB64url(ecdh.getPublicKey()), privateKey: toB64url(d) };
  }
  throw new Error('no VAPID key');
}

/**
 * `payload` encrypted for one subscription (RFC 8291, a single aes128gcm record).
 * `salt` and `senderPrivate` are for tests; every real message makes fresh ones.
 */
export function encryptPush(payload: Uint8Array, sub: PushSubscriptionKeys, salt: Uint8Array = randomBytes(16), senderPrivate?: Uint8Array): Buffer {
  const uaPublic = fromB64url(sub.p256dh);
  const authSecret = fromB64url(sub.auth);
  if (!uaPublic || !authSecret) throw new Error('bad subscription');
  const ecdh = createECDH('prime256v1');
  if (senderPrivate) ecdh.setPrivateKey(senderPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, label('WebPush: info\0'), uaPublic, asPublic, Uint8Array.of(1));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, label('Content-Encoding: aes128gcm\0'), Uint8Array.of(1)).subarray(0, 16);
  const nonce = hmac(prk, label('Content-Encoding: nonce\0'), Uint8Array.of(1)).subarray(0, 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02: the last (and only) record, no padding.
  const body = Buffer.concat([cipher.update(payload), cipher.update(Uint8Array.of(2)), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1);
  header.set(salt);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

/** The Authorization header for a push to `endpoint` (RFC 8292). */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, now = Date.now()): string {
  const pub = fromB64url(keys.publicKey)!;
  const key = createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: toB64url(pub.subarray(1, 33)), y: toB64url(pub.subarray(33, 65)) },
  });
  const part = (o: object) => toB64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + VAPID_TTL_S, sub: VAPID_SUBJECT })}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${toB64url(signature)}, k=${keys.publicKey}`;
}

/** What became of a push: sent, the subscription is gone for good, or it failed this time. */
export type PushResult = 'sent' | 'gone' | 'failed';

export interface PushOptions {
  /** Seconds the push service keeps it while the phone is off. */
  ttl?: number;
  /** A later push with the same topic replaces one not yet delivered (≤ 32 base64url characters). */
  topic?: string;
}

export async function sendPush(sub: PushSubscriptionKeys, message: unknown, keys: VapidKeys, options: PushOptions = {}, post: typeof fetch = fetch): Promise<PushResult> {
  if (!isPushEndpoint(sub.endpoint)) return 'gone';
  const payload = new TextEncoder().encode(JSON.stringify(message));
  if (payload.length > PUSH_PAYLOAD_MAX) throw new Error('push payload too large');
  const headers: Record<string, string> = {
    Authorization: vapidAuthorization(sub.endpoint, keys),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(options.ttl ?? 15 * 60),
    Urgency: 'high',
  };
  if (options.topic) headers.Topic = options.topic;
  try {
    const res = await post(sub.endpoint, { method: 'POST', headers, body: encryptPush(payload, sub), signal: AbortSignal.timeout(15_000) });
    // 404 and 410: unsubscribed or expired, and it never comes back.
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}

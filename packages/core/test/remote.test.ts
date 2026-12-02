import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_ITEMS_MAX,
  IMAGE_CHUNK,
  IMAGE_CHUNKS_MAX,
  IMAGE_MAX,
  IMAGES_PER_PROMPT,
  REMOTE_FRAME_MAX,
  HISTORY_TEXT_MAX,
  REMOTE_PAGE_URL,
  REMOTE_PROMPT_MAX,
  RemoteChannel,
  cleanName,
  fromB64url,
  imageChunks,
  isPushEndpoint,
  isSecret,
  newSecret,
  pairingUrl,
  parseHostMessage,
  parsePhoneMessage,
  parseRelayNotice,
  parseSubscription,
  relaySocketUrl,
  roomFor,
  toB64url,
} from '../src/remote.ts';
import type { CompanionWindow } from '../src/companion.ts';

const win: CompanionWindow = { id: 'w1', name: 'api', app: 'Visual Studio Code', scheme: 'vscode', focused: false, plan: 'pro', notifications: true, inbox: true, panes: [], permissions: [] };

test('base64url round trip', () => {
  const bytes = Uint8Array.from({ length: 40 }, (_, i) => i * 7);
  assert.deepEqual(fromB64url(toB64url(bytes)), bytes);
  assert.equal(fromB64url('not base64!'), null);
});

test('secrets are 32 random bytes', () => {
  const a = newSecret();
  assert.ok(isSecret(a));
  assert.equal(fromB64url(a)!.length, 32);
  assert.notEqual(a, newSecret());
});

test('a room is a hash of the secret, and differs by purpose', async () => {
  const s = newSecret();
  const pair = await roomFor(s, 'pair');
  assert.ok(isSecret(pair));
  assert.notEqual(pair, s);
  assert.notEqual(pair, await roomFor(s, 'device'));
  assert.equal(pair, await roomFor(s, 'pair'));
});

test('a sealed message opens for the other side', async () => {
  const s = newSecret();
  const editor = await RemoteChannel.create(s, 'device');
  const phone = await RemoteChannel.create(s, 'device');
  const frame = await editor.seal('host', { t: 'state', window: win });
  assert.ok(!frame.includes('Visual Studio Code'), 'the relay sees no plaintext');
  assert.deepEqual(parseHostMessage(await phone.open('host', frame)), { t: 'state', window: win });
});

test('a message is bound to the side that sent it', async () => {
  const s = newSecret();
  const a = await RemoteChannel.create(s, 'device');
  const b = await RemoteChannel.create(s, 'device');
  // A relay that reflects a phone's frame back to the phones cannot pass it off as the editor's.
  const frame = await a.seal('phone', { t: 'hello' });
  assert.equal(await b.open('host', frame), null);
  assert.deepEqual(await b.open('phone', frame), { t: 'hello' });
});

test('a replayed message is dropped', async () => {
  const s = newSecret();
  const phone = await RemoteChannel.create(s, 'device');
  const editor = await RemoteChannel.create(s, 'device');
  const frame = await phone.seal('phone', { t: 'send', ref: 'r1', windowId: 'w1', keys: ['k'], text: 'rm -rf build' });
  assert.ok(await editor.open('phone', frame));
  assert.equal(await editor.open('phone', frame), null);
});

test('a stale message is dropped', async () => {
  const s = newSecret();
  let now = 1_000_000;
  const phone = await RemoteChannel.create(s, 'device', () => now);
  const editor = await RemoteChannel.create(s, 'device', () => now + 6 * 60_000);
  assert.equal(await editor.open('phone', await phone.seal('phone', { t: 'hello' })), null);
  now += 0;
});

test('another key, another room, or a tampered frame opens to nothing', async () => {
  const s = newSecret();
  const phone = await RemoteChannel.create(s, 'device');
  const frame = await phone.seal('phone', { t: 'hello' });
  assert.equal(await (await RemoteChannel.create(newSecret(), 'device')).open('phone', frame), null);
  assert.equal(await (await RemoteChannel.create(s, 'pair')).open('phone', frame), null);
  const { c } = JSON.parse(frame) as { c: string };
  const bytes = fromB64url(c)!;
  bytes[bytes.length - 1]! ^= 1;
  assert.equal(await (await RemoteChannel.create(s, 'device')).open('phone', JSON.stringify({ c: toB64url(bytes) })), null);
  assert.equal(await phone.open('phone', 'pong'), null);
});

test('phone messages are checked and cut to their limits', () => {
  assert.deepEqual(parsePhoneMessage({ t: 'hello' }), { t: 'hello' });
  assert.equal(parsePhoneMessage({ t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'maybe' }), null);
  assert.deepEqual(parsePhoneMessage({ t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'always' }), { t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'always' });
  assert.deepEqual(parsePhoneMessage({ t: 'answer', ref: 'r', windowId: 'w', pane: 'p1', choice: 'accept' }), { t: 'answer', ref: 'r', windowId: 'w', pane: 'p1', choice: 'accept' });
  // Only Enter and Esc: no other key, and no pane that is not a pane key.
  assert.equal(parsePhoneMessage({ t: 'answer', ref: 'r', windowId: 'w', pane: 'p1', choice: 'decline' }), null);
  assert.equal(parsePhoneMessage({ t: 'answer', ref: 'r', windowId: 'w', pane: '../x', choice: 'cancel' }), null);
  const long = parsePhoneMessage({ t: 'send', ref: 'r', windowId: 'w', keys: ['a', 7, 'b'], text: 'x'.repeat(REMOTE_PROMPT_MAX + 50) });
  assert.ok(long && long.t === 'send');
  assert.deepEqual(long.keys, ['a', 'b']);
  assert.equal(long.text.length, REMOTE_PROMPT_MAX);
  assert.equal(parsePhoneMessage({ t: 'send', ref: 'r', windowId: 'w', keys: [], text: 'hi' }), null);
  assert.equal(parsePhoneMessage({ t: 'send', ref: 'r', windowId: 'w', keys: ['a'], text: '   ' }), null);
  assert.equal(parsePhoneMessage({ t: 'pair', name: 'x', secret: 'short' }), null);
  const s = newSecret();
  assert.deepEqual(parsePhoneMessage({ t: 'pair', name: ' iPhone\n\u0007Safari ', secret: s }), { t: 'pair', name: 'iPhone Safari', secret: s });
  assert.equal(parsePhoneMessage({ t: 'nope' }), null);
});

test('editor messages are checked', () => {
  assert.deepEqual(parseHostMessage({ t: 'paired' }), { t: 'paired' });
  assert.deepEqual(parseHostMessage({ t: 'ack', ref: 'r', ok: true, count: 2 }), { t: 'ack', ref: 'r', ok: true, count: 2 });
  assert.equal(parseHostMessage({ t: 'state', window: { ...win, plan: 'gold' } }), null);
  assert.deepEqual(parseHostMessage({ t: 'gone', windowId: 'w1' }), { t: 'gone', windowId: 'w1' });
});

test('history requests name a pane of a window, and at most a cursor', () => {
  assert.deepEqual(parsePhoneMessage({ t: 'history', ref: 'r', windowId: 'w', pane: 'p-1' }), { t: 'history', ref: 'r', windowId: 'w', pane: 'p-1' });
  assert.deepEqual(parsePhoneMessage({ t: 'history', ref: 'r', windowId: 'w', pane: 'p-1', before: 1234 }), { t: 'history', ref: 'r', windowId: 'w', pane: 'p-1', before: 1234 });
  assert.deepEqual(parsePhoneMessage({ t: 'history', ref: 'r', windowId: 'w', pane: 'p-1', before: null }), { t: 'history', ref: 'r', windowId: 'w', pane: 'p-1' });
  for (const before of [-1, 1.5, '12', Number.MAX_SAFE_INTEGER + 2, NaN]) assert.equal(parsePhoneMessage({ t: 'history', ref: 'r', windowId: 'w', pane: 'p', before }), null, String(before));
  for (const pane of ['', '../../.claude/x.jsonl', 'C:\\x', 'a b', 'x'.repeat(101), 7]) assert.equal(parsePhoneMessage({ t: 'history', ref: 'r', windowId: 'w', pane }), null, String(pane));
  // No paths or anything else the editor could be talked into reading.
  const extra = parsePhoneMessage({ t: 'history', ref: 'r', windowId: 'w', pane: 'p', file: '/etc/passwd' });
  assert.deepEqual(extra, { t: 'history', ref: 'r', windowId: 'w', pane: 'p' });
});

test('history replies are checked item by item', () => {
  const ok = { t: 'history', ref: 'r', windowId: 'w', pane: 'p', agent: 'Codex', items: [{ kind: 'user', text: 'hi', time: 5, at: 0 }, { kind: 'tool', text: 'Shell: ls', at: 10 }], cursor: 0, more: false, reason: null };
  assert.deepEqual(parseHostMessage(ok), ok);
  assert.deepEqual(parseHostMessage({ ...ok, items: [], agent: 'Gemini', reason: 'agent' }), { ...ok, items: [], agent: 'Gemini', reason: 'agent' });
  assert.deepEqual(parseHostMessage({ ...ok, items: [], agent: null, reason: 'gone' }), { ...ok, items: [], agent: null, reason: 'gone' });
  const bad = (over: Record<string, unknown>) => assert.equal(parseHostMessage({ ...ok, ...over }), null, JSON.stringify(over).slice(0, 80));
  bad({ reason: 'nope' });
  bad({ cursor: -1 });
  bad({ more: 'yes' });
  bad({ agent: 'x'.repeat(200) });
  bad({ items: [{ kind: 'system', text: 'x', at: 0 }] });
  bad({ items: [{ kind: 'user', text: 5, at: 0 }] });
  bad({ items: [{ kind: 'user', text: 'x', at: 0, time: 'now' }] });
  bad({ items: [{ kind: 'tool', text: 'x'.repeat(HISTORY_TEXT_MAX.tool + 1), at: 0 }] });
  bad({ items: Array.from({ length: HISTORY_ITEMS_MAX + 1 }, (_, i) => ({ kind: 'user', text: 'x', at: i })) });
  assert.ok(parseHostMessage({ ...ok, items: [{ kind: 'assistant', text: 'x'.repeat(HISTORY_TEXT_MAX.assistant), at: 3 }] }));
});

test('a page of one longest message still fits a frame', async () => {
  const ch = await RemoteChannel.create(newSecret(), 'device');
  // Three UTF-8 bytes a character, the most text that is not control characters takes.
  const items = [{ kind: 'assistant' as const, text: '€'.repeat(HISTORY_TEXT_MAX.assistant), at: 0 }];
  const frame = await ch.seal('host', { t: 'history', ref: 'r', windowId: 'w', pane: 'p', agent: 'Claude Code', items, cursor: 0, more: true, reason: null });
  assert.ok(frame.length < REMOTE_FRAME_MAX / 2, String(frame.length));
});

test('relay notices', () => {
  assert.deepEqual(parseRelayNotice('{"t":"peers","hosts":2,"phones":1}'), { t: 'peers', hosts: 2, phones: 1 });
  assert.equal(parseRelayNotice('{"c":"abc"}'), null);
  assert.equal(parseRelayNotice('pong'), null);
});

test('links', () => {
  const s = newSecret();
  assert.equal(pairingUrl(s), `${REMOTE_PAGE_URL}#p=${s}`);
  assert.equal(pairingUrl(s, REMOTE_PAGE_URL, 'ws://127.0.0.1:8787'), `${REMOTE_PAGE_URL}#p=${s}&relay=ws%3A%2F%2F127.0.0.1%3A8787`);
  assert.equal(relaySocketUrl('wss://relay.paneherd.com/', 'R', 'host'), 'wss://relay.paneherd.com/v1/R?role=host');
});

test('device names', () => {
  assert.equal(cleanName(''), 'Phone');
  assert.equal(cleanName('a'.repeat(100)).length, 60);
});

test('images go in pieces that seal to frames under the relay limit', async () => {
  const bytes = Uint8Array.from({ length: IMAGE_CHUNK * 2 + 10 }, (_, i) => i % 251);
  const chunks = imageChunks(bytes);
  assert.equal(chunks.length, 3);
  assert.deepEqual(
    chunks.flatMap((c) => [...fromB64url(c)!]),
    [...bytes],
  );
  // The largest piece, sealed, with every field at its longest.
  const ch = await RemoteChannel.create(newSecret(), 'device');
  const frame = await ch.seal('phone', { t: 'image', windowId: 'w'.repeat(200), id: 'i'.repeat(64), seq: IMAGE_CHUNKS_MAX - 1, total: IMAGE_CHUNKS_MAX, type: 'image/jpeg', data: chunks[0]! });
  assert.ok(frame.length < REMOTE_FRAME_MAX * 0.75, `${frame.length}`);
  assert.equal(IMAGE_CHUNKS_MAX, Math.ceil(IMAGE_MAX / IMAGE_CHUNK));
  const opened = parsePhoneMessage(await ch.open('phone', frame));
  assert.equal(opened?.t, 'image');
});

test('image pieces are checked', () => {
  const ok = { t: 'image', windowId: 'w1', id: 'img1', seq: 0, total: 2, type: 'image/png', data: 'AAEC' };
  assert.deepEqual(parsePhoneMessage(ok), ok);
  for (const bad of [
    { ...ok, type: 'image/svg+xml' },
    { ...ok, type: 'text/html' },
    { ...ok, seq: 2 },
    { ...ok, seq: -1 },
    { ...ok, seq: 0.5 },
    { ...ok, total: 0 },
    { ...ok, total: IMAGE_CHUNKS_MAX + 1 },
    { ...ok, id: 'a/b' },
    { ...ok, id: 'x'.repeat(65) },
    { ...ok, data: '' },
    { ...ok, data: 'AA==' },
    { ...ok, data: 'A'.repeat(Math.ceil((IMAGE_CHUNK * 4) / 3) + 1) },
    { ...ok, windowId: '' },
  ])
    assert.equal(parsePhoneMessage(bad), null, JSON.stringify(bad).slice(0, 80));
});

test('a send may carry images, and then needs no text', () => {
  const base = { t: 'send', ref: 'r', windowId: 'w1', keys: ['p1'] };
  assert.deepEqual(parsePhoneMessage({ ...base, text: '', images: ['a', 'b', 'a'] }), { ...base, text: '', images: ['a', 'b'] });
  assert.deepEqual(parsePhoneMessage({ ...base, text: 'look', images: ['a'] }), { ...base, text: 'look', images: ['a'] });
  assert.equal(parsePhoneMessage({ ...base, text: '  ', images: [] }), null);
  assert.equal(parsePhoneMessage({ ...base, text: 'hi', images: 'a' }), null);
  assert.equal(parsePhoneMessage({ ...base, text: 'hi', images: ['../x'] }), null);
  assert.equal(parsePhoneMessage({ ...base, text: 'hi', images: Array.from({ length: IMAGES_PER_PROMPT + 1 }, (_, i) => `i${i}`) }), null);
  // Without images, as before: text is needed and no images field appears.
  assert.deepEqual(parsePhoneMessage({ ...base, text: 'hi' }), { ...base, text: 'hi' });
  assert.equal(parsePhoneMessage({ ...base, text: '' }), null);
});

/** A real-looking subscription: a P-256 point and a 16-byte auth secret. */
const sub = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
};

test('a window gives a notification key only when it is one', () => {
  const state = (pushKey: unknown) => parseHostMessage({ t: 'state', window: { ...win, pushKey } });
  assert.deepEqual(state(sub.p256dh), { t: 'state', window: { ...win, pushKey: sub.p256dh } });
  assert.deepEqual(state('B'.repeat(10)), { t: 'state', window: win });
  assert.deepEqual(state(`A${sub.p256dh.slice(1)}`), { t: 'state', window: win });
  assert.deepEqual(state(42), { t: 'state', window: win });
});

test('a phone asks to be notified, or to stop', () => {
  assert.deepEqual(parsePhoneMessage({ t: 'push', sub: { ...sub, extra: 1 } }), { t: 'push', sub });
  assert.deepEqual(parsePhoneMessage({ t: 'push', sub: null }), { t: 'push', sub: null });
  assert.equal(parsePhoneMessage({ t: 'push' }), null);
  assert.equal(parsePhoneMessage({ t: 'push', sub: { ...sub, endpoint: 'https://example.com/x' } }), null);
});

test('only real push services are posted to', () => {
  for (const ok of ['https://fcm.googleapis.com/fcm/send/a', 'https://web.push.apple.com/a', 'https://updates.push.services.mozilla.com/wpush/v2/a', 'https://wns2-db5p.notify.windows.com/w/?token=a'])
    assert.ok(isPushEndpoint(ok), ok);
  for (const bad of ['http://fcm.googleapis.com/a', 'https://evil.com/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.com/a', 'https://localhost/a', 'https://fcm.googleapis.com:8443/a', 'https://u:p@fcm.googleapis.com/a', 'https://notpush.apple.com/a', `https://fcm.googleapis.com/${'a'.repeat(1000)}`])
    assert.ok(!isPushEndpoint(bad), bad);
});

test('subscriptions are checked before they are kept', () => {
  assert.deepEqual(parseSubscription(sub), sub);
  assert.equal(parseSubscription({ ...sub, auth: toB64url(new Uint8Array(8)) }), null);
  assert.equal(parseSubscription({ ...sub, p256dh: toB64url(new Uint8Array(65)) }), null);
  assert.equal(parseSubscription({ ...sub, p256dh: 42 }), null);
  assert.equal(parseSubscription(null), null);
  assert.equal(parseSubscription([sub]), null);
});

test('a window says it takes images only with images: true', () => {
  const state = (images: unknown) => parseHostMessage({ t: 'state', window: { ...win, images } });
  assert.deepEqual(state(true), { t: 'state', window: { ...win, images: true } });
  assert.deepEqual(state('yes'), { t: 'state', window: win });
  assert.deepEqual(parseHostMessage({ t: 'state', window: win }), { t: 'state', window: win });
});

test('a question prompt is answered with answers, only with Allow', () => {
  const answers = { 'Run it?': 'Yes', 'Which tests?': 'Unit, E2E' };
  assert.deepEqual(parsePhoneMessage({ t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'allow', answers }), { t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'allow', answers });
  assert.equal(parsePhoneMessage({ t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'deny', answers }), null);
  assert.equal(parsePhoneMessage({ t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'allow', answers: {} }), null);
  assert.equal(parsePhoneMessage({ t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'allow', answers: { q: ' ' } }), null);
  assert.equal(parsePhoneMessage({ t: 'decide', ref: 'r', windowId: 'w', id: 'p', decision: 'allow', answers: { q: 7 } }), null);
});

test('a plan is sent back with a note on what to change, only with Deny', () => {
  const d = { t: 'decide', ref: 'r', windowId: 'w', id: 'p' };
  assert.deepEqual(parsePhoneMessage({ ...d, decision: 'deny', note: 'Keep the old API' }), { ...d, decision: 'deny', note: 'Keep the old API' });
  assert.equal((parsePhoneMessage({ ...d, decision: 'deny', note: 'x'.repeat(REMOTE_PROMPT_MAX + 10) }) as { note?: string } | null)?.note?.length, REMOTE_PROMPT_MAX);
  assert.equal(parsePhoneMessage({ ...d, decision: 'allow', note: 'x' }), null);
  assert.equal(parsePhoneMessage({ ...d, decision: 'deny', note: '  ' }), null);
  assert.equal(parsePhoneMessage({ ...d, decision: 'deny', note: 3 }), null);
  assert.equal(parsePhoneMessage({ ...d, decision: 'deny', note: 'x', answers: { q: 'a' } }), null);
});

test('a new session names an agent and a folder id; the editor answers with the pane or why not', () => {
  assert.deepEqual(parsePhoneMessage({ t: 'open', ref: 'r', windowId: 'w', agent: 'codex', folder: 'f1' }), { t: 'open', ref: 'r', windowId: 'w', agent: 'codex', folder: 'f1' });
  assert.equal(parsePhoneMessage({ t: 'open', ref: 'r', windowId: 'w', agent: 'codex' }), null);
  // A goal asks for a lead session: trimmed, and never empty.
  assert.deepEqual(parsePhoneMessage({ t: 'open', ref: 'r', windowId: 'w', agent: 'claude', folder: 'f1', goal: ' split it\n' }), { t: 'open', ref: 'r', windowId: 'w', agent: 'claude', folder: 'f1', goal: 'split it' });
  assert.equal(parsePhoneMessage({ t: 'open', ref: 'r', windowId: 'w', agent: 'claude', folder: 'f1', goal: '  ' }), null);
  assert.equal(parsePhoneMessage({ t: 'open', ref: 'r', windowId: 'w', agent: 'claude', folder: 'f1', goal: 7 }), null);
  assert.deepEqual(parseHostMessage({ t: 'opened', ref: 'r', pane: null, error: 'lead' }), { t: 'opened', ref: 'r', pane: null, error: 'lead' });
  assert.equal(parsePhoneMessage({ t: 'open', ref: 'r', windowId: 'w', agent: '', folder: 'f1' }), null);
  assert.deepEqual(parseHostMessage({ t: 'opened', ref: 'r', pane: 'k1', error: null }), { t: 'opened', ref: 'r', pane: 'k1', error: null });
  assert.deepEqual(parseHostMessage({ t: 'opened', ref: 'r', pane: null, error: 'limit' }), { t: 'opened', ref: 'r', pane: null, error: 'limit' });
  assert.equal(parseHostMessage({ t: 'opened', ref: 'r', pane: null, error: 'other' }), null);
  assert.equal(parseHostMessage({ t: 'opened', ref: 'r', pane: '../x', error: null }), null);
});

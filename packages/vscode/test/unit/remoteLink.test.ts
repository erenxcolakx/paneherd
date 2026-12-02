import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IMAGE_CHUNK, RemoteChannel, imageChunks, newSecret, parseHostMessage, type CompanionWindow, type HistoryReply, type HostMessage } from '@paneherd/core';
import { RemoteLink, startPairing, type Connect, type RemoteImage } from '../../src/remoteLink.ts';
import { vapidKeys } from '../../src/webPush.ts';

/** An in-memory relay with the real one's rules: rooms, two sides, peer counts, ping/pong. */
class FakeRelay {
  readonly rooms = new Map<string, Set<Peer>>();
  connect: Connect = (url, on) => {
    const m = /\/v1\/([^?]+)\?role=(host|phone)$/.exec(url);
    assert.ok(m, url);
    const peer: Peer = { room: m[1]!, role: m[2] as Peer['role'], on, open: false };
    queueMicrotask(() => {
      const room = this.rooms.get(peer.room) ?? new Set();
      this.rooms.set(peer.room, room);
      room.add(peer);
      peer.open = true;
      on.open();
      this.#announce(peer.room);
    });
    return {
      send: (text) => {
        if (!peer.open) return;
        if (text === 'ping') return queueMicrotask(() => on.text('pong'));
        for (const p of this.rooms.get(peer.room) ?? []) if (p.role !== peer.role) queueMicrotask(() => p.on.text(text));
      },
      close: () => this.drop(peer),
    };
  };
  drop(peer: Peer): void {
    if (!peer.open) return;
    peer.open = false;
    this.rooms.get(peer.room)?.delete(peer);
    peer.on.closed();
    this.#announce(peer.room);
  }
  #announce(room: string): void {
    const all = [...(this.rooms.get(room) ?? [])];
    const hosts = all.filter((p) => p.role === 'host').length;
    for (const p of all) p.on.text(JSON.stringify({ t: 'peers', hosts, phones: all.length - hosts }));
  }
}
interface Peer {
  room: string;
  role: 'host' | 'phone';
  on: Parameters<Connect>[1];
  open: boolean;
}

const noHistory = async (): Promise<HistoryReply> => ({ agent: null, items: [], cursor: 0, more: false, reason: 'gone' });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
/** Waits until `ok` holds, or two seconds: sealing and key derivation can take longer than a tick on a busy machine. */
async function until(ok: () => boolean, ms = 2000): Promise<void> {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await tick(5);
}
const win = (over: Partial<CompanionWindow> = {}): CompanionWindow => ({
  id: 'w1',
  name: 'app',
  app: 'Visual Studio Code',
  scheme: 'vscode',
  focused: false,
  plan: 'pro',
  notifications: true,
  inbox: true,
  panes: [{ key: 'p1', title: 'api', project: 'app', state: 'working', attention: false, alarm: null }],
  permissions: [],
  ...over,
});

/** A phone in a device room: what it received, opened, and a way to send. */
async function phone(relay: FakeRelay, secret: string, purpose: 'device' | 'pair' = 'device') {
  const ch = await RemoteChannel.create(secret, purpose);
  const got: HostMessage[] = [];
  let peers = { hosts: 0, phones: 0 };
  const sock = relay.connect(`ws://relay/v1/${ch.room}?role=phone`, {
    open: () => undefined,
    closed: () => undefined,
    text: async (t) => {
      if (t.startsWith('{"t":"peers"')) peers = JSON.parse(t);
      const m = parseHostMessage(await ch.open('host', t));
      if (m) got.push(m);
    },
  });
  return { got, peers: () => peers, send: async (m: Parameters<RemoteChannel['seal']>[1]) => sock.send(await ch.seal('phone', m)), close: () => sock.close() };
}

test('the state goes out only while a phone is there, and again when it changes', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  let current = win();
  const link = new RemoteLink('ws://relay', secret, 'w1', { snapshot: () => current, decide: () => false, answer: () => false, send: () => 0, history: noHistory }, relay.connect);
  await link.start();
  try {
    await tick();
    link.push(current);
    const p = await phone(relay, secret);
    await until(() => p.got.length > 0);
    assert.equal(link.phones, 1);
    // The window says it takes images (this end saves them) and gives the device's key for notifications.
    assert.deepEqual(p.got, [{ t: 'state', window: { ...current, images: true, answers: true, pushKey: vapidKeys(secret).publicKey } }]);
    link.push(current);
    await tick(100);
    assert.equal(p.got.length, 1, 'an unchanged state is not sent again');
    current = win({ name: 'renamed' });
    link.push(current);
    await until(() => p.got.length > 1);
    assert.equal(p.got.length, 2);
  } finally {
    await link.close();
  }
});

test('decide and send are answered with an ack, for this window only', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  const calls: string[] = [];
  const link = new RemoteLink(
    'ws://relay',
    secret,
    'w1',
    {
      snapshot: () => win(),
      decide: (id, d) => (calls.push(`decide ${id} ${d}`), id === 'known'),
      send: (keys, text) => (calls.push(`send ${keys} ${text}`), keys.length),
      answer: (pane, choice) => (calls.push(`answer ${pane} ${choice}`), pane === 'asking'),
      history: noHistory,
    },
    relay.connect,
  );
  await link.start();
  const p = await phone(relay, secret);
  await tick();
  await p.send({ t: 'answer', ref: 'e', windowId: 'w1', pane: 'asking', choice: 'accept' });
  await p.send({ t: 'answer', ref: 'f', windowId: 'w1', pane: 'idle', choice: 'cancel' });
  await p.send({ t: 'answer', ref: 'g', windowId: 'other', pane: 'asking', choice: 'accept' });
  await p.send({ t: 'decide', ref: 'a', windowId: 'w1', id: 'known', decision: 'allow' });
  await p.send({ t: 'decide', ref: 'b', windowId: 'w1', id: 'gone', decision: 'deny' });
  await p.send({ t: 'send', ref: 'c', windowId: 'w1', keys: ['p1', 'p2'], text: 'hi' });
  await p.send({ t: 'send', ref: 'd', windowId: 'other', keys: ['p1'], text: 'not for me' });
  await tick(50);
  assert.deepEqual(calls, ['answer asking accept', 'answer idle cancel', 'decide known allow', 'decide gone deny', 'send p1,p2 hi']);
  const acks = p.got.filter((m) => m.t === 'ack');
  assert.deepEqual(acks, [
    { t: 'ack', ref: 'e', ok: true, count: 1 },
    { t: 'ack', ref: 'f', ok: false, count: 1 },
    { t: 'ack', ref: 'a', ok: true, count: 1 },
    { t: 'ack', ref: 'b', ok: false, count: 1 },
    { t: 'ack', ref: 'c', ok: true, count: 2 },
  ]);
  await link.close();
});

test('a question prompt gets its answers, a plan its note; a new session gets its pane or the reason', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  const calls: string[] = [];
  const link = new RemoteLink(
    'ws://relay',
    secret,
    'w1',
    {
      snapshot: () => win(),
      decide: (id, d, answers, note) => (calls.push(`decide ${id} ${d} ${JSON.stringify(answers)}${note ? ` ${note}` : ''}`), true),
      send: () => 0,
      answer: () => false,
      history: noHistory,
      open: async (agent, folder, goal) => (calls.push(`open ${agent} ${folder}${goal ? ` goal: ${goal}` : ''}`), folder === 'f1' ? { pane: 'k1', error: null } : { pane: null, error: 'folder' }),
    },
    relay.connect,
  );
  await link.start();
  const p = await phone(relay, secret);
  await tick();
  await p.send({ t: 'decide', ref: 'a', windowId: 'w1', id: 'q', decision: 'allow', answers: { 'Run it?': 'Yes' } });
  await p.send({ t: 'decide', ref: 'n', windowId: 'w1', id: 'plan', decision: 'deny', note: 'keep the old API' });
  await p.send({ t: 'open', ref: 'b', windowId: 'w1', agent: 'claude', folder: 'f1' });
  await p.send({ t: 'open', ref: 'c', windowId: 'w1', agent: 'claude', folder: 'nope' });
  await p.send({ t: 'open', ref: 'd', windowId: 'other', agent: 'claude', folder: 'f1' });
  await p.send({ t: 'open', ref: 'e', windowId: 'w1', agent: 'claude', folder: 'f1', goal: 'split the refactor' });
  await tick(50);
  assert.deepEqual(calls, ['decide q allow {"Run it?":"Yes"}', 'decide plan deny undefined keep the old API', 'open claude f1', 'open claude nope', 'open claude f1 goal: split the refactor']);
  assert.deepEqual(
    p.got.filter((m) => m.t === 'opened'),
    [
      { t: 'opened', ref: 'b', pane: 'k1', error: null },
      { t: 'opened', ref: 'c', pane: null, error: 'folder' },
      { t: 'opened', ref: 'e', pane: 'k1', error: null },
    ],
  );
  await link.close();
});

test('a dropped connection comes back, and the phone gets the state again', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  const link = new RemoteLink('ws://relay', secret, 'w1', { snapshot: () => win(), decide: () => false, answer: () => false, send: () => 0, history: noHistory }, relay.connect);
  await link.start();
  const p = await phone(relay, secret);
  await tick();
  assert.equal(p.got.length, 1);
  const host = [...relay.rooms.values()][0]!;
  relay.drop([...host].find((x) => x.role === 'host')!);
  await tick();
  assert.equal(link.phones, 0);
  await tick(1600);
  assert.equal(link.phones, 1, 'reconnected');
  assert.equal(p.got.length, 2, 'state sent again after the reconnect');
  await link.close();
});

test('history is answered for this window only, and a failed read still gets an answer', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  const asked: string[] = [];
  const link = new RemoteLink(
    'ws://relay',
    secret,
    'w1',
    {
      snapshot: () => win(),
      decide: () => false,
      answer: () => false,
      send: () => 0,
      history: async (pane, before) => {
        asked.push(`${pane} ${before}`);
        if (pane === 'broken') throw new Error('EBUSY');
        return { agent: 'Claude Code', items: [{ kind: 'user', text: 'hi', time: 1, at: 40 }], cursor: 40, more: true, reason: null };
      },
    },
    relay.connect,
  );
  await link.start();
  const p = await phone(relay, secret);
  await tick();
  await p.send({ t: 'history', ref: 'a', windowId: 'w1', pane: 'p1' });
  await p.send({ t: 'history', ref: 'b', windowId: 'w1', pane: 'p1', before: 40 });
  await p.send({ t: 'history', ref: 'c', windowId: 'other', pane: 'p1' });
  await p.send({ t: 'history', ref: 'd', windowId: 'w1', pane: 'broken' });
  await tick(50);
  assert.deepEqual(asked, ['p1 undefined', 'p1 40', 'broken undefined']);
  const replies = p.got.filter((m) => m.t === 'history');
  assert.deepEqual(replies, [
    { t: 'history', ref: 'a', windowId: 'w1', pane: 'p1', agent: 'Claude Code', items: [{ kind: 'user', text: 'hi', time: 1, at: 40 }], cursor: 40, more: true, reason: null },
    { t: 'history', ref: 'b', windowId: 'w1', pane: 'p1', agent: 'Claude Code', items: [{ kind: 'user', text: 'hi', time: 1, at: 40 }], cursor: 40, more: true, reason: null },
    { t: 'history', ref: 'd', windowId: 'w1', pane: 'broken', agent: null, items: [], cursor: 0, more: false, reason: 'none' },
  ]);
  await link.close();
});

test('images come in pieces ahead of their send, and a send without its image types nothing', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  const calls: { keys: string[]; text: string; images: RemoteImage[] }[] = [];
  const link = new RemoteLink(
    'ws://relay',
    secret,
    'w1',
    { snapshot: () => win(), decide: () => false, answer: () => false, send: async (keys, text, images) => (calls.push({ keys, text, images }), keys.length), history: noHistory },
    relay.connect,
  );
  await link.start();
  const p = await phone(relay, secret);
  await tick();
  const big = Uint8Array.from({ length: IMAGE_CHUNK * 2 + 5 }, (_, i) => (i * 7) % 256);
  const pieces = imageChunks(big);
  // All sealed first and sent at once, as a phone does; the send comes right behind the pieces.
  const ch = await RemoteChannel.create(secret, 'device');
  const frames = [
    ...(await Promise.all(pieces.map((data, seq) => ch.seal('phone', { t: 'image', windowId: 'w1', id: 'big', seq, total: pieces.length, type: 'image/jpeg', data })))),
    await ch.seal('phone', { t: 'image', windowId: 'other', id: 'small', seq: 0, total: 1, type: 'image/png', data: 'AQID' }),
    await ch.seal('phone', { t: 'send', ref: 'a', windowId: 'w1', keys: ['p1'], text: 'look', images: ['big'] }),
    // Sent to another window: this one never saw it.
    await ch.seal('phone', { t: 'send', ref: 'b', windowId: 'w1', keys: ['p1'], text: '', images: ['small'] }),
    // Spent by the first send.
    await ch.seal('phone', { t: 'send', ref: 'c', windowId: 'w1', keys: ['p1'], text: 'again', images: ['big'] }),
  ];
  const sock = relay.connect(`ws://relay/v1/${ch.room}?role=phone`, { open: () => undefined, closed: () => undefined, text: () => undefined });
  await tick();
  for (const f of frames) sock.send(f);
  await tick(200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.keys, ['p1']);
  assert.equal(calls[0]!.text, 'look');
  assert.equal(calls[0]!.images.length, 1);
  assert.equal(calls[0]!.images[0]!.type, 'image/jpeg');
  assert.deepEqual([...calls[0]!.images[0]!.bytes], [...big]);
  const acks = p.got.filter((m) => m.t === 'ack');
  assert.deepEqual(acks, [
    { t: 'ack', ref: 'a', ok: true, count: 1 },
    { t: 'ack', ref: 'b', ok: false, count: 0 },
    { t: 'ack', ref: 'c', ok: false, count: 0 },
  ]);
  sock.close();
  await link.close();
});

test('an image that cannot be saved is a send that failed', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  const link = new RemoteLink(
    'ws://relay',
    secret,
    'w1',
    {
      snapshot: () => win(),
      decide: () => false,
      answer: () => false,
      send: async () => {
        throw new Error('EACCES');
      },
      history: noHistory,
    },
    relay.connect,
  );
  await link.start();
  const p = await phone(relay, secret);
  await tick();
  await p.send({ t: 'image', windowId: 'w1', id: 'x', seq: 0, total: 1, type: 'image/png', data: 'AQID' });
  await p.send({ t: 'send', ref: 'a', windowId: 'w1', keys: ['p1'], text: 'hi', images: ['x'] });
  await tick(50);
  assert.deepEqual(
    p.got.filter((m) => m.t === 'ack'),
    [{ t: 'ack', ref: 'a', ok: false, count: 0 }],
  );
  await link.close();
});

test('a phone asking to be notified reaches the handler, from any window', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  const asked: unknown[] = [];
  const link = new RemoteLink('ws://relay', secret, 'w1', { snapshot: () => win(), decide: () => false, answer: () => false, send: () => 0, history: noHistory, onPush: (sub) => asked.push(sub) }, relay.connect);
  await link.start();
  await tick();
  const p = await phone(relay, secret);
  await tick();
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: vapidKeys(newSecret()).publicKey, auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
  await p.send({ t: 'push', sub });
  await p.send({ t: 'push', sub: null });
  // Somewhere the editor must not post to.
  await p.send({ t: 'push', sub: { ...sub, endpoint: 'https://example.com/push' } });
  await tick();
  assert.deepEqual(asked, [sub, null]);
  await link.close();
});

test('closing tells the phones that the window went away', async () => {
  const relay = new FakeRelay();
  const secret = newSecret();
  const link = new RemoteLink('ws://relay', secret, 'w1', { snapshot: () => win(), decide: () => false, answer: () => false, send: () => 0, history: noHistory }, relay.connect);
  await link.start();
  const p = await phone(relay, secret);
  await tick();
  await link.close();
  await tick();
  assert.deepEqual(p.got.at(-1), { t: 'gone', windowId: 'w1' });
  assert.equal(p.peers().hosts, 0);
});

test('pairing: a refused phone is told so, and the code is spent', async () => {
  const relay = new FakeRelay();
  let asked = 0;
  const pairing = await startPairing('ws://relay', 'https://paneherd.com/remote', async () => (asked++, false), relay.connect);
  const secret = new URLSearchParams(pairing.url.split('#')[1]).get('p')!;
  const p = await phone(relay, secret, 'pair');
  await tick();
  await p.send({ t: 'pair', name: 'Phone', secret: newSecret() });
  assert.equal(await pairing.done, null);
  await tick();
  assert.deepEqual(p.got, [{ t: 'refused' }]);
  await p.send({ t: 'pair', name: 'Phone again', secret: newSecret() });
  await tick();
  assert.equal(asked, 1, 'asked once');
});

test('pairing: an allowed phone hands over its device secret', async () => {
  const relay = new FakeRelay();
  const pairing = await startPairing('ws://relay', 'https://paneherd.com/remote', async (name) => name === 'iPhone · Safari', relay.connect);
  assert.match(pairing.url, /^https:\/\/paneherd\.com\/remote#p=[A-Za-z0-9_-]{43}&relay=ws%3A%2F%2Frelay$/);
  const secret = new URLSearchParams(pairing.url.split('#')[1]).get('p')!;
  const p = await phone(relay, secret, 'pair');
  await tick();
  const device = newSecret();
  await p.send({ t: 'pair', name: 'iPhone · Safari', secret: device });
  assert.deepEqual(await pairing.done, { name: 'iPhone · Safari', secret: device });
  await tick();
  assert.deepEqual(p.got, [{ t: 'paired' }]);
});

test('pairing: a dialog that cannot be shown refuses, and a request sent again is asked once', async () => {
  const relay = new FakeRelay();
  let asked = 0;
  const pairing = await startPairing('ws://relay', 'https://paneherd.com/remote', async () => {
    asked++;
    await tick();
    throw new Error('DialogService: refused to show dialog in tests');
  }, relay.connect);
  const secret = new URLSearchParams(pairing.url.split('#')[1]).get('p')!;
  const p = await phone(relay, secret, 'pair');
  await tick();
  await p.send({ t: 'pair', name: 'Phone', secret: newSecret() });
  await p.send({ t: 'pair', name: 'Phone', secret: newSecret() });
  assert.equal(await pairing.done, null);
  await tick();
  assert.deepEqual(p.got, [{ t: 'refused' }]);
  assert.equal(asked, 1);
});

test('pairing expires', async () => {
  const relay = new FakeRelay();
  const pairing = await startPairing('ws://relay', 'https://paneherd.com/remote', async () => true, relay.connect, 30);
  assert.equal(await pairing.done, null);
});

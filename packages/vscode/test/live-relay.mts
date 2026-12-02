// Live check against a relay: pairing, state, decide, send, gone, and that a
// stranger without the key sees nothing useful.
import assert from 'node:assert/strict';
import { RemoteChannel, newSecret, parseHostMessage, relaySocketUrl, roomFor } from '../../core/src/remote.ts';
import { bufferSource, readHistoryPage } from '../../core/src/history.ts';
import { RemoteLink, startPairing } from '../src/remoteLink.ts';

const RELAY = process.argv[2] ?? 'ws://127.0.0.1:8787';
const ORIGIN = process.argv[3] ?? 'http://localhost:8790';

const win = (permissions: unknown[] = [{ id: 'perm1', paneKey: 'p1', title: 'api', project: 'my-app', tool: 'Bash', detail: 'npm run db:migrate', conflict: null, canAlways: true, since: 1 }]) => ({
  id: 'win1', name: 'my-app', app: 'Visual Studio Code', scheme: 'vscode', focused: false, plan: 'pro' as const, notifications: true, inbox: true,
  panes: [{ key: 'p1', title: 'api', project: 'my-app', state: 'permission' as const, attention: true, alarm: null }, { key: 'p2', title: 'web', project: 'my-app', state: 'working' as const, attention: false, alarm: null }],
  permissions: permissions as never[],
});

function phoneSocket(room: string) {
  const ws = new WebSocket(relaySocketUrl(RELAY, room, 'phone'), { headers: { Origin: ORIGIN } } as never);
  const inbox: string[] = [];
  const waiters: ((t: string) => void)[] = [];
  ws.addEventListener('message', (e) => { const t = String(e.data); const w = waiters.shift(); w ? w(t) : inbox.push(t); });
  const next = () => new Promise<string>((r, j) => { const t = inbox.shift(); if (t) return r(t); const to = setTimeout(() => j(new Error('timeout')), 8000); waiters.push((x) => { clearTimeout(to); r(x); }); });
  const opened = new Promise<void>((r, j) => { ws.addEventListener('open', () => r()); ws.addEventListener('error', () => j(new Error('ws error'))); });
  return { ws, next, opened };
}

async function nextSealed(p: ReturnType<typeof phoneSocket>, ch: RemoteChannel) {
  for (;;) { const t = await p.next(); if (t.startsWith('{"c":')) return parseHostMessage(await ch.open('host', t)); }
}

// 1. Pairing.
let asked = '';
const pairing = await startPairing(RELAY, 'http://localhost:8790/remote', async (name) => { asked = name; return true; });
const pairSecret = new URL(pairing.url.replace('#', '?')).searchParams.get('p')!;
const pairCh = await RemoteChannel.create(pairSecret, 'pair');
const pp = phoneSocket(pairCh.room);
await pp.opened;
const deviceSecret = newSecret();
pp.ws.send(await pairCh.seal('phone', { t: 'pair', name: 'Test phone', secret: deviceSecret }));
assert.deepEqual(await nextSealed(pp, pairCh), { t: 'paired' });
const paired = await pairing.done;
assert.equal(asked, 'Test phone');
assert.equal(paired?.secret, deviceSecret);
pp.ws.close();
console.log('pairing ok');

// 2. The device room.
const decided: string[] = [];
const sent: string[] = [];
let current = win();
const link = new RemoteLink(RELAY, deviceSecret, 'win1', {
  snapshot: () => current,
  answer: () => false,
  decide: (id, d) => { decided.push(`${id}:${d}`); return id === 'perm1'; },
  send: (keys, text) => { sent.push(`${keys.join(',')}:${text}`); return keys.length; },
  // The largest page there can be: every reply at its longest, in three-byte characters.
  history: async (pane) => {
    const lines = Array.from({ length: 200 }, () => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '界'.repeat(5000) }] } }));
    const page = await readHistoryPage(bufferSource(Buffer.from(lines.join('\n') + '\n')), 'claude');
    return pane === 'p1' ? { agent: 'Claude Code', ...page, reason: null } : { agent: 'Gemini', items: [], cursor: 0, more: false, reason: 'agent' };
  },
});
await link.start();
await new Promise((r) => setTimeout(r, 800));
const ch = await RemoteChannel.create(deviceSecret, 'device');
const phone = phoneSocket(ch.room);
await phone.opened;
const first = await nextSealed(phone, ch);
assert.equal(first?.t, 'state');
console.log('state on join ok, phones seen by editor:', link.phones);

phone.ws.send(await ch.seal('phone', { t: 'decide', ref: 'r1', windowId: 'win1', id: 'perm1', decision: 'allow' }));
assert.deepEqual(await nextSealed(phone, ch), { t: 'ack', ref: 'r1', ok: true, count: 1 });
phone.ws.send(await ch.seal('phone', { t: 'send', ref: 'r2', windowId: 'win1', keys: ['p1', 'p2'], text: 'run the tests' }));
assert.deepEqual(await nextSealed(phone, ch), { t: 'ack', ref: 'r2', ok: true, count: 2 });
assert.deepEqual(decided, ['perm1:allow']);
assert.deepEqual(sent, ['p1,p2:run the tests']);
console.log('decide + send ok');

phone.ws.send(await ch.seal('phone', { t: 'history', ref: 'h1', windowId: 'win1', pane: 'p1' }));
const h1 = await nextSealed(phone, ch);
assert.ok(h1?.t === 'history' && h1.items.length > 0 && h1.more, 'a full history page crosses the relay');
phone.ws.send(await ch.seal('phone', { t: 'history', ref: 'h2', windowId: 'win1', pane: 'p2' }));
const h2 = await nextSealed(phone, ch);
assert.ok(h2?.t === 'history' && h2.reason === 'agent');
console.log(`history ok (${h1.items.length} items in the largest page)`);

// A replayed send does nothing.
const replay = await ch.seal('phone', { t: 'send', ref: 'r3', windowId: 'win1', keys: ['p1'], text: 'again' });
phone.ws.send(replay);
phone.ws.send(replay);
await nextSealed(phone, ch);
await new Promise((r) => setTimeout(r, 500));
assert.equal(sent.length, 2, 'replay was dropped');
console.log('replay dropped ok');

// State changes are pushed.
current = win([]);
link.push(current);
const s2 = await nextSealed(phone, ch);
assert.equal(s2?.t === 'state' && s2.window.permissions.length, 0);
console.log('push ok');

// A stranger in the room (no key) cannot command the editor.
const strangerRoom = await roomFor(deviceSecret, 'device');
const stranger = phoneSocket(strangerRoom);
await stranger.opened;
const bogus = await (await RemoteChannel.create(newSecret(), 'device')).seal('phone', { t: 'send', ref: 'x', windowId: 'win1', keys: ['p1'], text: 'evil' });
stranger.ws.send(bogus);
await new Promise((r) => setTimeout(r, 800));
assert.equal(sent.length, 2, 'stranger ignored');
stranger.ws.close();
console.log('stranger ignored ok');

// A page from another origin cannot join as a phone.
const evil = new WebSocket(relaySocketUrl(RELAY, ch.room, 'phone'), { headers: { Origin: 'https://evil.example' } } as never);
const evilResult = await new Promise((r) => { evil.addEventListener('open', () => r('open')); evil.addEventListener('error', () => r('refused')); });
assert.equal(evilResult, 'refused');
console.log('foreign origin refused ok');

// Closing the editor tells the phone.
await link.close();
for (;;) { const m = await nextSealed(phone, ch); if (m?.t === 'gone') break; }
console.log('gone ok');
phone.ws.close();
console.log('ALL OK');
process.exit(0);

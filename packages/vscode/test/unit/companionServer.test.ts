// The companion server over real sockets, byte for byte: what a browser
// extension (or anything else on this machine) can and cannot do with it.

import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { COMPANION_PROTOCOL, PAIRING_MAX_TRIES, PAIRING_TTL_MS, WS_CLOSE, WS_OPCODE, WsReader, encodeFrame, parseServerMessage, type CompanionWindow, type ServerMessage } from '@paneherd/core';
import { CompanionServer, type CompanionAuth } from '../../src/companionServer.ts';

// Not the real range: a VS Code window with Paneherd may be using it.
const PORTS = [47590, 47591, 47592];
const ORIGIN = `chrome-extension://${'a'.repeat(32)}`;
const OTHER_ORIGIN = `chrome-extension://${'b'.repeat(32)}`;

function window(over: Partial<CompanionWindow> = {}): CompanionWindow {
  return { id: 'w', name: 'api', app: 'Code', scheme: 'vscode', focused: false, plan: 'pro', notifications: true, inbox: true, panes: [], permissions: [], ...over };
}

class MemoryAuth implements CompanionAuth {
  tokens = new Map<string, string>();
  issued: { origin: string; name: string }[] = [];
  check(token: string, origin: string): boolean {
    return this.tokens.get(origin) === token;
  }
  async issue(origin: string, name: string): Promise<string> {
    const token = randomBytes(16).toString('hex');
    this.tokens.set(origin, token);
    this.issued.push({ origin, name });
    return token;
  }
}

function setup(ports = PORTS) {
  const auth = new MemoryAuth();
  const calls: string[] = [];
  let current = window();
  const server = new CompanionServer(
    auth,
    {
      snapshot: () => current,
      decide: (id, d) => calls.push(`decide ${id} ${d}`),
      focus: (key) => calls.push(`focus ${key}`),
    },
    ports,
  );
  return {
    auth,
    calls,
    server,
    setWindow(w: CompanionWindow) {
      current = w;
    },
  };
}

const servers: CompanionServer[] = [];
const stopAll = () => {
  for (const s of servers.splice(0)) s.stop();
};
beforeEach(stopAll);
after(stopAll);

async function started(ports = PORTS) {
  const s = setup(ports);
  servers.push(s.server);
  const port = await s.server.start();
  assert.ok(port);
  return { ...s, port };
}

type Got = ServerMessage | { close: number | null } | { end: true };

/** A WebSocket client with full control of the handshake headers. */
function connect(port: number, headers: Record<string, string> = {}) {
  const socket = net.connect(port, '127.0.0.1');
  const all: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
    'Sec-WebSocket-Version': '13',
    Origin: ORIGIN,
    ...headers,
  };
  socket.write(`GET / HTTP/1.1\r\n${Object.entries(all).filter(([, v]) => v !== '').map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
  const reader = new WsReader(1 << 20, false);
  const got: Got[] = [];
  let waiters: (() => void)[] = [];
  let head = '';
  let status: Promise<number>;
  let resolveStatus!: (n: number) => void;
  status = new Promise((r) => (resolveStatus = r));
  let upgraded = false;
  const wake = () => {
    for (const w of waiters) w();
    waiters = [];
  };
  socket.on('data', (chunk: Buffer) => {
    let rest = chunk;
    if (!upgraded) {
      head += chunk.toString('latin1');
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      const code = Number(head.slice(9, 12));
      resolveStatus(code);
      if (code !== 101) return;
      upgraded = true;
      rest = Buffer.from(head.slice(end + 4), 'latin1');
    }
    for (const ev of reader.push(rest)) {
      if (ev.kind === 'text') got.push(parseServerMessage(ev.text)!);
      if (ev.kind === 'close') got.push({ close: ev.code });
    }
    wake();
  });
  socket.on('close', () => {
    resolveStatus(0);
    got.push({ end: true });
    wake();
  });
  socket.on('error', () => {});
  return {
    status,
    send(m: object | string) {
      socket.write(encodeFrame(WS_OPCODE.text, typeof m === 'string' ? m : JSON.stringify(m), true));
    },
    raw(b: Buffer) {
      socket.write(b);
    },
    /** The next thing received, in order. */
    async next(): Promise<Got> {
      while (!got.length) await new Promise<void>((r) => waiters.push(r));
      return got.shift()!;
    },
    end() {
      socket.destroy();
    },
  };
}

async function closedWith(c: ReturnType<typeof connect>, code: number) {
  assert.deepEqual(await c.next(), { close: code });
  assert.deepEqual(await c.next(), { end: true });
}

test('only a browser extension asking for this exact host gets a WebSocket; plain HTTP gets nothing', async () => {
  const { port } = await started();
  const refused: Record<string, string>[] = [{ Origin: 'https://evil.example' }, { Origin: '' }, { Origin: 'chrome-extension://short' }, { Host: `localhost:${port}` }, { Host: `evil.example:${port}` }, { 'Sec-WebSocket-Version': '8' }, { 'Sec-WebSocket-Key': 'nope' }];
  for (const headers of refused) {
    assert.equal(await connect(port, headers).status, 403, JSON.stringify(headers));
  }
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(res.status, 404);
  assert.equal(await connect(port).status, 101);
});

test('pairing: the code shown works once, typed loosely; the browser gets a token and the state', async () => {
  const { port, server, auth } = await started();
  const code = server.pair();
  const c = connect(port);
  c.send({ t: 'pair', v: COMPANION_PROTOCOL, code: `${code.slice(0, 3).toLowerCase()} ${code.slice(3)}`, name: 'Chrome' });
  const paired = await c.next();
  assert.equal(paired && 't' in paired && paired.t, 'paired');
  assert.deepEqual(await c.next(), { t: 'state', window: window() });
  assert.deepEqual(auth.issued, [{ origin: ORIGIN, name: 'Chrome' }]);
  assert.equal(server.clientCount, 1);

  const again = connect(port);
  again.send({ t: 'pair', v: COMPANION_PROTOCOL, code, name: 'Chrome' });
  assert.deepEqual(await again.next(), { t: 'refused', reason: 'code' });
  await closedWith(again, WS_CLOSE.policy);
  c.end();
});

test(`after ${PAIRING_MAX_TRIES} wrong codes the right one no longer works; an expired code never does`, async () => {
  const { port, server } = await started();
  const code = server.pair();
  for (let i = 0; i < PAIRING_MAX_TRIES; i++) {
    const c = connect(port);
    c.send({ t: 'pair', v: COMPANION_PROTOCOL, code: 'AAAAAA', name: 'x' });
    assert.deepEqual(await c.next(), { t: 'refused', reason: 'code' });
  }
  const late = connect(port);
  late.send({ t: 'pair', v: COMPANION_PROTOCOL, code, name: 'x' });
  assert.deepEqual(await late.next(), { t: 'refused', reason: 'code' });

  const old = server.pair(Date.now() - PAIRING_TTL_MS - 1);
  const c = connect(port);
  c.send({ t: 'pair', v: COMPANION_PROTOCOL, code: old, name: 'x' });
  assert.deepEqual(await c.next(), { t: 'refused', reason: 'code' });
});

test('hello: the token works only for the extension it was issued to, and only in this protocol version', async () => {
  const { port, auth, calls, server, setWindow } = await started();
  const token = await auth.issue(ORIGIN, 'Chrome');

  const other = connect(port, { Origin: OTHER_ORIGIN });
  other.send({ t: 'hello', v: COMPANION_PROTOCOL, token });
  assert.deepEqual(await other.next(), { t: 'refused', reason: 'token' });
  await closedWith(other, WS_CLOSE.policy);

  const newer = connect(port);
  newer.send({ t: 'hello', v: COMPANION_PROTOCOL + 1, token });
  assert.deepEqual(await newer.next(), { t: 'refused', reason: 'version' });

  const c = connect(port);
  c.send({ t: 'hello', v: COMPANION_PROTOCOL, token });
  assert.deepEqual(await c.next(), { t: 'state', window: window() });

  // Changes are pushed; the same state twice is sent once.
  const busy = window({ panes: [{ key: 'k', title: 't', project: 'p', state: 'finished', attention: true, alarm: null }] });
  setWindow(busy);
  server.push(busy);
  server.push(busy);
  c.send({ t: 'ping' });
  assert.deepEqual(await c.next(), { t: 'state', window: busy });
  assert.deepEqual(await c.next(), { t: 'pong' });

  c.send({ t: 'decide', id: 'p1', decision: 'allow' });
  c.send({ t: 'focus', key: 'k' });
  c.send({ t: 'from-the-future' });
  c.send('not json');
  c.raw(encodeFrame(WS_OPCODE.ping, 'hb', true));
  c.send({ t: 'ping' });
  assert.deepEqual(await c.next(), { t: 'pong' });
  assert.deepEqual(calls, ['decide p1 allow', 'focus k']);

  server.disconnectAll();
  await closedWith(c, WS_CLOSE.policy);
  assert.equal(server.clientCount, 0);
});

test('before signing in, anything but pair or hello closes the connection', async () => {
  const { port, calls } = await started();
  for (const m of [{ t: 'decide', id: 'p1', decision: 'allow' }, { t: 'ping' }, 'garbage']) {
    const c = connect(port);
    c.send(m);
    await closedWith(c, WS_CLOSE.policy);
  }
  assert.deepEqual(calls, []);
});

test('an oversized message is refused from its header; binary data is not spoken', async () => {
  const { port } = await started();
  const big = connect(port);
  big.raw(encodeFrame(WS_OPCODE.text, 'x'.repeat(100_000), true).subarray(0, 14));
  await closedWith(big, WS_CLOSE.tooBig);
  const bin = connect(port);
  bin.raw(encodeFrame(WS_OPCODE.binary, Buffer.from([1]), true));
  await closedWith(bin, WS_CLOSE.unsupported);
});

test('a second window takes the next free port; with every port taken there is none', async () => {
  const ports = [47595, 47596];
  const a = await started(ports);
  const b = await started(ports);
  assert.deepEqual([a.port, b.port], ports);
  const c = setup(ports);
  assert.equal(await c.server.start(), null);
  a.server.stop();
  assert.equal(await c.server.start(), 47595);
  servers.push(c.server);
});

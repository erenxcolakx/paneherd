// The Chrome companion's end in a VS Code window: a WebSocket server on
// 127.0.0.1, on the first free port of COMPANION_PORTS. The protocol is in
// @paneherd/core (companion.ts).
//
// Who may connect: only a browser extension (Origin chrome-extension://<id>,
// which web pages cannot set), asking for this exact host (no DNS rebinding).
// A connection must pair with the code VS Code shows, or say hello with a token
// that pairing issued to the same extension, within AUTH_TIMEOUT_MS. No
// vscode imports: the server runs in plain Node for tests.

import http from 'node:http';
import type { Duplex } from 'node:stream';
import {
  COMPANION_PING_MS,
  COMPANION_PORTS,
  COMPANION_PROTOCOL,
  PAIRING_MAX_TRIES,
  PAIRING_TTL_MS,
  WS_CLOSE,
  WS_OPCODE,
  WsReader,
  closePayload,
  encodeFrame,
  isWsKey,
  newPairingCode,
  normalizePairingCode,
  parseClientMessage,
  wsAcceptKey,
  type ClientMessage,
  type CompanionDecision,
  type CompanionWindow,
  type RefusedReason,
  type ServerMessage,
} from '@paneherd/core';

const AUTH_TIMEOUT_MS = 10_000;
/** The browser pings every COMPANION_PING_MS; three missed pings is a dead connection. */
const IDLE_TIMEOUT_MS = 3 * COMPANION_PING_MS;
/** Browser messages are small; states go the other way. */
const MAX_MESSAGE = 64 * 1024;
/** A client that does not read what it is sent. */
const MAX_BACKLOG = 4 * 1024 * 1024;
/** Chrome (and Chromium-based browsers) extension origins: 32 letters a–p. */
const ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;

export interface CompanionAuth {
  /** Whether pairing issued `token` to the extension at `origin`. */
  check(token: string, origin: string): boolean | Promise<boolean>;
  /** A new token for `origin`, stored before it is returned. */
  issue(origin: string, name: string): Promise<string>;
}

export interface CompanionHandlers {
  /** What the window shows now, for a client that just connected. */
  snapshot(): CompanionWindow;
  decide(id: string, decision: CompanionDecision): void;
  focus(key: string): void;
  /** A browser connected or went away. */
  onClients?(count: number): void;
}

interface Client {
  socket: Duplex;
  reader: WsReader;
  origin: string;
  authed: boolean;
  timer: NodeJS.Timeout;
  /** The last state sent, to skip sending it again unchanged. */
  sent: string | null;
  /** Messages are handled one at a time, in order. */
  chain: Promise<void>;
  closed: boolean;
}

export class CompanionServer {
  #server: http.Server | null = null;
  #port: number | null = null;
  readonly #clients = new Set<Client>();
  #pairing: { code: string; expires: number; tries: number } | null = null;
  readonly #auth: CompanionAuth;
  readonly #handlers: CompanionHandlers;
  readonly #ports: readonly number[];

  constructor(auth: CompanionAuth, handlers: CompanionHandlers, ports: readonly number[] = COMPANION_PORTS) {
    this.#auth = auth;
    this.#handlers = handlers;
    this.#ports = ports;
  }

  get port(): number | null {
    return this.#port;
  }

  /** Browsers connected and signed in. */
  get clientCount(): number {
    let n = 0;
    for (const c of this.#clients) if (c.authed) n++;
    return n;
  }

  /** Listen on the first free port; null when every port is taken. */
  async start(): Promise<number | null> {
    if (this.#server) return this.#port;
    for (const port of this.#ports) {
      const server = http.createServer((_req, res) => {
        res.writeHead(404, { Connection: 'close', 'Content-Length': '0' });
        res.end();
      });
      server.on('upgrade', (req, socket, head) => this.#onUpgrade(req, socket, head));
      server.on('clientError', (_err, socket) => socket.destroy());
      const ok = await new Promise<boolean>((resolve) => {
        server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => resolve(true));
      });
      if (!ok) continue;
      // Another window may hold the port by then; a lost race just tries the next one.
      if (this.#server) {
        server.close();
        return this.#port;
      }
      this.#server = server;
      this.#port = port;
      return port;
    }
    return null;
  }

  stop(): void {
    for (const c of this.#clients) this.#close(c, WS_CLOSE.normal, 'stopped');
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = null;
    this.#port = null;
    this.#pairing = null;
  }

  dispose(): void {
    this.stop();
  }

  /** A new pairing code; the previous one stops working. */
  pair(now = Date.now()): string {
    const code = newPairingCode();
    this.#pairing = { code, expires: now + PAIRING_TTL_MS, tries: 0 };
    return code;
  }

  /** Send the window's state to every signed-in browser, unless it is what they have. */
  push(window: CompanionWindow): void {
    const text = JSON.stringify({ t: 'state', window } satisfies ServerMessage);
    for (const c of this.#clients) {
      if (!c.authed || c.sent === text) continue;
      c.sent = text;
      this.#write(c, WS_OPCODE.text, text);
    }
  }

  /** Close every browser's connection (they were unpaired). */
  disconnectAll(): void {
    for (const c of this.#clients) this.#close(c, WS_CLOSE.policy, 'unpaired');
  }

  #onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const origin = req.headers.origin;
    const key = req.headers['sec-websocket-key'];
    const ok =
      req.method === 'GET' &&
      req.headers.host === `127.0.0.1:${this.#port}` &&
      typeof origin === 'string' &&
      ORIGIN_RE.test(origin) &&
      (req.headers.upgrade ?? '').toLowerCase() === 'websocket' &&
      req.headers['sec-websocket-version'] === '13' &&
      isWsKey(key);
    if (!ok) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${wsAcceptKey(key)}`, '', ''].join('\r\n'));
    const client: Client = {
      socket,
      reader: new WsReader(MAX_MESSAGE, true),
      origin,
      authed: false,
      timer: setTimeout(() => this.#close(client, WS_CLOSE.policy, 'no sign-in'), AUTH_TIMEOUT_MS),
      sent: null,
      chain: Promise.resolve(),
      closed: false,
    };
    this.#clients.add(client);
    socket.on('data', (chunk: Buffer) => this.#onData(client, chunk));
    socket.on('error', () => this.#drop(client));
    socket.on('close', () => this.#drop(client));
    if (head.length) this.#onData(client, head);
  }

  #onData(c: Client, chunk: Buffer): void {
    if (c.closed) return;
    if (c.authed) {
      clearTimeout(c.timer);
      c.timer = setTimeout(() => this.#close(c, WS_CLOSE.normal, 'idle'), IDLE_TIMEOUT_MS);
    }
    for (const ev of c.reader.push(chunk)) {
      switch (ev.kind) {
        case 'text': {
          const m = parseClientMessage(ev.text);
          c.chain = c.chain.then(() => this.#onMessage(c, m)).catch(() => this.#close(c, WS_CLOSE.policy, 'error'));
          break;
        }
        case 'ping':
          this.#write(c, WS_OPCODE.pong, ev.payload);
          break;
        case 'close':
          this.#close(c, WS_CLOSE.normal, '');
          return;
        case 'pong':
          break;
      }
    }
    if (c.reader.failed) this.#close(c, c.reader.failed.code, c.reader.failed.reason);
  }

  async #onMessage(c: Client, m: ClientMessage | null): Promise<void> {
    if (c.closed) return;
    if (!c.authed) {
      if (m?.t === 'pair') return this.#onPair(c, m);
      if (m?.t === 'hello') return this.#onHello(c, m);
      return this.#close(c, WS_CLOSE.policy, 'sign in first');
    }
    // Unknown messages from a newer browser extension are ignored.
    switch (m?.t) {
      case 'ping':
        return this.#send(c, { t: 'pong' });
      case 'decide':
        return this.#handlers.decide(m.id, m.decision);
      case 'focus':
        return this.#handlers.focus(m.key);
    }
  }

  async #onPair(c: Client, m: Extract<ClientMessage, { t: 'pair' }>): Promise<void> {
    if (m.v !== COMPANION_PROTOCOL) return this.#refuse(c, 'version');
    const p = this.#pairing;
    if (!p || Date.now() > p.expires) {
      this.#pairing = null;
      return this.#refuse(c, 'code');
    }
    if (normalizePairingCode(m.code) !== p.code) {
      if (++p.tries >= PAIRING_MAX_TRIES) this.#pairing = null;
      return this.#refuse(c, 'code');
    }
    this.#pairing = null;
    const token = await this.#auth.issue(c.origin, m.name);
    if (c.closed) return;
    this.#send(c, { t: 'paired', token });
    this.#signedIn(c);
  }

  async #onHello(c: Client, m: Extract<ClientMessage, { t: 'hello' }>): Promise<void> {
    if (m.v !== COMPANION_PROTOCOL) return this.#refuse(c, 'version');
    if (!(await this.#auth.check(m.token, c.origin))) return this.#refuse(c, 'token');
    if (c.closed) return;
    this.#signedIn(c);
  }

  #signedIn(c: Client): void {
    c.authed = true;
    clearTimeout(c.timer);
    c.timer = setTimeout(() => this.#close(c, WS_CLOSE.normal, 'idle'), IDLE_TIMEOUT_MS);
    this.push(this.#handlers.snapshot());
    this.#handlers.onClients?.(this.clientCount);
  }

  #refuse(c: Client, reason: RefusedReason): void {
    this.#send(c, { t: 'refused', reason });
    this.#close(c, WS_CLOSE.policy, reason);
  }

  #send(c: Client, m: ServerMessage): void {
    this.#write(c, WS_OPCODE.text, JSON.stringify(m));
  }

  #write(c: Client, opcode: number, payload: Buffer | string): void {
    if (c.closed) return;
    if (c.socket.writableLength > MAX_BACKLOG) {
      this.#drop(c);
      c.socket.destroy();
      return;
    }
    c.socket.write(encodeFrame(opcode, payload));
  }

  /** Send a close frame, then end the socket once it is written; a client that never lets go is cut off. */
  #close(c: Client, code: number, reason: string): void {
    if (c.closed) return;
    this.#write(c, WS_OPCODE.close, closePayload(code, reason));
    c.socket.end();
    this.#drop(c);
    setTimeout(() => c.socket.destroy(), 1000).unref();
  }

  /** Forget a client; its socket is ended or gone. */
  #drop(c: Client): void {
    if (!this.#clients.delete(c)) return;
    const wasAuthed = c.authed;
    c.closed = true;
    c.authed = false;
    clearTimeout(c.timer);
    if (wasAuthed) this.#handlers.onClients?.(this.clientCount);
  }
}

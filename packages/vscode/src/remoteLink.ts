// The editor's end of the phone remote (protocol in @paneherd/core, remote.ts):
// a WebSocket client for the relay, one RemoteLink per paired phone, and the
// one-time PairingSession behind "Pair a Phone". No vscode imports: these run in
// plain Node for tests.

import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import {
  IMAGE_CHUNK,
  IMAGE_MAX,
  REMOTE_FRAME_MAX,
  REMOTE_PAIRING_TTL_MS,
  REMOTE_PING_MS,
  RemoteChannel,
  WS_CLOSE,
  WS_OPCODE,
  WsReader,
  closePayload,
  encodeFrame,
  fromB64url,
  newSecret,
  pairingUrl,
  parsePhoneMessage,
  parseRelayNotice,
  relaySocketUrl,
  wsAcceptKey,
  type CompanionDecision,
  type CompanionWindow,
  type HistoryReply,
  type HostMessage,
  type OpenError,
  type PhoneMessage,
  type PushSubscriptionKeys,
  type QuestionChoice,
  type RemoteImageType,
} from '@paneherd/core';
import { vapidKeys } from './webPush.ts';

const HANDSHAKE_MS = 15_000;
/** Three missed pongs: the connection is dead even if the socket has not noticed. */
const IDLE_MS = 3 * REMOTE_PING_MS;
const RETRY_MAX_MS = 60_000;
/** Images that came in pieces and wait for their send: a few, for a while, within a total. */
const IMAGES_WAITING_MAX = 8;
const IMAGES_WAITING_BYTES = 4 * IMAGE_MAX;
const IMAGE_WAIT_MS = 5 * 60_000;

export interface RelaySocket {
  send(text: string): void;
  close(): void;
}

interface RelayEvents {
  open(): void;
  text(text: string): void;
  /** Once, however the connection ended (or never started). */
  closed(): void;
}

/** A WebSocket to the relay. Node 20 has no WebSocket client, so this is the small one the companion's frames allow. */
export function connectRelay(url: string, on: RelayEvents): RelaySocket {
  const u = new URL(url);
  const secure = u.protocol === 'wss:';
  const key = randomBytes(16).toString('base64');
  let socket: Duplex | null = null;
  let done = false;
  let timer = setTimeout(() => finish(), HANDSHAKE_MS);
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    socket?.destroy();
    req.destroy();
    on.closed();
  };
  const req = (secure ? https : http).request({
    hostname: u.hostname,
    port: u.port || (secure ? 443 : 80),
    path: u.pathname + u.search,
    headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13', 'User-Agent': 'Paneherd' },
  });
  req.on('upgrade', (res, s, head) => {
    if (done) return void s.destroy();
    if (res.headers['sec-websocket-accept'] !== wsAcceptKey(key)) return void (s.destroy(), finish());
    socket = s;
    const reader = new WsReader(REMOTE_FRAME_MAX, false);
    const read = (chunk: Buffer) => {
      clearTimeout(timer);
      timer = setTimeout(finish, IDLE_MS);
      for (const ev of reader.push(chunk)) {
        if (ev.kind === 'text') on.text(ev.text);
        else if (ev.kind === 'ping') s.write(encodeFrame(WS_OPCODE.pong, ev.payload, true));
        else if (ev.kind === 'close') return finish();
      }
      if (reader.failed) finish();
    };
    s.on('data', read);
    s.on('close', finish);
    s.on('error', finish);
    on.open();
    if (head.length) read(head);
  });
  // Anything but 101: the relay refused (a full room, a bad room).
  req.on('response', (res) => {
    res.resume();
    finish();
  });
  req.on('error', finish);
  req.end();
  return {
    send(text) {
      if (socket && !done) socket.write(encodeFrame(WS_OPCODE.text, text, true));
    },
    close() {
      if (socket && !done) socket.end(encodeFrame(WS_OPCODE.close, closePayload(WS_CLOSE.normal), true));
      finish();
    },
  };
}

/** An image sent with a prompt. */
export interface RemoteImage {
  type: RemoteImageType;
  bytes: Uint8Array;
}

/** An image whose pieces are still coming. */
interface Arriving {
  type: RemoteImageType;
  parts: (Uint8Array | undefined)[];
  got: number;
  size: number;
  since: number;
}

export interface LinkHandlers {
  /** What this window shows now. */
  snapshot(): CompanionWindow;
  /**
   * Answer a permission prompt, a question prompt with its answers, or deny a plan with a note on
   * what to change; false when it is not (or no longer) in the inbox.
   */
  decide(id: string, decision: CompanionDecision, answers?: Record<string, string>, note?: string): boolean;
  /** Type a prompt into panes, with the images it carries; how many took it. */
  send(keys: string[], text: string, images: RemoteImage[]): number | Promise<number>;
  /** Press Enter or Esc for a pane that has a question; false when it has none (any more) or answering is off. */
  answer(pane: string, choice: QuestionChoice): boolean;
  /** A page of a pane's conversation, ending at `before` (default: the newest). */
  history(pane: string, before: number | undefined): Promise<HistoryReply>;
  /** Start a session with an agent and a folder (by id) the window's `launch` offers, a lead session with a goal; the new pane's key, or why there is none. */
  open?(agent: string, folder: string, goal: string | undefined): Promise<{ pane: string; error: null } | { pane: null; error: OpenError }>;
  /** The phone asked to be notified with this subscription, or to stop (null). */
  onPush?(sub: PushSubscriptionKeys | null): void;
  /** Phones connected through this link changed. */
  onPhones?(): void;
}

export type Connect = (url: string, on: RelayEvents) => RelaySocket;

/** One window's connection to one paired phone's room. Reconnects until closed. */
export class RemoteLink {
  readonly #relay: string;
  readonly #secret: string;
  readonly #windowId: string;
  readonly #handlers: LinkHandlers;
  readonly #connect: Connect;
  #channel: RemoteChannel | null = null;
  #socket: RelaySocket | null = null;
  #connected = false;
  #phones = 0;
  #sent: string | null = null;
  #closed = false;
  #retries = 0;
  #retryTimer: NodeJS.Timeout | undefined;
  #pingTimer: NodeJS.Timeout | undefined;
  /** Sealing is async; frames go out in the order they were made. */
  #out: Promise<void> = Promise.resolve();
  /** And are opened in the order they came: a short send would otherwise overtake the image pieces ahead of it. */
  #in: Promise<void> = Promise.resolve();
  readonly #images = new Map<string, Arriving>();
  /** The device's VAPID public key, which the phone subscribes for notifications with. */
  readonly #pushKey: string;

  constructor(relay: string, secret: string, windowId: string, handlers: LinkHandlers, connect: Connect = connectRelay) {
    this.#relay = relay;
    this.#secret = secret;
    this.#windowId = windowId;
    this.#handlers = handlers;
    this.#connect = connect;
    this.#pushKey = vapidKeys(secret).publicKey;
  }

  /** Phones in the room now. */
  get phones(): number {
    return this.#phones;
  }

  async start(): Promise<void> {
    this.#channel = await RemoteChannel.create(this.#secret, 'device');
    if (!this.#closed) this.#open();
  }

  #open(): void {
    const channel = this.#channel!;
    this.#socket = this.#connect(relaySocketUrl(this.#relay, channel.room, 'host'), {
      open: () => {
        this.#connected = true;
        this.#retries = 0;
        this.#pingTimer = setInterval(() => this.#socket?.send('ping'), REMOTE_PING_MS);
      },
      text: (text) => {
        this.#in = this.#in.then(() => this.#onText(text)).catch(() => undefined);
      },
      closed: () => {
        this.#connected = false;
        clearInterval(this.#pingTimer);
        this.#setPhones(0);
        if (this.#closed) return;
        // 1 s, 2 s, 4 s … a minute, with jitter so windows do not all come back at once.
        const delay = Math.min(RETRY_MAX_MS, 1000 * 2 ** this.#retries++) * (0.75 + Math.random() * 0.5);
        this.#retryTimer = setTimeout(() => this.#open(), delay);
      },
    });
  }

  #setPhones(n: number): void {
    if (n === this.#phones) return;
    const more = n > this.#phones;
    this.#phones = n;
    // A phone that just came needs the state; with none there, nothing is sent.
    if (more) this.#sent = null;
    this.#handlers.onPhones?.();
    if (more) this.push(this.#handlers.snapshot());
  }

  async #onText(text: string): Promise<void> {
    const notice = parseRelayNotice(text);
    if (notice) return this.#setPhones(notice.phones);
    const m = parsePhoneMessage(await this.#channel!.open('phone', text));
    if (!m) return;
    switch (m.t) {
      case 'hello':
        this.#sent = null;
        return this.push(this.#handlers.snapshot());
      case 'decide':
        if (m.windowId !== this.#windowId) return;
        return this.#reply({ t: 'ack', ref: m.ref, ok: this.#handlers.decide(m.id, m.decision, m.answers, m.note), count: 1 });
      case 'image':
        if (m.windowId !== this.#windowId) return;
        return this.#onImage(m);
      case 'push':
        return this.#handlers.onPush?.(m.sub);
      case 'send': {
        if (m.windowId !== this.#windowId) return;
        const images = (m.images ?? []).map((id) => this.#takeImage(id));
        // A piece went missing on the way (a dropped connection): nothing is typed without its image.
        if (images.includes(null)) return this.#reply({ t: 'ack', ref: m.ref, ok: false, count: 0 });
        let count = 0;
        try {
          count = await this.#handlers.send(m.keys, m.text, images as RemoteImage[]);
        } catch {
          // Could not save an image: nothing was typed.
        }
        return this.#reply({ t: 'ack', ref: m.ref, ok: count > 0, count });
      }
      case 'answer':
        if (m.windowId !== this.#windowId) return;
        return this.#reply({ t: 'ack', ref: m.ref, ok: this.#handlers.answer(m.pane, m.choice), count: 1 });
      case 'open': {
        if (m.windowId !== this.#windowId || !this.#handlers.open) return;
        let r: Awaited<ReturnType<NonNullable<LinkHandlers['open']>>>;
        try {
          r = await this.#handlers.open(m.agent, m.folder, m.goal);
        } catch {
          r = { pane: null, error: 'failed' };
        }
        return this.#reply({ t: 'opened', ref: m.ref, ...r });
      }
      case 'history': {
        if (m.windowId !== this.#windowId) return;
        let reply: HistoryReply;
        try {
          reply = await this.#handlers.history(m.pane, m.before);
        } catch {
          // Unreadable just now (removed, locked): the phone asks again.
          reply = { agent: null, items: [], cursor: 0, more: false, reason: 'none' };
        }
        return this.#reply({ t: 'history', ref: m.ref, windowId: m.windowId, pane: m.pane, ...reply });
      }
    }
  }

  #onImage(m: Extract<PhoneMessage, { t: 'image' }>): void {
    const now = Date.now();
    for (const [id, a] of this.#images) if (now - a.since > IMAGE_WAIT_MS) this.#images.delete(id);
    let a = this.#images.get(m.id);
    if (a && (a.type !== m.type || a.parts.length !== m.total)) return void this.#images.delete(m.id);
    if (!a) {
      a = { type: m.type, parts: new Array(m.total).fill(undefined), got: 0, size: 0, since: now };
      this.#images.set(m.id, a);
    }
    const bytes = fromB64url(m.data);
    if (!bytes || bytes.length > IMAGE_CHUNK || a.parts[m.seq]) return;
    a.parts[m.seq] = bytes;
    a.got++;
    a.size += bytes.length;
    if (a.size > IMAGE_MAX) return void this.#images.delete(m.id);
    // Over the limits, the oldest images go first (Maps keep insertion order).
    let total = 0;
    for (const x of this.#images.values()) total += x.size;
    for (const [id, x] of this.#images) {
      if (this.#images.size <= IMAGES_WAITING_MAX && total <= IMAGES_WAITING_BYTES) break;
      this.#images.delete(id);
      total -= x.size;
    }
  }

  /** A whole image, once, or null when it never came in full. */
  #takeImage(id: string): RemoteImage | null {
    const a = this.#images.get(id);
    this.#images.delete(id);
    if (!a || a.got !== a.parts.length) return null;
    const bytes = new Uint8Array(a.size);
    let at = 0;
    for (const p of a.parts) {
      bytes.set(p!, at);
      at += p!.length;
    }
    return { type: a.type, bytes };
  }

  /** Send the window's state to the phones, unless they have it already. */
  push(window: CompanionWindow): void {
    if (!this.#phones || !this.#connected) return;
    const text = JSON.stringify(window);
    if (text === this.#sent) return;
    this.#sent = text;
    // This end saves images sent with a prompt and can notify the phone; an editor before 0.10 can do neither.
    this.#reply({ t: 'state', window: { ...window, images: true, answers: true, pushKey: this.#pushKey } });
  }

  #reply(m: HostMessage): void {
    const channel = this.#channel;
    const socket = this.#socket;
    if (!channel || !socket) return;
    this.#out = this.#out.then(async () => socket.send(await channel.seal('host', m))).catch(() => undefined);
  }

  /** Stop for good; the phones hear that this window went away. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    clearInterval(this.#pingTimer);
    if (this.#connected && this.#phones) this.#reply({ t: 'gone', windowId: this.#windowId });
    await this.#out;
    this.#socket?.close();
  }
}

export interface PairingRequest {
  name: string;
  secret: string;
}

export interface Pairing {
  /** What the QR code carries. */
  url: string;
  expires: number;
  /** The phone that was let in, or null (refused, expired, cancelled, connection lost). */
  done: Promise<PairingRequest | null>;
  cancel(): void;
}

/**
 * Waits in a fresh pairing room for one phone, asks `allow`, and answers it. The
 * pairing secret works once: whatever the answer, the room is left afterwards.
 */
export async function startPairing(relay: string, page: string, allow: (name: string) => Promise<boolean>, connect: Connect = connectRelay, ttl = REMOTE_PAIRING_TTL_MS): Promise<Pairing> {
  const secret = newSecret();
  const channel = await RemoteChannel.create(secret, 'pair');
  let resolve!: (r: PairingRequest | null) => void;
  const done = new Promise<PairingRequest | null>((r) => (resolve = r));
  let settled = false;
  let asking = false;
  let ping: NodeJS.Timeout | undefined;
  const finish = (r: PairingRequest | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearInterval(ping);
    // Let the answer reach the phone before leaving.
    setTimeout(() => socket.close(), 500);
    resolve(r);
  };
  const timer = setTimeout(() => finish(null), ttl);
  const socket = connect(relaySocketUrl(relay, channel.room, 'host'), {
    open: () => {
      ping = setInterval(() => socket.send('ping'), REMOTE_PING_MS);
    },
    text: async (text) => {
      if (asking || settled) return;
      const m = parsePhoneMessage(await channel.open('phone', text));
      if (m?.t !== 'pair' || asking || settled) return;
      asking = true;
      // A dialog that could not be shown is a refusal, so the phone does not wait out the code.
      const ok = await allow(m.name).catch(() => false);
      if (settled) return;
      socket.send(await channel.seal('host', { t: ok ? 'paired' : 'refused' }));
      finish(ok ? { name: m.name, secret: m.secret } : null);
    },
    closed: () => finish(null),
  });
  return { url: pairingUrl(secret, page, relay), expires: Date.now() + ttl, done, cancel: () => finish(null) };
}

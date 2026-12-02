// Just enough RFC 6455 for the companion server: the handshake's accept key, and
// frames in both directions. Clients mask what they send; servers do not.
// Only text messages are used; binary data is a protocol error here.

import { createHash, randomBytes } from 'node:crypto';

export const WS_OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

/** Close codes this module reports. */
export const WS_CLOSE = { normal: 1000, protocol: 1002, unsupported: 1003, invalidText: 1007, policy: 1008, tooBig: 1009 } as const;

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Sec-WebSocket-Accept for a client's Sec-WebSocket-Key. */
export function wsAcceptKey(key: string): string {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/** A client key must be 16 random bytes in base64. */
export function isWsKey(key: unknown): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(key);
}

/** One frame; `mask` makes it a client frame. */
export function encodeFrame(opcode: number, payload: Buffer | string, mask = false): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const len = data.length;
  const ext = len < 126 ? 0 : len < 0x10000 ? 2 : 8;
  const head = Buffer.alloc(2 + ext + (mask ? 4 : 0));
  head[0] = 0x80 | opcode;
  head[1] = (mask ? 0x80 : 0) | (ext === 0 ? len : ext === 2 ? 126 : 127);
  if (ext === 2) head.writeUInt16BE(len, 2);
  if (ext === 8) head.writeBigUInt64BE(BigInt(len), 2);
  if (!mask) return Buffer.concat([head, data]);
  const key = randomBytes(4);
  key.copy(head, 2 + ext);
  const out = Buffer.from(data);
  for (let i = 0; i < out.length; i++) out[i]! ^= key[i & 3]!;
  return Buffer.concat([head, out]);
}

/** A close frame's payload: the code, then an optional reason. */
export function closePayload(code: number, reason = ''): Buffer {
  const r = Buffer.from(reason, 'utf8').subarray(0, 123);
  const b = Buffer.alloc(2 + r.length);
  b.writeUInt16BE(code, 0);
  r.copy(b, 2);
  return b;
}

export type WsEvent = { kind: 'text'; text: string } | { kind: 'ping'; payload: Buffer } | { kind: 'pong' } | { kind: 'close'; code: number | null };

/** Why the reader gave up; the connection should close with `code`. */
export interface WsFailure {
  code: number;
  reason: string;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Turns received bytes into messages. `maxMessage` bounds a message (all its
 * fragments together); a frame header that announces more fails before any of
 * it is buffered. `masked` says which side this reads: true on a server, where
 * every client frame must be masked.
 */
export class WsReader {
  #buf: Buffer = Buffer.alloc(0);
  #fragments: Buffer[] = [];
  #fragmentBytes = 0;
  #inMessage = false;
  readonly #maxMessage: number;
  readonly #masked: boolean;
  failed: WsFailure | null = null;

  constructor(maxMessage: number, masked: boolean) {
    this.#maxMessage = maxMessage;
    this.#masked = masked;
  }

  /** Messages completed by this chunk. After a failure, nothing more is read. */
  push(chunk: Buffer): WsEvent[] {
    const out: WsEvent[] = [];
    if (this.failed) return out;
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    for (;;) {
      const ev = this.#next();
      if (ev === undefined) break;
      if (ev) out.push(ev);
      if (this.failed) break;
    }
    return out;
  }

  #fail(code: number, reason: string): null {
    this.failed = { code, reason };
    this.#buf = Buffer.alloc(0);
    this.#fragments = [];
    return null;
  }

  /** The next event; null for a frame that completes nothing; undefined when more bytes are needed. */
  #next(): WsEvent | null | undefined {
    const b = this.#buf;
    if (b.length < 2) return undefined;
    const fin = (b[0]! & 0x80) !== 0;
    if (b[0]! & 0x70) return this.#fail(WS_CLOSE.protocol, 'reserved bits');
    const opcode = b[0]! & 0x0f;
    const isMasked = (b[1]! & 0x80) !== 0;
    if (isMasked !== this.#masked) return this.#fail(WS_CLOSE.protocol, this.#masked ? 'unmasked client frame' : 'masked server frame');
    let len = b[1]! & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) return undefined;
      len = b.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (b.length < 10) return undefined;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(this.#maxMessage)) return this.#fail(WS_CLOSE.tooBig, 'message too big');
      len = Number(big);
      offset = 10;
    }
    const control = opcode >= 0x8;
    if (control && (!fin || len > 125)) return this.#fail(WS_CLOSE.protocol, 'bad control frame');
    if (!control && this.#fragmentBytes + len > this.#maxMessage) return this.#fail(WS_CLOSE.tooBig, 'message too big');
    const maskBytes = isMasked ? 4 : 0;
    if (b.length < offset + maskBytes + len) return undefined;
    const payload = Buffer.from(b.subarray(offset + maskBytes, offset + maskBytes + len));
    if (isMasked) {
      const key = b.subarray(offset, offset + 4);
      for (let i = 0; i < payload.length; i++) payload[i]! ^= key[i & 3]!;
    }
    this.#buf = b.subarray(offset + maskBytes + len);

    switch (opcode) {
      case WS_OPCODE.close:
        if (payload.length === 1) return this.#fail(WS_CLOSE.protocol, 'bad close frame');
        return { kind: 'close', code: payload.length >= 2 ? payload.readUInt16BE(0) : null };
      case WS_OPCODE.ping:
        return { kind: 'ping', payload };
      case WS_OPCODE.pong:
        return { kind: 'pong' };
      case WS_OPCODE.text:
      case WS_OPCODE.continuation: {
        if ((opcode === WS_OPCODE.text) === this.#inMessage) return this.#fail(WS_CLOSE.protocol, 'bad fragment');
        this.#fragments.push(payload);
        this.#fragmentBytes += payload.length;
        this.#inMessage = !fin;
        if (!fin) return null;
        const whole = Buffer.concat(this.#fragments);
        this.#fragments = [];
        this.#fragmentBytes = 0;
        try {
          return { kind: 'text', text: utf8.decode(whole) };
        } catch {
          return this.#fail(WS_CLOSE.invalidText, 'invalid UTF-8');
        }
      }
      case WS_OPCODE.binary:
        return this.#fail(WS_CLOSE.unsupported, 'binary message');
      default:
        return this.#fail(WS_CLOSE.protocol, 'unknown opcode');
    }
  }
}

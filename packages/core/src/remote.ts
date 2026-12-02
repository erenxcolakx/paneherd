// The phone remote. A phone and the editor windows meet in a room on a relay
// (packages/relay) that forwards text frames between the two sides and can read
// none of them: every message is sealed with AES-GCM under a key only the phone
// and the editor have.
//
// Pairing. "Pair a Phone" makes a one-time pairing secret and shows it in a QR
// code, as the fragment of REMOTE_PAGE_URL (a fragment never reaches a server).
// The editor waits in the pairing room for five minutes. The phone joins it,
// makes its own device secret and sends it with a name; the editor asks the user,
// keeps the device secret, and from then on every window meets that phone in the
// device's own room. A screenshot of the QR code is worthless once used or
// expired, and each phone can be disconnected on its own.
//
//   phone -> editor   { t: 'pair', name, secret }               pairing room only
//                     { t: 'hello' }                            send me your state
//                     { t: 'decide', ref, windowId, id, decision, answers?, note? }  answers: for a question prompt; note: why a plan is denied
//                     { t: 'send', ref, windowId, keys, text, images? }  type a prompt into panes
//                     { t: 'answer', ref, windowId, pane, choice }       Enter or Esc for a pane that has a question
//                     { t: 'history', ref, windowId, pane, before? }
//                     { t: 'open', ref, windowId, agent, folder, goal? }  start a session in a new pane;
//                                                               with a goal, a lead session (agent is claude)
//                     { t: 'image', windowId, id, seq, total, type, data }  a piece of an image for a send
//                     { t: 'push', sub }                        notify me here (sub), or stop (null)
//   editor -> phone   { t: 'paired' } | { t: 'refused' }         pairing room only
//                     { t: 'state', window }                    after hello, then on change
//                     { t: 'gone', windowId }                   the window closed
//                     { t: 'ack', ref, ok, count }              how a decide or send went
//                     { t: 'opened', ref, pane, error }         the new pane's key, or why there is none
//                     { t: 'history', ref, windowId, pane, agent, items, cursor, more, reason }
//
// A window that starts sessions says so with `launch` in its state: its agents,
// and its folders by id. `open` names one of each, and nothing else opens.
// `launch.lead` says the window starts lead sessions too; an `open` with a goal asks for one.
//
// History is a pane's recent conversation, read from the agent's own session
// file (history.ts), a page at a time from the end. The phone names a pane of
// that window, never a file. `cursor` is where the page starts in the file; the
// phone passes it back as `before` for the page ahead of it. Pages are kept well
// under REMOTE_FRAME_MAX: text is clipped per item and the page by its size.
//
// An image goes ahead of the send that names it, to each window the send is for,
// in pieces of IMAGE_CHUNK bytes so each sealed frame stays under
// REMOTE_FRAME_MAX. The editor saves it next to the pane's project and adds its path to the
// prompt: a terminal takes only text, and the agents read an image from a path.
// A window that can take images says so with `images: true` in its state.
//
// Notifications. A window that can notify the phone puts `pushKey` in its state:
// the device's VAPID public key, the same in every window (it comes from the device
// secret). The phone subscribes with its browser's push service under that key and
// sends the subscription; the editor then posts notifications to the push service
// itself, encrypted for the phone (Web Push), and the relay is not involved.
//
// The relay adds plaintext notices of its own, { t: 'peers', hosts, phones }, and
// answers the text "ping" with "pong". Sealed frames are { c: base64url(iv | ciphertext) }.
//
// Runs in Node, in browsers and in Workers: WebCrypto only, no Node imports.

import { parseWindow, type CompanionDecision, type CompanionWindow } from './companion.ts';

export const REMOTE_VERSION = 1;
export const REMOTE_RELAY_URL = 'wss://relay.paneherd.com';
export const REMOTE_PAGE_URL = 'https://paneherd.com/remote';
export const REMOTE_PAIRING_TTL_MS = 5 * 60_000;
/** Both sides ping the relay this often; the relay answers without waking the room. */
export const REMOTE_PING_MS = 25_000;
/** Largest frame either side sends or the relay forwards. */
export const REMOTE_FRAME_MAX = 512 * 1024;
export const REMOTE_PROMPT_MAX = 8000;
export const REMOTE_NAME_MAX = 60;
/**
 * Longest text of a history item, by kind. A message is shown whole on the
 * phone; a page still keeps to its byte budget, and one item of the longest
 * kind, sealed, stays well under REMOTE_FRAME_MAX.
 */
export const HISTORY_TEXT_MAX: Readonly<Record<HistoryKind, number>> = { user: 16_000, assistant: 32_000, tool: 200 };
/** Most items in one history page. */
export const HISTORY_ITEMS_MAX = 200;
/** Largest image a prompt carries, after the phone has scaled it down. */
export const IMAGE_MAX = 4 * 1024 * 1024;
/** Bytes of image in one message: sealed, that is about 350 KB of frame. */
export const IMAGE_CHUNK = 192 * 1024;
export const IMAGE_CHUNKS_MAX = Math.ceil(IMAGE_MAX / IMAGE_CHUNK);
export const IMAGES_PER_PROMPT = 4;
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
export type RemoteImageType = (typeof IMAGE_TYPES)[number];
/** A sealed message older or newer than this is dropped, as is one seen before. */
const FRESH_MS = 5 * 60_000;

type Key = Awaited<ReturnType<typeof crypto.subtle.deriveKey>>;

export type RemoteRole = 'host' | 'phone';
export type RemotePurpose = 'pair' | 'device';

export type HistoryKind = 'user' | 'assistant' | 'tool';

/** One step of a conversation: a prompt, a reply, or a tool call in one line. */
export interface HistoryItem {
  kind: HistoryKind;
  text: string;
  /** ms since epoch, when the agent recorded it. */
  time?: number;
  /** Byte offset of the line it came from: orders items and joins pages. */
  at: number;
}

/** Why a history reply has no items: the agent keeps no history Paneherd reads, no session file yet, or no such pane. */
export type HistoryReason = 'agent' | 'none' | 'gone';

export interface HistoryReply {
  /** The pane's agent, as people call it (Claude Code, Codex …); null when the pane is gone. */
  agent: string | null;
  /** Oldest first. */
  items: HistoryItem[];
  cursor: number;
  /** There is more before `cursor`. */
  more: boolean;
  reason: HistoryReason | null;
}

/** What the phone presses for a pane's question dialog: Enter takes the option it highlights, Esc cancels. */
export type QuestionChoice = 'accept' | 'cancel';
export const QUESTION_CHOICES: readonly QuestionChoice[] = ['accept', 'cancel'];

/** Why no pane opened: the free plan's limit, a folder or agent the window no longer offers, lead sessions not on offer, or the agent did not start. */
export type OpenError = 'limit' | 'folder' | 'agent' | 'lead' | 'failed';
export const OPEN_ERRORS: readonly OpenError[] = ['limit', 'folder', 'agent', 'lead', 'failed'];

export type PhoneMessage =
  | { t: 'pair'; name: string; secret: string }
  | { t: 'hello' }
  | { t: 'decide'; ref: string; windowId: string; id: string; decision: CompanionDecision; answers?: Record<string, string>; note?: string }
  | { t: 'send'; ref: string; windowId: string; keys: string[]; text: string; images?: string[] }
  | { t: 'history'; ref: string; windowId: string; pane: string; before?: number }
  | { t: 'answer'; ref: string; windowId: string; pane: string; choice: QuestionChoice }
  | { t: 'open'; ref: string; windowId: string; agent: string; folder: string; goal?: string }
  | { t: 'image'; windowId: string; id: string; seq: number; total: number; type: RemoteImageType; data: string }
  | { t: 'push'; sub: PushSubscriptionKeys | null };

export type HostMessage =
  | { t: 'paired' }
  | { t: 'refused' }
  | { t: 'state'; window: CompanionWindow }
  | { t: 'gone'; windowId: string }
  | { t: 'ack'; ref: string; ok: boolean; count: number }
  | { t: 'opened'; ref: string; pane: string | null; error: OpenError | null }
  | ({ t: 'history'; ref: string; windowId: string; pane: string } & HistoryReply);

export type RelayNotice = { t: 'peers'; hosts: number; phones: number };

/** A browser's push subscription, as the editor needs it to notify that phone. */
export interface PushSubscriptionKeys {
  endpoint: string;
  /** The browser's P-256 public key, base64url (65 bytes uncompressed). */
  p256dh: string;
  /** The browser's auth secret, base64url (16 bytes). */
  auth: string;
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

export function toB64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** An image's bytes as the `data` of its image messages, in order. */
export function imageChunks(bytes: Uint8Array): string[] {
  const out: string[] = [];
  for (let at = 0; at < bytes.length; at += IMAGE_CHUNK) out.push(toB64url(bytes.subarray(at, at + IMAGE_CHUNK)));
  return out;
}

/** 32 random bytes: a pairing or device secret. */
export function newSecret(): string {
  return toB64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function isSecret(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
}

/** What the relay calls a room: 43 base64url characters. */
export function isRoom(v: unknown): v is string {
  return isSecret(v);
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** The relay room for a secret: a hash, so the relay never learns the secret. */
export async function roomFor(secret: string, purpose: RemotePurpose): Promise<string> {
  const bytes = fromB64url(secret);
  if (!bytes || bytes.length !== 32) throw new Error('not a remote secret');
  const label = enc.encode(`paneherd-remote/${REMOTE_VERSION}/room/${purpose}/`);
  const all = new Uint8Array(label.length + bytes.length);
  all.set(label);
  all.set(bytes, label.length);
  return toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', all)));
}

/** The pairing link a QR code carries. */
export function pairingUrl(secret: string, page = REMOTE_PAGE_URL, relay = REMOTE_RELAY_URL): string {
  const params = new URLSearchParams({ p: secret });
  if (relay !== REMOTE_RELAY_URL) params.set('relay', relay);
  return `${page}#${params.toString()}`;
}

/** The relay URL a side connects to. */
export function relaySocketUrl(relay: string, room: string, role: RemoteRole): string {
  return `${relay.replace(/\/+$/, '')}/v${REMOTE_VERSION}/${room}?role=${role}`;
}

// ---------------------------------------------------------------------------
// Sealing
// ---------------------------------------------------------------------------

/** One room's key, and the messages already seen there (to drop replays). */
export class RemoteChannel {
  readonly room: string;
  readonly #key: Key;
  readonly #seen = new Map<string, number>();
  readonly #now: () => number;

  private constructor(room: string, key: Key, now: () => number) {
    this.room = room;
    this.#key = key;
    this.#now = now;
  }

  static async create(secret: string, purpose: RemotePurpose, now: () => number = Date.now): Promise<RemoteChannel> {
    const bytes = fromB64url(secret);
    if (!bytes || bytes.length !== 32) throw new Error('not a remote secret');
    const base = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode(`paneherd-remote/${REMOTE_VERSION}/key/${purpose}`) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    return new RemoteChannel(await roomFor(secret, purpose), key, now);
  }

  /** The additional data binds a message to this room and to the side that sent it. */
  #aad(from: RemoteRole): Uint8Array<ArrayBuffer> {
    return new Uint8Array(enc.encode(`paneherd-remote/${REMOTE_VERSION}/${this.room}/${from}`));
  }

  /** A text frame for the relay. */
  async seal(from: RemoteRole, message: PhoneMessage | HostMessage): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = enc.encode(JSON.stringify({ n: toB64url(crypto.getRandomValues(new Uint8Array(12))), ts: this.#now(), m: message }));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.#aad(from) }, this.#key, body));
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv);
    out.set(ct, iv.length);
    return JSON.stringify({ c: toB64url(out) });
  }

  /**
   * The message in a frame `from` that side, or null: not sealed, sealed under
   * another key or by the other side, stale, or seen already.
   */
  async open(from: RemoteRole, frame: string): Promise<unknown> {
    const c = sealedPart(frame);
    if (!c) return null;
    const bytes = fromB64url(c);
    if (!bytes || bytes.length < 12 + 16) return null;
    let plain: ArrayBuffer;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: this.#aad(from) }, this.#key, bytes.subarray(12));
    } catch {
      return null;
    }
    let body: unknown;
    try {
      body = JSON.parse(dec.decode(plain));
    } catch {
      return null;
    }
    if (!body || typeof body !== 'object') return null;
    const { n, ts, m } = body as { n?: unknown; ts?: unknown; m?: unknown };
    const now = this.#now();
    if (typeof n !== 'string' || typeof ts !== 'number' || Math.abs(now - ts) > FRESH_MS) return null;
    for (const [k, at] of this.#seen) if (now - at > 2 * FRESH_MS) this.#seen.delete(k);
    if (this.#seen.has(n)) return null;
    this.#seen.set(n, now);
    return m;
  }
}

/** The sealed part of a frame, or null for anything else (a relay notice, "pong"). */
function sealedPart(frame: string): string | null {
  if (!frame.startsWith('{"c":')) return null;
  try {
    const v = JSON.parse(frame) as { c?: unknown };
    return typeof v.c === 'string' ? v.c : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
const DECISIONS: readonly CompanionDecision[] = ['allow', 'always', 'deny'];
/** Pane keys are UUIDs; the phone only ever names one the window sent it. */
const isPaneKey = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(v);
/** A byte offset into a session file. */
const isOffset = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
/** An image's id, made by the phone. */
const isImageId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
/** Base64url of at most IMAGE_CHUNK bytes. */
const CHUNK_CHARS_MAX = Math.ceil((IMAGE_CHUNK * 4) / 3);
const HISTORY_KINDS: readonly HistoryKind[] = ['user', 'assistant', 'tool'];
const HISTORY_REASONS: readonly HistoryReason[] = ['agent', 'none', 'gone'];

/** A relay notice, or null. */
export function parseRelayNotice(frame: string): RelayNotice | null {
  if (!frame.startsWith('{"t":"peers"')) return null;
  try {
    const v = JSON.parse(frame) as Obj;
    return Number.isInteger(v.hosts) && Number.isInteger(v.phones) ? { t: 'peers', hosts: v.hosts as number, phones: v.phones as number } : null;
  } catch {
    return null;
  }
}

/** A phone's message, opened, or null. Text is cut to its limits, never trusted beyond them. */
export function parsePhoneMessage(v: unknown): PhoneMessage | null {
  const m = obj(v);
  if (!m) return null;
  switch (m.t) {
    case 'pair':
      return typeof m.name === 'string' && isSecret(m.secret) ? { t: 'pair', name: cleanName(m.name), secret: m.secret } : null;
    case 'hello':
      return { t: 'hello' };
    case 'decide': {
      if (!isId(m.ref) || !isId(m.windowId) || !isId(m.id) || !DECISIONS.includes(m.decision as CompanionDecision)) return null;
      const d = { t: 'decide' as const, ref: m.ref, windowId: m.windowId, id: m.id, decision: m.decision as CompanionDecision };
      if (m.note !== undefined) {
        // What to change in a plan: only with a deny, and only text that says something.
        if (d.decision !== 'deny' || m.answers !== undefined || typeof m.note !== 'string' || !m.note.trim()) return null;
        return { ...d, note: m.note.slice(0, REMOTE_PROMPT_MAX) };
      }
      if (m.answers === undefined) return d;
      const answers = parseAnswers(m.answers);
      return answers && d.decision === 'allow' ? { ...d, answers } : null;
    }
    case 'send': {
      if (!isId(m.ref) || !isId(m.windowId) || typeof m.text !== 'string' || !Array.isArray(m.keys)) return null;
      const keys = m.keys.filter(isId).slice(0, 100);
      const text = m.text.slice(0, REMOTE_PROMPT_MAX);
      if (m.images === undefined) return keys.length && text.trim() ? { t: 'send', ref: m.ref, windowId: m.windowId, keys, text } : null;
      if (!Array.isArray(m.images) || m.images.length > IMAGES_PER_PROMPT || !m.images.every(isImageId)) return null;
      const images = [...new Set(m.images as string[])];
      return keys.length && (text.trim() || images.length) ? { t: 'send', ref: m.ref, windowId: m.windowId, keys, text, images } : null;
    }
    case 'image': {
      if (!isId(m.windowId) || !isImageId(m.id) || !IMAGE_TYPES.includes(m.type as RemoteImageType)) return null;
      if (!Number.isInteger(m.total) || (m.total as number) < 1 || (m.total as number) > IMAGE_CHUNKS_MAX) return null;
      if (!Number.isInteger(m.seq) || (m.seq as number) < 0 || (m.seq as number) >= (m.total as number)) return null;
      if (typeof m.data !== 'string' || !m.data || m.data.length > CHUNK_CHARS_MAX || !/^[A-Za-z0-9_-]+$/.test(m.data)) return null;
      return { t: 'image', windowId: m.windowId, id: m.id, seq: m.seq as number, total: m.total as number, type: m.type as RemoteImageType, data: m.data };
    }
    case 'push': {
      if (m.sub === null) return { t: 'push', sub: null };
      const sub = parseSubscription(m.sub);
      return sub ? { t: 'push', sub } : null;
    }
    case 'answer':
      return isId(m.ref) && isId(m.windowId) && isPaneKey(m.pane) && QUESTION_CHOICES.includes(m.choice as QuestionChoice)
        ? { t: 'answer', ref: m.ref, windowId: m.windowId, pane: m.pane, choice: m.choice as QuestionChoice }
        : null;
    case 'open': {
      if (!isId(m.ref) || !isId(m.windowId) || !isId(m.agent) || !isId(m.folder)) return null;
      const open = { t: 'open', ref: m.ref, windowId: m.windowId, agent: m.agent, folder: m.folder } as const;
      if (m.goal === undefined) return open;
      const goal = typeof m.goal === 'string' ? m.goal.slice(0, REMOTE_PROMPT_MAX).trim() : '';
      return goal ? { ...open, goal } : null;
    }
    case 'history': {
      if (!isId(m.ref) || !isId(m.windowId) || !isPaneKey(m.pane)) return null;
      if (m.before === undefined || m.before === null) return { t: 'history', ref: m.ref, windowId: m.windowId, pane: m.pane };
      return isOffset(m.before) ? { t: 'history', ref: m.ref, windowId: m.windowId, pane: m.pane, before: m.before } : null;
    }
    default:
      return null;
  }
}

/** A question prompt's answers: its question texts -> the chosen labels or typed text, a few and each within a prompt's length. */
function parseAnswers(v: unknown): Record<string, string> | null {
  const a = obj(v);
  if (!a) return null;
  const entries = Object.entries(a);
  if (!entries.length || entries.length > 4) return null;
  for (const [q, text] of entries) if (!q || q.length > REMOTE_PROMPT_MAX || typeof text !== 'string' || !text.trim() || text.length > REMOTE_PROMPT_MAX) return null;
  return Object.fromEntries(entries) as Record<string, string>;
}

/** An editor window's message, opened, or null. */
export function parseHostMessage(v: unknown): HostMessage | null {
  const m = obj(v);
  if (!m) return null;
  switch (m.t) {
    case 'paired':
    case 'refused':
      return { t: m.t };
    case 'state': {
      const window = parseWindow(m.window);
      return window ? { t: 'state', window } : null;
    }
    case 'gone':
      return isId(m.windowId) ? { t: 'gone', windowId: m.windowId } : null;
    case 'ack':
      return isId(m.ref) && typeof m.ok === 'boolean' && Number.isInteger(m.count) ? { t: 'ack', ref: m.ref, ok: m.ok, count: m.count as number } : null;
    case 'opened':
      if (!isId(m.ref) || !(m.pane === null || isPaneKey(m.pane)) || !(m.error === null || OPEN_ERRORS.includes(m.error as OpenError))) return null;
      return { t: 'opened', ref: m.ref, pane: m.pane, error: m.error as OpenError | null };
    case 'history': {
      if (!isId(m.ref) || !isId(m.windowId) || !isPaneKey(m.pane) || !isOffset(m.cursor) || typeof m.more !== 'boolean') return null;
      if (!(m.agent === null || (typeof m.agent === 'string' && m.agent.length <= REMOTE_NAME_MAX))) return null;
      if (!(m.reason === null || HISTORY_REASONS.includes(m.reason as HistoryReason))) return null;
      if (!Array.isArray(m.items) || m.items.length > HISTORY_ITEMS_MAX) return null;
      const items: HistoryItem[] = [];
      for (const v of m.items) {
        const item = parseHistoryItem(v);
        if (!item) return null;
        items.push(item);
      }
      return { t: 'history', ref: m.ref, windowId: m.windowId, pane: m.pane, agent: m.agent, items, cursor: m.cursor, more: m.more, reason: m.reason as HistoryReason | null };
    }
    default:
      return null;
  }
}

function parseHistoryItem(v: unknown): HistoryItem | null {
  const i = obj(v);
  if (!i || !HISTORY_KINDS.includes(i.kind as HistoryKind) || !isOffset(i.at)) return null;
  const kind = i.kind as HistoryKind;
  if (typeof i.text !== 'string' || i.text.length > HISTORY_TEXT_MAX[kind]) return null;
  if (i.time === undefined) return { kind, text: i.text, at: i.at };
  return typeof i.time === 'number' && Number.isFinite(i.time) ? { kind, text: i.text, time: i.time, at: i.at } : null;
}

/** Push services browsers hand out endpoints for. The editor posts to no other host. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

export function isPushEndpoint(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 1000) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && PUSH_HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
}

/** A subscription a phone sent, or null. */
export function parseSubscription(v: unknown): PushSubscriptionKeys | null {
  const s = obj(v);
  if (!s || !isPushEndpoint(s.endpoint) || typeof s.p256dh !== 'string' || typeof s.auth !== 'string') return null;
  const key = fromB64url(s.p256dh);
  const secret = fromB64url(s.auth);
  if (key?.length !== 65 || key[0] !== 4 || secret?.length !== 16) return null;
  return { endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth };
}

/** A device name to show: printable, one line, short. */
export function cleanName(s: string): string {
  const one = s.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (one || 'Phone').slice(0, REMOTE_NAME_MAX);
}

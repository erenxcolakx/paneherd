// Full-text search over the conversation text of Claude Code transcripts.
//
// Transcripts are mostly tool output (a 100 MB file can hold well under 1 MB of
// conversation), and scanning them all takes seconds. So the human and assistant
// text of each transcript is extracted once and kept in memory, and searches run
// over that. Transcripts are append-only JSONL: a grown file is read from the end
// of its last complete line, and a file that shrank is read again from the start.
// Nothing is written to disk.

import { open } from 'node:fs/promises';
import { assistantText, entryTime, humanText, parseLine, type TranscriptFile } from './transcript.ts';

export interface Message {
  role: 'user' | 'assistant';
  text: string;
  /** ms since epoch, or null when the entry had no timestamp. */
  time: number | null;
}

export interface ContentHit {
  role: 'user' | 'assistant';
  time: number | null;
  /** Whitespace-collapsed context around the first match in the message. */
  before: string;
  match: string;
  after: string;
}

/**
 * Letters a user may type without Turkish diacritics, or with the other case of a
 * dotted/dotless i. Case-insensitive `u` matching cannot fold these: Unicode simple
 * case folding keeps İ and ı apart from i and I.
 */
const LOOSE: Record<string, string> = {
  i: '[iIıİ]', ı: '[iIıİ]', I: '[iIıİ]', İ: '[iIıİ]',
  c: '[cç]', ç: '[cç]', C: '[cç]', Ç: '[cç]',
  g: '[gğ]', ğ: '[gğ]', G: '[gğ]', Ğ: '[gğ]',
  o: '[oö]', ö: '[oö]', O: '[oö]', Ö: '[oö]',
  s: '[sş]', ş: '[sş]', S: '[sş]', Ş: '[sş]',
  u: '[uü]', ü: '[uü]', U: '[uü]', Ü: '[uü]',
};

export const MIN_QUERY_CHARS = 2;

/**
 * Case-insensitive matcher for a search box query, or null when it is too short.
 * Runs of whitespace match any whitespace, so a phrase still matches across line breaks.
 */
export function contentMatcher(query: string): RegExp | null {
  const q = query.trim();
  if ([...q].length < MIN_QUERY_CHARS) return null;
  let src = '';
  for (const ch of q) {
    if (/\s/u.test(ch)) {
      if (!src.endsWith('\\s+')) src += '\\s+';
    } else {
      // Only syntax characters and '/' may be escaped under the `u` flag.
      src += LOOSE[ch] ?? ch.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
    }
  }
  return new RegExp(src, 'iu');
}

const BEFORE = 50;
const AFTER = 90;

function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ');
}

/** The first match in each message, in conversation order, plus how many messages matched. */
export function findHits(messages: readonly Message[], re: RegExp, max: number): { hits: ContentHit[]; count: number } {
  const hits: ContentHit[] = [];
  let count = 0;
  for (const m of messages) {
    const found = re.exec(m.text);
    if (!found) continue;
    count++;
    if (hits.length >= max) continue;
    const at = found.index;
    const end = at + found[0].length;
    let from = Math.max(0, at - BEFORE);
    let to = Math.min(m.text.length, end + AFTER);
    if (isLowSurrogate(m.text.charCodeAt(from))) from--;
    if (to < m.text.length && isLowSurrogate(m.text.charCodeAt(to))) to++;
    hits.push({
      role: m.role,
      time: m.time,
      before: (from > 0 ? '…' : '') + collapse(m.text.slice(from, at)).trimStart(),
      match: collapse(found[0]),
      after: collapse(m.text.slice(end, to)).trimEnd() + (to < m.text.length ? '…' : ''),
    });
  }
  return { hits, count };
}

const CHUNK = 1 << 20;
const NL = 0x0a;

/**
 * Cheap byte-level test for lines that can hold conversation text, so tool results
 * (most of a transcript's bytes) are never decoded or parsed. It only skips lines
 * that cannot pass humanText/assistantText; those decide what actually counts.
 */
function mayHoldText(line: Buffer): boolean {
  return (
    (line.indexOf('"assistant"') !== -1 && line.indexOf('"text"') !== -1) ||
    (line.indexOf('"user"') !== -1 && line.indexOf('"tool_result"') === -1)
  );
}

interface Extracted {
  /** Byte offset just past the last complete line read. */
  offset: number;
  mtime: number;
  messages: Message[];
}

/** In-memory conversation text per transcript file. */
export class TranscriptText {
  readonly #cache = new Map<string, Extracted>();
  readonly #inflight = new Map<string, Promise<Message[]>>();

  /** Conversation messages of a transcript, reading only what changed since last time. */
  messages(f: TranscriptFile): Promise<Message[]> {
    const hit = this.#cache.get(f.file);
    if (hit && hit.offset === f.size && hit.mtime === f.mtime) return Promise.resolve(hit.messages);
    const pending = this.#inflight.get(f.file);
    if (pending) return pending;
    const p = this.#update(f, hit).finally(() => this.#inflight.delete(f.file));
    this.#inflight.set(f.file, p);
    return p;
  }

  /** Forget transcripts that no longer exist. */
  retain(files: readonly TranscriptFile[]): void {
    const live = new Set(files.map((f) => f.file));
    for (const k of this.#cache.keys()) if (!live.has(k)) this.#cache.delete(k);
  }

  async #update(f: TranscriptFile, prev: Extracted | undefined): Promise<Message[]> {
    // A transcript that shrank was rewritten; anything else only grew.
    const resume = prev && prev.offset <= f.size ? prev : undefined;
    const messages = resume ? resume.messages.slice() : [];
    const offset = await readLines(f.file, resume?.offset ?? 0, (line) => {
      if (!mayHoldText(line)) return;
      const e = parseLine(line.toString('utf8'));
      if (!e) return;
      const user = humanText(e);
      const text = user || assistantText(e);
      if (text.trim()) messages.push({ role: user ? 'user' : 'assistant', text, time: entryTime(e) });
    });
    this.#cache.set(f.file, { offset, mtime: f.mtime, messages });
    return messages;
  }
}

/** Calls `onLine` for each complete line from `start`; returns the offset after the last one. */
async function readLines(file: string, start: number, onLine: (line: Buffer) => void): Promise<number> {
  const fh = await open(file, 'r');
  try {
    let pos = start;
    let lineStart = start;
    let carry: Buffer[] = [];
    const buf = Buffer.alloc(CHUNK);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      let from = 0;
      for (let nl = chunk.indexOf(NL, from); nl !== -1; nl = chunk.indexOf(NL, from)) {
        const piece = chunk.subarray(from, nl);
        onLine(carry.length ? Buffer.concat([...carry, piece]) : piece);
        carry = [];
        from = nl + 1;
        lineStart = pos + from;
      }
      // Copy: `buf` is reused for the next read.
      if (from < bytesRead) carry.push(Buffer.from(chunk.subarray(from)));
      pos += bytesRead;
    }
    // A trailing line without a newline may still be being written; read it next time.
    return lineStart;
  } finally {
    await fh.close();
  }
}

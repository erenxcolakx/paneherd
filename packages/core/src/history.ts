// A pane's conversation for the phone remote: what the human typed, what the
// agent wrote back, and each tool call in one line. It comes from the agent's
// own session file, the only record of it there is: a VS Code extension cannot
// read a terminal's output.
//
//   Claude Code  <config>/projects/<dir>/<sessionId>.jsonl     (transcript.ts)
//   Codex        <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<time>-<sessionId>.jsonl
//
// Both are append-only JSONL, often many megabytes of tool output around a few
// kilobytes of conversation. A page is read from a byte offset backwards, line
// by line, until it holds enough items, so its cost does not grow with the file.
// The offset where a page starts is its cursor, and the next page ends there.
//
// Codex rollout lines are { timestamp, type, payload }. The conversation is in
// type "response_item": payload.type "message" with role "user" (input_text
// parts; Codex also files its own context there, wrapped in <tags> or under
// "# AGENTS.md instructions"), "assistant" (output_text parts) or "developer"
// (instructions); "function_call" (name, arguments as JSON text: shell,
// shell_command, exec_command, update_plan …); "custom_tool_call" (apply_patch,
// with the patch as input); "local_shell_call" and "web_search_call" in some
// versions. Outputs and reasoning are skipped. Its "event_msg" lines repeat the
// conversation for the UI and are skipped too. Codex compresses older sessions to
// .jsonl.zst, which is read whole where Node can decompress it.

import { existsSync } from 'node:fs';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { HISTORY_TEXT_MAX, type HistoryItem, type HistoryKind } from './remote.ts';
import { describeToolCall, writtenFile } from './toolCalls.ts';
import { SESSION_ID_RE, assistantText, entryTime, humanText, parseLine, queuedPromptText, type Entry } from './transcript.ts';
import type { ProjectsDirs } from './sessions.ts';

export type HistoryAgent = 'claude' | 'codex';

export interface HistoryPage {
  /** Oldest first. */
  items: HistoryItem[];
  /** Where the page starts in the file; pass it as `before` for the page ahead of it. */
  cursor: number;
  /** There is more before `cursor`. */
  more: boolean;
}

export interface HistoryOptions {
  /** The pane's folder: file paths under it are shown relative to it. */
  cwd?: string | null;
  /** End the page here instead of at the end of the file. */
  before?: number;
  /** Items in a page, give or take the ones a line adds. */
  max?: number;
  /** JSON bytes of a page's items. */
  budget?: number;
}

export const HISTORY_PAGE_ITEMS = 40;
/** A page's items as JSON; sealed and base64-encoded that is about 1.4 times as many bytes on the wire. */
export const HISTORY_PAGE_BYTES = 180 * 1024;
/** A page stops after reading this much of the file, with fewer items if need be. */
const SCAN_MAX = 32 * 1024 * 1024;
/** Longer lines (a huge tool result) are passed over unread. */
const LINE_MAX = 8 * 1024 * 1024;
const CHUNK = 256 * 1024;
const NL = 0x0a;

type Found = Omit<HistoryItem, 'at'>;

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

/** Text cut to what a kind of item may hold, without splitting a character. */
export function clipHistoryText(text: string, kind: HistoryKind): string {
  const max = HISTORY_TEXT_MAX[kind];
  if (text.length <= max) return text;
  let end = max - 1;
  if (isLowSurrogate(text.charCodeAt(end))) end--;
  return `${text.slice(0, end)}…`;
}

function item(kind: HistoryKind, text: string, time: number | null): Found | null {
  const t = kind === 'tool' ? text.replace(/\s+/g, ' ').trim() : text.trim();
  if (!t) return null;
  const out: Found = { kind, text: clipHistoryText(t, kind) };
  if (time !== null) out.time = time;
  return out;
}

/** A file path as the pane sees it: relative to its folder when inside it. */
function shortPath(file: string, cwd: string | null | undefined): string {
  if (!cwd || !path.isAbsolute(file)) return file;
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

function firstLine(s: string): string {
  const line = s.split(/\r?\n/).find((l) => l.trim()) ?? '';
  return line.length < s.trim().length ? `${line.trim()} …` : line.trim();
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

function toolLine(name: string, detail: string | null): string {
  return detail ? `${name}: ${detail}` : name;
}

/** A Claude Code tool call in one line: the tool and what it is about. */
export function claudeToolLine(name: string, input: Record<string, unknown> | null, cwd?: string | null): string {
  const i = input ?? {};
  switch (name) {
    case 'Task':
    case 'Agent':
      return toolLine(name, str(i.description));
    case 'TodoWrite':
    case 'ExitPlanMode':
      return name;
    case 'AskUserQuestion': {
      const q = Array.isArray(i.questions) ? (i.questions[0] as { question?: unknown } | undefined) : undefined;
      return toolLine(name, str(q?.question));
    }
  }
  const call = { name, input };
  const file = writtenFile(call) ?? (name === 'Read' ? str(i.file_path) : null);
  if (file) return toolLine(name, shortPath(file, cwd));
  const detail = describeToolCall(call);
  return toolLine(name, detail && firstLine(detail));
}

/** The history items in one Claude Code transcript line. */
export function claudeHistoryItems(line: string, cwd?: string | null): Found[] {
  const e = parseLine(line);
  if (!e) return [];
  const time = entryTime(e);
  const user = humanText(e) || queuedPromptText(e);
  // Claude Code records an interruption as a user message; the user typed nothing.
  if (/^\[Request interrupted by user/.test(user)) return [{ kind: 'tool', text: 'Interrupted', ...(time !== null ? { time } : {}) }];
  if (user) return [item('user', user, time)].filter((x): x is Found => x !== null);
  if (e.type !== 'assistant' || e.isSidechain === true) return [];
  const content = e.message?.content;
  if (!Array.isArray(content)) return [item('assistant', assistantText(e), time)].filter((x): x is Found => x !== null);
  const out: Found[] = [];
  for (const block of content as unknown[]) {
    const b = block as { type?: unknown; text?: unknown; name?: unknown; input?: unknown } | null;
    let found: Found | null = null;
    if (b?.type === 'text' && typeof b.text === 'string') found = item('assistant', b.text, time);
    else if (b?.type === 'tool_use' && typeof b.name === 'string') {
      const input = b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? (b.input as Record<string, unknown>) : null;
      found = item('tool', claudeToolLine(b.name, input, cwd), time);
    }
    if (found) out.push(found);
  }
  return out;
}

/** Only these Claude lines can hold history: no tool results, no bookkeeping. */
function claudeMayHold(line: Buffer): boolean {
  return (
    (line.indexOf('"assistant"') !== -1 && (line.indexOf('"text"') !== -1 || line.indexOf('"tool_use"') !== -1)) ||
    (line.indexOf('"user"') !== -1 && line.indexOf('"tool_result"') === -1) ||
    line.indexOf('"queued_command"') !== -1
  );
}

/** What Codex files as user messages but the user did not type. */
function codexUserText(parts: unknown[]): string {
  const texts: string[] = [];
  for (const p of parts) {
    const part = p as { type?: unknown; text?: unknown } | null;
    if (part?.type !== 'input_text' || typeof part.text !== 'string') continue;
    let t = part.text;
    if (t.startsWith('# Context from my IDE setup')) {
      // The OpenAI editor extension's wrapper: the request is the last section.
      const at = t.lastIndexOf('## My request for Codex:');
      if (at === -1) continue;
      t = t.slice(at + '## My request for Codex:'.length);
    }
    const s = t.trimStart();
    if (!s || s.startsWith('<') || s.startsWith('# AGENTS.md instructions')) continue;
    texts.push(t);
  }
  return texts.join('\n');
}

/** A shell command as Codex logs it: a string, or argv (a shell, its flag and a script). */
function codexCommand(v: unknown): string | null {
  if (typeof v === 'string') return str(v);
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null;
  const argv = v as string[];
  const shell = argv.length >= 3 && /(^|[\\/])(bash|sh|zsh|pwsh|powershell)(\.exe)?$/i.test(argv[0]!) && /^-(l?c|Command)$/i.test(argv[argv.length - 2]!);
  return str(shell ? argv[argv.length - 1] : argv.join(' '));
}

/** The files a patch touches, from its "*** Update File: path" lines. */
function patchFiles(patch: string, cwd: string | null | undefined): string | null {
  const files = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => shortPath(m[1]!.trim(), cwd));
  return files.length ? [...new Set(files)].join(', ') : null;
}

function jsonObject(text: unknown): Record<string, unknown> {
  if (typeof text !== 'string') return {};
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function compactJson(o: Record<string, unknown>): string | null {
  return Object.keys(o).length ? JSON.stringify(o) : null;
}

/** A Codex tool call in one line, or null for one that says nothing to a reader (stdin to a running command). */
export function codexToolLine(payload: Record<string, unknown>, cwd?: string | null): string | null {
  switch (payload.type) {
    case 'local_shell_call': {
      const action = payload.action as { command?: unknown } | undefined;
      return toolLine('Shell', firstLineOf(codexCommand(action?.command)));
    }
    case 'web_search_call': {
      const action = payload.action as { query?: unknown } | undefined;
      return toolLine('Web search', str(action?.query));
    }
    case 'custom_tool_call': {
      const name = str(payload.name) ?? 'tool';
      if (name === 'apply_patch') return toolLine('Edit', typeof payload.input === 'string' ? patchFiles(payload.input, cwd) : null);
      return toolLine(name, typeof payload.input === 'string' ? firstLineOf(payload.input) : null);
    }
    case 'function_call': {
      const name = str(payload.name) ?? 'tool';
      const args = jsonObject(payload.arguments);
      switch (name) {
        case 'shell':
        case 'shell_command':
        case 'container.exec':
          return toolLine('Shell', firstLineOf(codexCommand(args.command)));
        case 'exec_command':
          return toolLine('Shell', firstLineOf(codexCommand(args.cmd)));
        case 'write_stdin':
          return null;
        case 'update_plan':
          return 'Plan updated';
        case 'apply_patch':
          return toolLine('Edit', typeof args.input === 'string' ? patchFiles(args.input, cwd) : null);
        case 'view_image':
          return toolLine('View image', typeof args.path === 'string' ? shortPath(args.path, cwd) : null);
        case 'request_user_input': {
          const q = Array.isArray(args.questions) ? (args.questions[0] as { question?: unknown } | undefined) : undefined;
          return toolLine('Question', str(q?.question));
        }
        default:
          return toolLine(name, compactJson(args));
      }
    }
    default:
      return null;
  }
}

function firstLineOf(s: string | null): string | null {
  return s && firstLine(s);
}

/** The history items in one Codex rollout line. */
export function codexHistoryItems(line: string, cwd?: string | null): Found[] {
  let e: unknown;
  try {
    e = JSON.parse(line);
  } catch {
    return [];
  }
  if (!e || typeof e !== 'object') return [];
  const entry = e as { type?: unknown; timestamp?: unknown; payload?: unknown };
  if (entry.type !== 'response_item' || !entry.payload || typeof entry.payload !== 'object') return [];
  const payload = entry.payload as Record<string, unknown>;
  const time = entryTime(entry as Entry);
  let found: Found | null = null;
  if (payload.type === 'message') {
    const parts = Array.isArray(payload.content) ? (payload.content as unknown[]) : [];
    if (payload.role === 'user') found = item('user', codexUserText(parts), time);
    else if (payload.role === 'assistant') {
      const text = parts
        .filter((p): p is { type: 'output_text'; text: string } => (p as { type?: unknown })?.type === 'output_text' && typeof (p as { text?: unknown }).text === 'string')
        .map((p) => p.text)
        .join('\n\n');
      found = item('assistant', text, time);
    }
  } else {
    const tool = codexToolLine(payload, cwd);
    if (tool) found = item('tool', tool, time);
  }
  return found ? [found] : [];
}

/** Lines Codex writes as {"timestamp":…,"type":"response_item","payload":{"type":…}} that never hold history. */
const CODEX_SKIP = ['function_call_output', 'custom_tool_call_output', 'reasoning'].map((t) => Buffer.from(`"payload":{"type":"${t}"`));

function codexMayHold(line: Buffer): boolean {
  return line.indexOf('"response_item"') !== -1 && !CODEX_SKIP.some((s) => line.indexOf(s) !== -1);
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

/** A file, or a file decompressed into memory, read in byte ranges. */
export interface HistorySource {
  size: number;
  read(pos: number, len: number): Promise<Buffer>;
}

export function bufferSource(buf: Buffer): HistorySource {
  return { size: buf.length, read: async (pos, len) => buf.subarray(pos, pos + len) };
}

/**
 * Calls `onLine` for each complete line that ends before `end`, newest first,
 * with the offset it starts at, until it returns false. A line longer than
 * LINE_MAX comes as null. Bytes after the last newline before `end` are a line
 * still being written, and are left alone.
 */
export async function eachLineBackward(src: HistorySource, end: number, onLine: (line: Buffer | null, start: number) => boolean): Promise<void> {
  let pos = Math.min(end, src.size);
  // The newest bytes not yet passed on: the end of a line whose start is further back.
  let tail: Buffer[] = [];
  let tailLen = 0;
  let oversized = false;
  let first = true;
  while (pos > 0) {
    const len = Math.min(CHUNK, pos);
    pos -= len;
    const chunk = await src.read(pos, len);
    let lineEnd = chunk.length;
    for (let nl = chunk.lastIndexOf(NL, lineEnd - 1); nl !== -1; nl = lineEnd > 0 ? chunk.lastIndexOf(NL, lineEnd - 1) : -1) {
      const piece = chunk.subarray(nl + 1, lineEnd);
      if (first) first = false;
      else if (!onLine(oversized ? null : tail.length ? Buffer.concat([piece, ...tail]) : piece, pos + nl + 1)) return;
      tail = [];
      tailLen = 0;
      oversized = false;
      lineEnd = nl;
    }
    if (lineEnd > 0 && !oversized) {
      tail.unshift(chunk.subarray(0, lineEnd));
      tailLen += lineEnd;
      if (tailLen > LINE_MAX) {
        oversized = true;
        tail = [];
      }
    }
  }
  if (!first) onLine(oversized ? null : Buffer.concat(tail), 0);
}

function jsonBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v));
}

/**
 * The page of history that ends at `before` (default: the end), newest items
 * last. Whole lines only: a page that ends early ends at a line's start, and
 * every call moves back at least one line, so paging always gets to the start.
 */
export async function readHistoryPage(src: HistorySource, agent: HistoryAgent, opts: HistoryOptions = {}): Promise<HistoryPage> {
  const end = Math.min(opts.before ?? src.size, src.size);
  const max = opts.max ?? HISTORY_PAGE_ITEMS;
  const budget = opts.budget ?? HISTORY_PAGE_BYTES;
  const mayHold = agent === 'claude' ? claudeMayHold : codexMayHold;
  const itemsOf = agent === 'claude' ? claudeHistoryItems : codexHistoryItems;
  const items: HistoryItem[] = [];
  let bytes = 0;
  let cursor = end;
  await eachLineBackward(src, end, (line, start) => {
    const moved = cursor < end;
    if (moved && (items.length >= max || end - start > SCAN_MAX)) return false;
    if (line && mayHold(line)) {
      const found = itemsOf(line.toString('utf8'), opts.cwd).map((i) => ({ ...i, at: start }));
      const size = found.reduce((n, i) => n + jsonBytes(i) + 1, 0);
      if (items.length && bytes + size > budget) return false;
      bytes += size;
      items.unshift(...found);
    }
    cursor = start;
    return true;
  });
  // No complete line before `end`: there is nothing further back either.
  if (cursor === end) cursor = 0;
  return { items, cursor, more: cursor > 0 };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** Claude Code's transcript for a session, in whichever project folder it is. */
export async function findClaudeTranscript(projectsDir: string, sessionId: string): Promise<string | null> {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  let dirs;
  try {
    dirs = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const file = path.join(projectsDir, d.name, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Codex's rollout for a session, newest day folder first; a compressed one only when no plain one exists. */
export async function findCodexRollout(sessionsDir: string, sessionId: string): Promise<string | null> {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const suffix = `-${sessionId.toLowerCase()}.jsonl`;
  let packed: string | null = null;
  for (const y of await subdirs(sessionsDir)) {
    for (const m of await subdirs(path.join(sessionsDir, y))) {
      for (const d of await subdirs(path.join(sessionsDir, y, m))) {
        const day = path.join(sessionsDir, y, m, d);
        let names: string[];
        try {
          names = await readdir(day);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!name.startsWith('rollout-')) continue;
          const lower = name.toLowerCase();
          if (lower.endsWith(suffix)) return path.join(day, name);
          if (!packed && lower.endsWith(`${suffix}.zst`)) packed = path.join(day, name);
        }
      }
    }
  }
  return packed;
}

/** Node 22.15 and later decompress zstd; older ones (older editors) cannot read a packed rollout. */
async function unzstd(buf: Buffer): Promise<Buffer | null> {
  const z = zlib as { zstdDecompress?: typeof zlib.zstdDecompress };
  if (typeof z.zstdDecompress !== 'function') return null;
  return new Promise((resolve) => z.zstdDecompress!(buf, (err, out) => resolve(err ? null : out)));
}

/**
 * Pages of a session's history, by agent and session id. Remembers where each
 * session's file is, and the newest page of each file until the file changes,
 * so a phone that asks again every few seconds costs a stat.
 */
export class HistoryReader {
  readonly #claudeDirs: ProjectsDirs;
  readonly #codexDir: string;
  readonly #files = new Map<string, string>();
  readonly #latest = new Map<string, { key: string; page: HistoryPage }>();
  readonly #packed = new Map<string, { key: string; buf: Buffer }>();

  constructor(claudeProjectsDirs: ProjectsDirs, codexSessionsDir: string) {
    this.#claudeDirs = claudeProjectsDirs;
    this.#codexDir = codexSessionsDir;
  }

  async #find(agent: HistoryAgent, sessionId: string): Promise<string | null> {
    const id = `${agent}:${sessionId}`;
    const known = this.#files.get(id);
    if (known && existsSync(known) && !(known.endsWith('.zst') && existsSync(known.slice(0, -4)))) return known;
    const file = agent === 'claude' ? await this.#findClaude(sessionId) : await findCodexRollout(this.#codexDir, sessionId);
    if (file) this.#files.set(id, file);
    else this.#files.delete(id);
    return file;
  }

  async #findClaude(sessionId: string): Promise<string | null> {
    for (const dir of typeof this.#claudeDirs === 'string' ? [this.#claudeDirs] : this.#claudeDirs()) {
      const file = await findClaudeTranscript(dir, sessionId);
      if (file) return file;
    }
    return null;
  }

  /** A page of the session's history, or null when the agent has not saved the session yet. */
  async page(agent: HistoryAgent, sessionId: string, opts: HistoryOptions = {}): Promise<HistoryPage | null> {
    const file = await this.#find(agent, sessionId);
    if (!file) return null;
    let st;
    try {
      st = await stat(file);
    } catch {
      return null;
    }
    const key = `${st.size}:${st.mtimeMs}:${opts.cwd ?? ''}`;
    const newest = opts.before === undefined;
    const hit = this.#latest.get(file);
    if (newest && hit?.key === key) return hit.page;
    let page: HistoryPage;
    if (file.endsWith('.zst')) {
      let packed = this.#packed.get(file);
      if (packed?.key !== key) {
        const buf = await unzstd(await readFile(file));
        if (!buf) return { items: [], cursor: 0, more: false };
        packed = { key, buf };
        // One packed session at a time: they are only read while a phone pages through one.
        this.#packed.clear();
        this.#packed.set(file, packed);
      }
      page = await readHistoryPage(bufferSource(packed.buf), agent, opts);
    } else {
      const fh = await open(file, 'r');
      try {
        page = await readHistoryPage(
          {
            size: st.size,
            read: async (pos, len) => {
              const buf = Buffer.alloc(len);
              const { bytesRead } = await fh.read(buf, 0, len, pos);
              return buf.subarray(0, bytesRead);
            },
          },
          agent,
          opts,
        );
      } finally {
        await fh.close();
      }
    }
    if (newest) this.#latest.set(file, { key, page });
    return page;
  }
}

// Index of Claude Code conversations saved under <config>/projects/<dir>/<uuid>.jsonl.
//
// Listing reads only the head and tail of each file, so large transcripts stay
// cheap, and caches results by (mtime, size). Content search goes through the
// extracted conversation text kept by TranscriptText. What an entry means is
// decided in transcript.ts.

import { open, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SESSION_ID_RE, humanText, parseLines, str, transcriptFiles, type Entry, type TranscriptFile } from './transcript.ts';
import { TranscriptText, contentMatcher, findHits, type ContentHit } from './transcriptSearch.ts';

export { SESSION_ID_RE } from './transcript.ts';

export interface SessionSummary {
  id: string;
  /** Working directory recorded in the transcript. */
  cwd: string;
  /** custom-title, else ai-title; null when Claude has not named it. */
  title: string | null;
  /** Most recent human prompt, whitespace-collapsed, at most 200 chars. */
  lastPrompt: string | null;
  /** Transcript modification time (ms since epoch). */
  mtime: number;
  cwdExists: boolean;
}

export interface ContentMatch {
  session: SessionSummary;
  /** Messages in the conversation that contain the query. */
  hitCount: number;
  /** The first few of them, in conversation order. */
  hits: ContentHit[];
}

export interface ContentSearchResult {
  /** Most recently modified sessions first. */
  matches: ContentMatch[];
  /** Transcripts searched; fewer than all when the result was truncated. */
  searched: number;
  /** More sessions matched than `maxSessions`. */
  truncated: boolean;
}

export interface ContentSearchOptions {
  maxSessions?: number;
  hitsPerSession?: number;
  signal?: AbortSignal;
  /** Called after each transcript; the first search reads them all, which takes a while. */
  onProgress?: (done: number, total: number) => void;
}

/** Claude Code honours CLAUDE_CONFIG_DIR; otherwise it uses ~/.claude. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
}

export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(claudeConfigDir(env, home), 'projects');
}

interface Meta {
  cwd: string | null;
  customTitle: string | null;
  aiTitle: string | null;
  lastPrompt: string | null;
}

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;

async function readSlice(file: string, start: number, length: number): Promise<string> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

function readMetaFrom(entries: Entry[], meta: Meta, newestFirst: boolean): void {
  const n = entries.length;
  for (let k = 0; k < n; k++) {
    const e = entries[newestFirst ? n - 1 - k : k]!;
    if (!meta.customTitle && e.type === 'custom-title') meta.customTitle = str(e.customTitle);
    if (!meta.aiTitle && e.type === 'ai-title') meta.aiTitle = str(e.aiTitle);
    if (!meta.lastPrompt && e.type === 'last-prompt') meta.lastPrompt = str(e.lastPrompt);
    if (!meta.lastPrompt) meta.lastPrompt = humanText(e) || null;
    if (!meta.cwd) meta.cwd = str(e.cwd);
  }
}

/**
 * Where Claude Code keeps transcripts: one projects folder, or several (one per
 * account profile, each its own CLAUDE_CONFIG_DIR), read again each time.
 */
export type ProjectsDirs = string | (() => readonly string[]);

const dirsOf = (d: ProjectsDirs): readonly string[] => (typeof d === 'string' ? [d] : d());

/** The transcripts of every projects folder, the most recently changed first. */
async function allTranscripts(dirs: readonly string[]): Promise<TranscriptFile[]> {
  if (dirs.length === 1) return transcriptFiles(dirs[0]!);
  const lists = await Promise.all(dirs.map((d) => transcriptFiles(d)));
  return lists.flat().sort((a, b) => b.mtime - a.mtime);
}

export class SessionIndex {
  readonly #dirs: ProjectsDirs;
  readonly #cache = new Map<string, { key: string; meta: Meta }>();
  readonly #text = new TranscriptText();

  constructor(projectsDirs: ProjectsDirs) {
    this.#dirs = projectsDirs;
  }

  /** The first projects folder: the default profile's. */
  get projectsDir(): string {
    return dirsOf(this.#dirs)[0]!;
  }

  async #meta(file: string, size: number, mtimeMs: number): Promise<Meta> {
    const key = `${mtimeMs}:${size}`;
    const hit = this.#cache.get(file);
    if (hit?.key === key) return hit.meta;

    // Scan the tail newest-first so the latest title/prompt wins, and only read
    // the head when the tail did not contain a cwd or a human prompt.
    const meta: Meta = { cwd: null, customTitle: null, aiTitle: null, lastPrompt: null };
    const tailStart = Math.max(0, size - TAIL_BYTES);
    readMetaFrom(parseLines(await readSlice(file, tailStart, size - tailStart), tailStart > 0), meta, true);
    if (tailStart > 0 && (!meta.cwd || !meta.lastPrompt)) {
      readMetaFrom(parseLines(await readSlice(file, 0, Math.min(HEAD_BYTES, size)), false), meta, false);
    }
    this.#cache.set(file, { key, meta });
    return meta;
  }

  /** Summary of one transcript, or null when it is unreadable or recorded no cwd. */
  async #summary(f: TranscriptFile): Promise<SessionSummary | null> {
    let meta: Meta;
    try {
      meta = await this.#meta(f.file, f.size, f.mtime);
    } catch {
      return null;
    }
    if (!meta.cwd) return null;
    return {
      id: f.id,
      cwd: meta.cwd,
      title: meta.customTitle ?? meta.aiTitle,
      lastPrompt: meta.lastPrompt ? meta.lastPrompt.replace(/\s+/g, ' ').trim().slice(0, 200) : null,
      mtime: f.mtime,
      cwdExists: existsSync(meta.cwd),
    };
  }

  /** Most recently modified sessions first. Transcripts without a recorded cwd are skipped. */
  async list(limit = 150): Promise<SessionSummary[]> {
    const out: SessionSummary[] = [];
    for (const f of await allTranscripts(dirsOf(this.#dirs))) {
      if (out.length >= limit) break;
      const s = await this.#summary(f);
      if (s) out.push(s);
    }
    return out;
  }

  /**
   * Sessions whose conversation (what the human typed or Claude wrote back, not
   * tool traffic) contains `query`. Null when the query is too short or the
   * search was aborted.
   */
  async searchContent(query: string, opts: ContentSearchOptions = {}): Promise<ContentSearchResult | null> {
    const re = contentMatcher(query);
    if (!re) return null;
    const { maxSessions = 50, hitsPerSession = 3, signal, onProgress } = opts;
    const files = await allTranscripts(dirsOf(this.#dirs));
    this.#text.retain(files);
    const matches: ContentMatch[] = [];
    let searched = 0;
    for (const f of files) {
      if (signal?.aborted) return null;
      let messages;
      try {
        messages = await this.#text.messages(f);
      } catch {
        continue; // removed or unreadable
      } finally {
        searched++;
        onProgress?.(searched, files.length);
      }
      const { hits, count } = findHits(messages, re, hitsPerSession);
      if (!count) continue;
      const session = await this.#summary(f);
      if (!session) continue;
      if (matches.length === maxSessions) return { matches, searched, truncated: true };
      matches.push({ session, hitCount: count, hits });
    }
    return signal?.aborted ? null : { matches, searched, truncated: false };
  }

  /** Whether Claude saved a transcript for this id (a session closed before its first prompt has none). */
  async hasTranscript(sessionId: string): Promise<boolean> {
    return (await this.rootOf(sessionId)) !== null;
  }

  /** The projects folder that holds this session's transcript, or null. */
  async rootOf(sessionId: string): Promise<string | null> {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    for (const root of dirsOf(this.#dirs)) {
      let dirs;
      try {
        dirs = await readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }
      if (dirs.some((d) => d.isDirectory() && existsSync(path.join(root, d.name, `${sessionId}.jsonl`)))) return root;
    }
    return null;
  }
}

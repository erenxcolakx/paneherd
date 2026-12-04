// How full a Codex session's context window is, from its rollout log.
//
// After every response Codex writes a `token_count` event whose `info` carries
// `last_token_usage` (the tokens of the latest request: what was in the window) and
// `model_context_window`. The schema is Codex's own and undocumented, so this reads
// it defensively and gives an estimate, not Codex's own percentage.

import { open, stat } from 'node:fs/promises';
import type { ContextFill } from './contextWindow.ts';

/** How much of the file's end is searched; a token_count follows every response. */
const TAIL = 256 * 1024;

/** The context fill in one rollout line, or null when it is not a token_count with usage and a window. */
export function parseCodexContext(line: string): ContextFill | null {
  let e: unknown;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  const payload = e && typeof e === 'object' ? (e as Record<string, unknown>).payload : undefined;
  if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).type !== 'token_count') return null;
  const info = (payload as Record<string, unknown>).info;
  if (!info || typeof info !== 'object') return null;
  const i = info as Record<string, unknown>;
  const window = i.model_context_window;
  const last = i.last_token_usage;
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0 || !last || typeof last !== 'object') return null;
  const l = last as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
  // total_tokens is input + output; fall back to the two parts when it is absent.
  const total = num(l.total_tokens) ?? (num(l.input_tokens) !== null ? (num(l.input_tokens) as number) + (num(l.output_tokens) ?? 0) : null);
  if (total === null) return null;
  return { usedPercent: Math.min(100, (total / window) * 100), windowSize: window };
}

/** The newest context fill in a rollout file, or null when none is found in its last 256 KiB. */
export async function readCodexContext(file: string): Promise<ContextFill | null> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return null;
  }
  const start = Math.max(0, size - TAIL);
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    for (let n = lines.length - 1; n >= 0; n--) {
      const line = lines[n];
      if (!line || !line.includes('"token_count"')) continue;
      const fill = parseCodexContext(line);
      if (fill) return fill;
    }
    return null;
  } finally {
    await fh.close();
  }
}

/**
 * Who reviews a Codex session's approval requests, from the newest `turn_context` in its
 * rollout log: `auto_review` when Codex's own reviewer decides ("Approve for me"), `user`
 * or null otherwise. Codex writes one per turn, so a mid-session /permissions change shows.
 */
export function parseCodexReviewer(line: string): string | null {
  let e: unknown;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  const payload = e && typeof e === 'object' ? (e as Record<string, unknown>).payload : undefined;
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if ((e as Record<string, unknown>).type !== 'turn_context' && p.type !== 'turn_context') return null;
  return typeof p.approvals_reviewer === 'string' ? p.approvals_reviewer : null;
}

/** The approvals reviewer of the newest turn in a rollout file, or null when none is found in its last 256 KiB. */
export async function readCodexReviewer(file: string): Promise<string | null> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return null;
  }
  const start = Math.max(0, size - TAIL);
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    for (let n = lines.length - 1; n >= 0; n--) {
      const line = lines[n];
      if (!line || !line.includes('"turn_context"')) continue;
      const reviewer = parseCodexReviewer(line);
      if (reviewer !== null || line.includes('"approvals_reviewer"')) return reviewer;
      return null;
    }
    return null;
  } finally {
    await fh.close();
  }
}

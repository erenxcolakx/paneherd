// What the task queue keeps across a window reload.
//
// Only prompts that have not been taken stay: a task that was being typed in may
// already have reached its pane, so it comes back as failed and the user decides,
// never typed twice.

export interface StoredTask {
  id: string;
  text: string;
  paneKeys: string[];
  addedAt: number;
  /** A prompt left for later: when it may start (ms). */
  notBefore?: number | null;
  state: 'waiting' | 'failed';
}

const MAX_TASKS = 100;
const MAX_TEXT = 100_000;

export function storableTasks(tasks: readonly { id: string; text: string; paneKeys: string[]; addedAt: number; notBefore?: number | null; state: 'waiting' | 'sending' | 'failed' }[]): StoredTask[] {
  return tasks.map((t) => ({ id: t.id, text: t.text, paneKeys: [...t.paneKeys], addedAt: t.addedAt, notBefore: t.notBefore ?? null, state: t.state === 'waiting' ? 'waiting' : 'failed' }));
}

/** Reads what storableTasks saved; anything malformed is skipped. */
export function parseStoredTasks(raw: unknown): StoredTask[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredTask[] = [];
  for (const t of raw.slice(0, MAX_TASKS)) {
    if (!t || typeof t !== 'object') continue;
    const o = t as Record<string, unknown>;
    if (typeof o.id !== 'string' || typeof o.text !== 'string' || !o.text.trim() || o.text.length > MAX_TEXT) continue;
    if (!Array.isArray(o.paneKeys) || !o.paneKeys.every((k) => typeof k === 'string')) continue;
    if (typeof o.addedAt !== 'number' || !Number.isFinite(o.addedAt)) continue;
    if (o.state !== 'waiting' && o.state !== 'failed') continue;
    const notBefore = typeof o.notBefore === 'number' && Number.isFinite(o.notBefore) ? o.notBefore : null;
    out.push({ id: o.id, text: o.text, paneKeys: o.paneKeys as string[], addedAt: o.addedAt, notBefore, state: o.state });
  }
  return out;
}

/** Drops panes that did not come back; a task left with no pane is gone. */
export function tasksForPanes(tasks: readonly StoredTask[], alive: (paneKey: string) => boolean): StoredTask[] {
  return tasks.flatMap((t) => {
    const paneKeys = t.paneKeys.filter(alive);
    return paneKeys.length ? [{ ...t, paneKeys }] : [];
  });
}

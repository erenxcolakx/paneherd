// How full a Claude Code session's context window is, from the status line input.
//
// Every request re-reads the whole conversation (cheap while the prompt cache is warm, a full
// rewrite once it has run out), so a long session costs more per turn. Claude Code reports the
// fill itself in `context_window`; this reads it without trusting its shape.

export interface ContextFill {
  /** Share of the window in use (0 to 100). */
  usedPercent: number;
  /** The window's size in tokens (200000 or 1000000), when reported. */
  windowSize: number | null;
}

/** The context fill in one status line input, or null when it carries none (it is absent before the first reply). */
export function parseContextFill(body: unknown): ContextFill | null {
  const cw = body && typeof body === 'object' ? (body as Record<string, unknown>).context_window : undefined;
  if (!cw || typeof cw !== 'object') return null;
  const o = cw as Record<string, unknown>;
  const used = o.used_percentage;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  const size = o.context_window_size;
  return { usedPercent: Math.min(100, used), windowSize: typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : null };
}

/** The fill at which the sidebar starts showing it on a pane's row. */
export const CONTEXT_SHOW_PERCENT = 50;
/** The fill at which a pane that is waiting for you is worth compacting or clearing. */
export const CONTEXT_ADVISE_PERCENT = 70;

/**
 * Whether compacting is worth suggesting: the pane is idle with its cache still warm (so a compact is
 * cheap now and a full-price rewrite later) and the context is large.
 */
export function shouldAdviseCompact(fill: ContextFill | null, idle: boolean, cacheWarm: boolean): boolean {
  return fill !== null && idle && cacheWarm && fill.usedPercent >= CONTEXT_ADVISE_PERCENT;
}

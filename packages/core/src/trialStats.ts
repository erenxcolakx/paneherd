// What Pro did while the trial ran, so its end can say what it was worth.
//
// Counted on this computer only (the editor keeps the counts in its own
// storage, not synced) and never sent anywhere.

export interface TrialStats {
  /** Permission prompts answered from the inbox (sidebar, notification, Chrome companion or phone). */
  answered: number;
  /** File writes the conflict guard made Claude ask about. */
  conflicts: number;
  /** Queued prompts a pane took. */
  queued: number;
}

export type TrialCount = 'answered' | 'conflicts' | 'queued';

export const NO_TRIAL_STATS: TrialStats = { answered: 0, conflicts: 0, queued: 0 };

const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0);

/** Stored counts, read defensively: anything missing or odd counts as 0. */
export function parseTrialStats(v: unknown): TrialStats {
  if (!v || typeof v !== 'object') return NO_TRIAL_STATS;
  const o = v as Record<string, unknown>;
  return { answered: count(o.answered), conflicts: count(o.conflicts), queued: count(o.queued) };
}

export function addTrialCount(stats: TrialStats, what: TrialCount): TrialStats {
  return { ...stats, [what]: stats[what] + 1 };
}

export type TrialHighlight = { kind: TrialCount; count: number };

/**
 * What the end of the trial mentions, in this order, leaving out what never
 * happened.
 */
export function trialHighlights(stats: TrialStats): TrialHighlight[] {
  const all: TrialHighlight[] = [
    { kind: 'answered', count: stats.answered },
    { kind: 'conflicts', count: stats.conflicts },
    { kind: 'queued', count: stats.queued },
  ];
  return all.filter((h) => h.count > 0);
}

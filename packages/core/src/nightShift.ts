// Work left for later: queued prompts that start at a time, and one summary when you are back.
//
// A prompt can be queued to start at a clock time or when Claude's 5-hour window resets,
// so a list left in the evening runs while the editor stays open. When the user comes back
// to the window after a long time away, the panes' away digests are summed up once:
// turns that ended, test runs, panes waiting for an answer, worktrees ready to merge.
// Pure: the editor keeps the clock and the panes.

/** The next time the clock shows `hhmm` ("02:30", "2:30", "14:05"), after `now`; null when it is not a time. */
export function nextClockTime(hhmm: string, now: number): number | null {
  const m = /^\s*(\d{1,2})[:.](\d{2})\s*$/.exec(hhmm);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  const d = new Date(now);
  d.setHours(h, min, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** What one pane did while the user was away, as the summary counts it. */
export interface PaneAway {
  /** Turns that ended while away. */
  turns: number;
  testRuns: number;
  /** Whether the last test run passed; null before any. */
  testsLastPassed: boolean | null;
  /** Waiting on a permission prompt or a question now. */
  waiting: boolean;
  /** Its worktree has commits to merge and nothing uncommitted. */
  readyToMerge: boolean;
  /** Its branch changed test files or test settings. */
  testsChanged: boolean;
}

export interface AwaySummary {
  /** Panes that did something or wait for the user. */
  panes: number;
  turns: number;
  /** Panes whose last test run passed, and failed. */
  passed: number;
  failed: number;
  waiting: number;
  ready: number;
  testsChanged: number;
}

/** The sum over the panes; null when nothing happened that is worth a summary. */
export function awaySummary(list: readonly PaneAway[]): AwaySummary | null {
  const s: AwaySummary = { panes: 0, turns: 0, passed: 0, failed: 0, waiting: 0, ready: 0, testsChanged: 0 };
  for (const p of list) {
    if (!p.turns && !p.waiting) continue;
    s.panes++;
    s.turns += p.turns;
    if (p.testRuns && p.testsLastPassed === true) s.passed++;
    if (p.testRuns && p.testsLastPassed === false) s.failed++;
    if (p.waiting) s.waiting++;
    if (p.readyToMerge) s.ready++;
    if (p.readyToMerge && p.testsChanged) s.testsChanged++;
  }
  return s.panes ? s : null;
}

/** "3h 10m", "45m": how long the user was away. */
export function awayFor(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(min / 60);
  return h ? `${h}h ${String(min % 60).padStart(2, '0')}m` : `${min}m`;
}

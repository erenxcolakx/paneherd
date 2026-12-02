// Which queued prompt goes to which pane.
//
// A task lists the panes that may take it. It goes to the first of them that is
// free, in queue order, and a pane takes one task at a time. So tasks queued for
// one pane run one after another, and tasks queued for several are shared out.

export interface Assignable {
  /** Panes that may take the task, in the order they were picked. */
  readonly paneKeys: readonly string[];
}

/** The tasks that can start now, each with its pane; at most one task per pane. */
export function assignTasks<T extends Assignable>(waiting: readonly T[], free: (paneKey: string) => boolean): { task: T; paneKey: string }[] {
  const taken = new Set<string>();
  const out: { task: T; paneKey: string }[] = [];
  for (const task of waiting) {
    const paneKey = task.paneKeys.find((k) => !taken.has(k) && free(k));
    if (paneKey === undefined) continue;
    taken.add(paneKey);
    out.push({ task, paneKey });
  }
  return out;
}

/** The 5-hour share at which the queue stops starting Claude tasks, unless the user sets another. */
export const QUEUE_HOLD_PERCENT = 98;

/**
 * When the queue is held back by the 5-hour limit: the reset time while the window is at or above
 * `holdAtPercent` and has not reset yet, otherwise null. A prompt typed into a Claude pane at the limit
 * only earns a refusal and leaves the task spent, so it waits for the window instead.
 * `holdAtPercent` of 0 (or less) turns the hold off.
 */
export function limitHoldUntil(window: { usedPercent: number; resetsAt: number | null } | null | undefined, holdAtPercent: number, now: number): number | null {
  if (!window || holdAtPercent <= 0 || window.resetsAt === null) return null;
  if (window.usedPercent < holdAtPercent || window.resetsAt <= now) return null;
  return window.resetsAt;
}

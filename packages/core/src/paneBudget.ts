/** A pane's budget check: the pane is asked once each time its share of the 5-hour limit crosses its next step. */
export interface BudgetHit {
  /** Percentage points of the limit this pane has used. */
  share: number;
  /** The budget that was crossed. */
  limit: number;
}

interface Entry {
  limit: number;
  resetsAt: number | null;
}

export class PaneBudget {
  readonly #entries = new Map<string, Entry>();

  /**
   * Null while the pane is under its budget (or the budget is off). Past it, returns the hit
   * and moves the pane's budget up by whole steps beyond its share, so the next question
   * comes after another `step` points. A new window (`resetsAt` changed) starts over.
   */
  check(paneKey: string, share: number | null, budget: number, step: number, resetsAt: number | null): BudgetHit | null {
    if (!(budget > 0) || share === null) return null;
    let e = this.#entries.get(paneKey);
    if (!e || e.resetsAt !== resetsAt) {
      e = { limit: budget, resetsAt };
      this.#entries.set(paneKey, e);
    }
    if (share < e.limit) return null;
    const hit = { share, limit: e.limit };
    const s = step > 0 ? step : budget;
    e.limit += s * (Math.floor((share - e.limit) / s) + 1);
    return hit;
  }

  forget(paneKey: string): void {
    this.#entries.delete(paneKey);
  }
}

// Which pane last wrote which file, so a pane about to write a file another live
// pane changed recently can be stopped for the user to confirm.
//
// Writes are recorded from PostToolUse of the file-writing tools, so only edits
// that actually ran count. Files changed through Bash are not seen. Once a pane
// writes the file itself (for example after the user confirmed), the other
// pane's earlier write no longer counts against it.

export const CONFLICT_WINDOW_MS = 10 * 60 * 1000;

export interface Conflict {
  /** The other pane that wrote the file. */
  paneKey: string;
  at: number;
}

export class FileWrites {
  /** file key -> pane key -> last write (ms). */
  readonly #writes = new Map<string, Map<string, number>>();

  record(file: string, paneKey: string, now: number): void {
    let byPane = this.#writes.get(file);
    if (!byPane) this.#writes.set(file, (byPane = new Map()));
    byPane.set(paneKey, now);
  }

  /** The most recent write by another live pane within the window that is newer than this pane's own last write. */
  conflict(file: string, paneKey: string, now: number, isLive: (paneKey: string) => boolean): Conflict | null {
    const byPane = this.#writes.get(file);
    if (!byPane) return null;
    const own = byPane.get(paneKey) ?? 0;
    let found: Conflict | null = null;
    for (const [other, at] of byPane) {
      if (other === paneKey || at <= own || now - at > CONFLICT_WINDOW_MS || !isLive(other)) continue;
      if (!found || at > found.at) found = { paneKey: other, at };
    }
    return found;
  }

  /** Drop a closed pane's writes, and writes too old to matter. */
  prune(now: number, closedPane?: string): void {
    for (const [file, byPane] of this.#writes) {
      for (const [pane, at] of byPane) if (pane === closedPane || now - at > CONFLICT_WINDOW_MS) byPane.delete(pane);
      if (!byPane.size) this.#writes.delete(file);
    }
  }
}

// What the extension and the pty host (src/ptyHost.ts) say to each other, one JSON object per line.

export type PtyRequest =
  | { t: 'hello'; token: string }
  | { t: 'spawn'; id: string; file: string; args: string[] | string; cwd: string; env: Record<string, string>; cols: number; rows: number }
  /** Take a pty over after a window reload: its output so far, then what follows. */
  | { t: 'attach'; id: string }
  | { t: 'write'; id: string; d: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'kill'; id: string };

export type PtyEvent =
  | { t: 'hello'; ok: boolean }
  /** pid null: unknown, or the process did not start (`error`). */
  | { t: 'spawned'; id: string; pid: number | null; error?: string }
  | { t: 'attached'; id: string; found: boolean; pid: number | null; replay: string; exit: number | null }
  | { t: 'data'; id: string; d: string }
  | { t: 'exit'; id: string; code: number };

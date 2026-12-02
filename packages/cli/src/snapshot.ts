// What the daemon knows, as plain JSON: served to `status` and `inbox`, and written to
// state.json for `status --tmux`, which tmux runs every few seconds and must not wait.

import type { PaneState, WindowForecast } from '@paneherd/core';

export interface SessionView {
  key: string;
  /** tmux's pane id (%3) when the session runs in tmux. */
  tmuxPane: string | null;
  /** tmux's session:window.pane for it ("work:2.1"), when known. */
  where: string | null;
  cwd: string | null;
  state: PaneState;
  /** Needs the user and they have not looked yet. */
  attention: boolean;
  /** When the state last changed (ms). */
  since: number;
  message: string | null;
}

export interface InboxView {
  id: string;
  key: string;
  tmuxPane: string | null;
  where: string | null;
  cwd: string | null;
  tool: string;
  /** What the call is about in one line: the command, file, URL. */
  detail: string | null;
  /** The plan text of an ExitPlanMode prompt. */
  plan: string | null;
  question: boolean;
  since: number;
}

export interface WindowView {
  usedPercent: number;
  resetsAt: number | null;
  /** Pro only: where the window is heading at the recent pace. */
  forecast: WindowForecast | null;
}

export interface LimitsView {
  fiveHour: WindowView | null;
  sevenDay: WindowView | null;
  observedAt: number;
}

export interface Snapshot {
  v: 1;
  /** When it was taken (ms); the daemon refreshes it at least every REFRESH_MS. */
  at: number;
  pid: number;
  plan: 'free' | 'pro';
  licensee: string | null;
  sessions: SessionView[];
  inbox: InboxView[];
  limits: LimitsView | null;
}

/** The daemon rewrites the snapshot at least this often, so an older one means it stopped. */
export const REFRESH_MS = 15_000;
export const STALE_MS = 4 * REFRESH_MS;

export function isSnapshot(v: unknown): v is Snapshot {
  return !!v && typeof v === 'object' && (v as { v?: unknown }).v === 1 && Array.isArray((v as Snapshot).sessions) && Array.isArray((v as Snapshot).inbox);
}

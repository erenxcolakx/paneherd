// Signs that a pane's agent is going in circles or has gone quiet, from the same
// hook events that drive its status.
//
// - loop: the same tool call (same tool, same input) LOOP_SAME times in a row, or
//   two calls alternating LOOP_PAIR times (A B A B A B).
// - failing: FAILING_RUN tool calls failed in a row.
// - stalled: the pane is working but no event arrived for the stall time. A long
//   build or test run looks the same, so this reports silence, not a fault.
//
// An alarm clears when the pattern breaks, when the turn ends or a new prompt
// starts, and (stalled) on any event or an answer from the sidebar.

import type { HookEvent, PaneState } from './status.ts';
import { toolSignature } from './toolCalls.ts';

export type AlarmKind = 'loop' | 'failing' | 'stalled';

export interface Alarm {
  kind: AlarmKind;
  /** loop and failing: when the alarm was raised; stalled: the last event before the silence (ms). */
  since: number;
  /** loop: repeated calls; failing: failures in a row. */
  count: number;
  /** loop and failing: the tool involved. */
  tool: string | null;
}

export interface Activity {
  /** Signatures of the latest tool calls, oldest first, at most RECENT_MAX. */
  recent: string[];
  failures: number;
  lastTool: string | null;
  lastEventAt: number;
  alarm: Alarm | null;
}

export const LOOP_SAME = 4;
export const LOOP_PAIR = 3;
export const FAILING_RUN = 5;
const RECENT_MAX = 12;

export function initialActivity(now: number): Activity {
  return { recent: [], failures: 0, lastTool: null, lastEventAt: now, alarm: null };
}

/** How many times the call pattern at the end of `recent` repeats, or 0 for no loop. */
function loopCount(recent: readonly string[]): number {
  const n = recent.length;
  const last = recent[n - 1];
  if (last === undefined) return 0;
  let same = 0;
  while (same < n && recent[n - 1 - same] === last) same++;
  if (same >= LOOP_SAME) return same;
  const prev = recent[n - 2];
  if (prev === undefined || prev === last) return 0;
  let pairs = 0;
  for (let i = n - 1; i >= 1 && recent[i] === last && recent[i - 1] === prev; i -= 2) pairs++;
  return pairs >= LOOP_PAIR ? pairs * 2 : 0;
}

function raise(prev: Activity, kind: AlarmKind, now: number, count: number, tool: string | null): Alarm {
  return prev.alarm?.kind === kind ? { ...prev.alarm, count, tool } : { kind, since: now, count, tool };
}

/** Something happened in the pane: the silence a stall measures starts again. */
export function noteActivity(prev: Activity, now: number): Activity {
  return { ...prev, lastEventAt: now, alarm: prev.alarm?.kind === 'stalled' ? null : prev.alarm };
}

export function reduceActivity(prev: Activity, ev: HookEvent, now: number): Activity {
  const base = noteActivity(prev, now);
  switch (ev.name) {
    case 'SessionStart':
    case 'UserPromptSubmit':
    case 'Stop':
    case 'SessionEnd':
      return { ...initialActivity(now), lastTool: prev.lastTool };
    case 'PreToolUse': {
      if (!ev.toolName) return base;
      const sig = toolSignature({ name: ev.toolName, input: ev.toolInput });
      const recent = [...prev.recent, sig].slice(-RECENT_MAX);
      const loops = loopCount(recent);
      const alarm = loops ? raise(prev, 'loop', now, loops, ev.toolName) : base.alarm?.kind === 'loop' ? null : base.alarm;
      return { ...base, recent, lastTool: ev.toolName, alarm };
    }
    case 'PostToolUse':
      return { ...base, failures: 0, alarm: base.alarm?.kind === 'failing' ? null : base.alarm };
    case 'PostToolUseFailure': {
      const failures = prev.failures + 1;
      const alarm = failures >= FAILING_RUN ? raise(prev, 'failing', now, failures, ev.toolName ?? prev.lastTool) : base.alarm;
      return { ...base, failures, alarm };
    }
    default:
      return base;
  }
}

/** Raise `stalled` when a working pane has been silent for `stallMs` (0 turns it off). */
export function checkStalled(prev: Activity, state: PaneState, now: number, stallMs: number): Activity {
  if (prev.alarm || stallMs <= 0 || state !== 'working' || now - prev.lastEventAt < stallMs) return prev;
  return { ...prev, alarm: { kind: 'stalled', since: prev.lastEventAt, count: 0, tool: prev.lastTool } };
}

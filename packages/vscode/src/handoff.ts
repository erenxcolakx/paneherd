// Hand a session over to another agent: the brief the new agent starts with.
//
// A session that cannot go on (its 5-hour limit is used up, or another agent is better at the
// next step) leaves its work in the folder. The new agent starts in the same folder, so it has
// the files; what it lacks is why they changed. The brief says what the old session was doing,
// what it changed and what it was waiting for, then sends the new agent to git to confirm it.

export interface HandoffInput {
  /** The agent that cannot go on, as shown to the user (e.g. "Claude Code"). */
  fromAgent: string;
  /** The pane's title: the name the user gave it or the session's own. */
  fromTitle: string;
  /** Why the old session stops; null when the user just chose to switch. */
  reason: 'limit' | null;
  cwd: string;
  /** Null outside a git repository or on a detached HEAD. */
  branch: string | null;
  /** `git status --porcelain` lines: what is changed and not yet committed. */
  changed: readonly string[];
  /** The old session's last reply; null when there is none. */
  lastReply: string | null;
  /** What it was blocked on (the permission or question text); null when it was not blocked. */
  blockedOn: string | null;
}

const MAX_FILES = 25;
const MAX_REPLY = 1500;
const MAX_BLOCKED = 400;

/** Cut at a word boundary, mark the cut. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\r\n/g, '\n').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()} …`;
}

export function buildHandoffBrief(i: HandoffInput): string {
  const lines: string[] = [];
  const why = i.reason === 'limit' ? 'has reached its usage limit and cannot continue' : 'is being handed over to you';
  lines.push(`You are taking over a task from a ${i.fromAgent} session ("${i.fromTitle}") that ${why}.`);
  lines.push(`Work in this folder: ${i.cwd}${i.branch ? ` (branch ${i.branch})` : ''}. Its work so far is in the files, not in your memory.`);

  if (i.changed.length) {
    const shown = i.changed.slice(0, MAX_FILES).map((l) => `  ${l.trim()}`);
    const more = i.changed.length - shown.length;
    lines.push('', 'Changed and not yet committed:', ...shown, ...(more > 0 ? [`  … and ${more} more`] : []));
  } else {
    lines.push('', 'Nothing is uncommitted: its work, if any, is in the branch history.');
  }

  if (i.lastReply) lines.push('', 'Its last message:', clip(i.lastReply, MAX_REPLY).replace(/^/gm, '> '));
  if (i.blockedOn) lines.push('', `It was waiting on this when it stopped: ${clip(i.blockedOn, MAX_BLOCKED)}`);

  lines.push('', 'First run `git status` and `git diff` to see what is really there, then continue from where it stopped. Do not redo what is already done.');
  return lines.join('\n');
}

/** The share of the 5-hour window at which Paneherd offers to hand a pane over. */
export const HANDOFF_OFFER_PERCENT = 95;

/**
 * Whether to offer a handover now: the window is nearly used up, a Claude pane is open to hand over,
 * and this window has not been offered yet. `offeredFor` is the reset time of the window already
 * offered; reports of the same window may differ by a moment, so it is compared with a margin.
 */
export function shouldOfferHandoff(window: { usedPercent: number; resetsAt: number | null } | null | undefined, offeredFor: number | null, liveClaudePanes: number): boolean {
  if (!window || window.resetsAt === null || liveClaudePanes < 1) return false;
  if (window.usedPercent < HANDOFF_OFFER_PERCENT) return false;
  return offeredFor === null || Math.abs(offeredFor - window.resetsAt) > 60_000;
}

// ------------------------------------------------------------------ start fresh

/** What a pane's alarm saw (core's Alarm, without its times). */
export interface StuckAlarm {
  kind: 'loop' | 'failing' | 'stalled';
  count: number;
  tool: string | null;
}

export interface FreshStartInput {
  /** What the pane's alarm saw; null when the user started it over without one. */
  stuck: StuckAlarm | null;
  /** The session's first prompt: usually its task. */
  task: string | null;
  cwd: string;
  branch: string | null;
  changed: readonly string[];
  lastReply: string | null;
}

const MAX_TASK = 2500;

function stuckText(a: StuckAlarm): string {
  switch (a.kind) {
    case 'loop':
      return `you repeated the same ${a.tool ?? 'tool'} call ${a.count} times`;
    case 'failing':
      return `${a.count} tool calls failed in a row`;
    case 'stalled':
      return 'you went silent in the middle of a turn';
  }
}

/**
 * The prompt a stuck Claude pane gets after /clear: the same session's task, without the
 * context that went round in circles. The pane, its folder and its branch stay as they were.
 */
export function buildFreshStartBrief(i: FreshStartInput): string {
  const lines: string[] = [];
  const why = i.stuck ? `because you got stuck: ${stuckText(i.stuck)}` : 'to start the task fresh';
  lines.push(`Your context in this session was cleared ${why}. Your work so far is in the files, not in your memory.`);
  lines.push(`Work in this folder: ${i.cwd}${i.branch ? ` (branch ${i.branch})` : ''}.`);
  if (i.task) lines.push('', 'The task you were given:', clip(i.task, MAX_TASK).replace(/^/gm, '> '));
  if (i.changed.length) {
    const shown = i.changed.slice(0, MAX_FILES).map((l) => `  ${l.trim()}`);
    const more = i.changed.length - shown.length;
    lines.push('', 'Changed and not yet committed:', ...shown, ...(more > 0 ? [`  … and ${more} more`] : []));
  }
  if (i.lastReply) lines.push('', 'Your last message before the restart:', clip(i.lastReply, MAX_REPLY).replace(/^/gm, '> '));
  lines.push(
    '',
    'First run `git status` and `git diff` to see what is really there, then go on with the task. Do not repeat the approach that got you stuck; if the same step fails again, stop and say what blocks you.',
  );
  return lines.join('\n');
}

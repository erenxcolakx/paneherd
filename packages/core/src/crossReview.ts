// A second opinion from another vendor's agent: a read-only review of a worktree's branch.
//
// Claude Code's own subagents and Codex's own reviewers are the same model family as the
// author. Paneherd can show one vendor's work to the other: it opens a reviewer pane in
// the worktree, read-only (Claude Code in plan mode, Codex in a read-only sandbox), gives
// it the diff and the task, and reads back a verdict line. Pure: the editor runs git and panes.

export const REVIEW_AGENTS = ['claude', 'codex'] as const;
export type ReviewAgent = (typeof REVIEW_AGENTS)[number];

/** The reviewer for an author: the other vendor when the author is one of the two, else Codex. */
export function defaultReviewer(author: string | null): ReviewAgent {
  return author === 'codex' ? 'claude' : 'codex';
}

/** Arguments that keep a reviewer from changing files. */
export function readOnlyArgs(agent: ReviewAgent): string[] {
  if (agent === 'codex') return ['--sandbox', 'read-only'];
  // The file tools are taken away (plan mode would end the review with a plan to approve);
  // git's read commands run without asking, any other command asks as usual.
  return ['--disallowedTools', 'Edit', 'Write', 'NotebookEdit', '--allowedTools', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)'];
}

export const VERDICT_LABEL = 'VERDICT:';
export type Verdict = 'approve' | 'changes';

/** The verdict on the review's last VERDICT line, or null when it gave none. */
export function parseVerdict(text: string): Verdict | null {
  let found: Verdict | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[*_`>#]/g, '').trim().toLowerCase();
    if (!line.startsWith(VERDICT_LABEL.toLowerCase())) continue;
    const v = line.slice(VERDICT_LABEL.length).trim();
    if (v.startsWith('approve')) found = 'approve';
    else if (v.startsWith('changes') || v.startsWith('request')) found = 'changes';
  }
  return found;
}

/** How much of the diff goes into the brief; past it the reviewer reads the rest with git. */
export const REVIEW_DIFF_MAX = 40_000;

export interface ReviewInput {
  /** The author as shown to the user, e.g. "Claude Code". */
  authorAgent: string;
  authorTitle: string;
  /** The branch the work goes into, and the commit the review is against. */
  target: string;
  base: string;
  /** What the author was asked to do, when Paneherd knows it (a lead's task). */
  task: string | null;
  stat: string;
  diff: string;
  /** Test files or settings the branch changed. */
  testsChanged: readonly string[];
}

export function reviewBrief(i: ReviewInput): string {
  const clipped = i.diff.length > REVIEW_DIFF_MAX;
  const diff = clipped ? i.diff.slice(0, REVIEW_DIFF_MAX) : i.diff;
  return [
    `Review the work of a ${i.authorAgent} session ("${i.authorTitle}") in this folder, its git worktree. It is to be merged into ${i.target}.`,
    'You are a reviewer: do not edit, create or delete files, and do not commit. Read only.',
    ...(i.task ? ['', 'What it was asked to do:', i.task] : []),
    '',
    `Its changes against ${i.target} (git diff ${i.base}):`,
    i.stat || '(no changes)',
    ...(i.testsChanged.length ? ['', `It changed tests or test settings: ${i.testsChanged.join(', ')}. Check it did not loosen or skip them to make them pass.`] : []),
    '',
    '```diff',
    diff,
    '```',
    ...(clipped ? [`The diff is cut at ${REVIEW_DIFF_MAX} characters; read the rest with git diff ${i.base}.`] : []),
    '',
    'Read the files around the changes where you need context. Report, shortest first:',
    '1. Blocking: bugs, wrong behavior, security problems, missing pieces of the task. Each with file:line and why.',
    '2. Should fix: what a careful reviewer would not let through.',
    '3. Leave out style nits unless they hide a bug.',
    `End with one line: ${VERDICT_LABEL} approve, or ${VERDICT_LABEL} changes requested.`,
  ].join('\n');
}

const FINDINGS_MAX = 6000;

/** What the author is told: the reviewer's findings, to weigh, not to obey blindly. */
export function findingsBrief(reviewerAgent: string, findings: string): string {
  const text = findings.length > FINDINGS_MAX ? `${findings.slice(0, FINDINGS_MAX - 1)}…` : findings;
  return [
    `A ${reviewerAgent} session reviewed your branch (read-only). Its findings:`,
    '',
    text.replace(/^/gm, '> '),
    '',
    'Fix what is right, say why for any you leave, run the tests, and commit.',
  ].join('\n');
}

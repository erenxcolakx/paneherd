// Landing worktrees: bringing finished branches into the main folder one at a time,
// each checked first, and whether a branch changed its own tests.
//
// The merge queue rebases a worktree's branch onto the main folder's branch, runs
// the check (the worker's done_when, or the repository's test command) in the
// worktree, and fast-forwards the main branch only when it passes, so what lands
// is exactly what was checked. Pure: the editor runs git and the command.

import { isTestFile } from './claimCheck.ts';

/** Test runner settings and fixtures that decide what a test run checks. */
const TEST_CONFIG =
  /(?:^|\/)(?:(?:jest|vitest|playwright|cypress|karma|ava|wdio)\.config\.[a-z]+|\.mocharc(?:\.[a-z]+)?|pytest\.ini|conftest\.py|tox\.ini|phpunit\.xml(?:\.dist)?|\.nycrc(?:\.[a-z]+)?)$/i;

/** Whether a changed file can change what the tests check: a test file or a test runner's settings. */
export function isTestPath(file: string): boolean {
  const f = file.replace(/\\/g, '/');
  return isTestFile(f) || TEST_CONFIG.test(f);
}

/** The changed files that are tests or test settings, in their order. */
export function testsTouched(files: readonly string[]): string[] {
  return files.filter(isTestPath);
}

/** The `test` script of a package.json, or null when it has none (or npm's placeholder). */
export function testScript(packageJson: string | null): string | null {
  if (!packageJson) return null;
  try {
    const s = (JSON.parse(packageJson) as { scripts?: Record<string, unknown> }).scripts?.test;
    if (typeof s !== 'string' || !s.trim() || /no test specified/i.test(s)) return null;
    return s.trim();
  } catch {
    return null;
  }
}

/** Whether a branch changed the package.json test script itself, which changes what `npm test` runs. */
export function testScriptChanged(before: string | null, after: string | null): boolean {
  return testScript(before) !== testScript(after);
}

/**
 * The command that checks a repository, guessed from the files at its top: `npm test` for a
 * package.json with a test script, else the usual runner of the language. Null when nothing fits.
 */
export function guessCheckCommand(topFiles: readonly string[], packageJson: string | null): string | null {
  const has = (name: string) => topFiles.some((f) => f.toLowerCase() === name.toLowerCase());
  if (testScript(packageJson)) return 'npm test';
  if (has('Cargo.toml')) return 'cargo test';
  if (has('go.mod')) return 'go test ./...';
  if (has('pyproject.toml') || has('pytest.ini') || has('setup.cfg') || has('tox.ini')) return 'python -m pytest';
  return null;
}

const TAIL_LINES = 40;
const TAIL_CHARS = 4000;

/** The end of a command's output, where a failure is told: at most 40 lines and 4,000 characters. */
export function outputTail(text: string, lines = TAIL_LINES, chars = TAIL_CHARS): string {
  // Colour codes and carriage-return redraws make the text unreadable outside a terminal.
  const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n');
  const kept = clean.trimEnd().split(/\r?\n/).slice(-lines).join('\n');
  return kept.length > chars ? `…${kept.slice(-(chars - 1))}` : kept;
}

export type LandOutcome =
  | { kind: 'merged'; commits: number }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'failed'; command: string; code: number | null; tail: string }
  | { kind: 'timedOut'; command: string; minutes: number; tail: string }
  /** The main folder's branch moved while the check ran; nothing was merged. */
  | { kind: 'moved' }
  | { kind: 'error'; detail: string }
  /** The user stopped the queue before this one's turn. */
  | { kind: 'skipped' };

/** What the user is told about a failed check, typed into the pane that made the branch. */
export function failureBrief(o: Extract<LandOutcome, { kind: 'failed' | 'timedOut' }>, target: string): string {
  const what =
    o.kind === 'timedOut'
      ? `Paneherd's merge queue ran \`${o.command}\` in this worktree after rebasing it onto ${target}, and it did not finish in ${o.minutes} minutes.`
      : `Paneherd's merge queue rebased this worktree onto ${target} and ran \`${o.command}\`; it failed${o.code === null ? '' : ` (exit code ${o.code})`}.`;
  return [
    what,
    'The end of its output:',
    '```',
    o.tail || '(no output)',
    '```',
    'Fix the cause in the code, not by changing or skipping the tests, then commit on this branch. Say what you changed.',
  ].join('\n');
}

/** What a conflict is told to the pane that made the branch. */
export function conflictBrief(files: readonly string[], target: string): string {
  return [
    `Paneherd's merge queue could not rebase this worktree's branch onto ${target}: it conflicts in ${files.join(', ')}.`,
    `Rebase onto ${target} yourself (git rebase ${target}), resolve the conflicts keeping both sides' intent, run the tests, and commit. Say what you resolved.`,
  ].join('\n');
}

export interface LandCounts {
  merged: number;
  failed: number;
  conflicts: number;
  other: number;
}

export function landCounts(outcomes: readonly LandOutcome[]): LandCounts {
  const c: LandCounts = { merged: 0, failed: 0, conflicts: 0, other: 0 };
  for (const o of outcomes) {
    if (o.kind === 'merged') c.merged++;
    else if (o.kind === 'failed' || o.kind === 'timedOut') c.failed++;
    else if (o.kind === 'conflict') c.conflicts++;
    else if (o.kind !== 'skipped') c.other++;
  }
  return c;
}

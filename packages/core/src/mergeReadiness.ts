// Whether a pane that works in its own git worktree has something worth merging.
//
// Combines what git says about the worktree (commits its branch has that the main
// folder's branch lacks, files not committed yet) with whether the last test run the
// pane's hooks saw passed. Pure: the caller reads git.

export type MergeKind = 'ready' | 'uncommitted' | 'testsFailed';

export interface MergeReadiness {
  kind: MergeKind;
  /** Commits on the worktree's branch that the target does not have. */
  commits: number;
  /** Files with uncommitted changes, untracked ones included. */
  changes: number;
  /** Whether the last test run passed; null when none was seen. */
  testsPassed: boolean | null;
  /** Test files or test settings the branch changed: a passing run may then prove less. */
  testsChanged: number;
}

/**
 * The state worth showing, or null when the worktree has nothing new (no commits and no changes).
 * Uncommitted files come first: they are what is missing before anything can be merged.
 */
export function mergeReadiness(s: { commits: number; changes: number; testsChanged?: number }, testsPassed: boolean | null): MergeReadiness | null {
  if (s.commits <= 0 && s.changes <= 0) return null;
  const kind: MergeKind = s.changes > 0 ? 'uncommitted' : testsPassed === false ? 'testsFailed' : 'ready';
  return { kind, commits: Math.max(0, s.commits), changes: Math.max(0, s.changes), testsPassed, testsChanged: Math.max(0, s.testsChanged ?? 0) };
}

// Where a pane's own git worktree lives and what it is called.
//
// A worktree made for a pane sits under the repository's .claude/worktrees (where
// Claude Code puts its own) with a `paneherd-` name, on a `paneherd/` branch. That
// is how a pane's folder is known as one of ours after a window reload.

import path from 'node:path';

const PARENT = ['.claude', 'worktrees'] as const;
const PREFIX = 'paneherd-';
export const WORKTREE_BRANCH_PREFIX = 'paneherd/';

export interface WorktreeSpec {
  name: string;
  /** Absolute path of the worktree folder. */
  dir: string;
  branch: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `paneherd-20261025-1432-a1b2` under `<repo>/.claude/worktrees`, on branch `paneherd/20261025-1432-a1b2`. */
export function worktreeSpec(repoRoot: string, now: Date, suffix: string): WorktreeSpec {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}-${suffix}`;
  const name = `${PREFIX}${stamp}`;
  return { name, dir: path.join(repoRoot, ...PARENT, name), branch: `${WORKTREE_BRANCH_PREFIX}${stamp}` };
}

/** Whether a folder is a worktree this extension made, going by its place and name. */
export function isPaneherdWorktree(dir: string): boolean {
  const parts = path.normalize(dir).split(path.sep).filter(Boolean);
  const n = parts.length;
  return n >= 3 && parts[n - 3] === PARENT[0] && parts[n - 2] === PARENT[1] && parts[n - 1]!.startsWith(PREFIX);
}

/** The repository root a paneherd worktree folder belongs to, or null for any other folder. */
export function worktreeRepoRoot(dir: string): string | null {
  return isPaneherdWorktree(dir) ? path.dirname(path.dirname(path.dirname(path.normalize(dir)))) : null;
}

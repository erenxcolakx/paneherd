import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { isPaneherdWorktree, worktreeRepoRoot, worktreeSpec } from '../../src/worktreePaths.ts';

const root = path.join(path.sep, 'work', 'app');

test('a worktree lives under .claude/worktrees with a paneherd name and branch', () => {
  const s = worktreeSpec(root, new Date(2026, 9, 25, 14, 32), 'a1b2');
  assert.equal(s.name, 'paneherd-20261025-1432-a1b2');
  assert.equal(s.dir, path.join(root, '.claude', 'worktrees', 'paneherd-20261025-1432-a1b2'));
  assert.equal(s.branch, 'paneherd/20261025-1432-a1b2');
});

test('only folders in that place with that name count as ours', () => {
  const ours = worktreeSpec(root, new Date(2026, 9, 25, 14, 32), 'a1b2').dir;
  assert.equal(isPaneherdWorktree(ours), true);
  assert.equal(isPaneherdWorktree(path.join(root, '.claude', 'worktrees', 'fix-login')), false);
  assert.equal(isPaneherdWorktree(path.join(root, 'paneherd-20261025-1432-a1b2')), false);
  assert.equal(isPaneherdWorktree(root), false);
  assert.equal(isPaneherdWorktree(path.join(root, '.claude', 'worktrees')), false);
});

test('the repository root comes back from a worktree folder', () => {
  const dir = worktreeSpec(root, new Date(2026, 9, 25, 14, 32), 'a1b2').dir;
  assert.equal(worktreeRepoRoot(dir), root);
  assert.equal(worktreeRepoRoot(root), null);
});

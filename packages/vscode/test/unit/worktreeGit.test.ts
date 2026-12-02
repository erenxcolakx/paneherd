import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanupWorktree,
  commitAll,
  copyIncluded,
  createWorktree,
  gitRoot,
  listBranches,
  listWorktrees,
  mergeBranch,
  removeWorktree,
  spelledAs,
  worktreeChanges,
  worktreePort,
  worktreeState,
} from '../../src/worktreeGit.ts';
import { isPaneherdWorktree } from '../../src/worktreePaths.ts';

const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
let haveGit = true;
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
} catch {
  haveGit = false;
}

function repo(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'paneherd-wt-')));
  run(dir, 'init', '-q', '-b', 'main');
  run(dir, 'config', 'user.email', 't@example.com');
  run(dir, 'config', 'user.name', 't');
  writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  run(dir, 'add', '.');
  run(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

const excludeCount = (root: string) =>
  readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l === '.claude/worktrees/').length;

test('a folder outside any repository has no git root', { skip: !haveGit }, async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'paneherd-nogit-')));
  try {
    assert.equal(await gitRoot(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a new worktree is its own folder on its own branch and stays out of git status', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    assert.equal(await gitRoot(root), root);
    const wt = await createWorktree(root);
    assert.ok(isPaneherdWorktree(wt.dir));
    assert.ok(existsSync(path.join(wt.dir, 'a.txt')));
    assert.equal(run(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), wt.branch);
    assert.equal(run(root, 'status', '--porcelain'), '', 'the main checkout is untouched');
    assert.equal(excludeCount(root), 1);
    await createWorktree(root, 'HEAD', new Date(2030, 0, 1));
    assert.equal(excludeCount(root), 1, 'the exclude line is added once');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an untouched worktree is removed with its branch', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    const wt = await createWorktree(root);
    assert.deepEqual(await cleanupWorktree(root, wt.dir), { removed: true });
    assert.equal(existsSync(wt.dir), false);
    assert.equal(run(root, 'branch', '--list', wt.branch), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a worktree with uncommitted changes is kept', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    const wt = await createWorktree(root);
    writeFileSync(path.join(wt.dir, 'new.txt'), 'work\n');
    assert.deepEqual(await cleanupWorktree(root, wt.dir), { removed: false, reason: 'changes' });
    assert.ok(existsSync(path.join(wt.dir, 'new.txt')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a worktree whose branch has its own commits is kept', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    const wt = await createWorktree(root);
    writeFileSync(path.join(wt.dir, 'b.txt'), 'two\n');
    run(wt.dir, 'add', '.');
    run(wt.dir, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'work');
    assert.deepEqual(await cleanupWorktree(root, wt.dir), { removed: false, reason: 'commits' });
    assert.ok(existsSync(wt.dir));
    assert.notEqual(run(root, 'branch', '--list', wt.branch), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the git root keeps the letter case the folder was opened with, where the disk ignores case', () => {
  const root = path.join(path.sep, 'Temp', 'c--Repo');
  const opened = path.join(path.sep, 'temp', 'C--Repo');
  assert.equal(spelledAs(path.join(opened, 'src'), root, 'win32'), opened);
  assert.equal(spelledAs(opened, root, 'darwin'), opened);
  assert.equal(spelledAs(opened, root, 'linux'), root, 'case matters on Linux');
  assert.equal(spelledAs(path.join(path.sep, 'Temp', 'c--Repo2'), root, 'win32'), root, 'a sibling with a longer name is not inside');
  assert.equal(spelledAs(path.join(path.sep, 'Other'), root, 'win32'), root);
});

const commit = (cwd: string, msg: string) => run(cwd, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', msg);

test('a worktree can start from another branch, without tracking it', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    run(root, 'checkout', '-q', '-b', 'feature');
    writeFileSync(path.join(root, 'f.txt'), 'feature\n');
    run(root, 'add', '.');
    commit(root, 'feature work');
    run(root, 'checkout', '-q', 'main');
    assert.deepEqual((await listBranches(root)).map((b) => b.name).sort(), ['feature', 'main']);
    const wt = await createWorktree(root, 'feature');
    assert.ok(existsSync(path.join(wt.dir, 'f.txt')));
    assert.equal(run(root, 'for-each-ref', '--format=%(upstream)', `refs/heads/${wt.branch}`), '');
    assert.deepEqual((await listBranches(root)).map((b) => b.name).sort(), ['feature', 'main'], "paneherd's own branches are left out");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a new worktree gets the ignored files .worktreeinclude names, and only those', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    writeFileSync(path.join(root, '.gitignore'), '.env\n.env.local\nsecret.txt\nnode_modules/\nconfig/local/\n');
    writeFileSync(path.join(root, '.env.example'), 'TRACKED=1\n');
    run(root, 'add', '.');
    commit(root, 'ignore');
    writeFileSync(path.join(root, '.env'), 'A=1\n');
    writeFileSync(path.join(root, '.env.local'), 'B=2\n');
    writeFileSync(path.join(root, 'secret.txt'), 'no\n');
    writeFileSync(path.join(root, 'untracked.env'), 'not ignored\n');
    mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(path.join(root, 'node_modules', 'pkg', '.env'), 'deep\n');
    mkdirSync(path.join(root, 'config', 'local'), { recursive: true });
    writeFileSync(path.join(root, 'config', 'local', 'settings.json'), '{}\n');

    // Without the file: the fallback patterns, and no walk through node_modules.
    const a = await createWorktree(root);
    assert.deepEqual((await copyIncluded(root, a.dir, ['.env', '.env.*'])).sort(), ['.env', '.env.local']);
    assert.equal(readFileSync(path.join(a.dir, '.env'), 'utf8'), 'A=1\n');
    assert.equal(existsSync(path.join(a.dir, 'node_modules')), false);

    // With the file: its patterns win, a folder it names is followed, and nothing is copied twice.
    writeFileSync(path.join(root, '.worktreeinclude'), '# local setup\n.env*\nconfig/local/\n!.env.local\n');
    const b = await createWorktree(root, 'HEAD', new Date(2030, 0, 1));
    writeFileSync(path.join(b.dir, '.env'), 'already here\n');
    assert.deepEqual(await copyIncluded(root, b.dir, []), ['config/local/settings.json']);
    assert.equal(readFileSync(path.join(b.dir, '.env'), 'utf8'), 'already here\n', 'an existing file is kept');
    assert.equal(existsSync(path.join(b.dir, '.env.local')), false, 'a negated pattern is honored');
    assert.equal(existsSync(path.join(b.dir, 'secret.txt')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('each worktree keeps its own port, and a removed one gives its port back', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    const a = await createWorktree(root);
    const b = await createWorktree(root, 'HEAD', new Date(2030, 0, 1));
    const [pa, pb] = await Promise.all([worktreePort(root, a.dir, 4100), worktreePort(root, b.dir, 4100)]);
    assert.deepEqual([pa, pb].sort(), [4100, 4101]);
    assert.equal(await worktreePort(root, a.dir, 4100), pa, 'the same port again');
    await cleanupWorktree(root, a.dir);
    const c = await createWorktree(root, 'HEAD', new Date(2031, 0, 1));
    assert.equal(await worktreePort(root, c.dir, 4100), pa);
    assert.equal(await worktreePort(root, b.dir, 5000), 5000, 'a new first port moves it');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('review: changes, commit, merge and delete', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    const wt = await createWorktree(root);
    const [w] = await listWorktrees(root);
    assert.equal(w?.branch, wt.branch);
    assert.equal(w!.dir, wt.dir);
    assert.deepEqual(await worktreeState(root, w!), { target: 'main', commits: 0, changes: 0 });

    writeFileSync(path.join(wt.dir, 'a.txt'), 'one\ntwo\n');
    writeFileSync(path.join(wt.dir, 'new.txt'), 'new\n');
    assert.deepEqual(await worktreeState(root, w!), { target: 'main', commits: 0, changes: 2 });
    const byPath = (x: { path: string }, y: { path: string }) => x.path.localeCompare(y.path);
    assert.deepEqual((await worktreeChanges(wt.dir, 'main')).files.sort(byPath), [
      { path: 'a.txt', status: 'modified' },
      { path: 'new.txt', status: 'added' },
    ]);

    run(wt.dir, 'config', 'user.email', 't@example.com');
    run(wt.dir, 'config', 'user.name', 't');
    await commitAll(wt.dir, 'work');
    assert.deepEqual(await worktreeState(root, w!), { target: 'main', commits: 1, changes: 0 });
    assert.equal((await worktreeChanges(wt.dir, 'main')).files.length, 2, 'committed work still shows against main');

    assert.deepEqual(await mergeBranch(root, wt.branch), { ok: true });
    assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8').replace(/\r/g, ''), 'one\ntwo\n');
    assert.equal((await worktreeState(root, w!)).commits, 0);
    await removeWorktree(root, w!, false);
    assert.equal(existsSync(wt.dir), false);
    assert.equal(run(root, 'branch', '--list', wt.branch), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('review: a conflicting merge is undone, and delete with force drops unmerged work', { skip: !haveGit }, async () => {
  const root = repo();
  try {
    const wt = await createWorktree(root);
    writeFileSync(path.join(wt.dir, 'a.txt'), 'theirs\n');
    run(wt.dir, 'add', '.');
    commit(wt.dir, 'theirs');
    writeFileSync(path.join(root, 'a.txt'), 'ours\n');
    run(root, 'add', '.');
    commit(root, 'ours');
    const r = await mergeBranch(root, wt.branch);
    assert.equal(r.ok, false);
    assert.deepEqual(!r.ok && r.conflicts, ['a.txt']);
    assert.equal(run(root, 'status', '--porcelain'), '', 'the main folder is not left half merged');
    const [w] = await listWorktrees(root);
    await assert.rejects(removeWorktree(root, w!, false));
    await removeWorktree(root, w!, true);
    assert.equal(run(root, 'branch', '--list', wt.branch), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

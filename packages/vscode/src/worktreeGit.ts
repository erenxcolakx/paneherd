// The git side of a pane's worktree: make one, fill in the files git leaves out, give
// it a port, review and merge its branch, and clean it up when the pane closes.
//
// Cleaning up never loses work: a worktree with uncommitted changes, or with commits
// that no other branch has, is left where it is. git itself refuses to remove a dirty
// worktree, and the branch is deleted with -d, which refuses unmerged work too. Only
// removeWorktree with `force`, which the user confirms first, deletes such work.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, readFile, appendFile, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WORKTREE_BRANCH_PREFIX, isPaneherdWorktree, worktreeSpec, type WorktreeSpec } from './worktreePaths.ts';

/** Runs git in `cwd`; its output is trimmed unless `raw` (a file's content, where the last newline counts). */
export function git(cwd: string, args: string[], raw = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(raw ? stdout : stdout.trim());
    });
  });
}

/** The top folder of the repository `cwd` is in, or null when it is not in one (or git is missing). */
export async function gitRoot(cwd: string): Promise<string | null> {
  try {
    return spelledAs(cwd, path.normalize(await git(cwd, ['rev-parse', '--show-toplevel'])));
  } catch {
    return null;
  }
}

/**
 * git spells the top folder as the disk does. When `cwd` is in it with other letter case
 * (Windows, macOS), keep the spelling of `cwd`: Claude Code keys folder trust by it, so a
 * worktree under the other spelling would ask to trust the folder again.
 */
export function spelledAs(cwd: string, root: string, platform = process.platform): string {
  if (platform !== 'win32' && platform !== 'darwin') return root;
  const c = path.normalize(cwd);
  const inside = c.length === root.length || c[root.length] === path.sep || root.endsWith(path.sep);
  return inside && c.slice(0, root.length).toLowerCase() === root.toLowerCase() ? c.slice(0, root.length) : root;
}

/** Keeps `.claude/worktrees/` out of `git status` through the repository's own exclude file, so no tracked file changes. */
async function excludeWorktreeFolder(root: string): Promise<void> {
  const file = path.resolve(root, await git(root, ['rev-parse', '--git-path', 'info/exclude']));
  const line = '.claude/worktrees/';
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current.split(/\r?\n/).includes(line)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
}

/**
 * A new worktree of the repository at `root`, on a new branch from `base` (the commit
 * checked out now by default). The branch does not track `base` even when that is a
 * remote branch, so a push never goes to it by accident.
 */
export async function createWorktree(root: string, base = 'HEAD', now = new Date()): Promise<WorktreeSpec> {
  const spec = worktreeSpec(root, now, randomBytes(2).toString('hex'));
  await excludeWorktreeFolder(root);
  await git(root, ['worktree', 'add', '--no-track', '-b', spec.branch, spec.dir, base]);
  return spec;
}

export interface BaseBranch {
  name: string;
  remote: boolean;
  /** When its last commit was made, as git words it ("2 days ago"). */
  when: string;
}

/** Branches a worktree can start from, the most recently committed first; paneherd's own are left out. */
export async function listBranches(root: string, limit = 50): Promise<BaseBranch[]> {
  const out = await git(root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(refname:short)%00%(committerdate:relative)', 'refs/heads', 'refs/remotes']);
  const branches: BaseBranch[] = [];
  for (const line of out.split(/\r?\n/)) {
    const [ref, name, when] = line.split('\0');
    if (!ref || !name || ref.endsWith('/HEAD') || name.startsWith(WORKTREE_BRANCH_PREFIX)) continue;
    branches.push({ name, remote: ref.startsWith('refs/remotes/'), when: when ?? '' });
    if (branches.length >= limit) break;
  }
  return branches;
}

/** The lines of a gitignore-style file that are patterns. */
const patternLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

/**
 * Copies the files a fresh checkout lacks into a new worktree: those that are ignored by
 * git and match the repository's `.worktreeinclude` (gitignore syntax, the file Claude
 * Code reads for its own worktrees), or `fallback` when there is none. Files that exist
 * in the worktree already are left alone. Returns the copied paths, relative to `root`.
 *
 * Inside a folder git ignores as a whole (node_modules), only a pattern that names a
 * path in it is followed, so `.env` does not walk every package.
 */
export async function copyIncluded(root: string, dir: string, fallback: readonly string[]): Promise<string[]> {
  const includeFile = path.join(root, '.worktreeinclude');
  const fileText = await readFile(includeFile, 'utf8').catch(() => null);
  const patterns = fileText === null ? [...fallback] : patternLines(fileText);
  if (!patterns.some((p) => !p.startsWith('!'))) return [];
  // What git ignores, with folders it ignores whole kept as one entry: quick even with node_modules.
  const ignored = (await git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']))
    .split('\0')
    .filter((p) => p && !p.startsWith('.claude/worktrees/'));
  const prefix = (p: string) => p.replace(/^\//, '').split(/[*?[]/)[0]!;
  const named = patterns.filter((p) => !p.startsWith('!') && p.includes('/')).map(prefix).filter(Boolean);
  const reaches = (folder: string) => named.some((n) => n.startsWith(folder) || folder.startsWith(n));
  const paths = ignored.filter((p) => !p.endsWith('/') || reaches(p));
  if (!paths.length) return [];
  const select = fileText === null ? patterns.map((p) => `--exclude=${p}`) : [`--exclude-from=${includeFile}`];
  const matched = (await git(root, ['--literal-pathspecs', 'ls-files', '-z', '--others', '--ignored', ...select, '--', ...paths]))
    .split('\0')
    .filter((p) => p && !p.endsWith('/') && !p.startsWith('.claude/worktrees/'));
  const copied: string[] = [];
  for (const rel of matched) {
    const to = path.join(dir, rel);
    try {
      await mkdir(path.dirname(to), { recursive: true });
      await copyFile(path.join(root, rel), to, constants.COPYFILE_EXCL);
      copied.push(rel);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  return copied;
}

const PORTS_FILE = 'paneherd-ports.json';
/** How far above the base port a worktree's port may be before it is given a new one. */
const PORT_SPAN = 1000;
let portsBusy: Promise<unknown> = Promise.resolve();

/**
 * The port a worktree's panes get as PORT: the one it was given before, or the lowest from
 * `base` up that no other worktree of the repository holds. Kept in the repository's own
 * git folder, so it lasts across reloads; a removed worktree's port is given out again.
 */
export function worktreePort(root: string, dir: string, base: number): Promise<number> {
  // One at a time: a lead starts several workers at once, and each must see the others' ports.
  const next = portsBusy.then(async () => {
    const file = path.resolve(root, await git(root, ['rev-parse', '--git-common-dir']), PORTS_FILE);
    let held: Record<string, number> = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
      if (parsed && typeof parsed === 'object') held = parsed as Record<string, number>;
    } catch {
      // No ports yet, or a file that is not ours to read: start over.
    }
    const live = new Set((await listWorktrees(root)).map((w) => path.basename(w.dir)));
    for (const name of Object.keys(held)) if (!live.has(name) || typeof held[name] !== 'number') delete held[name];
    const name = path.basename(dir);
    let port = held[name];
    if (port === undefined || port < base || port >= base + PORT_SPAN) {
      const taken = new Set(Object.entries(held).filter(([n]) => n !== name).map(([, p]) => p));
      port = base;
      while (taken.has(port)) port++;
      held[name] = port;
      await writeFile(file, JSON.stringify(held, null, 2));
    }
    return port;
  });
  portsBusy = next.catch(() => undefined);
  return next;
}

export interface WorktreeInfo {
  dir: string;
  /** Its branch, or null when its HEAD is detached. */
  branch: string | null;
}

/** The repository's worktrees that this extension made, spelled under `root` as `root` is. */
export async function listWorktrees(root: string): Promise<WorktreeInfo[]> {
  const out = await git(root, ['worktree', 'list', '--porcelain']);
  const list: WorktreeInfo[] = [];
  let cur: WorktreeInfo | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      const dir = path.normalize(line.slice('worktree '.length));
      const under = sameStart(dir, root) ? root + dir.slice(root.length) : dir;
      cur = { dir: under, branch: null };
      if (isPaneherdWorktree(under)) list.push(cur);
    } else if (cur && line.startsWith('branch refs/heads/')) {
      cur.branch = line.slice('branch refs/heads/'.length);
    }
  }
  return list;
}

/** Whether `dir` is `root` or in it, ignoring letter case where the disk does. */
function sameStart(dir: string, root: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  const [d, r] = fold ? [dir.toLowerCase(), root.toLowerCase()] : [dir, root];
  return d === r || d.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

export interface WorktreeState {
  /** The branch checked out in the main folder, which a merge goes into; null when detached. */
  target: string | null;
  /** Commits on the worktree's branch that `target` does not have. */
  commits: number;
  /** Files with uncommitted changes, untracked ones included. */
  changes: number;
}

export async function worktreeState(root: string, w: WorktreeInfo): Promise<WorktreeState> {
  const target = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
  const commits = target && w.branch ? Number(await git(root, ['rev-list', '--count', `${target}..${w.branch}`])) : 0;
  const changes = (await git(w.dir, ['status', '--porcelain'])).split('\n').filter(Boolean).length;
  return { target, commits, changes };
}

export interface ChangedFile {
  /** Relative to the worktree, with forward slashes. */
  path: string;
  status: 'added' | 'modified' | 'deleted';
}

/**
 * What the worktree changed since it branched off `target`: its commits and its
 * uncommitted changes together, against the commit where the two last met (`base`).
 */
export async function worktreeChanges(dir: string, target: string): Promise<{ base: string; files: ChangedFile[] }> {
  const base = await git(dir, ['merge-base', target, 'HEAD']);
  const files: ChangedFile[] = [];
  const parts = (await git(dir, ['diff', '-z', '--name-status', '--no-renames', base])).split('\0').filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const s = parts[i]![0];
    files.push({ path: parts[i + 1]!, status: s === 'A' ? 'added' : s === 'D' ? 'deleted' : 'modified' });
  }
  for (const p of (await git(dir, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean)) {
    files.push({ path: p, status: 'added' });
  }
  return { base, files };
}

/** A file as it is at `ref`, or '' when it does not exist there. */
export function showFile(dir: string, ref: string, file: string): Promise<string> {
  return git(dir, ['show', `${ref}:${file}`], true).catch(() => '');
}

/** Commits everything in the worktree, untracked files included. */
export async function commitAll(dir: string, message: string): Promise<void> {
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', message]);
}

export type MergeResult = { ok: true } | { ok: false; conflicts: string[]; detail: string };

/**
 * Merges `branch` into the branch checked out in `root`. A merge that conflicts is
 * undone at once, so the main folder is never left half merged; the result names the
 * files that conflicted.
 */
export async function mergeBranch(root: string, branch: string): Promise<MergeResult> {
  try {
    await git(root, ['merge', '--no-edit', branch]);
    return { ok: true };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    const conflicts = (await git(root, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')).split(/\r?\n/).filter(Boolean);
    if (conflicts.length) await git(root, ['merge', '--abort']).catch(() => undefined);
    return { ok: false, conflicts, detail };
  }
}

/**
 * Notes Paneherd keeps with a worktree's branch in the repository's git config, so they last
 * after the pane or its lead closed and go when the branch is deleted: the check a lead gave
 * (done_when), the worker's task, and the last cross-agent review's verdict.
 */
export type BranchNote = 'paneherdCheck' | 'paneherdTask' | 'paneherdReview';

/** Sets a note on the branch checked out in `dir`; nothing on a detached HEAD. */
export async function setBranchNote(dir: string, note: BranchNote, value: string): Promise<void> {
  const branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch && branch !== 'HEAD') await git(dir, ['config', `branch.${branch}.${note}`, value]);
}

/** A note kept with `branch`, or null. */
export function branchNote(dir: string, branch: string, note: BranchNote): Promise<string | null> {
  return git(dir, ['config', '--get', `branch.${branch}.${note}`]).then((v) => v || null, () => null);
}

export const setBranchCheck = (dir: string, command: string) => setBranchNote(dir, 'paneherdCheck', command);
export const branchCheck = (dir: string, branch: string) => branchNote(dir, branch, 'paneherdCheck');

/** Files the main folder changed and did not commit (untracked ones left out: a merge leaves those alone unless it would write over them). */
export async function trackedChanges(root: string): Promise<string[]> {
  return (await git(root, ['status', '--porcelain', '--untracked-files=no'])).split(/\r?\n/).filter(Boolean).map((l) => l.slice(3));
}

/** Files the worktree's commits changed since its branch left `target`, forward slashes. */
export async function branchFiles(dir: string, target: string): Promise<string[]> {
  return (await git(dir, ['diff', '-z', '--name-only', '--no-renames', `${target}...HEAD`])).split('\0').filter(Boolean);
}

export type RebaseResult = { ok: true } | { ok: false; conflicts: string[]; detail: string };

/**
 * Replays the worktree's commits on top of `target` (a branch of the same repository). A rebase
 * that stops on a conflict is undone at once, so the worktree is left as it was.
 */
export async function rebaseOnto(dir: string, target: string): Promise<RebaseResult> {
  try {
    // No editor may open: git would wait for it with no window to show it in.
    await git(dir, ['-c', 'core.editor=true', '-c', 'sequence.editor=true', 'rebase', '--no-autostash', target]);
    return { ok: true };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    const conflicts = (await git(dir, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')).split(/\r?\n/).filter(Boolean);
    await git(dir, ['rebase', '--abort']).catch(() => undefined);
    return { ok: false, conflicts, detail };
  }
}

/** The commit a ref points at. */
export function headOf(cwd: string, ref = 'HEAD'): Promise<string> {
  return git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
}

/**
 * Moves the main folder's branch forward to `commit` only when that is a fast-forward and the
 * branch is still at `expected`, so what lands is the commit that was checked and nothing else.
 */
export async function fastForward(root: string, commit: string, expected: string): Promise<{ ok: true } | { ok: false; moved: boolean; detail: string }> {
  if ((await headOf(root).catch(() => '')) !== expected) return { ok: false, moved: true, detail: 'the branch moved' };
  try {
    await git(root, ['merge', '--ff-only', '--no-edit', commit]);
    return { ok: true };
  } catch (e) {
    return { ok: false, moved: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Removes a worktree and its branch. Without `force` git refuses when that would lose
 * uncommitted changes or unmerged commits; with it, they are deleted.
 */
export async function removeWorktree(root: string, w: WorktreeInfo, force: boolean): Promise<void> {
  // Checked before the folder goes, so a refusal leaves both the folder and the branch.
  if (!force && w.branch && Number(await git(root, ['rev-list', '--count', `HEAD..${w.branch}`])) > 0) {
    throw new Error(`${w.branch} has commits that are not merged`);
  }
  await git(root, ['worktree', 'remove', ...(force ? ['--force'] : []), w.dir]);
  if (w.branch?.startsWith(WORKTREE_BRANCH_PREFIX)) await git(root, ['branch', force ? '-D' : '-d', w.branch]);
}

export type WorktreeCleanup = { removed: true } | { removed: false; reason: 'changes' | 'commits' | 'error'; detail?: string };

/** Removes a paneherd worktree and its branch when nothing in it would be lost. */
export async function cleanupWorktree(root: string, dir: string): Promise<WorktreeCleanup> {
  try {
    if (await git(dir, ['status', '--porcelain'])) return { removed: false, reason: 'changes' };
    const branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!branch.startsWith(WORKTREE_BRANCH_PREFIX)) return { removed: false, reason: 'error', detail: 'not on a paneherd branch' };
    // Commits only this branch has: reachable from it, from no other local branch and from no remote branch.
    const own = await git(root, ['rev-list', '--count', branch, '--not', `--exclude=${branch}`, '--branches', '--remotes']);
    if (Number(own) > 0) return { removed: false, reason: 'commits' };
    await git(root, ['worktree', 'remove', dir]);
    await git(root, ['branch', '-d', branch]);
    return { removed: true };
  } catch (e) {
    return { removed: false, reason: 'error', detail: e instanceof Error ? e.message : String(e) };
  }
}

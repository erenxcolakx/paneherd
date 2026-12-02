// The merge queue: lands finished worktrees in the main folder one at a time, each checked first.
//
// For each worktree the user picks, oldest first: rebase its branch onto the main folder's
// branch, run the check in the worktree (the done_when its lead gave it, kept in the branch's
// git config, else the folder's
// paneherd.mergeQueue.checkCommand, or a guessed test command), and only when it passes,
// fast-forward the main branch to the checked commit. A conflict is undone, a failed check
// leaves the main branch as it was, and either can be sent to the pane that made the branch.
// Nothing merges without the user's pick, and a branch that changed its own tests starts
// unpicked, so a run of tests that an agent loosened is looked at first.

import * as vscode from 'vscode';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  conflictBrief,
  failureBrief,
  guessCheckCommand,
  landCounts,
  outputTail,
  testScriptChanged,
  testsTouched,
  type LandOutcome,
} from '@paneherd/core';
import { runCheck } from './checkRun.ts';
import { worktreeRepoRoot } from './worktreePaths.ts';
import { branchCheck, branchFiles, branchNote, fastForward, git, headOf, listWorktrees, rebaseOnto, showFile, trackedChanges, worktreeState, type WorktreeInfo } from './worktreeGit.ts';

const t = vscode.l10n.t;

export interface LandPane {
  key: string;
  title: string;
  /** Working, or waiting on a permission or a question: its worktree is not touched. */
  busy: boolean;
}

export interface LandDeps {
  roots(): Promise<string[]>;
  paneIn(dir: string): LandPane | null;
  enabled(): boolean;
  offerUpgrade(): void;
  /** Types text into a pane through the task queue; false when it could not. */
  sendToPane(key: string, text: string): boolean;
  output(): vscode.OutputChannel;
  /** A branch's last cross-agent review (its paneherdReview note) in words, or null. */
  reviewNote(value: string | null): string | null;
}

interface Candidate {
  root: string;
  w: WorktreeInfo & { branch: string };
  target: string;
  commits: number;
  name: string;
  pane: LandPane | null;
  check: string | null;
  /** Test files or test settings the branch changed. */
  tests: string[];
  /** When its last commit was made, for the order. */
  time: number;
  /** Its last review by another agent, in words. */
  review: string | null;
}

const sameDir = (a: string, b: string) =>
  process.platform === 'win32' || process.platform === 'darwin' ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase() : path.normalize(a) === path.normalize(b);

/** The folder's own check command: the setting, else a guess from its top files. */
async function folderCheck(root: string): Promise<string | null> {
  const set = vscode.workspace.getConfiguration('paneherd', vscode.Uri.file(root)).get<string>('mergeQueue.checkCommand')?.trim();
  if (set) return set;
  const top = await readdir(root).catch(() => [] as string[]);
  const pkg = await readFile(path.join(root, 'package.json'), 'utf8').catch(() => null);
  return guessCheckCommand(top, pkg);
}

function checkMinutes(root: string): number {
  const m = vscode.workspace.getConfiguration('paneherd', vscode.Uri.file(root)).get<number>('mergeQueue.checkMinutes') ?? 15;
  return Number.isFinite(m) && m > 0 ? Math.min(m, 240) : 15;
}

/** Worktrees that can land: commits the main branch lacks, nothing uncommitted, and no busy pane in them. */
async function candidates(deps: LandDeps, only: string | null, extraRoot: string | null): Promise<{ list: Candidate[]; dirtyRoots: { root: string; files: string[] }[]; busy: string[] }> {
  const list: Candidate[] = [];
  const dirtyRoots: { root: string; files: string[] }[] = [];
  const busy: string[] = [];
  const roots = await deps.roots();
  if (extraRoot && !roots.some((r) => sameDir(r, extraRoot))) roots.push(extraRoot);
  for (const root of roots) {
    const worktrees = (await listWorktrees(root).catch(() => [])).filter((w) => !only || sameDir(w.dir, only));
    if (!worktrees.length) continue;
    const fallback = await folderCheck(root);
    let dirtyChecked = false;
    for (const w of worktrees) {
      if (!w.branch) continue;
      const s = await worktreeState(root, w).catch(() => null);
      if (!s?.target || s.commits <= 0 || s.changes > 0) continue;
      const pane = deps.paneIn(w.dir);
      const name = pane?.title ?? w.branch;
      if (pane?.busy) {
        busy.push(name);
        continue;
      }
      if (!dirtyChecked) {
        dirtyChecked = true;
        const files = await trackedChanges(root).catch(() => []);
        if (files.length) dirtyRoots.push({ root, files });
      }
      const files = await branchFiles(w.dir, s.target).catch(() => [] as string[]);
      const tests = testsTouched(files);
      if (files.includes('package.json')) {
        const [before, after] = await Promise.all([showFile(w.dir, s.target, 'package.json'), showFile(w.dir, 'HEAD', 'package.json')]);
        if (testScriptChanged(before || null, after || null)) tests.push(t('package.json test script'));
      }
      const time = Number(await git(w.dir, ['log', '-1', '--format=%ct']).catch(() => '0')) || 0;
      const review = deps.reviewNote(await branchNote(w.dir, w.branch, 'paneherdReview'));
      list.push({ root, w: { ...w, branch: w.branch }, target: s.target, commits: s.commits, name, pane, check: (await branchCheck(w.dir, w.branch)) ?? fallback, tests, time, review });
    }
  }
  const dirty = new Set(dirtyRoots.map((d) => d.root));
  return { list: list.filter((c) => !dirty.has(c.root)).sort((a, b) => a.time - b.time), dirtyRoots, busy };
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** Lands one worktree; the main branch moves only when everything before it passed. */
async function landOne(c: Candidate, deps: LandDeps, report: (m: string) => void, signal: AbortSignal): Promise<LandOutcome> {
  const out = deps.output();
  const expected = await headOf(c.root).catch(() => null);
  if (!expected) return { kind: 'error', detail: t('The main folder has no commit checked out.') };
  // The pane may have started working, or left files, since the list was made.
  if (deps.paneIn(c.w.dir)?.busy) return { kind: 'error', detail: t('Its pane started working again.') };
  if ((await git(c.w.dir, ['status', '--porcelain']).catch(() => 'x')).trim()) return { kind: 'error', detail: t('It has uncommitted files now.') };
  report(t('{0}: rebasing onto {1}…', c.name, c.target));
  const rebased = await rebaseOnto(c.w.dir, c.target);
  if (!rebased.ok) {
    if (rebased.conflicts.length) return { kind: 'conflict', files: rebased.conflicts };
    return { kind: 'error', detail: rebased.detail };
  }
  if (c.check) {
    report(t('{0}: running {1}…', c.name, c.check));
    const minutes = checkMinutes(c.root);
    out.appendLine(`\n=== ${c.name} (${c.w.branch}) · ${c.check} · ${c.w.dir}`);
    const r = await runCheck(c.w.dir, c.check, minutes * 60_000, signal);
    out.append(r.output);
    out.appendLine(`\n=== ${r.passed ? 'passed' : r.timedOut ? `timed out after ${minutes} min` : r.stopped ? 'stopped' : `failed (exit ${r.code})`}`);
    if (r.stopped) return { kind: 'skipped' };
    if (r.timedOut) return { kind: 'timedOut', command: c.check, minutes, tail: outputTail(r.output) };
    if (!r.passed) return { kind: 'failed', command: c.check, code: r.code, tail: outputTail(r.output) };
  }
  report(t('{0}: merging into {1}…', c.name, c.target));
  const tip = await headOf(c.w.dir);
  const ff = await fastForward(c.root, tip, expected);
  if (ff.ok) return { kind: 'merged', commits: Number(await git(c.root, ['rev-list', '--count', `${expected}..${tip}`]).catch(() => c.commits)) || c.commits };
  return ff.moved ? { kind: 'moved' } : { kind: 'error', detail: ff.detail };
}

function outcomeText(o: LandOutcome, target: string): string {
  switch (o.kind) {
    case 'merged':
      return plural(o.commits, t('merged 1 commit into {0}', target), t('merged {0} commits into {1}', o.commits, target));
    case 'conflict':
      return t('conflicts with {0} in {1}; nothing changed', target, o.files.join(', '));
    case 'failed':
      return t('{0} failed; not merged', o.command);
    case 'timedOut':
      return t('{0} ran past {1} minutes; not merged', o.command, o.minutes);
    case 'moved':
      return t('{0} moved while the check ran; not merged, run the queue again', target);
    case 'error':
      return t('not merged: {0}', o.detail);
    case 'skipped':
      return t('skipped');
  }
}

async function run(deps: LandDeps, only: string | null, root: string | null): Promise<void> {
  if (!deps.enabled()) {
    deps.offerUpgrade();
    return;
  }
  const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Reading worktrees…') }, () => candidates(deps, only, root));
  for (const d of found.dirtyRoots) {
    void vscode.window.showWarningMessage(
      t('{0} has uncommitted changes in its main folder ({1}). Commit or stash them first: the merge queue only lands on a clean branch.', path.basename(d.root), d.files.slice(0, 5).join(', ')),
    );
  }
  const { list } = found;
  if (!list.length) {
    if (!found.dirtyRoots.length) {
      const why = found.busy.length ? t(' Busy panes are left out: {0}.', found.busy.join(', ')) : '';
      void vscode.window.showInformationMessage(t('No worktree is ready to merge: one needs commits its main folder lacks and nothing uncommitted.{0}', why));
    }
    return;
  }
  type Item = vscode.QuickPickItem & { c: Candidate };
  const items: Item[] = list.map((c) => ({
    label: `$(git-branch) ${c.name}`,
    description: [
      plural(c.commits, t('1 commit'), t('{0} commits', c.commits)),
      c.check ? t('check: {0}', c.check) : t('no check'),
      ...(c.review ? [c.review] : []),
      ...(list.some((x) => x.root !== c.root) ? [path.basename(c.root)] : []),
    ].join(' · '),
    detail: c.tests.length ? `$(warning) ${t('Changes tests ({0}): look at them first, a pass may prove less.', c.tests.slice(0, 4).join(', '))}` : undefined,
    picked: !c.tests.length,
    c,
  }));
  const busyNote = found.busy.length ? t(' Busy panes are left out: {0}.', found.busy.join(', ')) : '';
  const picks = await vscode.window.showQuickPick(items, {
    title: t('Merge ready worktrees in order'),
    placeHolder: t('Each is rebased onto its main branch, checked in its worktree, and merged only if the check passes.{0}', busyNote),
    canPickMany: true,
    ignoreFocusOut: true,
  });
  if (!picks?.length) return;
  const queue = picks.map((p) => p.c);
  const noCheck = queue.filter((c) => !c.check);
  if (noCheck.length) {
    const merge = t('Merge without a check');
    const set = t('Set a check command');
    const pick = await vscode.window.showWarningMessage(
      plural(noCheck.length, t('{0} has no check command, so it would merge unchecked.', noCheck[0]!.name), t('{0} worktrees have no check command, so they would merge unchecked.', noCheck.length)),
      { modal: true, detail: t('Set paneherd.mergeQueue.checkCommand (such as npm test) for the folder, or merge them as they are.') },
      set,
      merge,
    );
    if (pick === set) {
      void vscode.commands.executeCommand('workbench.action.openSettings', 'paneherd.mergeQueue.checkCommand');
      return;
    }
    if (pick !== merge) return;
  }

  const results: { c: Candidate; o: LandOutcome }[] = [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('Merge queue'), cancellable: true },
    async (progress, token) => {
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());
      for (const [i, c] of queue.entries()) {
        if (abort.signal.aborted) {
          results.push({ c, o: { kind: 'skipped' } });
          continue;
        }
        const report = (m: string) => progress.report({ message: `${i + 1}/${queue.length} · ${m}` });
        const o = await landOne(c, deps, report, abort.signal).catch((e: unknown): LandOutcome => ({ kind: 'error', detail: e instanceof Error ? e.message : String(e) }));
        results.push({ c, o });
        deps.output().appendLine(`${c.name}: ${outcomeText(o, c.target)}`);
      }
    },
  );
  // Not awaited: the command is over once the queue is; the summary waits for the user.
  void summarize(deps, results);
}

async function summarize(deps: LandDeps, results: { c: Candidate; o: LandOutcome }[]): Promise<void> {
  const n = landCounts(results.map((r) => r.o));
  const lines = results.map((r) => `${r.c.name}: ${outcomeText(r.o, r.c.target)}`);
  const sendable = results.filter((r) => r.c.pane && (r.o.kind === 'failed' || r.o.kind === 'timedOut' || r.o.kind === 'conflict'));
  const send = t('Send to their panes');
  const show = t('Show output');
  const review = t('Review Worktrees');
  const buttons = [...(sendable.length ? [send] : []), show, ...(n.merged ? [review] : [])];
  const head = plural(n.merged, t('Merged 1 of {0}.', results.length), t('Merged {0} of {1}.', n.merged, results.length));
  const message = `${head} ${lines.join(' · ')}`;
  const pick = await (n.merged === results.length ? vscode.window.showInformationMessage(message, ...buttons) : vscode.window.showWarningMessage(message, ...buttons));
  if (pick === show) deps.output().show(true);
  if (pick === review) void vscode.commands.executeCommand('paneherd.reviewWorktrees');
  if (pick === send) {
    let sent = 0;
    for (const r of sendable) {
      const text = r.o.kind === 'conflict' ? conflictBrief(r.o.files, r.c.target) : failureBrief(r.o as Extract<LandOutcome, { kind: 'failed' | 'timedOut' }>, r.c.target);
      if (deps.sendToPane(r.c.pane!.key, text)) sent++;
    }
    void vscode.window.showInformationMessage(plural(sent, t('Sent to 1 pane; it takes it when its turn ends.'), t('Sent to {0} panes; each takes it when its turn ends.', sent)));
  }
}

export function registerLandQueue(deps: LandDeps): vscode.Disposable[] {
  return [vscode.commands.registerCommand('paneherd.mergeQueue', (arg?: { dir?: string; root?: string }) => run(deps, arg?.dir ?? null, arg?.root ?? (arg?.dir ? worktreeRepoRoot(arg.dir) : null)))];
}

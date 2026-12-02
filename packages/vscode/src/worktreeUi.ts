// The editor side of panes' worktrees: picking the branch a new one starts from, and
// Review Worktrees, which lists every worktree Paneherd made in the open repositories
// with what its branch holds, and shows its changes, commits, merges or deletes it.

import * as vscode from 'vscode';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { addRule, cleanRule, defaultRuleFiles, RULE_FILES, type RuleFile } from '@paneherd/core';
import { worktreeRepoRoot } from './worktreePaths.ts';
import {
  cleanupWorktree,
  commitAll,
  listBranches,
  listWorktrees,
  mergeBranch,
  removeWorktree,
  showFile,
  worktreeChanges,
  worktreeState,
  git,
  type WorktreeInfo,
  type WorktreeState,
} from './worktreeGit.ts';

const t = vscode.l10n.t;
const GIT_SCHEME = 'paneherd-git';

export interface WorktreeUiDeps {
  /** Repositories to look in: the workspace's and the open panes'. */
  roots(): Promise<string[]>;
  /** The name of the open pane running in `dir`, or null when none is. */
  paneIn(dir: string): string | null;
  openSession(dir: string): Thenable<unknown>;
}

/**
 * Asks which branch a new worktree starts from. Returns the ref, 'HEAD' for the
 * commit checked out now, or null when the user cancelled.
 */
export async function pickWorktreeBase(root: string): Promise<string | null> {
  const [current, branches] = await Promise.all([
    git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null),
    listBranches(root).catch(() => []),
  ]);
  type Item = vscode.QuickPickItem & { ref: string };
  const items: Item[] = [
    { label: `$(git-commit) ${t('What is checked out now')}`, description: current ?? t('detached HEAD'), ref: 'HEAD' },
    ...branches
      .filter((b) => b.name !== current)
      .map((b) => ({ label: `${b.remote ? '$(cloud)' : '$(git-branch)'} ${b.name}`, description: b.when, ref: b.name })),
  ];
  const pick = await vscode.window.showQuickPick(items, {
    title: t('Start the worktree from'),
    placeHolder: t('The new branch starts from this commit; it does not track it.'),
    matchOnDescription: true,
  });
  return pick?.ref ?? null;
}

interface Entry {
  root: string;
  w: WorktreeInfo;
  state: WorktreeState;
  pane: string | null;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function summary(e: Entry): string {
  const parts: string[] = [];
  if (e.state.commits) parts.push(plural(e.state.commits, t('1 commit not in {0}', e.state.target ?? ''), t('{0} commits not in {1}', e.state.commits, e.state.target ?? '')));
  if (e.state.changes) parts.push(plural(e.state.changes, t('1 uncommitted file'), t('{0} uncommitted files', e.state.changes)));
  if (!parts.length) parts.push(t('nothing new'));
  if (e.pane) parts.push(t('open in {0}', e.pane));
  return parts.join(' · ');
}

const sameDir = (a: string, b: string) =>
  process.platform === 'win32' || process.platform === 'darwin' ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase() : path.normalize(a) === path.normalize(b);

async function collect(deps: WorktreeUiDeps, also: string | null): Promise<Entry[]> {
  const entries: Entry[] = [];
  const roots = await deps.roots();
  if (also && !roots.some((r) => sameDir(r, also))) roots.push(also);
  for (const root of roots) {
    const list = await listWorktrees(root).catch(() => []);
    for (const w of list) {
      const state = await worktreeState(root, w).catch(() => null);
      if (state) entries.push({ root, w, state, pane: deps.paneIn(w.dir) });
    }
  }
  return entries;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function showChanges(e: Entry): Promise<void> {
  const { base, files } = await worktreeChanges(e.w.dir, e.state.target ?? 'HEAD');
  if (!files.length) {
    void vscode.window.showInformationMessage(t('{0} has no changes.', e.pane ?? e.w.branch ?? path.basename(e.w.dir)));
    return;
  }
  const gitUri = (ref: string, file: string) =>
    vscode.Uri.from({ scheme: GIT_SCHEME, path: `/${file}`, query: JSON.stringify({ dir: e.w.dir, ref, file }) });
  const resources = files.map((f) => {
    const onDisk = vscode.Uri.file(path.join(e.w.dir, ...f.path.split('/')));
    return [onDisk, gitUri(f.status === 'added' ? '' : base, f.path), f.status === 'deleted' ? gitUri('', f.path) : onDisk] as const;
  });
  await vscode.commands.executeCommand('vscode.changes', t('Changes in {0}', e.pane ?? e.w.branch ?? path.basename(e.w.dir)), resources);
}

/**
 * Ask for a one-line rule and add it under "## Lessons" in the main folder's AGENTS.md
 * and/or CLAUDE.md, so every new session reads it. Returns the files written, or null.
 */
export async function noteAgentRule(root: string, given?: { rule?: string; files?: RuleFile[] }): Promise<RuleFile[] | null> {
  const text =
    given?.rule ??
    (await vscode.window.showInputBox({
      title: t('A rule for every agent in {0}', path.basename(root)),
      prompt: t('One line, added under "## Lessons" in AGENTS.md or CLAUDE.md. New sessions read it.'),
      placeHolder: t('For example: Run npm test before saying a task is done'),
      ignoreFocusOut: true,
    }));
  const rule = text ? cleanRule(text) : null;
  if (!rule) return null;
  const existing: Record<RuleFile, string | null> = { 'AGENTS.md': null, 'CLAUDE.md': null };
  for (const f of RULE_FILES) existing[f] = await readFile(path.join(root, f), 'utf8').catch(() => null);
  const defaults = defaultRuleFiles(existing);
  const files =
    given?.files ??
    (
      await vscode.window.showQuickPick(
        RULE_FILES.map((f) => ({
          label: f,
          description: [f === 'AGENTS.md' ? t('Codex, Antigravity, Copilot and others') : t('Claude Code'), ...(existing[f] === null ? [t('new file')] : [])].join(' · '),
          picked: defaults.includes(f),
          file: f,
        })),
        { canPickMany: true, title: t('Add the rule to which files?') },
      )
    )?.map((p) => p.file);
  if (!files?.length) return null;
  for (const f of files) {
    const next = addRule(existing[f], rule);
    if (next !== existing[f]) await writeFile(path.join(root, f), next, 'utf8');
  }
  const commit = t('Commit');
  const open = t('Open');
  void vscode.window
    .showInformationMessage(t('Added to {0}. Commit it so new worktrees get it; the merge queue also waits for a clean main folder.', files.join(', ')), commit, open)
    .then(async (pick) => {
      if (pick === open) await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, files[0]!)));
      if (pick !== commit) return;
      try {
        // Only these files: whatever else is staged in the main folder stays as it is.
        await git(root, ['add', '--', ...files]);
        await git(root, ['commit', '-q', '-m', `Agent rule: ${rule}`, '--', ...files]);
        void vscode.window.showInformationMessage(t('Committed {0}.', files.join(', ')));
      } catch (err) {
        void vscode.window.showErrorMessage(errorText(err));
      }
    });
  return files;
}

/** The main folders of the open repositories, worktrees mapped to the folder they belong to. */
async function mainFolders(deps: WorktreeUiDeps): Promise<string[]> {
  const out = new Map<string, string>();
  for (const dir of await deps.roots()) {
    const common = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => null);
    if (!common) continue;
    const root = path.dirname(path.normalize(common.trim()));
    out.set(root.toLowerCase(), root);
  }
  return [...out.values()];
}

type Action = 'changes' | 'review' | 'commit' | 'merge' | 'open' | 'delete' | 'rule';

/** The actions for one worktree, run until the user closes the menu or the worktree is gone. */
async function manage(deps: WorktreeUiDeps, first: Entry): Promise<void> {
  let e: Entry | undefined = first;
  while (e) {
    const name = e.pane ?? e.w.branch ?? path.basename(e.w.dir);
    const items: (vscode.QuickPickItem & { action: Action })[] = [];
    if (e.state.commits || e.state.changes) items.push({ label: `$(diff-multiple) ${t('Show changes')}`, action: 'changes' });
    if (e.state.changes) items.push({ label: `$(git-commit) ${t('Commit all changes…')}`, action: 'commit' });
    if (e.state.target && e.w.branch && e.state.commits) {
      items.push({
        label: `$(git-merge) ${t('Merge into {0}', e.state.target)}`,
        description: e.state.changes ? t('uncommitted changes are not merged') : undefined,
        action: 'merge',
      });
    }
    if (e.state.commits || e.state.changes) items.push({ label: `$(comment-discussion) ${t('Ask another agent to review…')}`, description: t('read-only'), action: 'review' });
    items.push({ label: `$(lightbulb) ${t('Note a rule for every agent…')}`, description: 'AGENTS.md, CLAUDE.md', action: 'rule' });
    if (!e.pane) {
      items.push({ label: `$(terminal) ${t('New session here')}`, action: 'open' });
      items.push({ label: `$(trash) ${t('Delete the worktree and its branch')}`, action: 'delete' });
    }
    const pick = await vscode.window.showQuickPick(items, { title: name, placeHolder: summary(e) });
    if (!pick) return;
    try {
      switch (pick.action) {
        case 'changes':
          await showChanges(e);
          return;
        case 'open':
          await deps.openSession(e.w.dir);
          return;
        case 'review':
          await vscode.commands.executeCommand('paneherd.crossReview', { dir: e.w.dir });
          return;
        case 'rule':
          // Into the main folder: worktrees made later start from its branch.
          await noteAgentRule(e.root);
          return;
        case 'commit': {
          const message = await vscode.window.showInputBox({ title: t('Commit message'), value: name, ignoreFocusOut: true });
          if (!message?.trim()) break;
          await commitAll(e.w.dir, message.trim());
          break;
        }
        case 'merge': {
          const r = await mergeBranch(e.root, e.w.branch!);
          if (r.ok) void vscode.window.showInformationMessage(t('Merged {0} into {1}.', e.w.branch!, e.state.target!));
          else if (r.conflicts.length) {
            void vscode.window.showWarningMessage(
              t('{0} conflicts with {1} in {2}. Nothing was merged; merge it yourself to resolve them.', e.w.branch!, e.state.target!, r.conflicts.join(', ')),
            );
          } else void vscode.window.showErrorMessage(t('Could not merge {0}: {1}', e.w.branch!, r.detail));
          break;
        }
        case 'delete': {
          const loses = e.state.changes > 0 || e.state.commits > 0;
          if (loses) {
            const del = t('Delete');
            const ok = await vscode.window.showWarningMessage(
              t('Delete {0}?', name),
              { modal: true, detail: t('Its work is lost: {0}.', summary({ ...e, pane: null })) },
              del,
            );
            if (ok !== del) break;
          }
          await removeWorktree(e.root, e.w, loses);
          return;
        }
      }
    } catch (err) {
      void vscode.window.showErrorMessage(errorText(err));
    }
    const fresh: WorktreeState | null = await worktreeState(e.root, e.w).catch(() => null);
    e = fresh ? { ...e, state: fresh, pane: deps.paneIn(e.w.dir) } : undefined;
  }
}

async function review(deps: WorktreeUiDeps, only?: string): Promise<void> {
  const entries = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Reading worktrees…') }, () =>
    collect(deps, only ? worktreeRepoRoot(only) : null),
  );
  const target = only ? entries.find((e) => sameDir(e.w.dir, only)) : undefined;
  if (target) return manage(deps, target);
  if (!entries.length) {
    void vscode.window.showInformationMessage(t('There are no worktrees made by Paneherd in the open folders.'));
    return;
  }
  const empty = entries.filter((e) => !e.pane && !e.state.commits && !e.state.changes);
  type Item = vscode.QuickPickItem & { entry?: Entry; sweep?: true; queue?: true };
  const items: Item[] = [];
  const ready = entries.filter((e) => e.state.target && e.w.branch && e.state.commits > 0 && !e.state.changes);
  if (ready.length) {
    items.push({
      label: `$(git-merge) ${t('Merge ready worktrees in order…')}`,
      description: plural(ready.length, t('1 is ready: checked first, then merged'), t('{0} are ready: each checked first, then merged', ready.length)),
      queue: true,
    });
  }
  if (empty.length) items.push({ label: `$(trash) ${plural(empty.length, t('Remove the worktree with nothing new'), t('Remove the {0} worktrees with nothing new', empty.length))}`, sweep: true });
  const roots = [...new Set(entries.map((e) => e.root))];
  for (const root of roots) {
    if (roots.length > 1) items.push({ label: path.basename(root), kind: vscode.QuickPickItemKind.Separator });
    for (const e of entries.filter((x) => x.root === root)) {
      items.push({ label: `$(git-branch) ${e.pane ?? e.w.branch ?? path.basename(e.w.dir)}`, description: summary(e), detail: e.pane ? e.w.branch ?? undefined : undefined, entry: e });
    }
  }
  const pick = await vscode.window.showQuickPick(items, { title: t('Review worktrees'), matchOnDescription: true });
  if (pick?.entry) return manage(deps, pick.entry);
  if (pick?.queue) {
    await vscode.commands.executeCommand('paneherd.mergeQueue');
    return;
  }
  if (!pick?.sweep) return;
  let removed = 0;
  const kept: string[] = [];
  for (const e of empty) {
    const r = await cleanupWorktree(e.root, e.w.dir);
    if (r.removed) removed++;
    else kept.push(e.w.branch ?? path.basename(e.w.dir));
  }
  void vscode.window.showInformationMessage(
    kept.length
      ? t('Removed {0} of them; kept {1}, which git would not remove.', removed, kept.join(', '))
      : plural(removed, t('Removed the worktree.'), t('Removed {0} worktrees.', removed)),
  );
}

export function registerWorktreeUi(deps: WorktreeUiDeps): vscode.Disposable[] {
  return [
    vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, {
      provideTextDocumentContent(uri) {
        const q = JSON.parse(uri.query) as { dir: string; ref: string; file: string };
        return q.ref ? showFile(q.dir, q.ref, q.file) : '';
      },
    }),
    vscode.commands.registerCommand('paneherd.reviewWorktrees', (arg?: { dir?: string }) => review(deps, arg?.dir)),
    vscode.commands.registerCommand('paneherd.addAgentRule', async (arg?: { root?: string; rule?: string; files?: RuleFile[] }) => {
      let root = arg?.root;
      if (!root) {
        const folders = await mainFolders(deps);
        if (!folders.length) {
          void vscode.window.showInformationMessage(t('Open a folder in a git repository first.'));
          return null;
        }
        root =
          folders.length === 1
            ? folders[0]
            : (await vscode.window.showQuickPick(
                folders.map((f) => ({ label: path.basename(f), description: f, f })),
                { placeHolder: t('Add a rule in which repository?') },
              ))?.f;
      }
      return root ? noteAgentRule(root, arg) : null;
    }),
  ];
}

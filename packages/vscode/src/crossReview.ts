// Ask another agent to review a worktree: the editor side of @paneherd/core crossReview.ts.
//
// Opens a reviewer pane of another vendor's agent in the worktree, read-only, and types the
// review brief in (the diff against the main folder's branch, the task when a lead gave one).
// When the reviewer's turn ends, its verdict is kept with the branch (the merge queue shows
// it) and one click sends its findings to the pane that made the branch.

import * as vscode from 'vscode';
import path from 'node:path';
import {
  REVIEW_AGENTS,
  defaultReviewer,
  findingsBrief,
  parseVerdict,
  readOnlyArgs,
  reviewBrief,
  testsTouched,
  type AgentId,
  type ReviewAgent,
} from '@paneherd/core';
import type { OpenRequest, Pane, PaneManager } from './paneManager.ts';
import type { TaskQueue } from './taskQueue.ts';
import { branchNote, git, gitRoot, setBranchNote } from './worktreeGit.ts';
import { worktreeRepoRoot } from './worktreePaths.ts';

const t = vscode.l10n.t;

export interface CrossReviewDeps {
  panes: PaneManager;
  queue: TaskQueue;
  openPane(req: OpenRequest): Promise<Pane | undefined>;
  lastReply(paneKey: string): Promise<string | null>;
  title(p: Pane): string;
  agentLabel(agent: AgentId): string;
  enabled(): boolean;
  offerUpgrade(): void;
}

interface Review {
  reviewer: ReviewAgent;
  /** The pane that made the branch, when one was open in the worktree. */
  author: string | null;
  name: string;
  dir: string;
}

const sameDir = (a: string, b: string) =>
  process.platform === 'win32' || process.platform === 'darwin' ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase() : path.normalize(a) === path.normalize(b);

export class CrossReviews implements vscode.Disposable {
  readonly #d: CrossReviewDeps;
  /** Reviewer pane → its review, until its first turn ends. */
  readonly #open = new Map<string, Review>();
  readonly #sub: vscode.Disposable;

  constructor(d: CrossReviewDeps) {
    this.#d = d;
    this.#sub = d.panes.onDidChange(() => this.#watch());
  }

  dispose(): void {
    this.#sub.dispose();
  }

  /** Whether the pane is a reviewer Paneherd opened (it is not the worktree's author). */
  isReviewer(paneKey: string): boolean {
    return this.#open.has(paneKey);
  }

  /** Opens a reviewer for the worktree in `dir`; the reviewer pane's key, or undefined. */
  async start(dir: string, agent?: ReviewAgent): Promise<string | undefined> {
    if (!this.#d.enabled()) {
      this.#d.offerUpgrade();
      return undefined;
    }
    const root = worktreeRepoRoot(dir) ?? (await gitRoot(dir));
    const target = root ? await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null) : null;
    const branch = await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
    if (!root || !target || !branch || branch === 'HEAD' || sameDir(root, dir)) {
      void vscode.window.showInformationMessage(t('A review needs a worktree on its own branch, next to a main folder that has a branch checked out.'));
      return undefined;
    }
    const base = await git(dir, ['merge-base', target, 'HEAD']);
    // Against the commit where the branch left: its commits and its uncommitted changes together.
    const [stat, diff, names] = await Promise.all([
      git(dir, ['diff', '--stat', base]),
      git(dir, ['diff', base], true),
      git(dir, ['diff', '-z', '--name-only', '--no-renames', base]),
    ]);
    if (!diff.trim()) {
      void vscode.window.showInformationMessage(t('{0} has no changes against {1} to review.', branch, target));
      return undefined;
    }
    const author = this.#d.panes.panes.find((p) => p.status.state !== 'exited' && sameDir(p.cwd, dir) && !this.#open.has(p.key)) ?? null;
    const authorAgent = (author?.agent ?? null) as AgentId | null;
    const reviewer = agent ?? (await this.#pick(authorAgent));
    if (!reviewer) return undefined;
    const name = author ? this.#d.title(author) : branch;
    const brief = reviewBrief({
      authorAgent: authorAgent ? this.#d.agentLabel(authorAgent) : t('coding agent'),
      authorTitle: name,
      target,
      base: base.slice(0, 12),
      task: await branchNote(dir, branch, 'paneherdTask'),
      stat,
      diff,
      testsChanged: testsTouched(names.split('\0').filter(Boolean)),
    });
    const pane = await this.#d.openPane({ cwd: dir, agent: reviewer, title: t('review · {0}', name), extra: () => ({ args: readOnlyArgs(reviewer), env: {} }) });
    if (!pane) return undefined;
    this.#open.set(pane.key, { reviewer, author: author?.key ?? null, name, dir });
    this.#d.queue.add(brief, [pane.key]);
    return pane.key;
  }

  async #pick(author: AgentId | null): Promise<ReviewAgent | undefined> {
    const first = defaultReviewer(author);
    const order = [first, ...REVIEW_AGENTS.filter((a) => a !== first)];
    const pick = await vscode.window.showQuickPick(
      order.map((a) => ({
        label: this.#d.agentLabel(a),
        description: a === author ? t('same agent as the author') : t('another vendor: a second opinion'),
        a,
      })),
      { title: t('Review with which agent?'), placeHolder: t('It runs read-only in the worktree and reads the diff against the main branch.') },
    );
    return pick?.a;
  }

  #watch(): void {
    for (const [key, r] of this.#open) {
      const p = this.#d.panes.get(key);
      if (!p || p.status.state === 'exited') {
        this.#open.delete(key);
        continue;
      }
      // Its first turn is the review: done once it ended with nothing queued for it.
      if (p.status.state !== 'finished' || this.#d.queue.countFor(key) > 0) continue;
      this.#open.delete(key);
      void this.#done(p, r);
    }
  }

  async #done(p: Pane, r: Review): Promise<void> {
    const reply = (await this.#d.lastReply(p.key).catch(() => null)) ?? '';
    const verdict = parseVerdict(reply);
    await setBranchNote(r.dir, 'paneherdReview', `${verdict ?? 'none'} ${r.reviewer}`).catch(() => undefined);
    const who = this.#d.agentLabel(r.reviewer);
    const message =
      verdict === 'approve'
        ? t('{0} reviewed {1}: approved.', who, r.name)
        : verdict === 'changes'
          ? t('{0} reviewed {1}: changes requested.', who, r.name)
          : t('{0} reviewed {1} (no verdict line).', who, r.name);
    const author = r.author ? this.#d.panes.get(r.author) : undefined;
    const send = author && author.status.state !== 'exited' ? t('Send to {0}', this.#d.title(author)) : null;
    const show = t('Show the review');
    const buttons = [...(send && verdict !== 'approve' ? [send] : []), show, ...(send && verdict === 'approve' ? [send] : [])];
    const pick = await (verdict === 'approve' ? vscode.window.showInformationMessage(message, ...buttons) : vscode.window.showWarningMessage(message, ...buttons));
    if (pick === show) this.#d.panes.focus(p.key);
    if (pick === send && author && reply) {
      this.#d.queue.add(findingsBrief(who, reply), [author.key]);
      void vscode.window.setStatusBarMessage(t('Sent the review to {0}', this.#d.title(author)), 4000);
    }
  }
}

/** What the merge queue shows of a branch's last review: "approved by Codex", or null. */
export function reviewNote(value: string | null, label: (agent: AgentId) => string): string | null {
  if (!value) return null;
  const [verdict, agent] = value.split(' ');
  const by = agent && (REVIEW_AGENTS as readonly string[]).includes(agent) ? label(agent as AgentId) : null;
  if (verdict === 'approve') return by ? t('approved by {0}', by) : t('approved in review');
  if (verdict === 'changes') return by ? t('{0} asked for changes', by) : t('changes asked in review');
  return null;
}

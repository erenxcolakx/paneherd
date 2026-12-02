// Queued prompts: typed into a pane when its turn ends.
//
// A task waits until one of its panes is free (ready, or Claude ended its turn),
// is typed in like a broadcast, and leaves the queue once the pane reports the
// prompt submitted. It is never typed twice: a pane that does not take it marks
// the task failed, and the user decides what to do with it.

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { assignTasks } from '@paneherd/core';
import type { Pane, PaneManager } from './paneManager.ts';
import { storableTasks, tasksForPanes, type StoredTask } from './queueStore.ts';

/** Typing waits up to two minutes for a starting pane's prompt, then presses Enter again a few times. */
const SUBMIT_TIMEOUT_MS = 150_000;
const CHECK_MS = 5_000;

export interface QueuedTask {
  readonly id: string;
  readonly text: string;
  /** Panes that may take it, in the order they were picked; empty once all of them closed. */
  paneKeys: string[];
  readonly addedAt: number;
  /** It starts no earlier than this (ms): a prompt left for later; null to start as soon as a pane is free. */
  readonly notBefore: number | null;
  state: 'waiting' | 'sending' | 'failed';
  /** While sending, and after it failed: the pane it was typed into, and that pane's prompt count before. */
  sentTo: { paneKey: string; prompts: number; at: number } | null;
}

export interface TaskQueueDeps {
  /** Whether queued tasks may start (Pro). Tasks added earlier stay queued without it. */
  enabled(): boolean;
  /** While Claude's 5-hour limit is used up: when it resets (ms). Claude panes take no queued task until then. */
  claudeHoldUntil?(): number | null;
}

export class TaskQueue implements vscode.Disposable {
  readonly #panes: PaneManager;
  readonly #deps: TaskQueueDeps;
  readonly #tasks: QueuedTask[] = [];
  #paused = false;
  #hold: number | null = null;
  readonly #onDidChange = new vscode.EventEmitter<void>();
  /** Fires when a task is added, starts, finishes, fails or is removed. */
  readonly onDidChange = this.#onDidChange.event;
  readonly #onDidDeliver = new vscode.EventEmitter<QueuedTask>();
  /** A pane took a queued prompt: it reported the prompt submitted. */
  readonly onDidDeliver = this.#onDidDeliver.event;
  readonly #disposables: vscode.Disposable[];

  constructor(panes: PaneManager, deps: TaskQueueDeps) {
    this.#panes = panes;
    this.#deps = deps;
    // A pane that never reports its prompt sends no event either.
    const timer = setInterval(() => this.pump(), CHECK_MS);
    this.#disposables = [
      this.#onDidChange,
      this.#onDidDeliver,
      { dispose: () => clearInterval(timer) },
      panes.onDidChange(() => this.pump()),
      panes.onDidClose((key) => this.#dropPane(key)),
    ];
  }

  dispose(): void {
    for (const d of this.#disposables) d.dispose();
  }

  get items(): readonly QueuedTask[] {
    return this.#tasks;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** When the 5-hour limit lets Claude panes take tasks again; null when nothing holds the queue. */
  get holdUntil(): number | null {
    return this.#hold;
  }

  add(text: string, paneKeys: readonly string[], notBefore: number | null = null): QueuedTask | null {
    const keys = [...new Set(paneKeys)].filter((k) => this.#panes.get(k));
    if (!text.trim() || !keys.length) return null;
    const task: QueuedTask = { id: randomUUID(), text, paneKeys: keys, addedAt: Date.now(), notBefore, state: 'waiting', sentTo: null };
    this.#tasks.push(task);
    this.#onDidChange.fire();
    this.pump();
    return task;
  }

  /** Remove a task that has not been typed in yet, or one that failed. */
  remove(id: string): boolean {
    const i = this.#tasks.findIndex((t) => t.id === id && t.state !== 'sending');
    if (i < 0) return false;
    this.#tasks.splice(i, 1);
    this.#onDidChange.fire();
    return true;
  }

  /** What to keep across a window reload. */
  dump(): StoredTask[] {
    return storableTasks(this.#tasks);
  }

  /** Brings back saved tasks whose panes are open again; the queue stays as it is if it already holds tasks. */
  restore(stored: readonly StoredTask[]): void {
    if (this.#tasks.length) return;
    for (const t of tasksForPanes(stored, (k) => Boolean(this.#panes.get(k)))) {
      this.#tasks.push({ ...t, notBefore: t.notBefore ?? null, sentTo: null });
    }
    if (this.#tasks.length) {
      this.#onDidChange.fire();
      this.pump();
    }
  }

  setPaused(paused: boolean): void {
    if (paused === this.#paused) return;
    this.#paused = paused;
    this.#onDidChange.fire();
    this.pump();
  }

  /** Tasks this pane may take that have not started, plus one being typed into it. */
  countFor(key: string): number {
    return this.#tasks.filter((t) => (t.state === 'waiting' && t.paneKeys.includes(key)) || (t.state === 'sending' && t.sentTo?.paneKey === key)).length;
  }

  /** A task is being typed into this pane: its finished turn is about to become the next one. */
  sendingTo(key: string): boolean {
    return this.#tasks.some((t) => t.state === 'sending' && t.sentTo?.paneKey === key);
  }

  #free(p: Pane | undefined): boolean {
    if (!p || !p.tracked || this.sendingTo(p.key)) return false;
    return p.status.state === 'ready' || p.status.state === 'finished';
  }

  /** Settle tasks being typed in, then start the ones whose pane is free. */
  pump(): void {
    const now = Date.now();
    let changed = false;
    for (const task of [...this.#tasks]) {
      if (task.state !== 'sending' || !task.sentTo) continue;
      const p = this.#panes.get(task.sentTo.paneKey);
      if (p && p.prompts > task.sentTo.prompts) {
        this.#tasks.splice(this.#tasks.indexOf(task), 1);
        this.#onDidDeliver.fire(task);
        changed = true;
      } else if (now - task.sentTo.at > SUBMIT_TIMEOUT_MS) {
        task.state = 'failed';
        changed = true;
      }
    }
    const hold = this.#deps.claudeHoldUntil?.() ?? null;
    if (hold !== this.#hold) {
      this.#hold = hold;
      changed = true;
    }
    if (!this.#paused && this.#deps.enabled()) {
      // A prompt left for later waits for its time (the pump runs every few seconds).
      const waiting = this.#tasks.filter((t) => t.state === 'waiting' && (t.notBefore === null || t.notBefore <= now));
      const takes = (k: string) => {
        const p = this.#panes.get(k);
        return this.#free(p) && !(hold !== null && p?.agent === 'claude');
      };
      for (const { task, paneKey } of assignTasks(waiting, takes)) {
        const p = this.#panes.get(paneKey)!;
        task.state = 'sending';
        task.sentTo = { paneKey, prompts: p.prompts, at: now };
        this.#panes.broadcast([paneKey], task.text);
        changed = true;
      }
    }
    if (changed) this.#onDidChange.fire();
  }

  #dropPane(key: string): void {
    let changed = false;
    for (const task of this.#tasks) {
      if (task.paneKeys.includes(key)) {
        task.paneKeys = task.paneKeys.filter((k) => k !== key);
        changed = true;
      }
      // Typed into a pane that closed before it took the prompt: another pane may still take it.
      if (task.state === 'sending' && task.sentTo?.paneKey === key) {
        task.state = 'waiting';
        task.sentTo = null;
      }
    }
    if (changed) {
      this.#onDidChange.fire();
      this.pump();
    }
  }
}

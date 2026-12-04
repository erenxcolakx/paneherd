// Permission prompts from every pane, answered in one place.
//
// A pane's PermissionRequest hook waits here. Claude shows its dialog in the
// terminal concurrently; Codex shows its own dialog after a shorter timeout.
// A later hook event from the same
// pane shows the prompt was settled in the terminal (the tool ran, the turn ended,
// a new prompt started), and the entry goes away with no decision. So does an
// entry whose hook gave up, and one left unanswered for PERMISSION_WAIT_S.

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { PERMISSION_WAIT_S, inboxReply, promptSettledBy, questionReply, toolSignature, type HookEvent, type InboxDecision, type ToolCall } from '@paneherd/core';
import type { HookReply } from './hookServer.ts';

export type { InboxDecision };

export interface PendingPermission {
  readonly id: string;
  readonly paneKey: string;
  readonly call: ToolCall;
  /** "Don't ask again" rules Claude offered; "always" applies them. */
  readonly suggestions: readonly unknown[] | null;
  readonly since: number;
  /** Set when another pane recently changed the file this call writes. */
  readonly conflict: string | null;
}

interface Entry {
  item: PendingPermission;
  signature: string;
  resolve(reply: HookReply): void;
  timer: NodeJS.Timeout;
}

export class PermissionInbox implements vscode.Disposable {
  /** Insertion order is arrival order. */
  readonly #entries = new Map<string, Entry>();
  readonly #onDidChange = new vscode.EventEmitter<void>();
  readonly #onDidAdd = new vscode.EventEmitter<PendingPermission>();
  readonly #onDidAnswer = new vscode.EventEmitter<PendingPermission>();
  readonly onDidChange = this.#onDidChange.event;
  readonly onDidAdd = this.#onDidAdd.event;
  /** A prompt got a decision here (not "terminal"); the agent acts on it right away. */
  readonly onDidAnswer = this.#onDidAnswer.event;

  dispose(): void {
    for (const id of [...this.#entries.keys()]) this.#settle(id, null);
    this.#onDidChange.dispose();
    this.#onDidAdd.dispose();
    this.#onDidAnswer.dispose();
  }

  get items(): PendingPermission[] {
    return [...this.#entries.values()].map((e) => e.item);
  }

  hasPending(paneKey: string): boolean {
    return this.items.some((i) => i.paneKey === paneKey);
  }

  /** Hold a PermissionRequest until the user decides or the prompt is settled elsewhere. */
  wait(paneKey: string, call: ToolCall, ev: HookEvent, signal: AbortSignal, conflict: string | null, timeoutS = PERMISSION_WAIT_S): Promise<HookReply> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const item: PendingPermission = { id: randomUUID(), paneKey, call, suggestions: ev.permissionSuggestions, since: Date.now(), conflict };
      const timer = setTimeout(() => this.#settle(item.id, null), timeoutS * 1000);
      this.#entries.set(item.id, { item, signature: toolSignature(call), resolve, timer });
      signal.addEventListener('abort', () => this.#settle(item.id, null), { once: true });
      this.#onDidChange.fire();
      this.#onDidAdd.fire(item);
    });
  }

  /**
   * Answer from the sidebar or a notification. False when the prompt is already gone,
   * and for a question (AskUserQuestion), which only answers or a deny settle.
   * For a plan (ExitPlanMode), "always" approves it and auto-accepts edits for the
   * session, and a deny may carry a note on what to change.
   */
  decide(id: string, decision: InboxDecision, note?: string): boolean {
    const e = this.#entries.get(id);
    if (!e) return false;
    const call = e.item.call;
    const question = call.name === 'AskUserQuestion';
    if (question && (decision === 'allow' || decision === 'always')) return false;
    const reply = inboxReply(call, e.item.suggestions, decision, { note });
    this.#settle(id, reply);
    if (reply) this.#onDidAnswer.fire(e.item);
    return true;
  }

  /** Answer a question (AskUserQuestion): its text -> the chosen label(s) or typed text. False when it is gone or is no question. */
  answer(id: string, answers: Record<string, string>): boolean {
    const e = this.#entries.get(id);
    if (!e || e.item.call.name !== 'AskUserQuestion') return false;
    this.#settle(id, questionReply(e.item.call, answers));
    this.#onDidAnswer.fire(e.item);
    return true;
  }

  /** A later event from a pane: drop the prompts it shows were answered in the terminal. */
  observe(paneKey: string, ev: HookEvent): void {
    switch (ev.name) {
      case 'PreToolUse':
      case 'PostToolUse':
      case 'PostToolUseFailure': {
        for (const [id, e] of this.#entries) if (e.item.paneKey === paneKey && promptSettledBy(e.item.call, ev)) this.#settle(id, null);
        return;
      }
      case 'UserPromptSubmit':
      case 'Stop':
      case 'SessionStart':
      case 'SessionEnd':
        return this.dropPane(paneKey);
    }
  }

  dropPane(paneKey: string): void {
    for (const [id, e] of this.#entries) if (e.item.paneKey === paneKey) this.#settle(id, null);
  }

  #settle(id: string, reply: HookReply): void {
    const e = this.#entries.get(id);
    if (!e) return;
    this.#entries.delete(id);
    clearTimeout(e.timer);
    e.resolve(reply);
    this.#onDidChange.fire();
  }
}

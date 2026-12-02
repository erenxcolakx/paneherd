// Permission prompts from every Claude session, answered in one place: the CLI's twin of the
// extension's PermissionInbox, without VS Code.
//
// A session's PermissionRequest hook waits here while Claude shows its own dialog in the
// terminal; whichever answers first wins. A later hook event from the same session shows the
// prompt was settled in the terminal, and the entry goes away with no decision. So does an
// entry whose hook gave up, and one left unanswered for PERMISSION_WAIT_S.

import { randomUUID } from 'node:crypto';
import { inboxReply, PERMISSION_WAIT_S, promptSettledBy, type HookEvent, type InboxDecision, type ToolCall } from '@paneherd/core';

export interface PendingPermission {
  readonly id: string;
  /** The session it came from (see daemon.ts sessionKey). */
  readonly key: string;
  readonly call: ToolCall;
  readonly suggestions: readonly unknown[] | null;
  readonly since: number;
}

interface Entry {
  item: PendingPermission;
  resolve(reply: object | null): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Told to Claude when the user denies from the inbox. */
const FROM = 'the Paneherd inbox';

export class Inbox {
  /** Insertion order is arrival order. */
  readonly #entries = new Map<string, Entry>();
  readonly #onChange: () => void;
  readonly #waitMs: number;

  constructor(onChange: () => void, waitMs = PERMISSION_WAIT_S * 1000) {
    this.#onChange = onChange;
    this.#waitMs = waitMs;
  }

  get items(): PendingPermission[] {
    return [...this.#entries.values()].map((e) => e.item);
  }

  get(id: string): PendingPermission | undefined {
    return this.#entries.get(id)?.item;
  }

  /** Hold a PermissionRequest until the user decides or the prompt is settled elsewhere. Resolves to the hook output, or null for none. */
  wait(key: string, call: ToolCall, suggestions: readonly unknown[] | null, signal: AbortSignal, now = Date.now()): Promise<object | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const item: PendingPermission = { id: randomUUID(), key, call, suggestions, since: now };
      const timer = setTimeout(() => this.#settle(item.id, null), this.#waitMs);
      timer.unref?.();
      this.#entries.set(item.id, { item, resolve, timer });
      signal.addEventListener('abort', () => this.#settle(item.id, null), { once: true });
      this.#onChange();
    });
  }

  /**
   * Answer a prompt. False when it is gone, and for a question (AskUserQuestion), which only a
   * deny (skip) settles here. A plan's deny may carry a note on what to change.
   */
  decide(id: string, decision: InboxDecision, note?: string): boolean {
    const e = this.#entries.get(id);
    if (!e) return false;
    if (e.item.call.name === 'AskUserQuestion' && (decision === 'allow' || decision === 'always')) return false;
    this.#settle(id, inboxReply(e.item.call, e.item.suggestions, decision, { note, from: FROM }));
    return true;
  }

  /** A later event from a session: drop the prompts it shows were answered in the terminal. */
  observe(key: string, ev: HookEvent): void {
    switch (ev.name) {
      case 'PreToolUse':
      case 'PostToolUse':
      case 'PostToolUseFailure':
        // The same call ran, or (for a plan or a question) the session went on: settled in the terminal.
        for (const [id, e] of this.#entries) if (e.item.key === key && promptSettledBy(e.item.call, ev)) this.#settle(id, null);
        return;
      case 'UserPromptSubmit':
      case 'Stop':
      case 'SessionStart':
      case 'SessionEnd':
        if (!ev.subagent) this.dropSession(key);
        return;
    }
  }

  dropSession(key: string): void {
    for (const [id, e] of this.#entries) if (e.item.key === key) this.#settle(id, null);
  }

  dispose(): void {
    for (const id of [...this.#entries.keys()]) this.#settle(id, null);
  }

  #settle(id: string, reply: object | null): void {
    const e = this.#entries.get(id);
    if (!e) return;
    this.#entries.delete(id);
    clearTimeout(e.timer);
    e.resolve(reply);
    this.#onChange();
  }
}

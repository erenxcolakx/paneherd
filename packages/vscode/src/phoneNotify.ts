// When to notify a paired phone. A pane that needs the user is told to the phone
// only if it still needs them PHONE_NOTIFY_DELAY_MS later: someone at the computer
// has answered by then, and their phone stays quiet. No vscode imports: tested in
// plain Node.

/** What a phone shows; `tag` (the pane key) makes a newer notification replace an older one. */
export interface PhoneNotification {
  title: string;
  body: string;
  tag: string;
  windowId: string;
}

export const PHONE_NOTIFY_DELAY_MS = 20_000;
/**
 * The editor's window is focused on the pane when it starts needing the user.
 * That says nothing about whether they are at the computer, so the phone waits
 * longer: answering or typing in that time cancels it, walking away does not.
 */
export const PHONE_NOTIFY_WATCHED_DELAY_MS = 120_000;

export class PhoneNotifier {
  readonly #send: (n: PhoneNotification) => void;
  readonly #delay: number;
  readonly #watchedDelay: number;
  readonly #timers = new Map<string, { timer: NodeJS.Timeout; build: () => PhoneNotification | null }>();

  constructor(send: (n: PhoneNotification) => void, delay = PHONE_NOTIFY_DELAY_MS, watchedDelay = PHONE_NOTIFY_WATCHED_DELAY_MS) {
    this.#send = send;
    this.#delay = delay;
    this.#watchedDelay = watchedDelay;
  }

  /**
   * Notify about pane `key` after the delay, with what `build` says then: null
   * when the pane no longer needs the user. A pane already waiting keeps its
   * time and takes the newer `build`. `watched`: the user was looking at the pane.
   */
  schedule(key: string, build: () => PhoneNotification | null, watched = false): void {
    const waiting = this.#timers.get(key);
    if (waiting) return void (waiting.build = build);
    const timer = setTimeout(() => {
      const entry = this.#timers.get(key);
      this.#timers.delete(key);
      const n = entry?.build();
      if (n) this.#send(n);
    }, watched ? this.#watchedDelay : this.#delay);
    this.#timers.set(key, { timer, build });
  }

  cancel(key: string): void {
    clearTimeout(this.#timers.get(key)?.timer);
    this.#timers.delete(key);
  }

  dispose(): void {
    for (const t of this.#timers.values()) clearTimeout(t.timer);
    this.#timers.clear();
  }
}

// The user's license key lives in VS Code SecretStorage (the OS keychain). The
// one-time Pro trial's end lives in globalState, synced by Settings Sync so it
// cannot be started again on another machine with the same account.

import * as vscode from 'vscode';
import { entitlementsFor, LICENSE_PUBLIC_KEY_PEM, TRIAL_MS, verifyLicenseKey, type Entitlements, type LicenseResult } from '@paneherd/core';

const SECRET_KEY = 'paneherd.licenseKey';
const TRIAL_KEY = 'paneherd.trialEndsAt';

type SyncedMemento = vscode.Memento & { setKeysForSync(keys: readonly string[]): void };

export class LicenseStore implements vscode.Disposable {
  #result: LicenseResult | null = null;
  #trialTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #onDidChange = new vscode.EventEmitter<Entitlements>();
  readonly onDidChange = this.#onDidChange.event;
  readonly #onDidEndTrial = new vscode.EventEmitter<void>();
  /** Fires when a trial runs out while this window is open, unless a key was entered. */
  readonly onDidEndTrial = this.#onDidEndTrial.event;
  readonly #sub: vscode.Disposable;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly state: SyncedMemento,
  ) {
    state.setKeysForSync([TRIAL_KEY]);
    // Another window may enter or remove the key.
    this.#sub = secrets.onDidChange((e) => {
      if (e.key === SECRET_KEY) void this.load();
    });
  }

  dispose(): void {
    clearTimeout(this.#trialTimer);
    this.#sub.dispose();
    this.#onDidChange.dispose();
    this.#onDidEndTrial.dispose();
  }

  get entitlements(): Entitlements {
    // Re-evaluated on every read so an expiring key or trial lapses without a reload.
    const r = this.#result;
    if (r?.ok && r.license.exp !== null && r.license.exp <= Date.now()) return entitlementsFor({ ok: false, error: 'expired' }, this.trialEndsAt);
    return entitlementsFor(r, this.trialEndsAt);
  }

  /** The stored key's verification result, or null when no key is stored. */
  get result(): LicenseResult | null {
    return this.#result;
  }

  /** When the trial ends or ended (epoch ms); null if it was never started. */
  get trialEndsAt(): number | null {
    const v = this.state.get<unknown>(TRIAL_KEY);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }

  /** The trial is offered once, and only to someone without Pro. */
  get canStartTrial(): boolean {
    return this.trialEndsAt === null && this.entitlements.plan === 'free';
  }

  async load(): Promise<void> {
    const key = await this.secrets.get(SECRET_KEY);
    this.#result = key ? verifyLicenseKey(key, LICENSE_PUBLIC_KEY_PEM) : null;
    this.#armTrialTimer();
    this.#onDidChange.fire(this.entitlements);
  }

  /** Starts the one-time trial; false if it was already used or Pro is active. */
  async startTrial(): Promise<boolean> {
    if (!this.canStartTrial) return false;
    await this.state.update(TRIAL_KEY, Date.now() + TRIAL_MS);
    this.#armTrialTimer();
    this.#onDidChange.fire(this.entitlements);
    return true;
  }

  /** Verifies first; an invalid key is never stored. */
  async set(key: string): Promise<LicenseResult> {
    const result = verifyLicenseKey(key, LICENSE_PUBLIC_KEY_PEM);
    if (result.ok) {
      await this.secrets.store(SECRET_KEY, key.replace(/\s+/g, ''));
      this.#result = result;
      this.#onDidChange.fire(this.entitlements);
    }
    return result;
  }

  async clear(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
    this.#result = null;
    this.#onDidChange.fire(this.entitlements);
  }

  #armTrialTimer(): void {
    clearTimeout(this.#trialTimer);
    const ends = this.trialEndsAt;
    if (ends === null || ends <= Date.now()) return;
    // setTimeout caps at about 24.8 days; the trial is shorter.
    this.#trialTimer = setTimeout(() => {
      const pro = this.#result?.ok === true;
      this.#onDidChange.fire(this.entitlements);
      if (!pro) this.#onDidEndTrial.fire();
    }, ends - Date.now() + 1000);
  }
}

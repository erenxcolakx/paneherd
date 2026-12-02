// Phones paired with the phone remote, kept in VS Code's secret storage so every
// window, now and after a restart, meets them in their rooms. Each phone has its
// own secret; disconnecting one forgets only that secret.

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { cleanName, isSecret, parseSubscription, type PushSubscriptionKeys } from '@paneherd/core';

const SECRET_KEY = 'paneherd.remote.devices';

export interface RemoteDevice {
  id: string;
  name: string;
  secret: string;
  pairedAt: number;
  /** Where to notify this phone, once it asked to be notified. */
  push?: PushSubscriptionKeys;
}

function parseDevices(raw: string | undefined): RemoteDevice[] {
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((d): d is RemoteDevice => !!d && typeof d.id === 'string' && typeof d.name === 'string' && isSecret(d.secret) && typeof d.pairedAt === 'number')
    .map((d) => {
      const push = parseSubscription(d.push);
      return push ? { id: d.id, name: d.name, secret: d.secret, pairedAt: d.pairedAt, push } : { id: d.id, name: d.name, secret: d.secret, pairedAt: d.pairedAt };
    });
}

export class RemoteDevices implements vscode.Disposable {
  #devices: RemoteDevice[] = [];
  readonly #onDidChange = new vscode.EventEmitter<void>();
  /** A phone was paired or disconnected, in this window or another one. */
  readonly onDidChange = this.#onDidChange.event;
  readonly #subscription: vscode.Disposable;

  constructor(private readonly secrets: vscode.SecretStorage) {
    this.#subscription = secrets.onDidChange(async (e) => {
      if (e.key !== SECRET_KEY) return;
      await this.load();
      this.#onDidChange.fire();
    });
  }

  dispose(): void {
    this.#subscription.dispose();
    this.#onDidChange.dispose();
  }

  async load(): Promise<void> {
    this.#devices = parseDevices(await this.secrets.get(SECRET_KEY));
  }

  get devices(): readonly RemoteDevice[] {
    return this.#devices;
  }

  async add(name: string, secret: string): Promise<RemoteDevice> {
    // Read again first: another window may have paired a phone meanwhile.
    await this.load();
    const device = { id: randomUUID(), name: cleanName(name), secret, pairedAt: Date.now() };
    this.#devices = [...this.#devices, device];
    await this.#save();
    return device;
  }

  async remove(ids: readonly string[]): Promise<void> {
    await this.load();
    this.#devices = this.#devices.filter((d) => !ids.includes(d.id));
    await this.#save();
  }

  /** Notify this phone with `sub` from now on, or not at all (null). Every window hears it; only a change is saved. */
  async setPush(id: string, sub: PushSubscriptionKeys | null, ifEndpoint?: string): Promise<void> {
    await this.load();
    const d = this.#devices.find((x) => x.id === id);
    if (!d || JSON.stringify(d.push ?? null) === JSON.stringify(sub)) return;
    // Dropping a subscription the push service gave up on: the phone may have sent a newer one meanwhile.
    if (ifEndpoint !== undefined && d.push?.endpoint !== ifEndpoint) return;
    this.#devices = this.#devices.map((x) => {
      if (x !== d) return x;
      const { push: _, ...rest } = x;
      return sub ? { ...rest, push: sub } : rest;
    });
    await this.#save();
  }

  async #save(): Promise<void> {
    if (this.#devices.length) await this.secrets.store(SECRET_KEY, JSON.stringify(this.#devices));
    else await this.secrets.delete(SECRET_KEY);
    this.#onDidChange.fire();
  }
}

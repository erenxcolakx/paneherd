// Browsers paired with the Chrome companion, kept in VS Code's secret storage so
// every window, now and after a restart, accepts them. One token per extension
// origin: pairing again from the same extension replaces its token.

import * as vscode from 'vscode';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { CompanionAuth } from './companionServer.ts';

const SECRET_KEY = 'paneherd.companion';

interface Paired {
  token: string;
  origin: string;
  name: string;
  pairedAt: number;
}

function parsePaired(raw: string | undefined): Paired[] {
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.filter(
    (p): p is Paired => !!p && typeof p.token === 'string' && typeof p.origin === 'string' && typeof p.name === 'string' && typeof p.pairedAt === 'number',
  );
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class CompanionAuthStore implements CompanionAuth, vscode.Disposable {
  #paired: Paired[] = [];
  readonly #onDidChange = new vscode.EventEmitter<void>();
  /** Pairing or unpairing happened, in this window or another one. */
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
    this.#paired = parsePaired(await this.secrets.get(SECRET_KEY));
  }

  get paired(): boolean {
    return this.#paired.length > 0;
  }

  async check(token: string, origin: string): Promise<boolean> {
    const known = () => this.#paired.some((p) => p.origin === origin && sameToken(p.token, token));
    if (known()) return true;
    // Paired in another window, whose change this window may not have heard of yet.
    await this.load();
    return known();
  }

  async issue(origin: string, name: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    // Read again first: another window may have paired a browser meanwhile.
    await this.load();
    this.#paired = [...this.#paired.filter((p) => p.origin !== origin), { token, origin, name, pairedAt: Date.now() }];
    await this.secrets.store(SECRET_KEY, JSON.stringify(this.#paired));
    return token;
  }

  /** Forget every paired browser. */
  async clear(): Promise<void> {
    this.#paired = [];
    await this.secrets.delete(SECRET_KEY);
  }
}

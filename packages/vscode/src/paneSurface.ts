// What a pane runs in. Today that is a VS Code terminal (NativeSurface); Paneherd's own
// terminal (a webview with xterm.js over a pty) is the second kind, see docs/terminal-gecisi.md.
// PaneManager talks to surfaces only, so both kinds behave the same to the rest of Paneherd.

import * as vscode from 'vscode';

export interface SurfaceOptions {
  name: string;
  shellPath: string;
  /** A string is one Windows command line, passed as is. */
  shellArgs: string[] | string;
  cwd: string;
  /** null removes a variable the editor's own environment has. */
  env: Record<string, string | null>;
  /** The pane's color as a theme color id (terminal.ansi*), and its icon. */
  color: string | undefined;
  icon: string;
  viewColumn: number;
}

/** How a status reads in a pane's header; the tones are the sidebar's status colors. */
export interface SurfaceBadge {
  label: string;
  tone: 'ok' | 'busy' | 'warn' | 'err' | 'muted';
}

/** What a pane's header shows, on surfaces that draw one (Paneherd's own terminal). */
export interface SurfaceHeader {
  name: string;
  agent: string;
  /** The project folder's name, when the pane's own name is something else. */
  project: string | null;
  badge: SurfaceBadge | null;
}

export interface PaneSurface {
  /** The tab's name. */
  readonly name: string;
  /** The process the surface started, once known. */
  readonly processId: Thenable<number | undefined>;
  /** Whether its process ended (the surface may still be listed). */
  readonly exited: boolean;
  /** The pane key the surface was started with, when it still knows it. */
  readonly paneKey: string | null;
  /** Still listed by the editor. */
  isOpen(): boolean;
  /** Bring it to the front and give it the keyboard. */
  show(): void;
  /** Type into it: raw, no line break added. */
  sendText(text: string): void;
  dispose(): void;
  /** Whether it is the one taking the keyboard in its window (the active terminal). */
  isActive(): boolean;
  /** Whether it is the active editor of the active group (what moveActiveEditor moves). */
  isActiveEditor(): boolean;
  /** Whether rename() takes effect now. A native terminal can be renamed only while it is active. */
  canRename(): boolean;
  /** Give the tab a new name. */
  rename(name: string): Thenable<void>;
  /** Show the pane's name, agent and status, where the surface draws a header. */
  setHeader(h: SurfaceHeader): void;
}

/** Creates surfaces of one kind and tells which of them closed, got active, or appeared. */
export interface SurfaceHost {
  create(opts: SurfaceOptions): PaneSurface;
  /** The surface that takes the keyboard now, if it is one of this kind. */
  active(): PaneSurface | undefined;
  /** All surfaces of this kind the editor lists, including ones an earlier run started. */
  all(): readonly PaneSurface[];
  readonly onDidClose: vscode.Event<PaneSurface>;
  readonly onDidActivate: vscode.Event<PaneSurface>;
  readonly onDidOpen: vscode.Event<PaneSurface>;
}

/** A pane in a VS Code terminal. */
export class NativeSurface implements PaneSurface {
  constructor(readonly terminal: vscode.Terminal) {}

  get name(): string {
    return this.terminal.name;
  }
  get processId(): Thenable<number | undefined> {
    return this.terminal.processId;
  }
  get exited(): boolean {
    return this.terminal.exitStatus !== undefined;
  }
  get paneKey(): string | null {
    const key = (this.terminal.creationOptions as vscode.TerminalOptions).env?.PANEHERD_PANE;
    return typeof key === 'string' && key ? key : null;
  }
  isOpen(): boolean {
    return vscode.window.terminals.includes(this.terminal);
  }
  show(): void {
    this.terminal.show(false);
  }
  sendText(text: string): void {
    this.terminal.sendText(text, false);
  }
  dispose(): void {
    this.terminal.dispose();
  }
  isActive(): boolean {
    return vscode.window.activeTerminal === this.terminal;
  }
  isActiveEditor(): boolean {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    return this.isActive() && tab?.input instanceof vscode.TabInputTerminal && tab.label === this.terminal.name;
  }
  canRename(): boolean {
    return this.isActive();
  }
  rename(name: string): Thenable<void> {
    if (!this.isActive()) return Promise.resolve();
    return vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name });
  }
  setHeader(): void {
    // A VS Code terminal tab shows its name, color and icon only.
  }
}

/** VS Code's terminals as surfaces. One NativeSurface per terminal, so surfaces compare by identity. */
export class NativeSurfaceHost implements SurfaceHost, vscode.Disposable {
  readonly #surfaces = new WeakMap<vscode.Terminal, NativeSurface>();
  readonly #onDidClose = new vscode.EventEmitter<PaneSurface>();
  readonly #onDidActivate = new vscode.EventEmitter<PaneSurface>();
  readonly #onDidOpen = new vscode.EventEmitter<PaneSurface>();
  readonly #disposables: vscode.Disposable[];
  readonly onDidClose = this.#onDidClose.event;
  readonly onDidActivate = this.#onDidActivate.event;
  readonly onDidOpen = this.#onDidOpen.event;

  constructor() {
    this.#disposables = [
      this.#onDidClose,
      this.#onDidActivate,
      this.#onDidOpen,
      vscode.window.onDidCloseTerminal((t) => this.#onDidClose.fire(this.wrap(t))),
      vscode.window.onDidChangeActiveTerminal((t) => {
        if (t) this.#onDidActivate.fire(this.wrap(t));
      }),
      vscode.window.onDidOpenTerminal((t) => this.#onDidOpen.fire(this.wrap(t))),
    ];
  }

  dispose(): void {
    for (const d of this.#disposables) d.dispose();
  }

  wrap(t: vscode.Terminal): NativeSurface {
    let s = this.#surfaces.get(t);
    if (!s) {
      s = new NativeSurface(t);
      this.#surfaces.set(t, s);
    }
    return s;
  }

  create(o: SurfaceOptions): PaneSurface {
    const color = o.color ? new vscode.ThemeColor(o.color) : undefined;
    return this.wrap(
      vscode.window.createTerminal({
        name: o.name,
        shellPath: o.shellPath,
        shellArgs: o.shellArgs,
        cwd: o.cwd,
        env: o.env,
        iconPath: new vscode.ThemeIcon(o.icon, color),
        color,
        location: { viewColumn: o.viewColumn, preserveFocus: false },
        // Kept across a window reload, like any terminal, so the next activation can
        // pick the pane up again (adopt). After the editor quits VS Code may start the
        // command line again; adopt closes such a terminal and the session is offered
        // for reopening with --resume instead.
        isTransient: false,
      }),
    );
  }

  active(): PaneSurface | undefined {
    const t = vscode.window.activeTerminal;
    return t ? this.wrap(t) : undefined;
  }

  all(): readonly PaneSurface[] {
    return vscode.window.terminals.map((t) => this.wrap(t));
  }
}

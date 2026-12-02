// Paneherd's own terminal: a webview editor tab running xterm.js (webview/term.ts) over a pty in
// Paneherd's pty host (src/ptyHost.ts). It draws what a VS Code terminal cannot: a header with the
// pane's name, agent and status, and a rounded border in the status color. The pty host keeps the
// process running through a window reload; the restored tab takes it back (WebSurfaceHost.restore).
// See docs/terminal-gecisi.md.

import * as vscode from 'vscode';
import * as os from 'node:os';
import * as path from 'node:path';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { PaneSurface, SurfaceHeader, SurfaceHost, SurfaceOptions } from './paneSurface.ts';
import { PtyClient, type RemotePty } from './ptyClient.ts';

/**
 * Where node-pty is: Paneherd's own copy once the package ships one (dist/node-pty), else the one
 * the editor bundles, whose place differs between versions and forks. Loaded here once to make
 * sure it works in this editor; the pty host loads it from the same place.
 */
export function findPty(extensionPath: string): string | Error {
  const root = vscode.env.appRoot;
  const tries = [
    path.join(extensionPath, 'dist', 'node-pty'),
    path.join(root, 'node_modules.asar', 'node-pty'),
    path.join(root, 'node_modules', 'node-pty'),
    path.join(root, 'node_modules.asar.unpacked', 'node-pty'),
  ];
  const errors: string[] = [];
  for (const t of tries) {
    try {
      // A vsix packed on Windows loses the executable bit; node-pty starts every macOS process through this helper.
      if (process.platform === 'darwin' && t.startsWith(extensionPath)) {
        const helper = path.join(t, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper');
        if (existsSync(helper)) chmodSync(helper, 0o755);
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require(t);
      return t;
    } catch (err) {
      errors.push(`${t}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return new Error(`node-pty not found:\n${errors.join('\n')}`);
}

// The extension host's own variables: Electron's, VS Code's IPC handles and the like. A VS Code
// terminal starts from the editor's environment, which has none of them.
const HOST_ONLY_VARS = /^(ELECTRON_|VSCODE_|CHROME_|APPLICATION_INSIGHTS_)/;

/** The environment a pane's process starts with: the editor's, as a VS Code terminal would see it, plus the pane's own. */
export function paneEnv(base: NodeJS.ProcessEnv, own: Record<string, string | null>, platform: NodeJS.Platform, editorVersion: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !HOST_ONLY_VARS.test(k)) env[k] = v;
  // What VS Code's integrated terminal sets; Claude Code and other CLIs read TERM_PROGRAM to know their editor.
  env.TERM_PROGRAM = 'vscode';
  env.TERM_PROGRAM_VERSION = editorVersion;
  env.COLORTERM = 'truecolor';
  if (platform !== 'win32') {
    env.TERM = 'xterm-256color';
    if (platform === 'darwin' && !env.LANG) env.LANG = 'en_US.UTF-8';
  }
  for (const [k, v] of Object.entries(own)) {
    if (v === null) delete env[k];
    else env[k] = v;
  }
  return env;
}

/**
 * Claude Code's link to this editor. The Claude Code extension puts the port of its MCP server
 * into every VS Code terminal (CLAUDE_CODE_SSE_PORT, through the terminals' environment
 * collection), which Paneherd's own terminal does not get. The extension writes the same port as
 * the name of a lock file, next to the window's folders; the newest file for this window's
 * folders is the one.
 */
export function ideEnv(configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)): Record<string, string> {
  if (!folders.length) return {};
  const norm = (p: string) => path.resolve(p).replace(/[\/]+$/, '').toLowerCase();
  const want = folders.map(norm).sort().join('|');
  const dir = path.join(configDir, 'ide');
  let best: { port: string; at: number } | null = null;
  try {
    for (const f of readdirSync(dir)) {
      const m = /^(\d+)\.lock$/.exec(f);
      if (!m) continue;
      try {
        const lock = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as { workspaceFolders?: unknown };
        const have = Array.isArray(lock.workspaceFolders) ? lock.workspaceFolders.filter((x): x is string => typeof x === 'string').map(norm).sort().join('|') : '';
        if (have !== want) continue;
        const at = statSync(path.join(dir, f)).mtimeMs;
        if (!best || at > best.at) best = { port: m[1]!, at };
      } catch {
        // a lock file being written, or not one of these
      }
    }
  } catch {
    return {}; // no Claude Code extension
  }
  return best ? { CLAUDE_CODE_SSE_PORT: best.port } : {};
}

/**
 * Whether Claude in a pane talks to the Claude Code extension. Off by default: on every prompt the
 * CLI asks the extension to close its diff tabs (closeAllDiffTabs), and the extension then shows
 * the active VS Code terminal to give it the keyboard back. A pane in Paneherd's own terminal is
 * not a VS Code terminal, so that is one of the user's terminals, and the bottom panel opens.
 * TERM_PROGRAM=vscode alone makes the CLI connect, so off has to say so (and drop a port the editor
 * itself was started with).
 */
export function ideLink(on: boolean): Record<string, string | null> {
  return on ? ideEnv() : { CLAUDE_CODE_AUTO_CONNECT_IDE: 'false', CLAUDE_CODE_SSE_PORT: null };
}

/** The terminal settings the webview draws with. */
interface TermConfig {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  cursorStyle: string;
  cursorBlink: boolean;
  scrollback: number;
  /** xterm.js keeps an accessible copy of the screen for screen readers. */
  screenReaderMode: boolean;
}

function termConfig(): TermConfig {
  const term = vscode.workspace.getConfiguration('terminal.integrated');
  const editor = vscode.workspace.getConfiguration('editor');
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);
  return {
    fontFamily: term.get<string>('fontFamily') || editor.get<string>('fontFamily') || 'monospace',
    fontSize: num(term.get('fontSize'), num(editor.get('fontSize'), 14)),
    lineHeight: num(term.get('lineHeight'), 1),
    letterSpacing: typeof term.get('letterSpacing') === 'number' ? term.get<number>('letterSpacing')! : 0,
    cursorStyle: term.get<string>('cursorStyle') ?? 'block',
    cursorBlink: term.get<boolean>('cursorBlinking') ?? false,
    scrollback: num(term.get('scrollback'), 1000),
    // VS Code's own switch for screen reader support; 'auto' is VS Code's guess, which an extension cannot read.
    screenReaderMode: editor.get<string>('accessibilitySupport') === 'on',
  };
}

/** Output kept for a webview that loads again, so it can draw the screen from the start. */
const REPLAY_MAX = 2 * 1024 * 1024;
/** Output is gathered this long before it goes to the webview, so a burst is one message. */
const FLUSH_MS = 6;
/** A webview that does not report its size by then gets a pty of the default size. */
const SPAWN_WAIT_MS = 3_000;
const DEFAULT_SIZE = { cols: 100, rows: 30 };
/** The gap between two panes' processes starting. */
const START_GAP_MS = 400;
export const PANE_VIEW_TYPE = 'paneherd.pane';

/** What a pane's webview keeps across a window reload (its state), to find its process again. */
interface PaneState {
  ptyId: string;
  paneKey: string | null;
  cwd: string;
  color: string | null;
}

type FromWebview =
  | { t: 'ready'; cols: number; rows: number }
  | { t: 'in'; d: string }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'link'; uri: string }
  | { t: 'open'; text: string }
  | { t: 'paste' }
  | { t: 'copy'; text: string }
  | { t: 'drop'; uris: string[] }
  | { t: 'log'; d: string };

type Start = { kind: 'new'; opts: SurfaceOptions; env: Record<string, string> } | { kind: 'restore'; pty: RemotePty; replay: string; state: PaneState };

export class WebSurface implements PaneSurface {
  readonly paneKey: string | null;
  readonly processId: Promise<number | undefined>;
  readonly #cwd: string;
  readonly #state: PaneState;
  #name: string;
  #pty: RemotePty | null = null;
  #exited = false;
  #disposed = false;
  #header: SurfaceHeader | null = null;
  #out = '';
  #replay = '';
  #flush: NodeJS.Timeout | null = null;
  /** The webview's size, for a process that has not started yet. */
  #size: { cols: number; rows: number } | null = null;
  #spawn: (size: { cols: number; rows: number }) => void = () => {};

  constructor(
    readonly panel: vscode.WebviewPanel,
    start: Start,
    private readonly host: WebSurfaceHost,
  ) {
    this.#name = panel.title;
    let gotPid: (pid: number | undefined) => void = () => {};
    this.processId = new Promise((resolve) => (gotPid = resolve));
    let wait: NodeJS.Timeout | undefined;
    if (start.kind === 'restore') {
      this.#state = start.state;
      this.paneKey = start.state.paneKey;
      this.#cwd = start.state.cwd;
      this.#replay = start.replay;
      this.#adopt(start.pty, gotPid);
    } else {
      const { opts, env } = start;
      const key = opts.env.PANEHERD_PANE;
      this.paneKey = typeof key === 'string' && key ? key : null;
      this.#cwd = opts.cwd;
      this.#state = { ptyId: '', paneKey: this.paneKey, cwd: opts.cwd, color: opts.color ?? null };
      let started = false;
      this.#spawn = (size) => {
        if (started || this.#disposed) return;
        started = true;
        clearTimeout(wait);
        // Panes whose webviews load together would start their agents in the same instant; one
        // at a time, a little apart, they contend less for the agent's own files.
        host.queueStart(async () => {
          if (this.#disposed) return gotPid(undefined);
          try {
            const client = await host.client();
            const sz = this.#size ?? size;
            const pty = client.spawn({ file: opts.shellPath, args: opts.shellArgs, cwd: opts.cwd, env, cols: sz.cols, rows: sz.rows });
            this.#state.ptyId = pty.id;
            void this.#post({ t: 'state', s: this.#state });
            this.#adopt(pty, gotPid);
          } catch (err) {
            gotPid(undefined);
            this.#output(`\r\n${err instanceof Error ? err.message : String(err)}\r\n`);
            this.#onExit(-1);
          }
        });
      };
      wait = setTimeout(() => this.#spawn(DEFAULT_SIZE), SPAWN_WAIT_MS);
    }
    panel.webview.onDidReceiveMessage((m: FromWebview) => this.#onMessage(m));
    panel.onDidDispose(() => {
      clearTimeout(wait);
      this.#disposed = true;
      // While the window reloads the process stays in the pty host for the next window.
      if (host.shuttingDown) this.#pty?.detach();
      else this.#pty?.kill();
      this.#pty = null;
      gotPid(undefined);
      host.closed(this);
    });
    panel.onDidChangeViewState((e) => {
      void this.#post({ t: 'focus', on: e.webviewPanel.active });
      if (e.webviewPanel.active) host.activated(this);
    });
  }

  #adopt(pty: RemotePty, gotPid: (pid: number | undefined) => void): void {
    this.#pty = pty;
    void pty.pid.then((pid) => gotPid(pid ?? undefined));
    pty.onData((d) => this.#output(d));
    pty.onExit((code) => this.#onExit(code));
  }

  get name(): string {
    return this.#name;
  }
  get exited(): boolean {
    return this.#exited;
  }
  /** What the header shows now. */
  get header(): SurfaceHeader | null {
    return this.#header;
  }
  isOpen(): boolean {
    return !this.#disposed;
  }
  show(): void {
    if (this.#disposed) return;
    this.panel.reveal(this.panel.viewColumn, false);
    void this.#post({ t: 'focus', on: true });
  }
  sendText(text: string): void {
    if (!this.#exited) this.#pty?.write(text);
  }
  dispose(): void {
    if (!this.#disposed) this.panel.dispose();
  }
  isActive(): boolean {
    return !this.#disposed && this.panel.active;
  }
  isActiveEditor(): boolean {
    return this.isActive();
  }
  canRename(): boolean {
    return !this.#disposed;
  }
  rename(name: string): Thenable<void> {
    this.#name = name;
    if (!this.#disposed) this.panel.title = name;
    return Promise.resolve();
  }
  setHeader(h: SurfaceHeader): void {
    this.#header = h;
    void this.#post({ t: 'header', h });
  }
  /** The editor's terminal settings changed. */
  configure(): void {
    void this.#post({ t: 'config', c: termConfig() });
  }
  /** The window is going away: leave the process to the pty host. */
  detach(): void {
    this.#pty?.detach();
  }

  #post(m: unknown): Thenable<boolean> {
    return this.#disposed ? Promise.resolve(false) : this.panel.webview.postMessage(m);
  }

  #onMessage(m: FromWebview): void {
    switch (m.t) {
      case 'ready':
        // The first load starts the process at the size the webview has; a later one (the
        // webview loaded again, or the window reloaded) draws everything so far.
        void this.#post({ t: 'init', c: termConfig(), h: this.#header, replay: this.#replay, focus: this.panel.active, s: this.#state });
        if (this.#pty) this.#resize(m.cols, m.rows);
        else this.#spawn({ cols: m.cols, rows: m.rows });
        return;
      case 'in':
        this.sendText(m.d);
        return;
      case 'resize':
        this.#resize(m.cols, m.rows);
        return;
      case 'link':
        if (/^https?:\/\//i.test(m.uri)) void vscode.env.openExternal(vscode.Uri.parse(m.uri));
        return;
      case 'open':
        void openPath(m.text, this.#cwd);
        return;
      case 'paste':
        void this.#paste();
        return;
      case 'copy':
        void vscode.env.clipboard.writeText(m.text);
        return;
      case 'drop':
        this.sendText(droppedPaths(m.uris));
        return;
      case 'log':
        this.host.log(`${this.#name}: ${m.d}`);
        return;
    }
  }

  /**
   * Ctrl+V: text goes in as a paste (bracketed when the program asks for it). With no text on the
   * clipboard there may be an image, which an agent such as Claude Code reads itself when it gets
   * Ctrl+V, so the key goes through.
   */
  async #paste(): Promise<void> {
    const text = await vscode.env.clipboard.readText();
    if (text) void this.#post({ t: 'paste', text });
    else this.sendText('\x16');
  }

  #resize(cols: number, rows: number): void {
    if (!(cols > 0 && rows > 0)) return;
    if (!this.#pty) this.#size = { cols: Math.floor(cols), rows: Math.floor(rows) };
    if (!this.#pty || this.#exited) return;
    this.#pty.resize(Math.floor(cols), Math.floor(rows));
  }

  #output(d: string): void {
    this.#replay += d;
    if (this.#replay.length > REPLAY_MAX) this.#replay = this.#replay.slice(this.#replay.length - REPLAY_MAX / 2);
    this.#out += d;
    this.#flush ??= setTimeout(() => {
      this.#flush = null;
      const out = this.#out;
      this.#out = '';
      void this.#post({ t: 'data', d: out });
    }, FLUSH_MS);
  }

  #onExit(code: number): void {
    if (this.#exited) return;
    this.#exited = true;
    this.#pty = null;
    // Like a VS Code terminal: a clean exit closes the tab, a failure stays to be read.
    if (code === 0) this.dispose();
    else {
      this.#output(`\r\n\x1b[2m[${vscode.l10n.t('The process ended with exit code {0}.', code)}]\x1b[0m\r\n`);
      this.host.closed(this);
    }
  }
}

/** Dropped files as a terminal types them: their paths, quoted where needed, space-separated. */
export function droppedPaths(uris: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const paths: string[] = [];
  for (const u of uris) {
    try {
      const uri = vscode.Uri.parse(u, true);
      if (uri.scheme === 'file') paths.push(uri.fsPath);
    } catch {
      // not a uri
    }
  }
  const quote = (p: string) => (!/[\s'"&()$`!;|<>*?]/.test(p) ? p : platform === 'win32' ? `"${p}"` : `'${p.replace(/'/g, `'\\''`)}'`);
  return paths.length ? `${paths.map(quote).join(' ')} ` : '';
}

/** A path the user clicked in a pane: a file opens at its line, a folder shows in the Explorer. */
async function openPath(text: string, cwd: string): Promise<void> {
  const m = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(text.trim());
  if (!m) return;
  let file = m[1]!.replace(/^["'(]+|["'),.;]+$/g, '');
  if (file.startsWith('~')) file = path.join(os.homedir(), file.slice(1));
  let target = path.isAbsolute(file) ? file : path.resolve(cwd, file);
  if (!existsSync(target)) {
    // Agents often print a path from the repository's root, or a bare file name.
    const found = await vscode.workspace.findFiles(new vscode.RelativePattern(cwd, `**/${file.replace(/\\/g, '/').replace(/^\.\//, '')}`), '**/node_modules/**', 2);
    if (found.length !== 1) {
      void vscode.window.setStatusBarMessage(vscode.l10n.t('{0} was not found', file), 3000);
      return;
    }
    target = found[0]!.fsPath;
  }
  const uri = vscode.Uri.file(target);
  if (statSync(target).isDirectory()) {
    await vscode.commands.executeCommand('revealInExplorer', uri);
    return;
  }
  const line = m[2] ? Math.max(0, Number(m[2]) - 1) : null;
  const col = m[3] ? Math.max(0, Number(m[3]) - 1) : 0;
  await vscode.window.showTextDocument(uri, {
    preview: true,
    ...(line !== null ? { selection: new vscode.Range(line, col, line, col) } : {}),
  });
}

/** Panes in Paneherd's own terminal. */
export class WebSurfaceHost implements SurfaceHost, vscode.Disposable {
  readonly #surfaces = new Set<WebSurface>();
  readonly #onDidClose = new vscode.EventEmitter<PaneSurface>();
  readonly #onDidActivate = new vscode.EventEmitter<PaneSurface>();
  readonly #onDidOpen = new vscode.EventEmitter<PaneSurface>();
  readonly #disposables: vscode.Disposable[];
  readonly onDidClose = this.#onDidClose.event;
  readonly onDidActivate = this.#onDidActivate.event;
  /** Fires for a pane the window had before it reloaded, once its tab took its process back. */
  readonly onDidOpen = this.#onDidOpen.event;
  #pty: string | Error | null = null;
  #client: Promise<PtyClient> | null = null;
  #starts: Promise<void> = Promise.resolve();
  /** Set while the extension deactivates: tabs closing now keep their processes in the pty host. */
  shuttingDown = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly storageDir: string,
    private readonly output: (line: string) => void,
  ) {
    this.#disposables = [
      this.#onDidClose,
      this.#onDidActivate,
      this.#onDidOpen,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('terminal.integrated') || e.affectsConfiguration('editor.fontFamily') || e.affectsConfiguration('editor.fontSize') || e.affectsConfiguration('editor.accessibilitySupport')) {
          for (const s of this.#surfaces) s.configure();
        }
      }),
      vscode.window.registerWebviewPanelSerializer(PANE_VIEW_TYPE, {
        deserializeWebviewPanel: (panel, state) => this.restore(panel, state),
      }),
    ];
  }

  /** The window is going away (reload or quit): the processes stay in the pty host, for a while. */
  dispose(): void {
    this.shuttingDown = true;
    for (const s of this.#surfaces) s.detach();
    for (const d of this.#disposables) d.dispose();
    void this.#client?.then((c) => c.dispose(), () => {});
  }

  /** Whether node-pty loads in this editor; the error says where it was looked for. */
  available(): true | Error {
    this.#pty ??= findPty(this.extensionUri.fsPath);
    return this.#pty instanceof Error ? this.#pty : true;
  }

  /** @internal The connection to the pty host, started on first use and again if it was lost. */
  client(): Promise<PtyClient> {
    const ptyPath = (this.#pty ??= findPty(this.extensionUri.fsPath));
    if (ptyPath instanceof Error) return Promise.reject(ptyPath);
    const current = this.#client;
    if (current) {
      return current.then(
        (c) => (c.closed ? this.#connect(ptyPath) : c),
        () => this.#connect(ptyPath),
      );
    }
    return this.#connect(ptyPath);
  }

  #connect(ptyPath: string): Promise<PtyClient> {
    const script = vscode.Uri.joinPath(this.extensionUri, 'dist', 'ptyHost.js').fsPath;
    this.#client = PtyClient.connect(this.storageDir, ptyPath, script, process.execPath);
    return this.#client;
  }

  create(o: SurfaceOptions): PaneSurface {
    const ok = this.available();
    if (ok instanceof Error) throw ok;
    const panel = vscode.window.createWebviewPanel(PANE_VIEW_TYPE, o.name, { viewColumn: o.viewColumn, preserveFocus: false }, this.#options());
    this.#dress(panel, o.color ?? null);
    const env = paneEnv(process.env, { ...ideLink(vscode.workspace.getConfiguration('paneherd').get<boolean>('claudeIdeIntegration', false)), ...o.env }, process.platform, vscode.version);
    const s = new WebSurface(panel, { kind: 'new', opts: o, env }, this);
    this.#surfaces.add(s);
    return s;
  }

  /** A tab the window had before it reloaded: take its process back from the pty host, or close it when the process is gone. */
  async restore(panel: vscode.WebviewPanel, raw: unknown): Promise<void> {
    const state = parseState(raw);
    const got = state && this.available() === true ? await this.client().then((c) => c.attach(state.ptyId), () => null) : null;
    if (!state || !got || got.exit !== null) {
      // The editor was closed in between, so the process ended; the pane is offered again from the sidebar.
      panel.dispose();
      return;
    }
    panel.webview.options = this.#options();
    this.#dress(panel, state.color);
    const s = new WebSurface(panel, { kind: 'restore', pty: got.pty, replay: got.replay, state }, this);
    this.#surfaces.add(s);
    this.#onDidOpen.fire(s);
  }

  #options(): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')] };
  }

  #dress(panel: vscode.WebviewPanel, color: string | null): void {
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'activity.svg');
    panel.webview.html = this.#html(panel.webview, color);
  }

  active(): PaneSurface | undefined {
    for (const s of this.#surfaces) if (s.isActive()) return s;
    return undefined;
  }

  all(): readonly PaneSurface[] {
    return [...this.#surfaces];
  }

  /** @internal Run `start` once the processes queued before it have started, START_GAP_MS apart. */
  queueStart(start: () => Promise<void>): void {
    this.#starts = this.#starts.then(async () => {
      await start();
      await new Promise((r) => setTimeout(r, START_GAP_MS));
    });
  }

  /** @internal Called by a surface whose process ended or whose tab closed. */
  closed(s: WebSurface): void {
    if (!s.isOpen()) this.#surfaces.delete(s);
    this.#onDidClose.fire(s);
  }

  /** @internal */
  activated(s: WebSurface): void {
    this.#onDidActivate.fire(s);
  }

  /** @internal */
  log(line: string): void {
    this.output(line);
  }

  #html(webview: vscode.Webview, color: string | null): string {
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const nonce = randomBytes(16).toString('base64');
    const js = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'term.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'term.css'));
    // xterm.js adds <style> elements of its own, hence 'unsafe-inline' for styles (a nonce there
    // would turn it off). Scripts stay limited to ours.
    // terminal.ansiRed -> --vscode-terminal-ansiRed, the variable VS Code defines in every webview.
    const pane = color && /^[a-zA-Z.]+$/.test(color) ? `var(--vscode-${color.replace(/\./g, '-')})` : 'var(--vscode-focusBorder)';
    return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
<style>:root { --pane: ${pane}; }</style>
</head><body>
<div class="card" id="card" role="region">
  <div class="head">
    <span class="bar"></span><span class="name" id="name"></span>
    <span class="agent"><i></i><span id="agent"></span></span>
    <span class="project" id="project" hidden></span>
    <span class="chip" id="chip" hidden></span>
  </div>
  <div class="find" id="find" hidden>
    <input id="findInput" type="text" spellcheck="false" aria-label="${escapeHtml(vscode.l10n.t('Find'))}" placeholder="${escapeHtml(vscode.l10n.t('Find'))}">
    <span class="count" id="findCount"></span>
    <button id="findPrev" title="${escapeHtml(vscode.l10n.t('Previous match (Shift+Enter)'))}" aria-label="${escapeHtml(vscode.l10n.t('Previous match (Shift+Enter)'))}">↑</button>
    <button id="findNext" title="${escapeHtml(vscode.l10n.t('Next match (Enter)'))}" aria-label="${escapeHtml(vscode.l10n.t('Next match (Enter)'))}">↓</button>
    <button id="findClose" title="${escapeHtml(vscode.l10n.t('Close (Escape)'))}" aria-label="${escapeHtml(vscode.l10n.t('Close (Escape)'))}">×</button>
  </div>
  <div class="term" id="term"></div>
</div>
<script nonce="${nonce}" src="${js}"></script>
</body></html>`;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function parseState(raw: unknown): PaneState | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.ptyId !== 'string' || !o.ptyId || typeof o.cwd !== 'string') return null;
  return {
    ptyId: o.ptyId,
    paneKey: typeof o.paneKey === 'string' && o.paneKey ? o.paneKey : null,
    cwd: o.cwd,
    color: typeof o.color === 'string' ? o.color : null,
  };
}

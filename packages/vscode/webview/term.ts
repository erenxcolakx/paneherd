// The webview half of Paneherd's own terminal (src/webSurface.ts): xterm.js drawing what the
// pane's process writes, the header with the pane's name, agent and status, a find bar, and the
// keyboard: while a pane has it, keys go to the agent, apart from the few VS Code keeps.

import '@xterm/xterm/css/xterm.css';
import './term.css';
import { Terminal, type IBufferRange, type ILink, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import { trimCanvasFonts } from './canvasFont.ts';
import { osc52Text } from './osc52.ts';
import { urlsAt } from './urlLinks.ts';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; setState(s: unknown): void };
const host = acquireVsCodeApi();

// Before the WebGL atlas draws its first glyph (see canvasFont.ts).
trimCanvasFonts(
  [globalThis.CanvasRenderingContext2D?.prototype, globalThis.OffscreenCanvasRenderingContext2D?.prototype].filter((p): p is NonNullable<typeof p> => !!p),
);

interface TermConfig {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  cursorStyle: string;
  cursorBlink: boolean;
  scrollback: number;
  screenReaderMode: boolean;
}

interface Header {
  name: string;
  agent: string;
  project: string | null;
  badge: { label: string; tone: string } | null;
}

type FromHost =
  | { t: 'init'; c: TermConfig; h: Header | null; replay: string; focus: boolean; s: unknown }
  | { t: 'state'; s: unknown }
  | { t: 'data'; d: string }
  | { t: 'config'; c: TermConfig }
  | { t: 'header'; h: Header }
  | { t: 'focus'; on: boolean }
  | { t: 'paste'; text: string };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const card = $('card');
const box = $('term');
const mac = /Mac|iPhone|iPad/.test(navigator.platform);

/** A theme color VS Code put in this webview, or the fallback. */
function cssVar(name: string, fallback?: string): string | undefined {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** A CSS color as #rrggbb, laid over `under` when it is see-through (the find decorations take no alpha). */
function solid(color: string | undefined, under: string, fallback: string): string {
  if (!color) return fallback;
  const c = document.createElement('canvas');
  c.width = c.height = 1;
  const g = c.getContext('2d');
  if (!g) return fallback;
  g.fillStyle = under;
  g.fillRect(0, 0, 1, 1);
  g.fillStyle = color;
  g.fillRect(0, 0, 1, 1);
  const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
  return `#${[r, gr, b].map((n) => (n ?? 0).toString(16).padStart(2, '0')).join('')}`;
}

const ANSI = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'] as const;

/** The terminal colors of the editor's theme; a terminal in the editor area sits on the editor's background. */
function theme(): ITheme {
  const bg = cssVar('--vscode-terminal-background', cssVar('--vscode-editor-background', '#1e1e1e'))!;
  const t: Record<string, string | undefined> = {
    background: bg,
    foreground: cssVar('--vscode-terminal-foreground', cssVar('--vscode-editor-foreground')),
    cursor: cssVar('--vscode-terminalCursor-foreground', cssVar('--vscode-terminal-foreground')),
    cursorAccent: cssVar('--vscode-terminalCursor-background', bg),
    selectionBackground: cssVar('--vscode-terminal-selectionBackground', cssVar('--vscode-editor-selectionBackground')),
    selectionInactiveBackground: cssVar('--vscode-terminal-inactiveSelectionBackground'),
    scrollbarSliderBackground: cssVar('--vscode-scrollbarSlider-background'),
    scrollbarSliderHoverBackground: cssVar('--vscode-scrollbarSlider-hoverBackground'),
    scrollbarSliderActiveBackground: cssVar('--vscode-scrollbarSlider-activeBackground'),
  };
  for (const c of ANSI) {
    t[c.toLowerCase()] = cssVar(`--vscode-terminal-ansi${c}`);
    t[`bright${c}`] = cssVar(`--vscode-terminal-ansiBright${c}`);
  }
  // Written only when it changed: the theme observer below watches this very attribute.
  if (document.documentElement.style.getPropertyValue('--term-bg') !== bg) document.documentElement.style.setProperty('--term-bg', bg);
  return Object.fromEntries(Object.entries(t).filter(([, v]) => v)) as ITheme;
}

const term = new Terminal({
  allowProposedApi: true,
  allowTransparency: false,
  fontFamily: 'monospace',
  theme: theme(),
});
const fit = new FitAddon();
term.loadAddon(fit);
const search = new SearchAddon();
term.loadAddon(search);
const unicode = new Unicode11Addon();
term.loadAddon(unicode);
term.unicode.activeVersion = '11';
// File links open with Ctrl+click (Cmd+click on macOS), as in VS Code's terminal. A web link opens
// with a plain click too, unless text is selected: that click then ends a selection (urlLinks.ts).
const withModifier = (e: MouseEvent) => (mac ? e.metaKey : e.ctrlKey);
term.open(box);

// WebGL draws box and block characters edge to edge, which the DOM renderer leaves gaps in.
// Without WebGL (or once its context is lost) the DOM renderer takes over.
try {
  const webgl = new WebglAddon();
  webgl.onContextLoss(() => webgl.dispose());
  term.loadAddon(webgl);
} catch (err) {
  host.postMessage({ t: 'log', d: `WebGL unavailable: ${String(err)}` });
}

// ------------------------------------------------------------------ web links

term.registerLinkProvider({
  provideLinks(y, callback) {
    const buf = term.buffer.active;
    const spans = urlsAt(y, (n) => buf.getLine(n - 1)?.translateToString(true) ?? '', term.cols, buf.length);
    callback(
      spans.length
        ? spans.map((u): ILink => ({
            range: { start: { x: u.startX, y: u.startY }, end: { x: u.endX, y: u.endY } },
            text: u.text,
            decorations: { pointerCursor: true, underline: true },
            activate: (e, text) => {
              if (withModifier(e) || !term.hasSelection()) host.postMessage({ t: 'link', uri: text });
            },
          }))
        : undefined,
    );
  },
});

// ------------------------------------------------------------------ file links

// A path an agent printed: absolute, ./relative or with a folder in it, or a bare name with an
// extension; :line and :line:col after it. URLs are left to the web links above.
const PATH = /(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w.@+-]+[\\/])*[\w@+-][\w.@+-]*\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?::\d+)?)?/g;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

term.registerLinkProvider({
  provideLinks(y, callback) {
    const line = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
    const urls = [...line.matchAll(URL)].map((m) => [m.index, m.index + m[0].length] as const);
    const links: ILink[] = [];
    for (const m of line.matchAll(PATH)) {
      const start = m.index;
      const end = start + m[0].length;
      if (urls.some(([a, b]) => start < b && end > a)) continue;
      // A version or a number with a dot ("v2.1", "5.5") is no file.
      if (!/[\\/]/.test(m[0]) && /^[\d.v]+$/i.test(m[0].replace(/\.[A-Za-z][A-Za-z0-9]*$/, ''))) continue;
      const range: IBufferRange = { start: { x: start + 1, y }, end: { x: end, y } };
      links.push({
        range,
        text: m[0],
        decorations: { pointerCursor: true, underline: true },
        activate: (e, text) => {
          if (withModifier(e)) host.postMessage({ t: 'open', text });
        },
      });
    }
    callback(links.length ? links : undefined);
  },
});

// ------------------------------------------------------------------ size and theme

function configure(c: TermConfig): void {
  term.options.fontFamily = c.fontFamily;
  term.options.fontSize = c.fontSize;
  term.options.lineHeight = c.lineHeight;
  term.options.letterSpacing = c.letterSpacing;
  term.options.cursorStyle = c.cursorStyle === 'line' ? 'bar' : c.cursorStyle === 'underline' ? 'underline' : 'block';
  term.options.cursorBlink = c.cursorBlink;
  term.options.scrollback = c.scrollback;
  term.options.screenReaderMode = c.screenReaderMode;
  refit();
}

/**
 * A panel that is collapsed, or caught mid-animation while it opens or closes, is only a few
 * columns wide. An agent's screen redrawn at that width keeps its hard line breaks in the
 * scrollback, so after the panel opens again the text stays squeezed into a narrow column.
 * Sizes below this are not applied (the terminal keeps its last real size, clipped), and the
 * size the program is told about waits until the panel has stopped moving.
 */
const MIN_COLS = 24;
const MIN_ROWS = 3;
const TELL_PROGRAM_MS = 140;

let lastSize = '';
let tellTimer: number | undefined;
let told = '';
function refit(): void {
  const want = fit.proposeDimensions();
  if (!want || !(want.cols >= MIN_COLS && want.rows >= MIN_ROWS)) {
    // Collapsed or not laid out yet. A size that was still waiting to be told was only a step on the way down.
    clearTimeout(tellTimer);
    return;
  }
  try {
    fit.fit();
  } catch {
    return; // not laid out yet
  }
  const size = `${term.cols}x${term.rows}`;
  if (size === lastSize) return;
  lastSize = size;
  clearTimeout(tellTimer);
  tellTimer = window.setTimeout(() => {
    const now = `${term.cols}x${term.rows}`;
    if (now === told) return;
    told = now;
    host.postMessage({ t: 'resize', cols: term.cols, rows: term.rows });
  }, TELL_PROGRAM_MS);
}

let resizeTimer: number | undefined;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(refit, 30);
}).observe(box);

// The theme changes by restyling <html>; take the new colors.
const retheme = () => {
  term.options.theme = theme();
  if (findOpen()) runFind('next', true);
};
new MutationObserver(retheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
new MutationObserver(retheme).observe(document.body, { attributes: true, attributeFilter: ['class'] });

term.onData((d) => host.postMessage({ t: 'in', d }));

// A program that copies by itself (see osc52.ts). The extension writes it: the webview may only
// while it has the focus. Output drawn again after a reload must not put old copies back.
let replaying = false;
term.parser.registerOscHandler(52, (data) => {
  const text = replaying ? null : osc52Text(data);
  if (text !== null) host.postMessage({ t: 'copy', text });
  return true;
});

// ------------------------------------------------------------------ find

const find = $('find');
const findInput = $<HTMLInputElement>('findInput');
const findCount = $('findCount');
const findOpen = () => !find.hidden;

function findOptions(): ISearchOptions {
  const bg = cssVar('--term-bg', '#1e1e1e')!;
  const match = solid(cssVar('--vscode-terminal-findMatchHighlightBackground', cssVar('--vscode-editor-findMatchHighlightBackground')), bg, '#5a4a1e');
  const active = solid(cssVar('--vscode-terminal-findMatchBackground', cssVar('--vscode-editor-findMatchBackground')), bg, '#9e6a03');
  return {
    caseSensitive: false,
    decorations: { matchBackground: match, matchOverviewRuler: match, activeMatchBackground: active, activeMatchColorOverviewRuler: active },
  };
}

function runFind(dir: 'next' | 'prev', incremental = false): void {
  const q = findInput.value;
  if (!q) {
    search.clearDecorations();
    findCount.textContent = '';
    return;
  }
  const opts = { ...findOptions(), incremental };
  const found = dir === 'next' ? search.findNext(q, opts) : search.findPrevious(q, opts);
  if (!found) findCount.textContent = '0/0';
  find.classList.toggle('none', !found);
}

search.onDidChangeResults(({ resultIndex, resultCount }) => {
  findCount.textContent = resultCount ? `${resultIndex + 1}/${resultCount}` : '0/0';
  find.classList.toggle('none', !resultCount);
});

function openFind(): void {
  find.hidden = false;
  const sel = term.getSelection();
  if (sel && !sel.includes('\n')) findInput.value = sel;
  findInput.focus();
  findInput.select();
  if (findInput.value) runFind('next', true);
}

function closeFind(): void {
  find.hidden = true;
  search.clearDecorations();
  term.clearSelection();
  findCount.textContent = '';
  term.focus();
}

findInput.addEventListener('input', () => runFind('next', true));
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    runFind(e.shiftKey ? 'prev' : 'next');
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeFind();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    findInput.select();
  }
});
$('findNext').addEventListener('click', () => runFind('next'));
$('findPrev').addEventListener('click', () => runFind('prev'));
$('findClose').addEventListener('click', closeFind);

// ------------------------------------------------------------------ keyboard

/**
 * Keys VS Code keeps while a pane has the keyboard: the command palette, Quick Open, moving
 * between editors and groups, the views, settings, full screen; on macOS every Cmd key but
 * copy, paste, find and select all. Every other key goes to the agent (Ctrl+B, Ctrl+K, Ctrl+W
 * and the like mean something to it), and VS Code does not act on it.
 */
function editorKey(e: KeyboardEvent): boolean {
  const k = e.key.toLowerCase();
  if (e.key === 'F1' || e.key === 'F11') return true;
  if (mac && e.metaKey) return !['c', 'v', 'f', 'a'].includes(k);
  if (!e.ctrlKey || e.metaKey) return false;
  if (e.key === 'Tab' || e.key === 'PageUp' || e.key === 'PageDown') return true;
  if (e.altKey) return false;
  if (e.shiftKey) return ['p', 'n', 'e', 'f', 'g', 'x', 'd', 'm', 'u', 'y', '`', '~'].includes(k);
  return k === 'p' || k === ',' || k === '`' || /^[1-9]$/.test(e.key);
}

/** What the pane itself does with a key press, if anything. */
function paneAction(e: KeyboardEvent): 'copy' | 'paste' | 'find' | 'selectAll' | null {
  const k = e.key.toLowerCase();
  const mod = mac ? e.metaKey : e.ctrlKey;
  if (e.shiftKey && e.key === 'Insert') return 'paste';
  if (!mod || e.altKey) return null;
  if (k === 'c' && (e.shiftKey || term.hasSelection())) return 'copy';
  if (k === 'v') return 'paste';
  if (k === 'f' && !e.shiftKey) return 'find';
  if (k === 'a' && mac) return 'selectAll';
  return null;
}

term.attachCustomKeyEventHandler((e) => {
  if (editorKey(e)) return false; // not typed into the terminal; VS Code gets it
  // Shift+Enter is a new line, not a send: a terminal sends the same CR for both, so the agent gets
  // Escape + CR, which is what VS Code's own terminal gets from `/terminal-setup`'s keybinding.
  if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
    if (e.type === 'keydown') {
      e.preventDefault();
      host.postMessage({ t: 'in', d: '\x1b\r' });
    }
    return false;
  }
  const action = paneAction(e);
  if (!action) return true;
  if (e.type === 'keydown') {
    e.preventDefault(); // no browser copy/paste on top of ours
    if (action === 'copy') {
      if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection());
      term.clearSelection();
    } else if (action === 'paste') host.postMessage({ t: 'paste' });
    else if (action === 'find') openFind();
    else term.selectAll();
  }
  return false;
});

// The webview passes key presses on to VS Code, which runs whatever they are bound to. Stopped
// here, after xterm.js took them, they reach VS Code only when they are its own (editorKey).
for (const type of ['keydown', 'keyup', 'keypress'] as const) {
  document.addEventListener(type, (e) => {
    if (!editorKey(e)) e.stopImmediatePropagation();
  });
}

// ------------------------------------------------------------------ drag and drop

// Files dropped on a pane: their paths are typed in, as VS Code's terminal does. The Explorer's
// drags carry VS Code's own list of resources; other apps' carry a uri-list.
function droppedUris(dt: DataTransfer): string[] {
  const json = (type: string) => {
    try {
      const v = JSON.parse(dt.getData(type) || 'null') as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  const lists = [json('ResourceURLs'), json('CodeFiles'), (dt.getData('text/uri-list') || '').split(/\r?\n/).filter((l) => l && !l.startsWith('#'))];
  return lists.find((l) => l.length) ?? [];
}

// Drag types arrive lowercased (resourceurls, codefiles), except Files.
const accepts = (dt: DataTransfer | null) => Boolean(dt && [...dt.types].some((t) => ['resourceurls', 'codefiles', 'text/uri-list', 'files'].includes(t.toLowerCase())));
for (const type of ['dragenter', 'dragover'] as const) {
  // Taken here (default prevented), the drop comes to the pane instead of opening the file as an editor.
  document.addEventListener(type, (e) => {
    if (!accepts(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'copy';
    card.classList.add('drop');
  });
}
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) card.classList.remove('drop');
});
document.addEventListener('drop', (e) => {
  card.classList.remove('drop');
  if (!e.dataTransfer) return;
  e.preventDefault();
  const uris = droppedUris(e.dataTransfer);
  if (uris.length) host.postMessage({ t: 'drop', uris });
  else if (e.dataTransfer.files.length) host.postMessage({ t: 'log', d: 'drop: files without a path (from another app)' });
  term.focus();
});

// ------------------------------------------------------------------ header and messages

function header(h: Header): void {
  $('name').textContent = h.name;
  $('agent').textContent = h.agent;
  const project = $('project');
  project.textContent = h.project ?? '';
  project.hidden = !h.project;
  const chip = $('chip');
  chip.hidden = !h.badge;
  if (h.badge) chip.textContent = h.badge.label;
  // The outline takes the status color; a pane without a status keeps its own color.
  for (const c of [...card.classList]) if (c.startsWith('st-')) card.classList.remove(c);
  if (h.badge) card.classList.add(`st-${h.badge.tone}`);
  document.title = h.name;
  card.setAttribute('aria-label', [h.name, h.agent, h.badge?.label].filter(Boolean).join(', '));
}

function focused(on: boolean): void {
  card.classList.toggle('focus', on);
  if (on && !findOpen()) term.focus();
}

window.addEventListener('message', (ev: MessageEvent<FromHost>) => {
  const m = ev.data;
  switch (m.t) {
    case 'init':
      configure(m.c);
      if (m.h) header(m.h);
      if (m.s) host.setState(m.s);
      if (m.replay) {
        term.reset();
        replaying = true;
        // Writes are parsed in order, so this runs before any output that comes after.
        term.write(m.replay, () => (replaying = false));
      }
      focused(m.focus);
      return;
    case 'state':
      // Kept by VS Code across a window reload, so the tab finds its process again.
      host.setState(m.s);
      return;
    case 'data':
      term.write(m.d);
      return;
    case 'config':
      configure(m.c);
      return;
    case 'header':
      header(m.h);
      return;
    case 'focus':
      focused(m.on);
      return;
    case 'paste':
      term.paste(m.text);
      return;
  }
});
window.addEventListener('focus', () => focused(true));
window.addEventListener('blur', () => card.classList.remove('focus'));
box.addEventListener('mousedown', () => term.focus());

void document.fonts.ready.then(() => {
  try {
    fit.fit();
  } catch {
    // laid out on the next resize
  }
  lastSize = `${term.cols}x${term.rows}`;
  told = lastSize;
  host.postMessage({ t: 'ready', cols: term.cols, rows: term.rows });
});

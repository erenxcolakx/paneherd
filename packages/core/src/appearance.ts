// How panes and the sidebar look: a pane's own color, icon and name, and the
// sidebar's density, font size, visible details and status colors. Values come
// from settings and saved state, so every parser here accepts anything and
// falls back to "unset" (null) instead of guessing.

// ---------------------------------------------------------------------------
// Pane style
// ---------------------------------------------------------------------------

/**
 * A terminal tab can only use the terminal.ansi* theme colors, so these are the
 * choices. `theme` is the color id VS Code takes; the sidebar paints the same
 * color from the CSS variable VS Code defines for it.
 */
export const PANE_COLORS = [
  { id: 'blue', theme: 'terminal.ansiBlue', css: '--vscode-terminal-ansiBlue' },
  { id: 'cyan', theme: 'terminal.ansiCyan', css: '--vscode-terminal-ansiCyan' },
  { id: 'green', theme: 'terminal.ansiGreen', css: '--vscode-terminal-ansiGreen' },
  { id: 'yellow', theme: 'terminal.ansiYellow', css: '--vscode-terminal-ansiYellow' },
  { id: 'red', theme: 'terminal.ansiRed', css: '--vscode-terminal-ansiRed' },
  { id: 'magenta', theme: 'terminal.ansiMagenta', css: '--vscode-terminal-ansiMagenta' },
  { id: 'pink', theme: 'terminal.ansiBrightMagenta', css: '--vscode-terminal-ansiBrightMagenta' },
  { id: 'lime', theme: 'terminal.ansiBrightGreen', css: '--vscode-terminal-ansiBrightGreen' },
] as const;

export type PaneColorId = (typeof PANE_COLORS)[number]['id'];

export function paneColor(id: PaneColorId): (typeof PANE_COLORS)[number] {
  return PANE_COLORS.find((c) => c.id === id)!;
}

/** Codicons that read well on a tab. */
export const PANE_ICONS = [
  'hubot', 'sparkle', 'rocket', 'flame', 'zap', 'beaker', 'bug', 'tools', 'code', 'terminal', 'server', 'database',
  'globe', 'shield', 'lightbulb', 'star-full', 'heart', 'pulse', 'eye', 'key',
] as const;

export type PaneIconId = (typeof PANE_ICONS)[number];

export const MAX_PANE_NAME = 60;

/** What the user chose for one pane; null means "not chosen, use the default". */
export interface PaneStyle {
  name: string | null;
  color: PaneColorId | null;
  icon: PaneIconId | null;
}

export const NO_STYLE: PaneStyle = { name: null, color: null, icon: null };

export function isPaneColor(v: unknown): v is PaneColorId {
  return PANE_COLORS.some((c) => c.id === v);
}

export function isPaneIcon(v: unknown): v is PaneIconId {
  return typeof v === 'string' && (PANE_ICONS as readonly string[]).includes(v);
}

export function parsePaneStyle(raw: unknown): PaneStyle {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const name = typeof o.name === 'string' ? o.name.trim().slice(0, MAX_PANE_NAME) : '';
  return {
    name: name || null,
    color: isPaneColor(o.color) ? o.color : null,
    icon: isPaneIcon(o.icon) ? o.icon : null,
  };
}

export function sameStyle(a: PaneStyle, b: PaneStyle): boolean {
  return a.name === b.name && a.color === b.color && a.icon === b.icon;
}

/** The first palette color no pane uses; when all are taken, the least used one. */
export function nextAutoColor(inUse: readonly (PaneColorId | null)[]): PaneColorId {
  const counts = PANE_COLORS.map((c) => ({ id: c.id, n: inUse.filter((u) => u === c.id).length }));
  return counts.reduce((best, c) => (c.n < best.n ? c : best)).id;
}

// ---------------------------------------------------------------------------
// Sidebar appearance
// ---------------------------------------------------------------------------

export const DENSITIES = ['comfortable', 'compact'] as const;
export type Density = (typeof DENSITIES)[number];

export const PANE_DETAILS = ['project', 'status', 'usage'] as const;
export type PaneDetail = (typeof PANE_DETAILS)[number];

export const STATUS_PALETTES = ['default', 'colorblind'] as const;
export type StatusPalette = (typeof STATUS_PALETTES)[number];

/** The colors of the status dots and meters; each is a CSS color or null for the theme's own. */
export interface StatusColors {
  ready: string | null;
  working: string | null;
  attention: string | null;
  error: string | null;
}

export const FONT_SCALE_RANGE = { min: 0.8, max: 1.6 } as const;

export interface SidebarAppearance {
  density: Density;
  fontScale: number;
  paneDetails: PaneDetail[];
  sessionPrompt: boolean;
  colors: StatusColors;
}

/** Okabe-Ito colors, chosen to stay apart for red-green color blindness. */
const COLORBLIND_COLORS: StatusColors = { ready: '#009e73', working: '#56b4e9', attention: '#e69f00', error: '#d55e00' };

const NO_COLORS: StatusColors = { ready: null, working: null, attention: null, error: null };

/**
 * A color the sidebar may put in a style: a hex value, rgb()/hsl(), a color
 * name, or one of VS Code's theme variables. Anything else (a url(), an
 * expression, a stray semicolon) is rejected.
 */
export function parseCssColor(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 64) return null;
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s)) return s;
  if (/^(?:rgb|hsl)a?\(\s*[0-9.]+%?(?:\s*[, ]\s*[0-9.]+%?){2}(?:\s*[,/]\s*[0-9.]+%?)?\s*\)$/i.test(s)) return s;
  if (/^[a-z]{3,20}$/i.test(s)) return s;
  if (/^var\(--vscode-[a-z0-9-]+\)$/i.test(s)) return s;
  return null;
}

function pick<T extends string>(all: readonly T[], v: unknown, fallback: T): T {
  return typeof v === 'string' && (all as readonly string[]).includes(v) ? (v as T) : fallback;
}

export interface AppearanceSettings {
  density?: unknown;
  fontScale?: unknown;
  paneDetails?: unknown;
  sessionPrompt?: unknown;
  statusPalette?: unknown;
  statusColors?: unknown;
}

export function parseAppearance(raw: AppearanceSettings): SidebarAppearance {
  const scale = typeof raw.fontScale === 'number' && Number.isFinite(raw.fontScale) ? raw.fontScale : 1;
  const clamped = Math.min(FONT_SCALE_RANGE.max, Math.max(FONT_SCALE_RANGE.min, scale));
  const details = Array.isArray(raw.paneDetails) ? PANE_DETAILS.filter((d) => (raw.paneDetails as unknown[]).includes(d)) : [...PANE_DETAILS];
  const base = pick(STATUS_PALETTES, raw.statusPalette, 'default') === 'colorblind' ? COLORBLIND_COLORS : NO_COLORS;
  const own = raw.statusColors && typeof raw.statusColors === 'object' ? (raw.statusColors as Record<string, unknown>) : {};
  const color = (key: keyof StatusColors) => parseCssColor(own[key]) ?? base[key];
  return {
    density: pick(DENSITIES, raw.density, 'comfortable'),
    fontScale: Math.round(clamped * 20) / 20,
    paneDetails: details,
    sessionPrompt: raw.sessionPrompt !== false,
    colors: { ready: color('ready'), working: color('working'), attention: color('attention'), error: color('error') },
  };
}

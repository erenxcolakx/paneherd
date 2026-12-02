// The line Paneherd prints at the bottom of a Claude Code pane (Claude's status line).
//
// VS Code draws its own terminals, so this line is the one place inside a pane that
// Paneherd can draw in. It shows which pane this is (in the pane's color), how full the
// context and the plan limits are, and which other panes are waiting for you, since a
// terminal tab cannot show that for a pane in the background.
//
// Plain ANSI colors only: the terminal theme decides how they look, so the line stays
// readable on light, dark and high contrast themes.

import type { PaneColorId } from './appearance.ts';
import type { LimitWindow, UsageLimits } from './usageLimits.ts';

const ESC = '\u001b[';
const RESET = `${ESC}0m`;
const ANSI: Record<PaneColorId, number> = { blue: 34, cyan: 36, green: 32, yellow: 33, red: 31, magenta: 35, pink: 95, lime: 92 };
const GREEN = 32;
const YELLOW = 33;
const RED = 31;

export interface PaneStatusLineInput {
  /** The pane's own name: what its tab says. */
  name: string;
  color: PaneColorId | null;
  /** Claude's status line input (JSON), for the model and the context window. */
  body: unknown;
  limits: UsageLimits | null;
  /** Names of the other panes that need you. */
  waiting: string[];
  now: number;
  strings: {
    /** "{0} waiting", with {0} the count. */
    waiting: string;
    /** Short names of the windows. */
    session: string;
    week: string;
    context: string;
  };
}

function paint(code: number | null, text: string, bold = false): string {
  if (code === null && !bold) return text;
  const codes = [bold ? '1' : '', code === null ? '' : String(code)].filter(Boolean).join(';');
  return `${ESC}${codes}m${text}${RESET}`;
}
const dim = (text: string) => `${ESC}2m${text}${RESET}`;

function level(pct: number): number {
  return pct >= 90 ? RED : pct >= 70 ? YELLOW : GREEN;
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Filled cells in the meter's color, the rest dim. Box-drawing lines, which the terminal draws itself, so they look the same in any font. */
export function meterBar(pct: number, cells = 6): { full: string; empty: string } {
  const full = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return { full: '━'.repeat(full), empty: '─'.repeat(cells - full) };
}

function duration(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h}h${String(min % 60).padStart(2, '0')}` : `${Math.floor(h / 24)}d${h % 24}h`;
}

/** Context use in percent, from whichever fields this Claude Code version sends. */
export function contextPercent(body: unknown): number | null {
  const cw = body && typeof body === 'object' ? (body as Record<string, unknown>).context_window : undefined;
  if (!cw || typeof cw !== 'object') return null;
  const o = cw as Record<string, unknown>;
  if (typeof o.used_percentage === 'number' && Number.isFinite(o.used_percentage)) return Math.max(0, Math.min(100, o.used_percentage));
  const used = o.total_input_tokens;
  const size = o.context_window_size;
  if (typeof used === 'number' && typeof size === 'number' && size > 0) return Math.max(0, Math.min(100, (used / size) * 100));
  return null;
}

function modelName(body: unknown): string | null {
  const m = body && typeof body === 'object' ? (body as Record<string, unknown>).model : undefined;
  const name = m && typeof m === 'object' ? (m as Record<string, unknown>).display_name : undefined;
  return typeof name === 'string' && name.trim() ? clip(name, 14) : null;
}

function windowPart(label: string, w: LimitWindow | null, now: number, withBar: boolean): string | null {
  if (!w || (w.resetsAt !== null && w.resetsAt <= now)) return null;
  const pct = Math.round(w.usedPercent);
  const color = level(pct);
  const bar = meterBar(pct);
  const reset = withBar && w.resetsAt !== null ? ` ${dim(duration(w.resetsAt - now))}` : '';
  return `${dim(label)} ${withBar ? `${paint(color, bar.full)}${dim(bar.empty)} ` : ''}${paint(color, `${pct}%`)}${reset}`;
}

/**
 * Most important first, since a narrow pane cuts the line off at its right edge: which pane
 * this is, who else needs you, then context, limits and the model.
 */
export function renderPaneStatusLine(i: PaneStatusLineInput): string {
  const sep = dim(' │ ');
  const parts: string[] = [];
  const color = i.color ? ANSI[i.color] : null;
  parts.push(`${paint(color, '▎')}${paint(null, clip(i.name, 24), true)}`);
  if (i.waiting.length) {
    const names = i.waiting.slice(0, 2).map((n) => clip(n, 14));
    const more = i.waiting.length > 2 ? ` +${i.waiting.length - 2}` : '';
    const label = i.strings.waiting.replace('{0}', String(i.waiting.length));
    parts.push(`${paint(YELLOW, `▲ ${label}:`, true)} ${paint(YELLOW, names.join(', ') + more)}`);
  }
  const ctx = contextPercent(i.body);
  if (ctx !== null) parts.push(`${dim(i.strings.context)} ${paint(level(ctx), `${Math.round(ctx)}%`)}`);
  const five = windowPart(i.strings.session, i.limits?.fiveHour ?? null, i.now, true);
  if (five) parts.push(five);
  const week = windowPart(i.strings.week, i.limits?.sevenDay ?? null, i.now, false);
  if (week) parts.push(week);
  const model = modelName(i.body);
  if (model) parts.push(dim(model));
  return parts.join(sep);
}

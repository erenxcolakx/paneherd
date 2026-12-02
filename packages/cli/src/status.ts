// `paneherd status`: the snapshot for people (a table) and for tmux (one short line).

import os from 'node:os';
import type { PaneState } from '@paneherd/core';
import { isSnapshot, STALE_MS, type Snapshot, type WindowView } from './snapshot.ts';
import { readJson } from './files.ts';

export async function readSnapshot(p: { state: string }, now = Date.now()): Promise<Snapshot | null> {
  const s = await readJson(p.state);
  return isSnapshot(s) && now - s.at < STALE_MS ? s : null;
}

const NEEDS_ANSWER: ReadonlySet<PaneState> = new Set(['permission', 'question']);

export function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${String(m % 60).padStart(2, '0')}`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}

function clock(at: number, now: number): string {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return at - now > 20 * 3600_000 ? `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${hm}` : hm;
}

/** "~/code/api" for a folder under home. */
export function shortPath(p: string | null, home = os.homedir()): string {
  if (!p) return '';
  return home && (p === home || p.startsWith(home + '/') || p.startsWith(home + '\\')) ? `~${p.slice(home.length)}` : p;
}

// -- tmux ---------------------------------------------------------------------

function tmuxLevel(pct: number): string {
  return pct >= 90 ? 'red' : pct >= 70 ? 'yellow' : 'green';
}

function tmuxWindow(label: string, w: WindowView, now: number): string {
  let text = `${label} #[fg=${tmuxLevel(w.usedPercent)}]${Math.round(w.usedPercent)}%#[default]`;
  const f = w.forecast;
  if (f?.limitAt != null) text += `#[fg=red]→${clock(f.limitAt, now)}#[default]`;
  return text;
}

/** The tmux status line part: who needs you, then the limits. Uses tmux's #[…] styles. */
export function tmuxLine(s: Snapshot | null, now = Date.now()): string {
  if (!s) return '#[fg=colour244]paneherd off#[default]';
  const parts: string[] = [];
  const ask = s.sessions.filter((x) => NEEDS_ANSWER.has(x.state)).length;
  const done = s.sessions.filter((x) => x.state === 'finished' && x.attention).length;
  const busy = s.sessions.filter((x) => x.state === 'working').length;
  if (ask) parts.push(`#[fg=yellow,bold]▲${ask} ask#[default]`);
  if (done) parts.push(`#[fg=cyan]✓${done} done#[default]`);
  if (busy) parts.push(`#[fg=colour244]●${busy}#[default]`);
  if (s.limits?.fiveHour) parts.push(tmuxWindow('5h', s.limits.fiveHour, now));
  if (s.limits?.sevenDay) parts.push(tmuxWindow('wk', s.limits.sevenDay, now));
  return parts.length ? parts.join(' ') : '#[fg=colour244]paneherd#[default]';
}

// -- people -------------------------------------------------------------------

const ESC = '\u001b[';
export interface Paint {
  bold(t: string): string;
  dim(t: string): string;
  color(code: number, t: string): string;
}
export const ansi: Paint = {
  bold: (t) => `${ESC}1m${t}${ESC}0m`,
  dim: (t) => `${ESC}2m${t}${ESC}0m`,
  color: (code, t) => `${ESC}${code}m${t}${ESC}0m`,
};
export const plain: Paint = { bold: (t) => t, dim: (t) => t, color: (_c, t) => t };

const STATE_LOOK: Record<PaneState, { mark: string; code: number; label: string }> = {
  starting: { mark: '○', code: 90, label: 'starting' },
  ready: { mark: '○', code: 90, label: 'ready' },
  working: { mark: '●', code: 34, label: 'working' },
  permission: { mark: '▲', code: 33, label: 'needs permission' },
  question: { mark: '▲', code: 33, label: 'asks you' },
  finished: { mark: '✓', code: 36, label: 'finished' },
  exited: { mark: '×', code: 90, label: 'ended' },
};

function levelCode(pct: number): number {
  return pct >= 90 ? 31 : pct >= 70 ? 33 : 32;
}

function windowLine(label: string, w: WindowView, now: number, c: Paint): string {
  let line = `  ${label.padEnd(8)} ${c.color(levelCode(w.usedPercent), `${Math.round(w.usedPercent)}%`.padStart(4))}`;
  if (w.resetsAt !== null) line += c.dim(`  resets ${clock(w.resetsAt, now)} (in ${duration(w.resetsAt - now)})`);
  const f = w.forecast;
  if (f) {
    if (f.limitAt !== null) line += `  ${c.color(31, `→ runs out ${clock(f.limitAt, now)} at this pace`)}`;
    else if (f.atReset !== null) line += c.dim(`  → about ${Math.round(f.atReset)}% at reset`);
  }
  return line;
}

export function statusText(s: Snapshot | null, now = Date.now(), c: Paint = plain): string {
  if (!s) return 'Paneherd is not running. Start it with: paneherd daemon --ensure';
  const lines: string[] = [];
  lines.push(c.bold('Paneherd'));
  lines.push('');
  if (!s.sessions.length) lines.push(c.dim('  No Claude sessions yet. Start `claude` in any terminal.'));
  for (const x of [...s.sessions].sort((a, b) => b.since - a.since)) {
    const look = STATE_LOOK[x.state];
    const where = x.where ?? x.tmuxPane ?? '';
    lines.push(
      `  ${c.color(look.code, look.mark)} ${c.color(look.code, look.label.padEnd(16))} ${where.padEnd(10)} ${shortPath(x.cwd).padEnd(28)} ${c.dim(duration(now - x.since))}`,
    );
  }
  lines.push('');
  const l = s.limits;
  if (l?.fiveHour || l?.sevenDay) {
    if (l.fiveHour) lines.push(windowLine('5-hour', l.fiveHour, now, c));
    if (l.sevenDay) lines.push(windowLine('weekly', l.sevenDay, now, c));
    lines.push(c.dim(`  as of ${duration(now - l.observedAt)} ago`));
  } else {
    lines.push(c.dim('  Limits appear after Claude replies once (Pro/Max plans). See `paneherd install`.'));
  }
  if (s.inbox.length) {
    lines.push('');
    lines.push(c.color(33, `  ${s.inbox.length} permission prompt${s.inbox.length > 1 ? 's' : ''} waiting: paneherd inbox`));
  }
  return lines.join('\n');
}

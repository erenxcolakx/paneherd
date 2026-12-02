// Where the 5-hour session limit goes, and when it runs out.
//
// Claude reports only the account's used percentage. The transcripts say which
// session spent which tokens. Weighting tokens by their relative API price gives
// each local session a share of the window's usage, and the recent pace gives a
// forecast. Usage that leaves no local transcript (claude.ai, other machines)
// is counted against the local sessions, so their shares are upper bounds.

import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { SESSION_ID_RE, messageUsage, parseLine, type MessageUsage, type TokenCounts } from './transcript.ts';
import type { LimitWindow } from './usageLimits.ts';
import { coldCost, type CacheClock } from './cacheClock.ts';
import { OUTPUT, WRITE_1H, WRITE_5M, modelPrice } from './modelPrices.ts';

export const SESSION_WINDOW_MS = 5 * 3600_000;
/** How far back the pace is measured. */
export const PACE_MS = 30 * 60_000;

/** Tokens priced like the API, in $/MTok-weighted tokens: only ratios between weights matter. */
export function usageWeight(model: string | null, t: TokenCounts): number {
  const p = modelPrice(model, t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead);
  return p.input * (t.input + WRITE_5M * t.cacheWrite5m + WRITE_1H * t.cacheWrite1h + p.read * t.cacheRead + OUTPUT * t.output);
}

export interface SpendPoint {
  time: number;
  weight: number;
}

interface FileState {
  sessionId: string;
  offset: number;
  /** Bytes after the last newline, held until the line is complete. */
  partial: string;
  /** By message id: one response is written as several entries. */
  messages: Map<string, SpendPoint>;
}

const CHUNK = 4 * 1024 * 1024;
/** Listing stats every transcript, which is slow with many; between listings only known files are re-read. */
const RELIST_MS = 5 * 60_000;

/**
 * Token spend per session in recent transcripts, read incrementally. A session's
 * subagents (<dir>/<session>/subagents/*.jsonl) count towards the session.
 */
export class TranscriptSpend {
  readonly #dir: string;
  readonly #files = new Map<string, FileState>();
  #listedAt = -Infinity;
  #listedSince = Infinity;

  constructor(projectsDir: string) {
    this.#dir = projectsDir;
  }

  /**
   * Spend since `since` (ms), by session id. Lists transcripts again when the last
   * listing is old or covered less time; in between, `sessions` (open panes) that
   * have no known transcript yet are looked up by name.
   */
  async read(since: number, now: number, sessions: Iterable<string> = []): Promise<Map<string, SpendPoint[]>> {
    if (now - this.#listedAt > RELIST_MS || since < this.#listedSince) {
      const live = new Set<string>();
      for (const { file, sessionId } of await this.#list(since)) {
        live.add(file);
        await this.#update(file, sessionId, since);
      }
      for (const file of this.#files.keys()) if (!live.has(file)) this.#files.delete(file);
      this.#listedAt = now;
      this.#listedSince = since;
    } else {
      const known = new Set([...this.#files.values()].map((f) => f.sessionId));
      const missing = [...sessions].filter((id) => !known.has(id) && SESSION_ID_RE.test(id));
      for (const { file, sessionId } of missing.length ? await this.#list(since, new Set(missing)) : []) {
        if (!this.#files.has(file)) this.#files.set(file, { sessionId, offset: 0, partial: '', messages: new Map() });
      }
      for (const [file, f] of this.#files) await this.#update(file, f.sessionId, since);
    }
    const out = new Map<string, SpendPoint[]>();
    for (const f of this.#files.values()) {
      for (const p of f.messages.values()) {
        if (p.time < since) continue;
        let list = out.get(f.sessionId);
        if (!list) out.set(f.sessionId, (list = []));
        list.push(p);
      }
    }
    return out;
  }

  /** The main transcript of a session seen so far, not a subagent's. */
  fileOf(sessionId: string): string | null {
    for (const [file, f] of this.#files) if (f.sessionId === sessionId && !file.includes(`${path.sep}subagents${path.sep}`)) return file;
    return null;
  }

  /** Transcripts modified since `since`, of the `only` sessions when given (names are checked before any stat). */
  async #list(since: number, only?: ReadonlySet<string>): Promise<{ file: string; sessionId: string }[]> {
    const out: { file: string; sessionId: string }[] = [];
    const recent = async (file: string) => {
      try {
        return (await stat(file)).mtimeMs >= since;
      } catch {
        return false;
      }
    };
    let dirs;
    try {
      dirs = await readdir(this.#dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const project = path.join(this.#dir, d.name);
      let entries;
      try {
        entries = await readdir(project, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith('.jsonl')) {
          const id = e.name.slice(0, -'.jsonl'.length);
          const file = path.join(project, e.name);
          if (SESSION_ID_RE.test(id) && (!only || only.has(id)) && (await recent(file))) out.push({ file, sessionId: id });
        } else if (e.isDirectory() && SESSION_ID_RE.test(e.name) && (!only || only.has(e.name))) {
          const sub = path.join(project, e.name, 'subagents');
          let agents;
          try {
            agents = await readdir(sub, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const a of agents) {
            const file = path.join(sub, a.name);
            if (a.isFile() && a.name.endsWith('.jsonl') && (await recent(file))) out.push({ file, sessionId: e.name });
          }
        }
      }
    }
    return out;
  }

  async #update(file: string, sessionId: string, since: number): Promise<void> {
    let f = this.#files.get(file);
    let size: number;
    try {
      size = (await stat(file)).size;
    } catch {
      return;
    }
    if (!f || size < f.offset) {
      // New, or rewritten shorter: start over.
      f = { sessionId, offset: 0, partial: '', messages: new Map() };
      this.#files.set(file, f);
    }
    if (size > f.offset) {
      let fh;
      try {
        fh = await open(file, 'r');
      } catch {
        return;
      }
      try {
        const buf = Buffer.alloc(Math.min(CHUNK, size - f.offset));
        while (f.offset < size) {
          const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - f.offset), f.offset);
          if (bytesRead === 0) break;
          f.offset += bytesRead;
          const text = f.partial + buf.subarray(0, bytesRead).toString('utf8');
          const lines = text.split('\n');
          f.partial = lines.pop() ?? '';
          for (const line of lines) record(f, line);
        }
      } finally {
        await fh.close();
      }
    }
    // Keep memory bounded to what a window can still ask for.
    for (const [id, p] of f.messages) if (p.time < since) f.messages.delete(id);
  }
}

function record(f: FileState, line: string): void {
  // Most lines are tool results and user text; skip them before parsing.
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  const e = parseLine(line);
  const u: MessageUsage | null = e && messageUsage(e);
  if (u) f.messages.set(u.id, { time: u.time, weight: usageWeight(u.model, u.tokens) });
}

export interface WindowForecast {
  /** Percent used now (reported, or estimated when spend after the report is known). */
  usedPercent: number;
  /** Percentage points per hour over the pace window. */
  perHour: number;
  /** When the limit is reached at this pace, or null when the window resets first. */
  limitAt: number | null;
  /** Percent at reset at this pace, when the window resets first. */
  atReset: number | null;
}

export interface SessionForecast extends WindowForecast {
  /** Estimated percentage points of this window per local session id. */
  bySession: Map<string, number>;
  /** Percentage points of the window per usageWeight unit; null when the forecast has no local spend behind it. */
  percentPerWeight: number | null;
}

/** What a cold cache costs the next request beyond a warm one, in percentage points of the 5-hour limit; null when there is no context or no spend to scale by. */
export function coldCostPercent(c: CacheClock, percentPerWeight: number | null): number | null {
  const cost = coldCost(c);
  if (!cost || percentPerWeight === null) return null;
  return cost.extraInputTokens * modelPrice(c.model, c.contextTokens).input * percentPerWeight;
}

/** One reading of a usage window's used percentage. */
export interface UsageSample {
  at: number;
  usedPercent: number;
  /** The window's reset time when sampled; a later value means a new window. */
  resetsAt: number | null;
}

/** About a day of readings at SAMPLE_GAP_MS apart, for the pace of day-long windows. */
const MAX_SAMPLES = 300;
/** Readings closer than this to the one before replace the newest instead of adding one, so the series reaches back a day. */
const SAMPLE_GAP_MS = 5 * 60_000;
/** Pace from percentage samples needs at least this span, or a single jump looks like a runaway. */
const MIN_SAMPLE_SPAN_MS = 2 * 60_000;

/** A window this long has a daily rhythm (work, sleep) that the last half hour does not show. */
export const LONG_WINDOW_MS = 24 * 3600_000;
/** How far back the pace of a long window is measured: one full day and night. */
const LONG_PACE_MS = 24 * 3600_000;
/** The last day's readings are used only when they span this much; otherwise the whole window so far is averaged. */
const LONG_MIN_SPAN_MS = 12 * 3600_000;
/** Too early in a long window, one burst would be extrapolated over the days left. */
const LONG_MIN_ELAPSED_MS = 3 * 3600_000;

/**
 * Percentage points per hour for a window of `windowMs` (a day or longer). The last
 * day's readings when they reach back far enough, else the average since the window began.
 */
function longPace(w: LimitWindow, series: readonly UsageSample[], now: number, windowMs: number): number | null {
  const lastDay = series.filter((s) => s.at >= now - LONG_PACE_MS);
  if (lastDay.length >= 2) {
    const first = lastDay[0]!;
    const last = lastDay[lastDay.length - 1]!;
    if (last.at - first.at >= LONG_MIN_SPAN_MS) {
      const delta = last.usedPercent - first.usedPercent;
      return delta < 0 ? null : delta / ((last.at - first.at) / 3600_000);
    }
  }
  const elapsed = Math.min(windowMs, now - (w.resetsAt! - windowMs));
  return elapsed >= LONG_MIN_ELAPSED_MS ? w.usedPercent / (elapsed / 3600_000) : null;
}

/**
 * Project when a window runs out from how fast its reported percentage has risen.
 * Null until two samples for the same reset span enough time. For a window of a day or
 * longer (`windowMs`), the pace is the last day's, or the window's average so far, so
 * a busy hour is not stretched over the night.
 */
export function forecastPace(w: LimitWindow, samples: readonly UsageSample[], now: number, windowMs?: number): WindowForecast | null {
  if (w.resetsAt === null || w.resetsAt <= now) return null;
  const series = samples.filter((s) => s.resetsAt === w.resetsAt && s.at <= now).sort((a, b) => a.at - b.at);
  let perHour: number | null;
  if (windowMs !== undefined && windowMs >= LONG_WINDOW_MS) perHour = longPace(w, series, now, windowMs);
  else {
    if (series.length < 2) return null;
    const recent = series.filter((s) => s.at >= now - PACE_MS);
    const use = recent.length >= 2 ? recent : series;
    const first = use[0]!;
    const last = use[use.length - 1]!;
    const spanMs = last.at - first.at;
    if (spanMs < MIN_SAMPLE_SPAN_MS) return null;
    const delta = last.usedPercent - first.usedPercent;
    perHour = delta < 0 ? null : delta / (spanMs / 3600_000);
  }
  if (perHour === null) return null;
  const usedPercent = w.usedPercent;
  let limitAt: number | null = null;
  let atReset: number | null = null;
  if (usedPercent >= 100) limitAt = now;
  else if (perHour > 0 && now + ((100 - usedPercent) / perHour) * 3600_000 < w.resetsAt) limitAt = now + ((100 - usedPercent) / perHour) * 3600_000;
  else atReset = Math.min(100, usedPercent + perHour * ((w.resetsAt - now) / 3600_000));
  return { usedPercent, perHour, limitAt, atReset };
}

/**
 * Successive used-% readings per window key (`claude:week`, `codex:300`, …). Cleared when the
 * window resets or the percentage drops sharply. Serializable for globalState.
 */
export class UsagePace {
  readonly #series = new Map<string, UsageSample[]>();

  constructor(stored?: unknown) {
    if (!stored || typeof stored !== 'object') return;
    for (const [key, raw] of Object.entries(stored as Record<string, unknown>)) {
      if (!Array.isArray(raw)) continue;
      const list: UsageSample[] = [];
      for (const s of raw) {
        if (!s || typeof s !== 'object') continue;
        const o = s as Record<string, unknown>;
        if (typeof o.at !== 'number' || typeof o.usedPercent !== 'number') continue;
        const resetsAt = o.resetsAt === null || typeof o.resetsAt === 'number' ? (o.resetsAt as number | null) : null;
        list.push({ at: o.at, usedPercent: o.usedPercent, resetsAt });
      }
      if (list.length) this.#series.set(key, list.slice(-MAX_SAMPLES));
    }
  }

  /** Compact form for `globalState`. */
  dump(): Record<string, UsageSample[]> {
    return Object.fromEntries([...this.#series].map(([k, v]) => [k, v.map((s) => ({ ...s }))]));
  }

  /**
   * Record a reading. Same percent within a minute is ignored; a new `resetsAt` or a drop of more
   * than 5 points starts a fresh series.
   */
  note(key: string, usedPercent: number, resetsAt: number | null, at = Date.now()): void {
    let list = this.#series.get(key) ?? [];
    const prev = list[list.length - 1];
    if (prev && resetsAt !== null && prev.resetsAt !== null && resetsAt > prev.resetsAt) list = [];
    else if (prev && usedPercent < prev.usedPercent - 5) list = [];
    else if (prev && Math.abs(prev.usedPercent - usedPercent) < 0.05 && at - prev.at < 60_000) return;
    // Keep the series about SAMPLE_GAP_MS apart, the newest reading excepted, so MAX_SAMPLES reach back a day.
    const before = list[list.length - 2];
    const sample = { at, usedPercent, resetsAt };
    list = prev && before && at - before.at < SAMPLE_GAP_MS ? [...list.slice(0, -1), sample] : [...list, sample];
    if (list.length > MAX_SAMPLES) list = list.slice(-MAX_SAMPLES);
    this.#series.set(key, list);
  }

  /** `windowMs` is the window's length when known; see forecastPace. */
  forecast(key: string, w: LimitWindow, now = Date.now(), windowMs?: number): WindowForecast | null {
    return forecastPace(w, this.#series.get(key) ?? [], now, windowMs);
  }
}

/**
 * Forecast for the 5-hour window from Claude's last report and the local spend.
 * Null when the window has no known reset time, has reset, or nothing local spent in it.
 */
export function forecastSession(w: LimitWindow, observedAt: number, spend: Map<string, SpendPoint[]>, now: number): SessionForecast | null {
  if (w.resetsAt === null || w.resetsAt <= now) return null;
  const start = w.resetsAt - SESSION_WINDOW_MS;
  let reported = 0;
  let later = 0;
  let recent = 0;
  const totals = new Map<string, number>();
  for (const [id, points] of spend) {
    let sum = 0;
    for (const p of points) {
      if (p.time < start || p.time > now) continue;
      sum += p.weight;
      if (p.time <= observedAt) reported += p.weight;
      else later += p.weight;
      if (p.time >= now - PACE_MS) recent += p.weight;
    }
    if (sum > 0) totals.set(id, sum);
  }
  if (reported <= 0 || w.usedPercent <= 0) return null;
  const perWeight = w.usedPercent / reported;
  const usedPercent = Math.min(100, w.usedPercent + later * perWeight);
  const spanHours = Math.min(PACE_MS, now - start) / 3600_000;
  const perHour = spanHours > 0 ? (recent * perWeight) / spanHours : 0;
  const bySession = new Map<string, number>();
  for (const [id, sum] of totals) bySession.set(id, sum * perWeight);
  let limitAt: number | null = null;
  let atReset: number | null = null;
  if (usedPercent >= 100) limitAt = now;
  else if (perHour > 0 && now + ((100 - usedPercent) / perHour) * 3600_000 < w.resetsAt) limitAt = now + ((100 - usedPercent) / perHour) * 3600_000;
  else atReset = Math.min(100, usedPercent + perHour * ((w.resetsAt - now) / 3600_000));
  return { usedPercent, perHour, limitAt, atReset, bySession, percentPerWeight: perWeight };
}

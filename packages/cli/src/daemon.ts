// The daemon: one small local server every Claude session's hooks report to.
//
//   POST /hook/<Event>   a hook's input (from `paneherd hook`); PermissionRequest waits for the inbox
//   GET  /state          the snapshot (snapshot.ts)
//   GET  /events         the snapshot again on every change (server-sent events), for `inbox`
//   POST /decide         {id, decision, note?}: answer a prompt (Pro)
//   POST /reload         re-read the license and config
//   POST /shutdown
//   GET  /ping
//
// Only 127.0.0.1, only with the token from endpoint.json, as the extension's hook server does.

import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  describeToolCall,
  fetchClaudeUsage,
  HOOK_TOKEN_HEADER,
  initialStatus,
  isStatusHookEvent,
  isWindowCurrent,
  parseHookEvent,
  permissionAnswered,
  proposedPlan,
  readClaudeOAuthToken,
  readMeterReport,
  reduceStatus,
  SESSION_WINDOW_MS,
  UsagePace,
  writeMeterReport,
  type InboxDecision,
  type LimitWindow,
  type PaneStatus,
  type UsageLimits,
} from '@paneherd/core';
import { TMUX_PANE_HEADER, type Endpoint } from './endpoint.ts';
import { Inbox } from './inbox.ts';
import { loadLicense, type LicenseState } from './license.ts';
import { readConfig, readJson, writePrivate, type CliConfig, type Paths } from './paths.ts';
import { REFRESH_MS, type LimitsView, type Snapshot, type WindowView } from './snapshot.ts';
import { livePanes, notify, paneLabel, refreshStatus, systemTmux, type Tmux } from './tmux.ts';

const MAX_BODY = 4 * 1024 * 1024;
const WEEK_MS = 7 * 24 * 3600_000;
const LIVE_USAGE_MS = 5 * 60_000;
/** An ended session stays listed this long, so you see it ended. */
const EXITED_KEEP_MS = 10 * 60_000;
/** A session outside tmux that has said nothing for this long is taken for gone. */
const SILENT_DROP_MS = 12 * 3600_000;

interface Session {
  key: string;
  tmuxPane: string | null;
  where: string | null;
  status: PaneStatus;
  lastEvent: number;
}

/** Sessions in tmux are known by their pane (it outlives /clear and restarts); others by Claude's session id. */
export function sessionKey(tmuxPane: string | null, sessionId: string | null): string {
  return tmuxPane ? `tmux:${tmuxPane}` : `session:${sessionId ?? 'unknown'}`;
}

export interface DaemonOptions {
  tmux?: Tmux;
  now?: () => number;
  refreshMs?: number;
  fetchImpl?: typeof fetch;
  /** Tests only: verify keys against this instead of the shipped public key. */
  publicKeyPem?: string;
}

export class Daemon {
  readonly token = randomBytes(24).toString('hex');
  readonly #p: Paths;
  readonly #tmux: Tmux;
  readonly #now: () => number;
  readonly #refreshMs: number;
  readonly #fetch: typeof fetch;
  readonly #publicKeyPem: string | undefined;
  readonly #sessions = new Map<string, Session>();
  readonly #inbox: Inbox;
  readonly #streams = new Set<http.ServerResponse>();
  #server: http.Server | null = null;
  #port = 0;
  #license: LicenseState | null = null;
  #config: CliConfig = {};
  #limits: UsageLimits | null = null;
  #pace = new UsagePace();
  #liveAt = 0;
  #tick: ReturnType<typeof setInterval> | undefined;
  #flush: ReturnType<typeof setTimeout> | undefined;
  #flushTmux = false;
  #stopped = false;
  #resolveDone!: () => void;
  /** Settles once the daemon has stopped. */
  readonly done = new Promise<void>((r) => (this.#resolveDone = r));

  constructor(p: Paths, o: DaemonOptions = {}) {
    this.#p = p;
    this.#tmux = o.tmux ?? systemTmux;
    this.#now = o.now ?? Date.now;
    this.#refreshMs = o.refreshMs ?? REFRESH_MS;
    this.#fetch = o.fetchImpl ?? fetch;
    this.#publicKeyPem = o.publicKeyPem;
    this.#inbox = new Inbox(() => this.#changed(true));
  }

  get port(): number {
    return this.#port;
  }

  async start(port = 0): Promise<Endpoint> {
    this.#pace = new UsagePace(await readJson(this.#p.pace));
    await this.#reload();
    await this.#refreshLimits();
    const server = http.createServer((req, res) => this.#handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    this.#server = server;
    this.#port = (server.address() as { port: number }).port;
    const ep: Endpoint = { port: this.#port, token: this.token, pid: process.pid };
    await writePrivate(this.#p.endpoint, `${JSON.stringify(ep)}\n`);
    this.#tick = setInterval(() => void this.#refresh(), this.#refreshMs);
    await this.#writeState();
    return ep;
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    clearInterval(this.#tick);
    clearTimeout(this.#flush);
    this.#inbox.dispose();
    for (const s of this.#streams) s.end();
    this.#streams.clear();
    this.#server?.close();
    this.#server?.closeAllConnections();
    // Only our own files: another daemon may have started since.
    const ep = await readJson<{ pid?: unknown }>(this.#p.endpoint);
    if (ep?.pid === process.pid) await unlink(this.#p.endpoint).catch(() => undefined);
    const st = await readJson<{ pid?: unknown }>(this.#p.state);
    if (st?.pid === process.pid) await unlink(this.#p.state).catch(() => undefined);
    void refreshStatus(this.#tmux);
    this.#resolveDone();
  }

  /** The current snapshot. */
  snapshot(): Snapshot {
    const now = this.#now();
    const ent = this.#license?.entitlements;
    const pro = ent?.plan === 'pro';
    const sessions = [...this.#sessions.values()].map((s) => ({
      key: s.key,
      tmuxPane: s.tmuxPane,
      where: s.where,
      cwd: s.status.cwd,
      state: s.status.state,
      attention: s.status.attention,
      since: s.status.since,
      message: s.status.message,
    }));
    const inbox = this.#inbox.items.map((i) => {
      const s = this.#sessions.get(i.key);
      return {
        id: i.id,
        key: i.key,
        tmuxPane: s?.tmuxPane ?? null,
        where: s?.where ?? null,
        cwd: s?.status.cwd ?? null,
        tool: i.call.name,
        detail: describeToolCall(i.call),
        plan: proposedPlan(i.call),
        question: i.call.name === 'AskUserQuestion',
        since: i.since,
      };
    });
    return { v: 1, at: now, pid: process.pid, plan: pro ? 'pro' : 'free', licensee: ent?.licensee ?? null, sessions, inbox, limits: this.#limitsView(now, pro) };
  }

  #limitsView(now: number, pro: boolean): LimitsView | null {
    const l = this.#limits;
    if (!l) return null;
    const view = (key: string, w: LimitWindow | null, windowMs: number): WindowView | null =>
      w && isWindowCurrent(w, now) ? { usedPercent: w.usedPercent, resetsAt: w.resetsAt, forecast: pro ? this.#pace.forecast(key, w, now, windowMs) : null } : null;
    const fiveHour = view('claude:5h', l.fiveHour, SESSION_WINDOW_MS);
    const sevenDay = view('claude:week', l.sevenDay, WEEK_MS);
    return fiveHour || sevenDay ? { fiveHour, sevenDay, observedAt: l.observedAt } : null;
  }

  // -- hooks ------------------------------------------------------------------

  /** One hook event. Resolves to the hook output for Claude, or null for none. */
  async hook(event: string, body: unknown, tmuxPane: string | null, signal: AbortSignal): Promise<object | null> {
    const ev = parseHookEvent(event, body);
    const now = this.#now();
    const key = sessionKey(tmuxPane, ev.sessionId);
    let s = this.#sessions.get(key);
    if (!s) {
      const created: Session = { key, tmuxPane, where: null, status: initialStatus(now, ev.sessionId), lastEvent: now };
      this.#sessions.set(key, created);
      s = created;
      if (tmuxPane)
        void paneLabel(this.#tmux, tmuxPane).then((label) => {
          created.where = label;
          this.#changed(true);
        });
    }
    s.status = reduceStatus(s.status, ev, now);
    s.lastEvent = now;
    this.#inbox.observe(key, ev);
    // Outside tmux, /clear starts a session under a new id: the old entry is done with.
    if (!tmuxPane && ev.name === 'SessionEnd' && ev.reason === 'clear') this.#sessions.delete(key);
    this.#changed(true);
    if (ev.name !== 'PermissionRequest' || !ev.toolName) return null;

    const call = { name: ev.toolName, input: ev.toolInput };
    const label = s.where ?? (s.status.cwd ? path.basename(s.status.cwd) : 'Claude');
    void notify(this.#tmux, `Paneherd: ${label} asks to use ${call.name}. Answer with: paneherd inbox`);
    const reply = await this.#inbox.wait(key, call, ev.permissionSuggestions, signal, now);
    if (reply) {
      s.status = permissionAnswered(s.status, this.#now());
      this.#changed(true);
    }
    return reply;
  }

  /** Answer a prompt; 'pro' when the plan does not include answering from the inbox. */
  decide(id: string, decision: InboxDecision, note?: string): 'ok' | 'gone' | 'pro' {
    if (!this.#license?.entitlements.permissionInbox) return 'pro';
    return this.#inbox.decide(id, decision, note) ? 'ok' : 'gone';
  }

  // -- upkeep -----------------------------------------------------------------

  async #reload(): Promise<void> {
    this.#license = await loadLicense(this.#p, this.#now(), this.#publicKeyPem);
    this.#config = await readConfig(this.#p);
  }

  async #refresh(): Promise<void> {
    await this.#reload();
    await this.#refreshLimits();
    await this.#prune();
    this.#changed(false);
  }

  async #refreshLimits(): Promise<void> {
    const now = this.#now();
    let best = (await readMeterReport(this.#p.home))?.limits ?? null;
    if (this.#config.liveUsage && now - this.#liveAt >= LIVE_USAGE_MS) {
      this.#liveAt = now;
      const token = await readClaudeOAuthToken(this.#p.claudeDir);
      if (token) {
        const r = await fetchClaudeUsage(token.accessToken, this.#now, this.#fetch);
        if (r.ok && r.usage) {
          await writeMeterReport(this.#p.home, r.usage.rateLimits).catch(() => undefined);
          if (!best || r.usage.limits.observedAt >= best.observedAt) best = r.usage.limits;
        }
      }
    }
    if (!best || (this.#limits && best.observedAt <= this.#limits.observedAt)) return;
    this.#limits = best;
    if (best.fiveHour) this.#pace.note('claude:5h', best.fiveHour.usedPercent, best.fiveHour.resetsAt, best.observedAt);
    if (best.sevenDay) this.#pace.note('claude:week', best.sevenDay.usedPercent, best.sevenDay.resetsAt, best.observedAt);
    await writePrivate(this.#p.pace, JSON.stringify(this.#pace.dump())).catch(() => undefined);
  }

  /** Drop sessions that are gone: ended a while ago, their tmux pane closed, or silent for half a day. */
  async #prune(): Promise<void> {
    const now = this.#now();
    const panes = [...this.#sessions.values()].some((s) => s.tmuxPane) ? await livePanes(this.#tmux) : null;
    for (const [key, s] of this.#sessions) {
      const exitedLongAgo = s.status.state === 'exited' && now - s.status.since > EXITED_KEEP_MS;
      const paneClosed = s.tmuxPane !== null && panes !== null && !panes.has(s.tmuxPane);
      const silent = s.tmuxPane === null && now - s.lastEvent > SILENT_DROP_MS;
      if (exitedLongAgo || paneClosed || silent) {
        this.#sessions.delete(key);
        this.#inbox.dropSession(key);
      }
    }
  }

  /** Something changed: write state.json, tell the inbox clients, and (for hook-driven changes) redraw tmux. */
  #changed(tmux: boolean): void {
    if (this.#stopped) return;
    this.#flushTmux ||= tmux;
    if (this.#flush) return;
    this.#flush = setTimeout(() => {
      this.#flush = undefined;
      const redraw = this.#flushTmux;
      this.#flushTmux = false;
      void this.#writeState().then(() => (redraw ? refreshStatus(this.#tmux) : undefined));
    }, 50);
  }

  async #writeState(): Promise<void> {
    const snap = this.snapshot();
    const text = JSON.stringify(snap);
    for (const s of this.#streams) s.write(`data: ${text}\n\n`);
    await writePrivate(this.#p.state, text).catch(() => undefined);
  }

  // -- http -------------------------------------------------------------------

  #tokenOk(value: string | string[] | undefined): boolean {
    if (typeof value !== 'string' || value.length !== this.token.length) return false;
    return timingSafeEqual(Buffer.from(value), Buffer.from(this.token));
  }

  #handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reply = (status: number, body?: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
      res.writeHead(status, { 'Content-Length': String(data?.length ?? 0), Connection: 'close', ...(data ? { 'Content-Type': 'application/json' } : {}) });
      res.end(data ?? undefined);
    };
    if (req.headers.host !== `127.0.0.1:${this.#port}` || !this.#tokenOk(req.headers[HOOK_TOKEN_HEADER.toLowerCase()])) {
      req.resume();
      return reply(403);
    }
    const url = req.url ?? '';
    if (req.method === 'GET') {
      req.resume();
      if (url === '/ping') return reply(200, { pid: process.pid });
      if (url === '/state') return reply(200, this.snapshot());
      if (url === '/events') return this.#stream(res);
      return reply(404);
    }
    if (req.method !== 'POST') {
      req.resume();
      return reply(405);
    }
    const hook = /^\/hook\/([A-Za-z]+)$/.exec(url);
    if (!hook && !['/decide', '/reload', '/shutdown'].includes(url)) {
      req.resume();
      return reply(404);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) overflow = true;
      else chunks.push(c);
    });
    req.on('error', () => res.destroy());
    req.on('end', () => {
      let body: unknown = null;
      if (!overflow) {
        try {
          // Claude on Windows can pipe the input through PowerShell, which puts a byte order mark first.
          body = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, ''));
        } catch {
          // keep the request; its details stay unknown
        }
      }
      if (hook) {
        const event = hook[1]!;
        if (!isStatusHookEvent(event)) return reply(404);
        const paneHeader = req.headers[TMUX_PANE_HEADER.toLowerCase()];
        const tmuxPane = typeof paneHeader === 'string' && /^%\d+$/.test(paneHeader) ? paneHeader : null;
        if (event !== 'PermissionRequest') {
          // Nobody waits for these: answer first, so the hook returns at once.
          reply(204);
          void this.hook(event, body, tmuxPane, AbortSignal.abort());
          return;
        }
        // The hook disconnects when Claude stops waiting (timeout, interrupt, exit).
        const ac = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) ac.abort();
        });
        this.hook(event, body, tmuxPane, ac.signal).then(
          (out) => reply(out ? 200 : 204, out ?? undefined),
          () => reply(204),
        );
        return;
      }
      if (url === '/decide') {
        const o = (body ?? {}) as { id?: unknown; decision?: unknown; note?: unknown };
        const decisions: InboxDecision[] = ['allow', 'always', 'deny', 'terminal'];
        if (typeof o.id !== 'string' || !decisions.includes(o.decision as InboxDecision)) return reply(400);
        const r = this.decide(o.id, o.decision as InboxDecision, typeof o.note === 'string' ? o.note : undefined);
        return reply(r === 'ok' ? 200 : r === 'pro' ? 402 : 404, { result: r });
      }
      if (url === '/reload') {
        void this.#refresh().then(() => reply(204));
        return;
      }
      reply(204);
      void this.stop();
    });
  }

  #stream(res: http.ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(this.snapshot())}\n\n`);
    this.#streams.add(res);
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 20_000);
    res.on('close', () => {
      clearInterval(keepAlive);
      this.#streams.delete(res);
    });
  }
}

// Panes: one surface (a VS Code terminal today) per agent session, laid out in the editor area.

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import {
  AGENTS,
  NO_STYLE,
  acknowledge,
  checkStalled,
  findPaneRecord,
  initialActivity,
  initialStatus,
  isRevivedPane,
  launchCommand,
  markExited,
  nextAutoColor,
  noteActivity,
  paneColor,
  permissionAnswered,
  reduceActivity,
  reduceAgentStatus,
  reduceAway,
  startAway,
  type Activity,
  type AgentId,
  type AwayDigest,
  type HookEvent,
  type PaneRecord,
  type PaneStatus,
  type PaneStyle,
  type QuestionChoice,
} from '@paneherd/core';
import { gridLayout, type ColumnsSetting } from './layout.ts';
import { NativeSurface, NativeSurfaceHost, type PaneSurface, type SurfaceHeader, type SurfaceHost } from './paneSurface.ts';

export interface Pane {
  readonly key: string;
  readonly agent: AgentId;
  /**
   * Id passed to --session-id / --resume when the process started. An agent
   * that picks its own id for a new session gets none: this is a placeholder
   * until a hook reports the real one (`status.sessionId`).
   */
  launchSessionId: string;
  resumed: boolean;
  readonly cwd: string;
  title: string | null;
  /** What the user chose for this pane's name, color and icon. */
  style: PaneStyle;
  /** The style the terminal tab was created with; a tab cannot be restyled while it runs. */
  launchedStyle: PaneStyle;
  /** What the pane runs in. */
  surface: PaneSurface;
  /** The VS Code terminal of a pane that runs in one; throws for a pane in Paneherd's own terminal. */
  readonly terminal: vscode.Terminal;
  status: PaneStatus;
  /** Loop, failure and silence tracking from the same hook events. */
  activity: Activity;
  /**
   * What the pane did while the user was not looking at it. Kept once the user looks
   * again, until they prompt it from its terminal; the next time they look away, a new
   * one starts.
   */
  away: AwayDigest | null;
  /**
   * Whether hooks report this pane's status. A Claude pane is tracked from the
   * start when curl is available; any other agent's pane only once its first
   * hook arrives, because the other agents run hooks only once the user trusted
   * them or the folder.
   */
  tracked: boolean;
  /** When the process was launched, and when its session started (ms). */
  launchedAt: number;
  sessionStartedAt: number | null;
  /** UserPromptSubmit events seen, so typing can tell whether Enter submitted. */
  prompts: number;
  /** The session's first prompt, usually its task; given back after Start fresh. Not kept across a reload. */
  firstPrompt: string | null;
  /** The terminal's process id, once VS Code reported it; finds the pane again after an extension restart. */
  pid: number | null;
  /** Arguments and environment of its own (a lead's MCP server, a worker's model), kept for a restart. */
  readonly extra: PaneExtra | null;
}

/** What one pane runs with beyond its agent's own arguments. */
export interface PaneExtra {
  args: string[];
  env: Record<string, string>;
}

/** What the agent needs to report a pane's status: arguments and environment that point it at its hooks. */
export interface PaneHooks {
  args: string[];
  env: Record<string, string>;
  /** Whether the hooks report from the start; otherwise the pane counts as tracked once one arrives. */
  tracked: boolean;
}

export interface OpenRequest {
  cwd: string;
  /** Which CLI runs in the pane; Claude Code when absent. */
  agent?: AgentId;
  /** Resume this saved conversation instead of starting a new one. */
  resumeId?: string;
  title?: string | null;
  style?: PaneStyle;
  /** Arguments and environment of its own, given the pane's key before it starts. */
  extra?: (key: string) => PaneExtra | Promise<PaneExtra>;
}

export type OpenResult = { ok: true; pane: Pane; existing: boolean } | { ok: false; error: string };

export interface PaneManagerDeps {
  /** Absolute path of the agent's executable, or an error message for the user. */
  agentPath(agent: AgentId): { ok: true; path: string } | { ok: false; error: string };
  extraArgs(agent: AgentId): string[];
  /** Write a pane's hook files, before its process starts (again). */
  installHooks(agent: AgentId, key: string, cwd: string): Promise<PaneHooks>;
  /** Remove a pane's hook files once no process of the pane is left to read them. */
  removeHooks(key: string): void;
  /** Whether a new pane without a color of its own gets the next free one. */
  autoColor(): boolean;
  columns(): ColumnsSetting;
  hasTranscript(sessionId: string): Promise<boolean>;
  /** How long a working pane may stay silent before it counts as stalled; 0 turns it off. */
  stallMs(): number;
  /** Whether the pane is a lead inside wait_for_workers: busy even when its turn ended, and its silence is no stall. */
  waitingOnWorkers(key: string): boolean;
  /** Where a new pane runs: a VS Code terminal, or Paneherd's own terminal (when one is given). */
  surfaceKind?(): 'native' | 'paneherd';
  /** What the header of a pane in Paneherd's own terminal shows. */
  header?(p: Pane): SurfaceHeader;
  /** Paneherd's own terminal could not start a pane; it opened in a VS Code terminal instead. */
  surfaceFailed?(err: unknown): void;
}

// Set in the environment of a Claude Code session (or its children). If VS Code
// itself was started from one, the grid's sessions must not inherit them, or they
// would behave as nested sessions. IDE-integration variables are left alone.
const PARENT_SESSION_VARS = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
];

const SUBMIT_DELAY_MS = 150;
const STALL_CHECK_MS = 30_000;
/** After a lead's wait ends, how long its agent has to get going again before its held ending applies. */
const RESUME_GRACE_MS = 15_000;
const PROCESS_ID_WAIT_MS = 500;
const ADOPT_PID_WAIT_MS = 10_000;

/** Whether a process with this id exists; a process we may not signal still exists. */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
// Claude fires SessionStart while it is still starting up, and an Enter typed
// before its prompt is up does not submit (seen with Claude Code 2.1.296; the
// text stays in the prompt). No hook says when the prompt is up, and its first
// status line draw is too early as well. So typing waits a little after
// SessionStart (after launch when hooks cannot report), and when no
// UserPromptSubmit follows, presses Enter again; Enter on an empty prompt does
// nothing.
const PROMPT_SETTLE_MS = 2_000;
const UNTRACKED_SETTLE_MS = 10_000;
const PROMPT_WAIT_MAX_MS = 120_000;
const PROMPT_POLL_MS = 250;
const RESUBMIT_AFTER_MS = 2_500;
const RESUBMIT_TRIES = 4;
/** How long Arrange waits for a shown terminal to become the active editor. */
const ACTIVATE_WAIT_MS = 2_000;
/** After Esc, before typing /clear: Claude takes a moment to end the turn. */
const INTERRUPT_SETTLE_MS = 1_000;
/** How long /clear may take to start a new session. */
const CLEAR_WAIT_MS = 20_000;

/** The VS Code terminal under a native surface; Paneherd's own surfaces have none. */
function terminalOf(s: PaneSurface): vscode.Terminal {
  if (s instanceof NativeSurface) return s.terminal;
  throw new Error('this pane does not run in a VS Code terminal');
}

function baseName(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
}

function terminalName(cwd: string, title: string | null | undefined): string {
  const project = baseName(cwd);
  if (!title) return project;
  const short = title.length > 32 ? `${title.slice(0, 31)}…` : title;
  return `${short} · ${project}`;
}

/** The first line of a pane's first prompt: its tab's title, and its sidebar title when the agent has no session summary. */
function promptTitle(prompt: string): string {
  const line = prompt.split(/\r\n|[\r\n]/).find((l) => l.trim())?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

export class PaneManager implements vscode.Disposable {
  readonly #deps: PaneManagerDeps;
  /** Insertion order is grid order. */
  readonly #panes = new Map<string, Pane>();
  #arranging = false;
  readonly #native: NativeSurfaceHost;
  /** Paneherd's own terminal, when the extension gives one. */
  readonly #web: SurfaceHost | null;
  readonly #hosts: SurfaceHost[];
  /** What each surface's header shows now, so an unchanged one is not sent again. */
  readonly #headers = new WeakMap<PaneSurface, string>();
  readonly #bySurface = new Map<PaneSurface, Pane>();
  /** The name Paneherd last gave each tab; a tab the user renamed in VS Code keeps their name. */
  readonly #tabNames = new Map<PaneSurface, string>();
  readonly #disposables: vscode.Disposable[] = [];
  /** Broadcasts waiting for a pane's prompt. */
  readonly #timers = new Set<NodeJS.Timeout>();
  /** The event that ended a waiting lead's turn, applied once the wait is over (waitEnded). */
  readonly #held = new Map<string, HookEvent>();
  /** Start fresh waits for the pane's next SessionStart. */
  readonly #sessionStarted = new Map<string, (started: boolean) => void>();
  readonly #onDidChange = new vscode.EventEmitter<void>();
  readonly #onAttention = new vscode.EventEmitter<Pane>();
  readonly #onNeedsYou = new vscode.EventEmitter<{ pane: Pane; looking: boolean }>();
  readonly #onAlarm = new vscode.EventEmitter<Pane>();
  readonly #onDidClose = new vscode.EventEmitter<string>();
  readonly #onDidLook = new vscode.EventEmitter<Pane>();
  /** Fires on any pane or status change. */
  readonly onDidChange = this.#onDidChange.event;
  /** Fires when a pane starts needing the user while they are not looking at it. */
  readonly onAttention = this.#onAttention.event;
  /**
   * Fires whenever a pane starts needing the user, also while they look at it.
   * Looking at a pane is not being at the computer, which the phone cares about.
   */
  readonly onNeedsYou = this.#onNeedsYou.event;
  /** Fires when a pane raises a new loop, failure or stall alarm. */
  readonly onAlarm = this.#onAlarm.event;
  /** Fires with the key of a pane whose terminal closed. */
  readonly onDidClose = this.#onDidClose.event;
  /** Fires when the user looks at a pane: its editor became active in a focused window. */
  readonly onDidLook = this.#onDidLook.event;

  constructor(deps: PaneManagerDeps, web: SurfaceHost | null = null) {
    this.#deps = deps;
    const native = new NativeSurfaceHost();
    this.#native = native;
    this.#web = web;
    this.#hosts = web ? [native, web] : [native];
    const stallTimer = setInterval(() => {
      void this.reconcile();
      this.#checkStalls();
    }, STALL_CHECK_MS);
    this.#disposables.push(
      this.#onDidChange,
      this.#onAttention,
      this.#onNeedsYou,
      this.#onAlarm,
      this.#onDidClose,
      this.#onDidLook,
      { dispose: () => clearInterval(stallTimer) },
      native,
      ...this.#hosts.flatMap((h) => [
        h.onDidClose((s) => this.#onSurfaceClosed(s)),
        h.onDidActivate((s) => {
          this.#acknowledgeSurface(s);
          const p = this.#bySurface.get(s);
          if (p) this.#syncTabName(p);
        }),
      ]),
      vscode.window.onDidChangeWindowState((st) => {
        const s = this.#activeSurface();
        if (st.focused && s) this.#acknowledgeSurface(s);
      }),
      this.#onDidChange.event(() => this.repaint()),
    );
  }

  /** Whether the pane runs in a VS Code terminal or in Paneherd's own. */
  surfaceKindOf(p: Pane): 'native' | 'paneherd' {
    return p.surface instanceof NativeSurface ? 'native' : 'paneherd';
  }

  /** The surface taking the keyboard: a pane in Paneherd's own terminal when one is the active editor, else the active VS Code terminal. */
  #activeSurface(): PaneSurface | undefined {
    return this.#web?.active() ?? this.#native.active();
  }

  /** Bring every pane's header up to date (names and titles can change outside the pane, with the session list). */
  repaint(): void {
    const header = this.#deps.header;
    if (!header) return;
    for (const p of this.#panes.values()) {
      if (p.surface instanceof NativeSurface) continue;
      const h = header(p);
      const json = JSON.stringify(h);
      if (this.#headers.get(p.surface) === json) continue;
      this.#headers.set(p.surface, json);
      p.surface.setHeader(h);
    }
  }

  // The hook files stay: on a window reload or an extension update the panes'
  // processes keep running and keep reading them, and the next activation picks
  // the panes up again (adopt) or removes what nobody picked up.
  dispose(): void {
    for (const d of this.#disposables) d.dispose();
    for (const t of this.#timers) clearTimeout(t);
  }

  get panes(): readonly Pane[] {
    return [...this.#panes.values()];
  }

  get(key: string): Pane | undefined {
    return this.#panes.get(key);
  }

  /** Panes whose process is still running. */
  get liveCount(): number {
    let n = 0;
    for (const p of this.#panes.values()) if (p.status.state !== 'exited') n++;
    return n;
  }

  /** The session a pane is on now: /clear moves it to a new id. */
  currentSessionId(p: Pane): string {
    return p.status.sessionId ?? p.launchSessionId;
  }

  findBySession(sessionId: string): Pane | undefined {
    return this.panes.find((p) => this.currentSessionId(p) === sessionId || p.launchSessionId === sessionId);
  }

  /**
   * The session to reopen this pane with later, or null when there is none yet.
   * Claude Code's transcript is checked when it is reopened; any other agent
   * keeps a session once it took a prompt, under the id its hooks reported.
   */
  resumableId(p: Pane): string | null {
    if (AGENTS[p.agent].full) return this.currentSessionId(p);
    // A quiet agent that picks its own id (Cursor) never reports a prompt either, so its hooks
    // having told Paneherd a session id at all is the only signal there is. Gemini is quiet in a
    // different way: Paneherd picks its id up front (idAtStart), so a session id alone says
    // nothing about whether it was ever used; --resume on an unused one fails (see agents.ts).
    const def = AGENTS[p.agent];
    const known = p.resumed || p.prompts > 0 || (!def.idAtStart && !def.reportsStatus);
    return p.status.sessionId !== null && known ? p.status.sessionId : null;
  }

  async #launch(
    key: string,
    req: { agent: AgentId; cwd: string; sessionId: string | null; resume: boolean; title: string | null; style: PaneStyle; extra: PaneExtra | null },
    viewColumn: number,
  ): Promise<{ surface: PaneSurface; tracked: boolean }> {
    const exe = this.#deps.agentPath(req.agent);
    if (!exe.ok) throw new Error(exe.error);
    const hooks = await this.#deps.installHooks(req.agent, key, req.cwd);
    const env: Record<string, string | null> = { ...hooks.env, ...req.extra?.env, PANEHERD_PANE: key };
    for (const name of PARENT_SESSION_VARS) env[name] = null;
    const extraArgs = [...this.#deps.extraArgs(req.agent), ...(req.extra?.args ?? [])];
    const args = AGENTS[req.agent].args({ sessionId: req.sessionId, resume: req.resume, hookArgs: hooks.args, extraArgs });
    const cmd = launchCommand(exe.path, args, process.platform, process.env);
    const opts = {
      name: terminalName(req.cwd, req.style.name ?? req.title),
      shellPath: cmd.shellPath,
      shellArgs: cmd.shellArgs,
      cwd: req.cwd,
      env,
      color: req.style.color ? paneColor(req.style.color).theme : undefined,
      icon: req.style.icon ?? AGENTS[req.agent].icon,
      viewColumn,
    };
    if (this.#web && this.#deps.surfaceKind?.() === 'paneherd') {
      try {
        return { surface: this.#web.create(opts), tracked: hooks.tracked };
      } catch (err) {
        this.#deps.surfaceFailed?.(err);
      }
    }
    return { surface: this.#native.create(opts), tracked: hooks.tracked };
  }

  /** Remember the surface's process id once it is known. */
  #notePid(p: Pane): void {
    const s = p.surface;
    void s.processId.then((pid) => {
      if (pid === undefined || p.surface !== s || p.pid === pid) return;
      p.pid = pid;
      this.#onDidChange.fire();
    });
  }

  async open(req: OpenRequest): Promise<OpenResult> {
    if (req.resumeId) {
      const existing = this.findBySession(req.resumeId);
      if (existing && existing.status.state !== 'exited') {
        this.focus(existing.key);
        return { ok: true, pane: existing, existing: true };
      }
    }
    const key = randomUUID();
    const agent = req.agent ?? 'claude';
    // An agent that picks its own id for a new session gets none; its hooks report the one it picked.
    const known = Boolean(req.resumeId) || AGENTS[agent].idAtStart;
    const sessionId = req.resumeId ?? randomUUID();
    const position = this.#panes.size + 1;
    const style = this.#withAutoColor(req.style ?? NO_STYLE);
    try {
      await this.#applyLayout(position);
      const extra = req.extra ? await req.extra(key) : null;
      const launch = { agent, cwd: req.cwd, sessionId: known ? sessionId : null, resume: Boolean(req.resumeId), title: req.title ?? null, style, extra };
      const { surface, tracked } = await this.#launch(key, launch, position);
      const pane: Pane = {
        key,
        agent,
        launchSessionId: sessionId,
        resumed: Boolean(req.resumeId),
        cwd: req.cwd,
        title: req.title ?? null,
        style,
        launchedStyle: style,
        surface,
        get terminal() {
          return terminalOf(this.surface);
        },
        status: initialStatus(Date.now(), known ? sessionId : null),
        activity: initialActivity(Date.now()),
        away: null,
        tracked,
        launchedAt: Date.now(),
        sessionStartedAt: null,
        prompts: 0,
        firstPrompt: null,
        pid: null,
        extra,
      };
      this.#panes.set(key, pane);
      this.#bySurface.set(surface, pane);
      this.#tabNames.set(surface, surface.name);
      this.#notePid(pane);
      surface.show();
      this.#onDidChange.fire();
      return { ok: true, pane, existing: false };
    } catch (err) {
      this.#deps.removeHooks(key);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Start the pane's conversation again in a fresh process, in the same place. */
  async restart(key: string): Promise<OpenResult> {
    const p = this.#panes.get(key);
    if (!p) return { ok: false, error: 'pane not found' };
    const def = AGENTS[p.agent];
    // A Claude session closed before its first prompt has no transcript to resume, and is started
    // again under the same id. Another agent's session is resumed once it took a prompt; without
    // one, a new session starts, under a new id where Paneherd picks it (the old one may exist).
    const resume = def.full ? await this.#deps.hasTranscript(this.currentSessionId(p)) : this.resumableId(p) !== null;
    const sessionId = resume || def.full ? this.currentSessionId(p) : randomUUID();
    const known = resume || def.idAtStart;
    const position = this.panes.indexOf(p) + 1;
    const old = p.surface;
    this.#bySurface.delete(old);
    try {
      const { surface, tracked } = await this.#launch(key, { agent: p.agent, cwd: p.cwd, sessionId: known ? sessionId : null, resume, title: p.title, style: p.style, extra: p.extra }, position);
      p.surface = surface;
      p.launchedStyle = p.style;
      p.launchSessionId = sessionId;
      p.resumed = resume;
      p.status = initialStatus(Date.now(), known ? sessionId : null);
      p.tracked = tracked;
      p.activity = initialActivity(Date.now());
      p.launchedAt = Date.now();
      p.sessionStartedAt = null;
      p.pid = null;
      this.#bySurface.set(surface, p);
      this.#tabNames.set(surface, surface.name);
      this.#notePid(p);
      old.dispose();
      surface.show();
      this.#onDidChange.fire();
      return { ok: true, pane: p, existing: false };
    } catch (err) {
      this.#bySurface.set(old, p);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** What the next activation needs to pick the live panes up again. */
  records(): PaneRecord[] {
    return this.panes
      .filter((p) => p.status.state !== 'exited')
      .map((p) => ({
        key: p.key,
        agent: p.agent,
        launchSessionId: p.launchSessionId,
        resumed: p.resumed,
        cwd: p.cwd,
        title: p.title,
        style: p.style,
        launchedStyle: p.launchedStyle,
        status: p.status,
        tracked: p.tracked,
        launchedAt: p.launchedAt,
        sessionStartedAt: p.sessionStartedAt,
        prompts: p.prompts,
        pid: p.pid,
        extra: p.extra,
      }));
  }

  /**
   * Pick up the panes an earlier run of the extension left running (see
   * paneRecord.ts). A terminal VS Code reconnects after a window reload may show
   * up a little after activation, so the records stay claimable for `waitMs`.
   * `tracked`: the hook server is back at the address the processes post to.
   * Resolves with the records no terminal claimed.
   */
  adopt(records: readonly PaneRecord[], tracked: boolean, waitMs: number): Promise<PaneRecord[]> {
    let pending = [...records];
    if (!pending.length) return Promise.resolve([]);
    let over = false;
    const look = async (surfaces: readonly PaneSurface[]) => {
      const seen = await Promise.all(
        surfaces
          .filter((t) => !this.#bySurface.has(t) && !t.exited)
          .map((t) => ({ t, paneKey: t.paneKey }))
          // A terminal started for a pane this run knows nothing of is not one of these.
          .filter((s) => !s.paneKey || records.some((r) => r.key === s.paneKey))
          // Without its process id a terminal VS Code started again would pass for the pane: wait for it.
          .map(async (s) => ({ ...s, pid: (await this.#pidOf(s.t, ADOPT_PID_WAIT_MS)) ?? null })),
      );
      // Records reported unclaimed are gone for good: their hook files are being removed.
      if (over) return;
      const found: { t: PaneSurface; r: PaneRecord }[] = [];
      for (const s of seen) {
        if (this.#bySurface.has(s.t) || (s.paneKey && this.#panes.has(s.paneKey))) continue;
        const r = findPaneRecord(pending, s);
        if (r) found.push({ t: s.t, r });
        // Started again by VS Code after the editor quit: hooks and session belong to nobody now.
        else if (isRevivedPane(records, s)) s.t.dispose();
      }
      found.sort((a, b) => records.indexOf(a.r) - records.indexOf(b.r));
      for (const { t, r } of found) {
        if (!pending.includes(r)) continue;
        pending = pending.filter((x) => x !== r);
        this.#claim(r, t, tracked);
      }
      if (found.length) this.#onDidChange.fire();
    };
    return new Promise((resolve) => {
      const opened = this.#hosts.map((h) => h.onDidOpen((t) => void look([t])));
      const done = () => {
        if (over) return;
        over = true;
        for (const o of opened) o.dispose();
        clearTimeout(timer);
        this.#timers.delete(timer);
        resolve(pending);
      };
      // The terminals open now are all looked at before anything counts as unclaimed.
      const first = look(this.#hosts.flatMap((h) => h.all()));
      const timer = setTimeout(() => void first.then(done), waitMs);
      this.#timers.add(timer);
      void first.then(() => {
        if (!pending.length) done();
      });
    });
  }

  #claim(r: PaneRecord, surface: PaneSurface, tracked: boolean): void {
    const now = Date.now();
    const p: Pane = {
      key: r.key,
      agent: r.agent,
      launchSessionId: r.launchSessionId,
      resumed: r.resumed,
      cwd: r.cwd,
      title: r.title,
      style: r.style,
      launchedStyle: r.launchedStyle,
      surface,
      get terminal() {
        return terminalOf(this.surface);
      },
      status: r.status,
      activity: initialActivity(now),
      away: null,
      // Posting to a port the server could not get back, the hooks reach nobody.
      tracked: tracked && r.tracked,
      launchedAt: r.launchedAt,
      sessionStartedAt: r.sessionStartedAt,
      prompts: r.prompts,
      firstPrompt: null,
      pid: r.pid,
      extra: r.extra,
    };
    this.#panes.set(p.key, p);
    this.#bySurface.set(surface, p);
    this.#tabNames.set(surface, surface.name);
    this.#notePid(p);
  }

  #pidOf(t: PaneSurface, waitMs = PROCESS_ID_WAIT_MS): Promise<number | undefined> {
    return Promise.race([t.processId, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), waitMs))]);
  }

  /** A pane that is not yet colored gets the next free color, unless the user turned that off. */
  #withAutoColor(style: PaneStyle): PaneStyle {
    if (style.color || !this.#deps.autoColor()) return style;
    return { ...style, color: nextAutoColor([...this.#panes.values()].map((p) => p.style.color)) };
  }

  /**
   * The sidebar shows the new style at once. The terminal tab takes a new name as soon as it is
   * the active terminal, and a new color or icon only when the pane restarts.
   */
  setStyle(key: string, style: PaneStyle): void {
    const p = this.#panes.get(key);
    if (!p) return;
    p.style = style;
    this.#syncTabName(p);
    this.#onDidChange.fire();
  }

  /**
   * A pane opens before it has a title, so its tab shows only the folder name. VS Code cannot
   * rename a terminal it does not show as active, so the tab is renamed when it is: at once when
   * the user typed the first prompt there, otherwise when they next switch to it.
   */
  #syncTabName(p: Pane): void {
    const t = p.surface;
    const name = terminalName(p.cwd, p.style.name ?? p.title);
    if (t.name === name || t.name !== this.#tabNames.get(t) || !t.canRename()) return;
    this.#tabNames.set(t, name);
    void t.rename(name).then(() => {
      if (p.surface === t && p.style.name) p.launchedStyle = { ...p.launchedStyle, name: p.style.name };
    });
  }

  close(key: string): void {
    this.#panes.get(key)?.surface.dispose(); // removal happens in #onSurfaceClosed
  }

  /**
   * Drop panes whose terminal ended without VS Code saying so (seen with a CLI that exits by
   * itself: the terminal stays listed, with no exit status, long after its process died). Such
   * a pane would count against the limit, could not be focused and would never leave the grid.
   * A process id alone is not proof of life, so a pane is dropped only when its process is gone.
   */
  async reconcile(): Promise<void> {
    await Promise.all(
      this.panes.map(async (p) => {
        const t = p.surface;
        if (t.exited || !t.isOpen()) return this.#onSurfaceClosed(t);
        const pid = await this.#pidOf(t);
        // The pane may have been restarted onto another surface while the id was pending.
        if (pid !== undefined && p.surface === t && !processExists(pid)) this.#onSurfaceClosed(t);
      }),
    );
  }

  focus(key: string): void {
    const p = this.#panes.get(key);
    if (!p) return;
    void this.reconcile();
    p.surface.show();
    this.#setStatus(p, acknowledge(p.status));
  }

  /**
   * Press a key in a pane that shows a question dialog (an MCP server asking for input, an agent
   * needing a choice): Enter takes the option the dialog highlights, Esc cancels. Nothing is
   * typed into a pane that is not asking, so a late tap from the phone cannot land in a prompt.
   */
  answerQuestion(key: string, choice: QuestionChoice): boolean {
    const p = this.#panes.get(key);
    if (!p || p.status.state !== 'question') return false;
    p.surface.sendText(choice === 'accept' ? '\r' : '\x1b');
    this.#setStatus(p, acknowledge(p.status));
    return true;
  }

  /** Next pane that needs the user, starting after the active one. */
  nextWaiting(): Pane | undefined {
    const list = this.panes;
    const start = list.findIndex((p) => p.surface.isActive());
    for (let i = 1; i <= list.length; i++) {
      const p = list[(start + i + list.length) % list.length]!;
      if (p.status.attention) return p;
    }
    return undefined;
  }

  /**
   * Type `text` into each pane and press Enter. Multi-line text is sent as a
   * bracketed paste so its line breaks stay in the prompt; Enter is sent
   * separately so the CLI sees a key press rather than a pasted newline.
   * Typing waits until the pane's prompt can take it (see PROMPT_SETTLE_MS).
   * A slash command is not pressed again: the CLI runs it without reporting a
   * prompt, and an Enter more would pick the first item of a menu it opens
   * (/resume, /model).
   */
  broadcast(keys: readonly string[], text: string): number {
    const normalized = text.replace(/\r\n?/g, '\n');
    const multiline = normalized.includes('\n');
    const payload = multiline ? `\x1b[200~${normalized}\x1b[201~` : normalized;
    const retry = multiline || !normalized.trimStart().startsWith('/');
    let sent = 0;
    for (const key of keys) {
      const p = this.#panes.get(key);
      if (!p || p.status.state === 'exited') continue;
      this.#type(p, payload, retry);
      sent++;
    }
    return sent;
  }

  #promptReady(p: Pane, now: number): boolean {
    if (!p.tracked) return now - p.launchedAt >= UNTRACKED_SETTLE_MS;
    return p.status.state !== 'starting' && p.sessionStartedAt !== null && now - p.sessionStartedAt >= PROMPT_SETTLE_MS;
  }

  /** Type into the pane once its prompt is ready, press Enter, and (with `retry`) press it again while no prompt was submitted. */
  #type(p: Pane, payload: string, retry: boolean): void {
    const surface = p.surface;
    const until = Date.now() + PROMPT_WAIT_MAX_MS;
    const gone = () => p.surface !== surface || !this.#panes.has(p.key) || p.status.state === 'exited';
    const later = (ms: number, fn: () => void) => {
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        fn();
      }, ms);
      this.#timers.add(timer);
    };
    const resubmit = (before: number, left: number) => {
      if (gone() || left === 0 || p.prompts !== before) return;
      surface.sendText('\r');
      later(RESUBMIT_AFTER_MS, () => resubmit(before, left - 1));
    };
    const attempt = () => {
      if (gone() || Date.now() > until) return;
      if (!this.#promptReady(p, Date.now())) return later(PROMPT_POLL_MS, attempt);
      // A busy CLI queues the prompt and reports it only when it gets to it.
      const idle = p.tracked && (p.status.state === 'ready' || p.status.state === 'finished');
      const before = p.prompts;
      surface.sendText(payload);
      later(SUBMIT_DELAY_MS, () => {
        if (gone()) return;
        surface.sendText('\r');
        if (idle && retry) later(RESUBMIT_AFTER_MS, () => resubmit(before, RESUBMIT_TRIES));
      });
    };
    attempt();
  }

  /**
   * Lay the panes out as a grid, one per editor group, in pane order. The panes
   * gather in the first group, the grid is laid out, and then every pane but the
   * first moves to its own group. Taking a pane out of the first group never
   * empties it, so no group closes and the group positions hold while panes move.
   */
  async arrange(): Promise<void> {
    if (this.#arranging) return;
    const list = this.panes;
    if (!list.length) return;
    this.#arranging = true;
    try {
      for (const pane of list) await this.#moveEditor(pane, 1);
      const open = list.filter((pane) => pane.surface.isOpen());
      if (!open.length) return;
      await this.#applyLayout(open.length);
      for (const [index, pane] of open.entries()) await this.#moveEditor(pane, index + 1);
    } catch {
      void vscode.window.showWarningMessage('Paneherd could not finish arranging the grid.');
    } finally {
      this.#arranging = false;
    }
  }

  /** Wait for VS Code to activate the pane and acknowledge its new group. */
  async #moveEditor(pane: Pane, column: number): Promise<void> {
    const surface = pane.surface;
    const inGroup = () => surface.isActiveEditor() && vscode.window.tabGroups.activeTabGroup.viewColumn === column;
    for (let attempt = 0; attempt < 2 && surface.isOpen(); attempt++) {
      surface.show();
      if (!await this.#waitForEditor(surface, () => surface.isActiveEditor())) continue;
      if (inGroup()) return;
      await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'group', value: column });
      if (await this.#waitForEditor(surface, inGroup)) return;
    }
    if (surface.isOpen()) throw new Error('Pane did not reach its editor group');
  }

  async #waitForEditor(surface: PaneSurface, ready: () => boolean): Promise<boolean> {
    const until = Date.now() + ACTIVATE_WAIT_MS;
    while (surface.isOpen() && !ready() && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, PROMPT_POLL_MS));
    }
    return surface.isOpen() && ready();
  }

  async #applyLayout(n: number): Promise<void> {
    await vscode.commands.executeCommand('vscode.setEditorLayout', gridLayout(n, this.#deps.columns()));
  }

  handleHook(key: string, ev: HookEvent): void {
    const p = this.#panes.get(key);
    if (!p) return; // a pane closed in the meantime
    // Codex reports its subagents' starts as well; they are not this pane's session.
    if (ev.subagent && ev.name === 'SessionStart') return;
    const now = Date.now();
    if (!AGENTS[p.agent].reportsStatus) {
      // A quiet agent (Cursor): keep the session id and folder current for resume/reattach, but
      // never show a Working/Ready/Finished its hooks cannot resolve, and stay untracked so typing
      // still falls back to the fixed wait (#promptReady).
      if (ev.sessionId || ev.cwd) this.#setStatus(p, { ...p.status, sessionId: ev.sessionId ?? p.status.sessionId, cwd: ev.cwd ?? p.status.cwd });
      return;
    }
    p.tracked = true;
    if (ev.name === 'UserPromptSubmit' && ev.prompt && !p.title) {
      p.title = promptTitle(ev.prompt);
      this.#syncTabName(p);
    }
    if (ev.name === 'SessionStart' && p.sessionStartedAt === null) p.sessionStartedAt = now;
    // The task queue counts prompts to see that a pane took one; a teammate's prompt is not that.
    if (ev.name === 'UserPromptSubmit' && !ev.subagent) {
      p.prompts++;
      if (p.firstPrompt === null && ev.prompt) p.firstPrompt = ev.prompt;
    }
    const before = p.status;
    let next = reduceAgentStatus(p.agent, before, ev, now);
    // Claude moves a long MCP call to the background and ends its turn, but a lead in
    // wait_for_workers is not done: it carries on by itself when the wait returns.
    if (next.state === 'finished' && before.state !== 'finished' && this.#deps.waitingOnWorkers(key)) {
      this.#held.set(key, ev);
      next = { ...before, sessionId: next.sessionId, cwd: next.cwd };
    } else if (ev.name !== 'Notification' || next.state !== before.state) this.#held.delete(key);
    if (next.attention && !before.attention) {
      const looking = this.isLookingAt(p);
      if (looking) next = acknowledge(next);
      else queueMicrotask(() => this.#onAttention.fire(p));
      queueMicrotask(() => this.#onNeedsYou.fire({ pane: p, looking }));
    }
    this.#setActivity(p, reduceActivity(p.activity, ev, now));
    this.#noteAway(p, ev, now);
    this.#setStatus(p, next);
    if (ev.name === 'SessionStart' && !ev.subagent) this.#sessionStarted.get(key)?.(true);
  }

  /**
   * Start a stuck Claude pane over in place: end its turn with Esc, clear its context with
   * /clear, and type `brief` once the new session has started. The pane keeps its terminal,
   * folder, branch and place in a lead's team. False when no new session started.
   */
  async startFresh(key: string, brief: string): Promise<boolean> {
    const p = this.#panes.get(key);
    if (!p || p.agent !== 'claude' || p.status.state === 'exited') return false;
    // One start-over at a time per pane.
    if (this.#sessionStarted.has(key)) return false;
    const surface = p.surface;
    const started = new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.#timers.delete(timer);
        this.#sessionStarted.delete(key);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), CLEAR_WAIT_MS);
      this.#timers.add(timer);
      this.#sessionStarted.set(key, done);
    });
    // One Esc ends the turn (or declines a prompt). A second on an empty prompt would open Claude's rewind menu.
    if (p.status.state !== 'ready' && p.status.state !== 'finished') {
      surface.sendText('\x1b');
      await new Promise((r) => setTimeout(r, INTERRUPT_SETTLE_MS));
    }
    if (p.surface !== surface || !this.#panes.has(key)) {
      this.#sessionStarted.get(key)?.(false);
      return false;
    }
    this.#type(p, '/clear', false);
    if (!(await started) || p.surface !== surface) return false;
    this.broadcast([key], brief);
    return true;
  }

  #noteAway(p: Pane, ev: HookEvent, now: number): void {
    if (!this.isLookingAt(p)) {
      if (!p.away || p.away.seenAt !== null) p.away = startAway(now);
      p.away = reduceAway(p.away, ev, now);
    } else if (ev.name === 'UserPromptSubmit' && !ev.subagent && p.away) {
      // Prompted from its own terminal: the user is back at work in this pane.
      p.away = null;
      this.#onDidChange.fire();
    }
  }

  /** A lead's wait is over: apply the ending held during it, unless the lead got going again by then. */
  waitEnded(key: string): void {
    const ev = this.#held.get(key);
    if (!ev) return;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#held.get(key) !== ev) return;
      this.#held.delete(key);
      this.handleHook(key, ev);
    }, RESUME_GRACE_MS);
    this.#timers.add(timer);
  }

  /** The user answered a permission prompt from the sidebar; Claude carries on with no hook event until the tool finishes. */
  permissionAnswered(key: string): void {
    const p = this.#panes.get(key);
    if (!p) return;
    const now = Date.now();
    this.#setActivity(p, noteActivity(p.activity, now));
    this.#setStatus(p, permissionAnswered(p.status, now));
  }

  #checkStalls(): void {
    const now = Date.now();
    const stallMs = this.#deps.stallMs();
    for (const p of this.#panes.values()) if (!this.#deps.waitingOnWorkers(p.key)) this.#setActivity(p, checkStalled(p.activity, p.status.state, now, stallMs));
  }

  /** Alarms are kept in the pane; a new one, or a different kind, is announced once. */
  #setActivity(p: Pane, next: Activity): void {
    const before = p.activity.alarm;
    p.activity = next;
    if (next.alarm?.kind === before?.kind) {
      // Counts change as a loop goes on; show them, but announce nothing.
      if (next.alarm && next.alarm.count !== before?.count) this.#onDidChange.fire();
      return;
    }
    if (next.alarm) {
      queueMicrotask(() => this.#onAlarm.fire(p));
    }
    this.#onDidChange.fire();
  }

  /** Whether the user is looking at the pane now: the editor has focus and the pane the keyboard. */
  isLookingAt(p: Pane): boolean {
    return vscode.window.state.focused && p.surface.isActive();
  }

  #acknowledgeSurface(t: PaneSurface): void {
    const p = this.#bySurface.get(t);
    if (!p || !vscode.window.state.focused) return;
    this.#onDidLook.fire(p);
    if (p.away && p.away.seenAt === null) {
      p.away = { ...p.away, seenAt: Date.now() };
      this.#onDidChange.fire();
    }
    this.#setStatus(p, acknowledge(p.status));
  }

  #setStatus(p: Pane, next: PaneStatus): void {
    if (next === p.status) return;
    p.status = next;
    this.#onDidChange.fire();
  }

  #onSurfaceClosed(t: PaneSurface): void {
    this.#tabNames.delete(t);
    const p = this.#bySurface.get(t);
    if (!p) return;
    this.#bySurface.delete(t);
    this.#held.delete(p.key);
    p.status = markExited(p.status, Date.now());
    this.#panes.delete(p.key);
    this.#deps.removeHooks(p.key);
    this.#onDidClose.fire(p.key);
    this.#onDidChange.fire();
  }
}

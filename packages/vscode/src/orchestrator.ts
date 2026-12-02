// Lead sessions and their workers (the pure part is @paneherd/core orchestration.ts).
//
// A lead is a Claude Code pane started with Paneherd's MCP server, its role in
// the system prompt, and plan mode. Its tool calls arrive on the hook server's
// /mcp/<pane> route. spawn_worker opens a pane in a new git worktree at the
// tier's model and effort, and types the brief in through the task queue.
// Results are the worker's last reply and its diff stat, never its transcript.
// Who leads whom is kept in the workspace, so a window reload keeps it.

import * as vscode from 'vscode';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CAPS,
  DEFAULT_TIERS,
  HOOK_TOKEN_HEADER,
  LEAD_ALLOWED_TOOLS,
  LEAD_SYSTEM_PROMPT,
  LEAD_TOOL_TIMEOUT_MS,
  TIERS,
  WAIT_MAX_S,
  CHECK_ROUNDS,
  spillReason,
  spilledSpec,
  type QuotaView,
  clipResult,
  doneWhenFailedBrief,
  effectiveTier,
  outputTail,
  testsTouched,
  handleMcp,
  leadMcpConfig,
  parseSpawn,
  spawnRefusal,
  tierArgs,
  workerBrief,
  type LeadToolName,
  type McpHeaders,
  type McpReply,
  type OrchestrationCaps,
  type Tier,
  type TierSpec,
  type WorkerAgent,
} from '@paneherd/core';
import type { OpenRequest, Pane, PaneManager } from './paneManager.ts';
import type { TaskQueue } from './taskQueue.ts';
import { git, setBranchCheck, setBranchNote } from './worktreeGit.ts';
import { runCheck } from './checkRun.ts';

export interface OrchestratorDeps {
  panes: PaneManager;
  queue: TaskQueue;
  /** Open a pane as the user would (the pane limit applies); undefined when it did not open, the user told why. */
  openPane(req: OpenRequest): Promise<Pane | undefined>;
  /** A new git worktree for a worker of a lead in `cwd`, or `cwd` itself outside a repository. */
  worktreeFor(cwd: string): Promise<string>;
  /** The pane's last reply, or null when there is none to read. */
  lastReply(paneKey: string): Promise<string | null>;
  endpoint(): { port: number; token: string };
  storageDir: string;
  enabled(): boolean;
  tiers(): Record<Tier, TierSpec>;
  caps(): OrchestrationCaps;
  /** Saved who leads whom, for a reload. */
  save(leads: StoredLead[]): void;
  title(p: Pane): string;
  /** How long a worker's done_when may run, in minutes. */
  checkMinutes(): number;
  /** How much of Claude's and Codex's 5-hour windows is used. */
  quota(): QuotaView;
  /** Claude's used percent from which light and standard workers run on Codex by themselves; 0: only when chosen. */
  spillAt(): number;
}

interface Worker {
  id: string;
  paneKey: string;
  name: string;
  tier: Tier;
  spec: TierSpec;
  /** The commit the lead's folder was on when the worker started: its diff is against this. */
  base: string | null;
  /** The worker's turn already given to the lead (its status `since`), so a wait does not return it twice. */
  reported: number | null;
  /** The lead's done_when, which Paneherd runs in the worker's worktree when its turn ends (missing before 0.17). */
  doneWhen?: string | null;
  /** Failed checks already sent back to the worker to fix. */
  checkRounds?: number;
  /** The last check Paneherd ran, for the turn that ended at `since`. */
  check?: WorkerCheck | null;
}

export interface WorkerCheck {
  since: number;
  passed: boolean;
  code: number | null;
  timedOut: boolean;
  minutes: number;
  tail: string;
}

export interface StoredLead {
  key: string;
  spawned: number;
  workers: Worker[];
  /** The user chose, on the plan card, to run this goal's light and standard workers on Codex. */
  spill?: boolean;
}

/** States in which a worker's turn is over, or it waits for the user, or it is gone. */
const SETTLED = new Set(['finished', 'permission', 'question', 'exited']);
/** Worker endings are told to an idle lead together, a little after the first one. */
const NUDGE_MS = 45_000;

export class Orchestrator implements vscode.Disposable {
  readonly #d: OrchestratorDeps;
  readonly #leads = new Map<string, StoredLead>();
  /** Leads inside a wait_for_workers call: they hear about endings from it. */
  readonly #waiting = new Set<string>();
  readonly #nudges = new Map<string, NodeJS.Timeout>();
  /** Worker panes whose done_when is running now, with how to stop it. */
  readonly #checking = new Map<string, AbortController>();
  /** Fires when a check ends: a worker may be news to its lead now. */
  readonly #checked = new vscode.EventEmitter<void>();
  readonly #disposables: vscode.Disposable[];

  constructor(d: OrchestratorDeps, stored: readonly StoredLead[]) {
    this.#d = d;
    for (const l of stored) this.#leads.set(l.key, l);
    this.#disposables = [d.panes.onDidChange(() => this.#watch()), d.panes.onDidClose((key) => this.#closed(key)), this.#checked.event(() => this.#watch()), this.#checked];
  }

  dispose(): void {
    for (const d of this.#disposables) d.dispose();
    for (const t of this.#nudges.values()) clearTimeout(t);
    for (const c of this.#checking.values()) c.abort();
  }

  /** Whether the user chose to run this lead's light and standard workers on Codex. */
  isSpill(paneKey: string): boolean {
    return this.#leads.get(paneKey)?.spill === true;
  }

  /** The plan card's choice: run this lead's light and standard workers on Codex (or not). */
  setSpill(paneKey: string, on: boolean): void {
    const lead = this.#leads.get(paneKey);
    if (!lead) return;
    lead.spill = on;
    this.#save();
  }

  /** Whether Paneherd is running the done_when of the worker in this pane. */
  isChecking(paneKey: string): boolean {
    return this.#checking.has(paneKey);
  }

  /** After a reload: forget leads whose pane did not come back. */
  prune(): void {
    for (const key of [...this.#leads.keys()]) if (!this.#d.panes.get(key)) this.#closed(key);
  }

  isLead(paneKey: string): boolean {
    return this.#leads.has(paneKey);
  }

  /** Whether the lead is inside a wait_for_workers call. */
  isWaiting(paneKey: string): boolean {
    return this.#waiting.has(paneKey);
  }

  /** The lead a worker pane works for, and its id there. */
  workerOf(paneKey: string): { lead: string; id: string } | null {
    for (const l of this.#leads.values()) {
      const w = l.workers.find((x) => x.paneKey === paneKey);
      if (w) return { lead: l.key, id: w.id };
    }
    return null;
  }

  /** Open a lead session in `cwd` and give it the goal. */
  async startLead(cwd: string, goal: string): Promise<Pane | undefined> {
    const dir = (key: string) => path.join(this.#d.storageDir, 'leads', key);
    const pane = await this.#d.openPane({
      cwd,
      agent: 'claude',
      title: goal.split('\n', 1)[0]!.slice(0, 60),
      extra: async (key) => {
        const { port, token } = this.#d.endpoint();
        await mkdir(dir(key), { recursive: true });
        const mcp = path.join(dir(key), 'mcp.json');
        const role = path.join(dir(key), 'role.md');
        // The config holds the window's hook token; keep it private to the user.
        await writeFile(mcp, leadMcpConfig(`http://127.0.0.1:${port}/mcp/${encodeURIComponent(key)}`, HOOK_TOKEN_HEADER, token), { mode: 0o600 });
        await writeFile(role, LEAD_SYSTEM_PROMPT);
        return {
          args: ['--mcp-config', mcp, '--append-system-prompt-file', role, '--allowedTools', LEAD_ALLOWED_TOOLS, '--permission-mode', 'plan'],
          env: { MCP_TOOL_TIMEOUT: String(LEAD_TOOL_TIMEOUT_MS) },
        };
      },
    });
    if (!pane) return undefined;
    this.#leads.set(pane.key, { key: pane.key, spawned: 0, workers: [] });
    this.#save();
    this.#d.queue.add(goal, [pane.key]);
    return pane;
  }

  /** A request on the lead's MCP route; null when the pane is no lead (any more). */
  onMcp(paneKey: string, body: string, signal: AbortSignal, headers: McpHeaders): Promise<McpReply> | null {
    const lead = this.#leads.get(paneKey);
    if (!lead) return null;
    return handleMcp(body, { call: (name, args, s) => this.#call(lead, name, args, s) }, signal, headers);
  }

  async #call(lead: StoredLead, name: LeadToolName, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError?: boolean }> {
    if (!this.#d.enabled()) return { text: 'Lead sessions need Paneherd Pro. Tell the user, and do the work in this session.', isError: true };
    switch (name) {
      case 'spawn_worker':
        return this.#spawn(lead, args);
      case 'list_workers':
        return { text: (await Promise.all(lead.workers.map((w) => this.#line(w)))).join('\n') || 'No workers yet.' };
      case 'worker_result':
        return this.#result(lead, String(args.id ?? ''));
      case 'send_to_worker': {
        const w = this.#worker(lead, String(args.id ?? ''));
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!w) return { text: `No worker ${String(args.id)}.`, isError: true };
        if (!text) return { text: 'text is required.', isError: true };
        const p = this.#d.panes.get(w.paneKey);
        if (!p || p.status.state === 'exited') return { text: `${w.id} has ended. Start a new worker instead.`, isError: true };
        if (!this.#d.queue.add(text, [w.paneKey])) return { text: `Could not queue the text for ${w.id}.`, isError: true };
        return { text: `Queued for ${w.id}: it takes it when its current turn ends.` };
      }
      case 'wait_for_workers':
        return this.#wait(lead, args, signal);
    }
  }

  #worker(lead: StoredLead, id: string): Worker | undefined {
    return lead.workers.find((w) => w.id === id);
  }

  #running(lead: StoredLead): Worker[] {
    return lead.workers.filter((w) => {
      const p = this.#d.panes.get(w.paneKey);
      return p && p.status.state !== 'exited';
    });
  }

  async #spawn(lead: StoredLead, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
    const s = parseSpawn(args);
    if ('error' in s) return { text: s.error, isError: true };
    const refusal = spawnRefusal(this.#running(lead).length, lead.spawned, this.#d.caps());
    if (refusal) return { text: refusal, isError: true };
    const leadPane = this.#d.panes.get(lead.key);
    if (!leadPane) return { text: 'The lead pane is gone.', isError: true };
    const tier = effectiveTier(s);
    const tierSpec = this.#d.tiers()[tier];
    // An agent the lead asked for keeps the tier's effort; its model is the agent's own default.
    const asked: TierSpec = s.agent && s.agent !== tierSpec.agent ? { agent: s.agent, model: s.agent === 'claude' ? DEFAULT_TIERS[tier].model : '', effort: tierSpec.effort } : tierSpec;
    // Claude's window short and Codex with room: a light or standard worker the lead did not tie to an agent runs on Codex.
    const spill = s.agent ? null : spillReason(tier, asked, this.#d.quota(), this.#d.spillAt(), lead.spill === true);
    const spec = spill ? spilledSpec(asked) : asked;
    const base = await git(leadPane.cwd, ['rev-parse', 'HEAD']).catch(() => null);
    const cwd = await this.#d.worktreeFor(leadPane.cwd);
    const id = `w${lead.spawned + 1}`;
    const name = s.name ?? s.task.split('\n', 1)[0]!.slice(0, 40);
    // A Claude worker signs in as its lead does: the lead's profile, when it runs under one.
    const profileDir = spec.agent === 'claude' ? leadPane.extra?.env.CLAUDE_CONFIG_DIR : undefined;
    const env: Record<string, string> = profileDir ? { CLAUDE_CONFIG_DIR: profileDir } : {};
    const pane = await this.#d.openPane({ cwd, agent: spec.agent, title: `${id} · ${name}`, extra: () => ({ args: tierArgs(spec), env }) });
    if (!pane) return { text: 'The worker pane did not open (the user saw why, for example the pane limit of the free plan).', isError: true };
    lead.spawned++;
    // Paneherd runs the check only in a worktree of the worker's own, never in the user's folder.
    const own = cwd !== leadPane.cwd;
    lead.workers.push({ id, paneKey: pane.key, name, tier, spec, base, reported: null, doneWhen: own ? s.doneWhen : null, checkRounds: 0, check: null });
    // Kept with the branch, so the merge queue runs the same check after the lead is gone.
    if (s.doneWhen && own) await setBranchCheck(cwd, s.doneWhen).catch(() => undefined);
    // The task, for a reviewer from another agent to judge the work against.
    if (own) await setBranchNote(cwd, 'paneherdTask', s.task.slice(0, 2000)).catch(() => undefined);
    this.#save();
    this.#d.queue.add(workerBrief(s, this.#d.title(leadPane)), [pane.key]);
    const raised = tier !== s.tier ? ` (raised from ${s.tier}: ${s.doneWhen ? 'the kind or size of the task' : 'a light task needs done_when'})` : '';
    const where = own ? `in its own worktree ${cwd}` : 'in the lead\'s own folder (not a git repository, so no worktree)';
    const check = !s.doneWhen ? ' It has no done_when, so Paneherd cannot check its result.' : own ? '' : ' Its done_when is not run outside a worktree.';
    const moved = spill ? ` It runs on Codex instead of Claude Code: ${spill}.` : '';
    return { text: `Started ${id} at ${tier}${raised}: ${describe(spec)}, ${where}.${moved}${check} Wait for it with wait_for_workers.` };
  }

  async #line(w: Worker): Promise<string> {
    const p = this.#d.panes.get(w.paneKey);
    const state = p ? (this.#checking.has(w.paneKey) ? `checking (${w.doneWhen})` : p.status.state) : 'closed';
    const changed = p ? await this.#changed(p.cwd, w.base) : null;
    const check = w.check ? ` · done_when ${w.check.passed ? 'passed' : 'failed'}` : '';
    return `${w.id} · ${w.name} · ${w.tier} (${describe(w.spec)}) · ${state}${check}${changed ? ` · ${changed}` : ''}`;
  }

  /** The result of the worker's done_when as Paneherd ran it, for worker_result. */
  #checkText(w: Worker): string | null {
    if (!w.doneWhen) return null;
    if (this.#checking.has(w.paneKey)) return `done_when \`${w.doneWhen}\`: Paneherd is running it now.`;
    const c = w.check;
    if (!c) return `done_when \`${w.doneWhen}\`: not run yet (it runs when the worker's turn ends).`;
    const rounds = w.checkRounds ? `, after ${w.checkRounds} failed ${w.checkRounds === 1 ? 'run' : 'runs'} sent back to the worker` : '';
    if (c.passed) return `done_when \`${w.doneWhen}\`: passed when Paneherd ran it${rounds}.`;
    const why = c.timedOut ? `did not finish in ${c.minutes} minutes` : `failed${c.code === null ? '' : ` (exit code ${c.code})`}`;
    return [`done_when \`${w.doneWhen}\`: ${why} when Paneherd ran it${rounds}. The end of its output:`, c.tail || '(no output)'].join('\n');
  }

  /**
   * Whether the worker's check is settled for the turn that just ended: true when it has no
   * check, or it ran for this turn. Otherwise starts it (once) and says false; the lead hears of
   * the worker when it ends. A failure goes back to the worker to fix, up to CHECK_ROUNDS times.
   */
  #checkSettled(w: Worker, p: Pane): boolean {
    if (!w.doneWhen || p.status.state !== 'finished') return true;
    if (w.check?.since === p.status.since) return true;
    // Without Pro nothing runs, and the worker is reported as before.
    if (!this.#d.enabled()) return true;
    if (this.#checking.has(w.paneKey)) return false;
    const since = p.status.since;
    const command = w.doneWhen;
    const minutes = this.#d.checkMinutes();
    const stop = new AbortController();
    this.#checking.set(w.paneKey, stop);
    // The row shows the check running.
    this.#save();
    void runCheck(p.cwd, command, minutes * 60_000, stop.signal)
      .then((r) => {
        const now = this.#d.panes.get(w.paneKey);
        // The worker moved on (a new prompt) or is gone: this turn's check does not count.
        if (r.stopped || !now || now.status.since !== since) return;
        const result: WorkerCheck = { since, passed: r.passed, code: r.code, timedOut: r.timedOut, minutes, tail: outputTail(r.output) };
        if (!r.passed && (w.checkRounds ?? 0) < CHECK_ROUNDS && this.#d.queue.add(doneWhenFailedBrief(command, result), [w.paneKey])) {
          w.checkRounds = (w.checkRounds ?? 0) + 1;
          return;
        }
        w.check = result;
      })
      .catch(() => undefined)
      .finally(() => {
        this.#checking.delete(w.paneKey);
        this.#save();
        this.#checked.fire();
      });
    return false;
  }

  /** Files changed since the worker started, committed or not, as one line. */
  async #changed(cwd: string, base: string | null): Promise<string | null> {
    const committed = base ? await git(cwd, ['diff', '--shortstat', `${base}...HEAD`]).catch(() => '') : '';
    const open = await git(cwd, ['status', '--porcelain']).catch(() => '');
    const pending = open ? open.split('\n').length : 0;
    const parts = [committed.trim(), pending ? `${pending} uncommitted` : ''].filter(Boolean);
    return parts.length ? parts.join(', ') : null;
  }

  async #result(lead: StoredLead, id: string): Promise<{ text: string; isError?: boolean }> {
    const w = this.#worker(lead, id);
    if (!w) return { text: `No worker ${id}. list_workers shows them.`, isError: true };
    const p = this.#d.panes.get(w.paneKey);
    if (!p) return { text: `${id}'s pane was closed.`, isError: true };
    const branch = await git(p.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
    const stat = w.base ? await git(p.cwd, ['diff', '--stat', `${w.base}...HEAD`]).catch(() => '') : '';
    const reply = await this.#d.lastReply(w.paneKey);
    const check = this.#checkText(w);
    // Test files or test settings the worker changed: a pass may then prove less.
    const tests = w.base ? testsTouched((await git(p.cwd, ['diff', '-z', '--name-only', '--no-renames', w.base]).catch(() => '')).split('\0').filter(Boolean)) : [];
    return {
      text: [
        `${id} · ${w.name} · ${p.status.state}${branch ? ` · branch ${branch}` : ''}`,
        '',
        reply ? clipResult(reply) : '(no reply yet)',
        ...(stat ? ['', stat] : []),
        ...(check ? ['', check] : []),
        ...(tests.length ? ['', `Changed test files or test settings: ${tests.slice(0, 10).join(', ')}. Check the worker did not loosen them.`] : []),
        ...((await this.#changed(p.cwd, null)) ? ['', `Uncommitted: ${await this.#changed(p.cwd, null)}`] : []),
      ].join('\n'),
    };
  }

  /** Workers whose turn ended (or who wait for the user) since the lead last heard of it. */
  #news(lead: StoredLead, ids: readonly string[] | null): Worker[] {
    return lead.workers.filter((w) => {
      if (ids && !ids.includes(w.id)) return false;
      const p = this.#d.panes.get(w.paneKey);
      // A worker that has not taken its brief yet is not done: its pane is only ready.
      if (!p) return w.reported !== -1;
      if (!SETTLED.has(p.status.state) || this.#d.queue.countFor(p.key) > 0) return false;
      if (w.reported === p.status.since) return false;
      // A finished worker with a done_when is news once Paneherd has run it for this turn.
      return this.#checkSettled(w, p);
    });
  }

  #report(lead: StoredLead, news: Worker[]): string {
    for (const w of news) w.reported = this.#d.panes.get(w.paneKey)?.status.since ?? -1;
    this.#save();
    return news
      .map((w) => {
        const state = this.#d.panes.get(w.paneKey)?.status.state ?? 'closed';
        const what = state === 'finished' ? 'finished its turn' : state === 'permission' || state === 'question' ? 'waits for the user' : 'ended';
        const check = state === 'finished' && w.check ? (w.check.passed ? ` Its done_when passed.` : ` Its done_when failed${w.checkRounds ? ` after ${w.checkRounds} ${w.checkRounds === 1 ? 'fix' : 'fixes'}` : ''}.`) : '';
        return `${w.id} (${w.name}) ${what}.${check}`;
      })
      .concat('Read results with worker_result.')
      .join('\n');
  }

  #wait(lead: StoredLead, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string }> {
    const ids = Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === 'string') : null;
    const timeout = Math.min(WAIT_MAX_S, Math.max(1, Number(args.timeout_s) || WAIT_MAX_S)) * 1000;
    if (!lead.workers.length) return Promise.resolve({ text: 'No workers to wait for.' });
    const now = this.#news(lead, ids);
    if (now.length) return Promise.resolve({ text: this.#report(lead, now) });
    this.#waiting.add(lead.key);
    return new Promise((resolve) => {
      const done = (text: string) => {
        sub.dispose();
        checked.dispose();
        clearTimeout(timer);
        this.#waiting.delete(lead.key);
        this.#d.panes.waitEnded(lead.key);
        resolve({ text });
      };
      const onChange = () => {
        const news = this.#news(lead, ids);
        if (news.length) done(this.#report(lead, news));
      };
      const sub = this.#d.panes.onDidChange(onChange);
      // A worker's done_when ending makes it news without a change of its pane.
      const checked = this.#checked.event(onChange);
      const timer = setTimeout(() => done('Still running. Wait again, or check one with worker_result.'), timeout);
      signal.addEventListener('abort', () => done('The wait was stopped.'), { once: true });
    });
  }

  /** A worker's turn ended while its lead was not waiting: tell the lead once it is idle. */
  #watch(): void {
    for (const lead of this.#leads.values()) {
      if (this.#waiting.has(lead.key) || this.#nudges.has(lead.key) || !this.#news(lead, null).length) continue;
      const timer = setTimeout(() => {
        this.#nudges.delete(lead.key);
        const p = this.#d.panes.get(lead.key);
        const news = this.#news(lead, null);
        if (!p || p.status.state === 'exited' || this.#waiting.has(lead.key) || !news.length) return;
        this.#d.queue.add(this.#report(lead, news), [lead.key]);
      }, NUDGE_MS);
      this.#nudges.set(lead.key, timer);
    }
  }

  #closed(key: string): void {
    if (!this.#leads.delete(key)) return;
    clearTimeout(this.#nudges.get(key));
    this.#nudges.delete(key);
    this.#save();
    // The MCP config holds the window's token; nothing reads it once the lead is gone.
    rm(path.join(this.#d.storageDir, 'leads', key), { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }

  #save(): void {
    this.#d.save([...this.#leads.values()]);
  }
}

function describe(spec: TierSpec): string {
  const agent: Record<WorkerAgent, string> = { claude: 'Claude Code', codex: 'Codex' };
  return `${agent[spec.agent]}${spec.model ? ` ${spec.model}` : ''}, effort ${spec.effort}`;
}

/** Tiers from the settings, each falling back to the default for what is missing or wrong. */
export function tiersFrom(raw: unknown): Record<Tier, TierSpec> {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return Object.fromEntries(
    TIERS.map((t) => {
      const v = (o[t] && typeof o[t] === 'object' ? o[t] : {}) as Record<string, unknown>;
      const d = DEFAULT_TIERS[t];
      const agent = v.agent === 'claude' || v.agent === 'codex' ? v.agent : d.agent;
      const effort = v.effort === 'low' || v.effort === 'medium' || v.effort === 'high' ? v.effort : d.effort;
      const model = typeof v.model === 'string' ? v.model.trim() : agent === d.agent ? d.model : '';
      return [t, { agent, model, effort }];
    }),
  ) as Record<Tier, TierSpec>;
}

export function capsFrom(concurrent: unknown, total: unknown): OrchestrationCaps {
  const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? Math.min(v, 20) : d);
  return { concurrent: n(concurrent, DEFAULT_CAPS.concurrent), total: n(total, DEFAULT_CAPS.total) };
}

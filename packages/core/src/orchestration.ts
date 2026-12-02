// A lead pane hands parts of a goal to worker panes.
//
// The lead is a Claude Code pane given Paneherd's MCP server (--mcp-config, an
// HTTP server on the hook server's port, with the pane's token) and a short role
// in its system prompt. Its tools open worker panes, each in its own git
// worktree, type the brief into them through the task queue, and read back a
// short result. Workers get no MCP server, so they cannot open workers of their
// own. Everything here is pure; docs/orkestrasyon-plani.md has the design and
// the experiments behind it (Claude Code 2.1.312).

import { modelPrice } from './modelPrices.ts';

/** Claude Code names the tools mcp__<server>__<tool>. */
export const MCP_SERVER_NAME = 'paneherd';

/** How long an MCP tool call may take in a lead pane (MCP_TOOL_TIMEOUT); Claude Code's default is 60 s. */
export const LEAD_TOOL_TIMEOUT_MS = 55 * 60_000;
/** wait_for_workers returns before the tool call would time out. */
export const WAIT_MAX_S = 50 * 60;

export const TIERS = ['light', 'standard', 'heavy'] as const;
export type Tier = (typeof TIERS)[number];

export const TASK_KINDS = ['mechanical', 'docs', 'tests', 'feature', 'bugfix', 'refactor', 'investigate', 'design'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** Agents a worker can run; the lead itself is Claude Code. */
export const WORKER_AGENTS = ['claude', 'codex'] as const;
export type WorkerAgent = (typeof WORKER_AGENTS)[number];

/** What a tier runs: an agent, a model alias it understands, and how hard it thinks. */
export interface TierSpec {
  agent: WorkerAgent;
  /** Claude Code: an alias such as haiku, sonnet, opus; Codex: a model name, or empty for its default. */
  model: string;
  effort: 'low' | 'medium' | 'high';
}

/** Cheap work on the cheapest model; Opus only where it pays (docs/research/2026-10-29-orchestration-cost.md). */
export const DEFAULT_TIERS: Readonly<Record<Tier, TierSpec>> = {
  light: { agent: 'claude', model: 'haiku', effort: 'low' },
  standard: { agent: 'claude', model: 'sonnet', effort: 'medium' },
  heavy: { agent: 'claude', model: 'opus', effort: 'high' },
};

export interface OrchestrationCaps {
  /** Workers running at once for one lead. */
  concurrent: number;
  /** Workers one lead may open in all. */
  total: number;
}

export const DEFAULT_CAPS: OrchestrationCaps = { concurrent: 3, total: 6 };

export interface SpawnRequest {
  task: string;
  brief: string;
  contextFiles: string[];
  files: string[];
  kind: TaskKind | null;
  tier: Tier;
  agent: WorkerAgent | null;
  name: string | null;
  doneWhen: string | null;
}

const TEXT_MAX = 8000;
const NAME_MAX = 40;
const PATHS_MAX = 40;

const str = (v: unknown, max = TEXT_MAX): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const paths = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => (typeof x === 'string' && x.trim() ? [x.trim().slice(0, 500)] : [])).slice(0, PATHS_MAX) : []);
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : null);

/** spawn_worker's arguments, or why they are not usable. */
export function parseSpawn(args: unknown): SpawnRequest | { error: string } {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const task = str(a.task);
  if (!task) return { error: 'task is required: what the worker should get done.' };
  return {
    task,
    brief: str(a.brief) ?? '',
    contextFiles: paths(a.context_files),
    files: paths(a.files),
    kind: oneOf(TASK_KINDS, a.kind),
    tier: oneOf(TIERS, a.tier) ?? 'standard',
    agent: oneOf(WORKER_AGENTS, a.agent),
    name: str(a.name, NAME_MAX),
    doneWhen: str(a.done_when, 500),
  };
}

/** Kinds that are rarely done well on the cheapest model. */
const STANDARD_AT_LEAST: readonly TaskKind[] = ['bugfix', 'investigate', 'design'];
/** A change this wide is not a light one. */
const WIDE_FILES = 8;

/**
 * The tier a worker runs at: the lead's pick, raised where it guessed low. A light
 * task needs a check that says it worked (done_when); without one it runs at standard.
 */
export function effectiveTier(s: SpawnRequest): Tier {
  if (s.tier !== 'light') return s.tier;
  if (!s.doneWhen || (s.kind && STANDARD_AT_LEAST.includes(s.kind)) || s.files.length > WIDE_FILES) return 'standard';
  return 'light';
}

/** Arguments that make a worker's agent run at a tier. */
export function tierArgs(spec: TierSpec): string[] {
  // Unquoted: Codex reads a -c value that is not TOML as a plain string, and a quoted one cannot
  // pass through cmd.exe to the codex.cmd shim npm installs on Windows (the pane would not open).
  if (spec.agent === 'codex') return [...(spec.model ? ['-m', spec.model] : []), '-c', `model_reasoning_effort=${spec.effort}`];
  return [...(spec.model ? ['--model', spec.model] : []), '--effort', spec.effort];
}

/** Tiers whose Claude workers may move to Codex when Claude's window runs short; heavy stays. */
export const SPILL_TIERS: readonly Tier[] = ['light', 'standard'];
/** Codex takes spilled workers only while its own window is below this. */
export const CODEX_ROOM_BELOW = 90;

/** How much of each agent's 5-hour window is used, in percent; null when Paneherd has not seen it. */
export interface QuotaView {
  claude: number | null;
  codex: number | null;
}

/**
 * Why a worker of this tier runs on Codex instead of Claude Code, or null when it stays.
 * It moves when the lead's plan was set to (the user's click on the plan card) or Claude's
 * window is at `spillAt` or more (0: never by itself), and only while Codex has room.
 */
export function spillReason(tier: Tier, spec: TierSpec, q: QuotaView, spillAt: number, chosen: boolean): string | null {
  if (spec.agent !== 'claude' || !SPILL_TIERS.includes(tier)) return null;
  if (q.codex === null || q.codex >= CODEX_ROOM_BELOW) return null;
  if (chosen) return 'the user chose to run light and standard workers on Codex for this goal';
  if (spillAt > 0 && q.claude !== null && q.claude >= spillAt) return `Claude's 5-hour window is ${Math.round(q.claude)}% used`;
  return null;
}

/** A Codex worker in place of a Claude one: the tier's effort, Codex's own default model. */
export function spilledSpec(spec: TierSpec): TierSpec {
  return { agent: 'codex', model: '', effort: spec.effort };
}

/** Workers of a plan that could move to Codex, by the tiers it lists. */
export function spillable(tiers: readonly Tier[], specs: Readonly<Record<Tier, TierSpec>>): number {
  return tiers.filter((t) => SPILL_TIERS.includes(t) && specs[t].agent === 'claude').length;
}

/** Why another worker cannot start now, or null when it can. */
export function spawnRefusal(running: number, spawned: number, caps: OrchestrationCaps): string | null {
  if (spawned >= caps.total) return `This goal has used all ${caps.total} workers it may open. Finish with the ones you have, or ask the user to raise paneherd.orchestration.maxWorkersPerGoal.`;
  if (running >= caps.concurrent) return `${running} workers are running, the most at once (paneherd.orchestration.maxWorkers). Wait for one with wait_for_workers, or give the work to one that finished with send_to_worker.`;
  return null;
}

/** The plan line where the lead lists its workers' tiers, for the cost estimate on the plan card. */
export const PLAN_WORKERS_LABEL = 'Paneherd workers:';

/**
 * What one worker task costs at its tier's default model, and the lead's own turns for a wave,
 * API-equivalent in $ [assumed; docs/research/2026-10-29-orchestration-cost.md 3.6].
 */
export const TIER_COST_PRIOR: Readonly<Record<Tier, readonly [number, number]>> = { light: [0.05, 0.2], standard: [1, 3], heavy: [2, 6] };
export const LEAD_COST_PRIOR: readonly [number, number] = [0.5, 1.5];

/** The tiers the plan's workers line names, in order: empty for "none", null when there is no such line. */
export function planWorkers(plan: string): Tier[] | null {
  const label = PLAN_WORKERS_LABEL.slice(0, -1).toLowerCase();
  let found: Tier[] | null = null;
  for (const raw of plan.split('\n')) {
    // The lead may write it as a list item or in bold.
    const line = raw.replace(/[*_`]/g, '').replace(/^\s*(?:[-+>]\s*)?/, '').toLowerCase();
    if (!line.startsWith(label)) continue;
    found = (line.slice(label.length).match(/\b(?:light|standard|heavy)\b/g) ?? []) as Tier[];
  }
  return found;
}

/** Model aliases as Claude Code takes them, priced as the current models. */
const ALIAS_MODEL: Readonly<Record<string, string>> = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' };

export interface PlanCost {
  /** Percentage points of the 5-hour window, a range. */
  low: number;
  high: number;
  /** Codex workers, which use Codex's limits and are not in the range. */
  codex: number;
}

/**
 * A plan's estimated cost in points of Claude's 5-hour window: the tier priors scaled by the model
 * each tier is set to, plus the lead, converted with the window's `percentPerWeight`.
 */
export function planCost(tiers: readonly Tier[], specs: Readonly<Record<Tier, TierSpec>>, percentPerWeight: number): PlanCost {
  const price = (model: string) => modelPrice(ALIAS_MODEL[model.toLowerCase()] ?? model).input;
  let [low, high] = LEAD_COST_PRIOR;
  let codex = 0;
  for (const t of tiers) {
    const spec = specs[t];
    if (spec.agent === 'codex') {
      codex++;
      continue;
    }
    // An empty model is Claude Code's own default, which Paneherd does not know: priced as the tier's default.
    const scale = spec.model ? price(spec.model) / price(DEFAULT_TIERS[t].model) : 1;
    low += TIER_COST_PRIOR[t][0] * scale;
    high += TIER_COST_PRIOR[t][1] * scale;
  }
  // Weights are $/MTok times tokens, so a dollar is a million of them.
  return { low: low * 1e6 * percentPerWeight, high: high * 1e6 * percentPerWeight, codex };
}

/**
 * Panes in list order, but each lead's workers right after it, in their own order.
 * A worker whose lead is not in the list keeps its place.
 */
export function groupUnderLeads<T extends { key: string; leadOf: string | null }>(panes: readonly T[]): T[] {
  const keys = new Set(panes.map((p) => p.key));
  const under = new Map<string, T[]>();
  for (const p of panes) if (p.leadOf && keys.has(p.leadOf)) under.set(p.leadOf, [...(under.get(p.leadOf) ?? []), p]);
  return panes.flatMap((p) => (p.leadOf && keys.has(p.leadOf) ? [] : [p, ...(under.get(p.key) ?? [])]));
}

/** How many times a worker is told to fix a failing done_when before its lead hears of the failure. */
export const CHECK_ROUNDS = 2;

/** What a worker is told when Paneherd ran its done_when after its turn and the check failed. */
export function doneWhenFailedBrief(command: string, r: { code: number | null; timedOut: boolean; minutes: number; tail: string }): string {
  const what = r.timedOut
    ? `Paneherd ran your check \`${command}\` in this worktree after your turn, and it did not finish in ${r.minutes} minutes.`
    : `Paneherd ran your check \`${command}\` in this worktree after your turn, and it failed${r.code === null ? '' : ` (exit code ${r.code})`}.`;
  return [what, 'The end of its output:', '```', r.tail || '(no output)', '```', 'Fix the cause in the code, not by changing or skipping the tests, commit, and report again.'].join('\n');
}

/** What the worker is told: the task, its limits, where to start reading, and how to report. */
export function workerBrief(s: SpawnRequest, lead: string): string {
  return [
    `You are a worker for the lead session "${lead}". Do this task in this folder (your own git worktree) and nothing else:`,
    '',
    s.task,
    ...(s.brief ? ['', s.brief] : []),
    ...(s.contextFiles.length ? ['', `Read these first: ${s.contextFiles.join(', ')}`] : []),
    ...(s.files.length ? ['', `Expected to change: ${s.files.join(', ')}. Ask before changing much else.`] : []),
    ...(s.doneWhen ? ['', `It is done when this passes: ${s.doneWhen}. Paneherd runs it itself when your turn ends.`] : []),
    '',
    'Commit your work on this branch when it is done. End with a short report, under 200 words: Done, Changed (files), Verified (what you ran), Open questions. If you cannot finish, say BLOCKED and why.',
  ].join('\n');
}

/** The lead's role, added to its system prompt. */
export const LEAD_SYSTEM_PROMPT = [
  'You are a lead session in Paneherd. You can hand parts of the goal to worker sessions with the mcp__paneherd tools; each worker runs in its own git worktree and branch.',
  'Do not split by default. Split only when there are two or more subtasks that touch different files, do not need each other\'s results, and are each more than a small edit. Coupled steps go to the same worker. For a small goal, do it yourself.',
  'For each worker, give a compact brief: the task, its limits, the files to read first (context_files) and the files it should change (files), so it does not explore the codebase again.',
  'Pick a tier per worker: light for mechanical edits, docs and tests with a done_when check; standard for most features and fixes; heavy only for hard design or debugging. Paneherd may raise a tier.',
  'Plan first: present the split as a plan for the user to approve before you start workers. Decide whether to split while planning; once the user approves a plan that uses workers, start those workers with spawn_worker as planned instead of doing their parts yourself.',
  `End the plan with one line that lists the workers' tiers in the order you will start them, such as "${PLAN_WORKERS_LABEL} light, standard, standard", or "${PLAN_WORKERS_LABEL} none" when you do it all yourself. Paneherd shows the user what the plan may cost from it.`,
  'Anything the workers share (a package.json, a config) you set up yourself before spawning them, so they do not conflict.',
  'Give a worker a done_when whenever the folder has tests or a build that can check its part: Paneherd runs it in the worker\'s worktree when the worker\'s turn ends, sends a failure back to the worker to fix (up to twice), and reports the result to you. A worker\'s own claim that tests pass is not a check.',
  'Then wait with wait_for_workers instead of calling list_workers again and again; each call costs a turn. Read results with worker_result, which gives the worker\'s report, its diff stat and the result of its done_when as Paneherd ran it.',
  'When all workers are done, check their branches fit together and tell the user what was done and what is left. Do not merge branches unless the user asks.',
].join('\n');

/** The MCP server's tools, as tools/list gives them. */
export const LEAD_TOOLS = [
  {
    name: 'spawn_worker',
    description:
      'Start a worker session in its own git worktree and branch, and give it a task. Returns the worker id. Workers past the running limit are refused: wait for one first.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'What the worker should get done.' },
        brief: { type: 'string', description: 'Limits, constraints and anything else it needs to know.' },
        context_files: { type: 'array', items: { type: 'string' }, description: 'Files to read first, so it does not explore.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files it is expected to change.' },
        kind: { type: 'string', enum: [...TASK_KINDS] },
        tier: { type: 'string', enum: [...TIERS], description: 'light, standard (default) or heavy.' },
        done_when: { type: 'string', description: 'A command that passes when the task is done, such as a test run. Paneherd runs it when the worker\'s turn ends. Needed for light.' },
        agent: { type: 'string', enum: [...WORKER_AGENTS], description: 'Leave out to use the tier\'s agent.' },
        name: { type: 'string', description: 'A short name for the worker\'s pane.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'list_workers',
    description: 'Each worker\'s state (working, needs permission, finished, ended), tier and branch. Do not poll it: use wait_for_workers.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'worker_result',
    description: 'A worker\'s last report (cut to about 1,500 tokens), its branch, its diff stat, the result of its done_when as Paneherd ran it, and the test files it changed.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'send_to_worker',
    description: 'Give a worker a follow-up instruction; it takes it when its current turn ends.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] },
  },
  {
    name: 'wait_for_workers',
    description: 'Wait until one of the workers (all running ones when ids is left out) finishes its turn, needs the user, or ends. Costs nothing while it waits.',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } }, timeout_s: { type: 'number', description: `At most ${WAIT_MAX_S}.` } },
    },
  },
] as const;

export type LeadToolName = (typeof LEAD_TOOLS)[number]['name'];

/** The tools the lead's pane may call without asking: all of Paneherd's. */
export const LEAD_ALLOWED_TOOLS = `mcp__${MCP_SERVER_NAME}`;

/** The --mcp-config JSON for a lead pane. */
export function leadMcpConfig(url: string, tokenHeader: string, token: string): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { type: 'http', url, headers: { [tokenHeader]: token } } } }, null, 2);
}

/** A worker's report as worker_result gives it: about 1,500 tokens at most. */
export const RESULT_TEXT_MAX = 6000;

export function clipResult(text: string): string {
  return text.length > RESULT_TEXT_MAX ? `${text.slice(0, RESULT_TEXT_MAX - 1)}…` : text;
}

// ------------------------------------------------------------------ MCP over HTTP

/** What the tools do; the editor implements it. A tool's text, or an error the model reads. */
export interface LeadTools {
  call(name: LeadToolName, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError?: boolean }>;
}

export interface McpReply {
  status: number;
  body: string | null;
}

/** HTTP request headers, names in lower case (as node gives them). */
export type McpHeaders = Readonly<Record<string, string | string[] | undefined>>;

/**
 * Two eras of MCP on one endpoint. Legacy clients (2025-11-25 and before) open with an
 * initialize handshake; modern ones (2026-07-28 on) send their version in each request's
 * _meta and may probe with server/discover first. Claude Code 2.1.325 is dual-era: it
 * probes, and falls back to initialize on an error that is not a modern one.
 */
const MODERN_VERSIONS: readonly string[] = ['2026-07-28'];
const LEGACY_VERSION = '2025-11-25';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO = { name: MCP_SERVER_NAME, version: '1' };
const INSTRUCTIONS = 'Paneherd: start and follow worker sessions for parts of a goal.';
/** The tool list never changes for a lead; it is this pane's own, not for shared caches. */
const LIST_TTL_MS = 60 * 60_000;

function header(h: McpHeaders, name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}

/** Mcp-Name may carry its value as =?base64?…?=. */
function headerValue(v: string): string {
  const m = /^=\?base64\?(.*)\?=$/.exec(v);
  return m ? Buffer.from(m[1]!, 'base64').toString('utf8') : v;
}

/**
 * One JSON-RPC message from the lead's MCP client, answered as plain JSON (no SSE).
 * A notification gets 202; the GET stream of legacy clients a 405 (the hook server).
 */
export async function handleMcp(body: string, tools: LeadTools, signal: AbortSignal, headers: McpHeaders = {}): Promise<McpReply> {
  let m: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  try {
    m = JSON.parse(body);
  } catch {
    return { status: 400, body: null };
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { status: 400, body: null };
  // A notification (no id) wants no answer.
  if (m.id === undefined || m.id === null) return { status: 202, body: null };
  const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Record<string, unknown>;
  const meta = (params._meta && typeof params._meta === 'object' ? params._meta : {}) as Record<string, unknown>;
  const version = typeof meta[META_VERSION] === 'string' ? (meta[META_VERSION] as string) : null;
  // Modern results say they are complete and who answered; legacy ones stay as they were.
  const reply = (result: Record<string, unknown>) => ({
    status: 200,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: m.id,
      result: version !== null ? { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } } : result,
    }),
  });
  const error = (code: number, message: string, status = 200, data?: unknown) => ({
    status,
    body: JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code, message, ...(data === undefined ? {} : { data }) } }),
  });

  if (version !== null) {
    // Headers that disagree with the body are refused. Missing ones are let through: a
    // client half-way to the new revision should still reach its workers.
    const mismatch = (name: string, expected: unknown) => {
      const got = header(headers, name);
      return got !== undefined && headerValue(got) !== expected;
    };
    if (mismatch('mcp-protocol-version', version) || mismatch('mcp-method', m.method) || (m.method === 'tools/call' && mismatch('mcp-name', params.name))) {
      return error(-32020, 'Header mismatch: the MCP headers do not match the request body', 400);
    }
    if (!MODERN_VERSIONS.includes(version)) {
      return error(-32022, 'Unsupported protocol version', 400, { supported: [...MODERN_VERSIONS, LEGACY_VERSION], requested: version });
    }
  }

  switch (m.method) {
    case 'server/discover':
      return reply({
        supportedVersions: [...MODERN_VERSIONS, LEGACY_VERSION],
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ttlMs: LIST_TTL_MS,
        cacheScope: 'private',
      });
    case 'initialize':
      if (version !== null) break;
      return reply({
        // Echo what the client asked for, unless it asked for a modern version through the old handshake.
        protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion < MODERN_VERSIONS[0]! ? params.protocolVersion : LEGACY_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      if (version !== null) break;
      return reply({});
    case 'tools/list':
      return reply(version !== null ? { tools: LEAD_TOOLS, ttlMs: LIST_TTL_MS, cacheScope: 'private' } : { tools: LEAD_TOOLS });
    case 'tools/call': {
      const name = params.name;
      if (!LEAD_TOOLS.some((t) => t.name === name)) return error(-32602, `Unknown tool: ${String(name)}`);
      const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
      try {
        const r = await tools.call(name as LeadToolName, args, signal);
        return reply({ content: [{ type: 'text', text: r.text }], ...(r.isError ? { isError: true } : {}) });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
  }
  // A modern server answers an unknown method with 404, so the client does not take it for a legacy one.
  return error(-32601, `Method not found: ${String(m.method)}`, version !== null ? 404 : 200);
}

// The Chrome companion's protocol. Each VS Code window that has been paired runs
// a WebSocket server on 127.0.0.1, on the first free port of COMPANION_PORTS; the
// browser extension connects to every one it finds.
//
//   browser -> window   { t: 'pair', v, code, name }   a code shown in VS Code, once
//                       { t: 'hello', v, token }        the token pairing returned
//                       { t: 'ping' }                   keeps the extension's worker alive
//                       { t: 'decide', id, decision }   answer a permission prompt
//                       { t: 'focus', key }             show a pane
//   window -> browser   { t: 'paired', token }
//                       { t: 'refused', reason }        the window closes the socket after it
//                       { t: 'state', window }          after hello/pair, then on every change
//                       { t: 'pong' }
//
// This module owns the messages and their parsing on both ends, and what the
// browser should notify about. It runs in the browser too: no Node imports.

import { PANE_STATES, type PaneState } from './status.ts';

export const COMPANION_PROTOCOL = 1;

/** Ten windows at once; the browser tries each port. Below the Windows ephemeral range (49152+). */
export const COMPANION_PORTS: readonly number[] = Array.from({ length: 10 }, (_, i) => 47470 + i);

/** Unambiguous letters and digits: no 0/O, 1/I/L. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_TTL_MS = 5 * 60_000;
/** Wrong codes before the code shown in VS Code stops working. */
export const PAIRING_MAX_TRIES = 5;
/** Extension service workers stop after 30 s without events; a message every 20 s keeps them. */
export const COMPANION_PING_MS = 20_000;
/** Longest text the window sends per field; the browser only displays it. */
export const COMPANION_TEXT_MAX = 300;
/** A pane's question is shown whole where it can be: answering it blind from a phone is not safe on a clipped text. */
export const QUESTION_TEXT_MAX = 2000;
/** A plan is shown whole up to this length, like a long reply in a pane's conversation; longer ones end with "…". */
export const PLAN_TEXT_MAX = 32_000;

/** A URI scheme name, and nothing that could make a URL do something else. */
const SCHEME_RE = /^[a-z][a-z0-9+.-]{0,30}$/;
/** An uncompressed P-256 public key in base64url: 65 bytes, the first one 0x04. */
const PUSH_KEY_RE = /^B[A-Za-z0-9_-]{86}$/;

export type CompanionDecision = 'allow' | 'always' | 'deny';
const DECISIONS: readonly CompanionDecision[] = ['allow', 'always', 'deny'];

export type RefusedReason = 'code' | 'token' | 'version';
const REFUSED: readonly RefusedReason[] = ['code', 'token', 'version'];

export interface CompanionPane {
  key: string;
  title: string;
  project: string;
  state: PaneState;
  /** Needs the user, and they have not looked at it since. */
  attention: boolean;
  /** Loop or stall alarm, as VS Code words it. */
  alarm: string | null;
  /** What a pane that has a question says it asks (the agent's notification text). */
  question?: string;
  /** What the pane did while nobody looked at it, once a turn ended then (core awayDigest). */
  away?: { line: string; detail: string[] };
}

/** One of the questions an AskUserQuestion call asks. */
export interface AskedQuestion {
  question: string;
  /** A short label for it ("Auth method"). */
  header: string;
  multiSelect: boolean;
  /** Empty for an open question, which takes typed text. */
  options: { label: string; description: string }[];
}

export interface CompanionPermission {
  id: string;
  paneKey: string;
  title: string;
  project: string;
  tool: string;
  detail: string;
  conflict: string | null;
  canAlways: boolean;
  since: number;
  /** The prompt is a question (AskUserQuestion), answered with answers instead of Allow (the phone remote, from 0.14). */
  questions?: AskedQuestion[];
  /**
   * The prompt is a plan (ExitPlanMode), in Markdown. Allow approves it, "always" approves it and
   * auto-accepts edits, deny sends Claude back to planning, with a note if one is given (from 0.15).
   */
  plan?: string;
  /** A lead's plan: its estimated cost (from 0.15). */
  planCost?: PlanEstimate;
}

/** A plan's estimated cost in points of Claude's 5-hour window, and what is left of it now. */
export interface PlanEstimate {
  low: number;
  high: number;
  /** Points left in the window, or null when unknown. */
  left: number | null;
  /** Workers on Codex, whose limits are not in the range. */
  codex: number;
  /**
   * Light and standard workers that could run on Codex instead, offered when the plan may not
   * fit and Codex has room; `chosen` once the user said so. Shown in the editor only.
   */
  spill?: { workers: number; codexUsed: number; chosen: boolean };
}

export interface CompanionWindow {
  /** Random per window and activation. */
  id: string;
  /** Workspace name. */
  name: string;
  /** Editor name, e.g. "Visual Studio Code" or "Cursor". */
  app: string;
  /** The editor's URI scheme ("vscode", "cursor"), to bring it to the front. */
  scheme: string;
  /** The editor window has focus: the user is looking at it. */
  focused: boolean;
  plan: 'free' | 'pro';
  /** Notify about panes that need the user (Pro, and the setting). */
  notifications: boolean;
  /** Permission prompts can be answered from the browser (Pro, and the setting). */
  inbox: boolean;
  panes: CompanionPane[];
  permissions: CompanionPermission[];
  /** The window takes images with a prompt (the phone remote, from 0.10). */
  images?: true;
  /** The window takes Enter or Esc for a pane's question (the phone remote, from 0.10.2). */
  answers?: true;
  /** The phone remote device's VAPID public key: the window can notify that phone (from 0.10). */
  pushKey?: string;
  /** The window starts sessions for the phone remote, with these agents in these folders (from 0.14). */
  launch?: CompanionLaunch;
}

/** What a new session can be started with: the sidebar's agents and folders. */
export interface CompanionLaunch {
  agents: { id: string; label: string }[];
  /** The agent the sidebar starts sessions with. */
  agent: string;
  /** By id, so a phone names only a folder the window offered, never a path. */
  folders: { id: string; name: string; parent: string }[];
  /** Lead sessions can be started too (Pro): an `open` with a goal. */
  lead?: boolean;
}

/** Agents and folders a launch offer carries at most. */
export const LAUNCH_ITEMS_MAX = 30;

export type ClientMessage =
  | { t: 'pair'; v: number; code: string; name: string }
  | { t: 'hello'; v: number; token: string }
  | { t: 'ping' }
  | { t: 'decide'; id: string; decision: CompanionDecision }
  | { t: 'focus'; key: string };

export type ServerMessage = { t: 'paired'; token: string } | { t: 'refused'; reason: RefusedReason } | { t: 'state'; window: CompanionWindow } | { t: 'pong' };

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
}

function json(text: string): Obj | null {
  try {
    return obj(JSON.parse(text));
  } catch {
    return null;
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isId = (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= 200;
const isStrOrNull = (v: unknown): v is string | null => v === null || isStr(v);

/** A message from the browser, or null for anything else. */
export function parseClientMessage(text: string): ClientMessage | null {
  const m = json(text);
  if (!m) return null;
  switch (m.t) {
    case 'pair':
      return typeof m.v === 'number' && isStr(m.code) && isStr(m.name) ? { t: 'pair', v: m.v, code: m.code, name: m.name.slice(0, 100) } : null;
    case 'hello':
      return typeof m.v === 'number' && isId(m.token) ? { t: 'hello', v: m.v, token: m.token } : null;
    case 'ping':
      return { t: 'ping' };
    case 'decide':
      return isId(m.id) && DECISIONS.includes(m.decision as CompanionDecision) ? { t: 'decide', id: m.id, decision: m.decision as CompanionDecision } : null;
    case 'focus':
      return isId(m.key) ? { t: 'focus', key: m.key } : null;
    default:
      return null;
  }
}

function parsePane(v: unknown): CompanionPane | null {
  const p = obj(v);
  if (!p || !isId(p.key) || !isStr(p.title) || !isStr(p.project) || !PANE_STATES.includes(p.state as PaneState) || typeof p.attention !== 'boolean' || !isStrOrNull(p.alarm)) return null;
  return {
    key: p.key,
    title: p.title,
    project: p.project,
    state: p.state as PaneState,
    attention: p.attention,
    alarm: p.alarm,
    ...(isStr(p.question) && p.question ? { question: p.question } : {}),
    ...parseAway(p.away),
  };
}

const AWAY_LINES = 12;

function parseAway(v: unknown): { away?: CompanionPane['away'] } {
  const a = obj(v);
  if (!a || !isStr(a.line) || !a.line || !Array.isArray(a.detail)) return {};
  return { away: { line: a.line, detail: a.detail.filter(isStr).slice(0, AWAY_LINES) } };
}

function parsePermission(v: unknown): CompanionPermission | null {
  const p = obj(v);
  if (
    !p ||
    !isId(p.id) ||
    !isId(p.paneKey) ||
    !isStr(p.title) ||
    !isStr(p.project) ||
    !isStr(p.tool) ||
    !isStr(p.detail) ||
    !isStrOrNull(p.conflict) ||
    typeof p.canAlways !== 'boolean' ||
    typeof p.since !== 'number'
  )
    return null;
  const questions = p.questions === undefined ? null : parseQuestions(p.questions);
  if (questions === undefined) return null;
  if (p.plan !== undefined && (!isStr(p.plan) || !p.plan.trim())) return null;
  // A bad estimate is left out: the plan can still be answered.
  const planCost = p.plan !== undefined && p.planCost !== undefined ? parsePlanEstimate(p.planCost) : null;
  return {
    id: p.id,
    paneKey: p.paneKey,
    title: p.title,
    project: p.project,
    tool: p.tool,
    detail: p.detail,
    conflict: p.conflict,
    canAlways: p.canAlways,
    since: p.since,
    ...(questions ? { questions } : {}),
    ...(isStr(p.plan) ? { plan: clipPlan(p.plan) } : {}),
    ...(planCost ? { planCost } : {}),
  };
}

function parsePlanEstimate(v: unknown): PlanEstimate | null {
  const e = obj(v);
  const points = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1000;
  if (!e || !points(e.low) || !points(e.high) || !(e.left === null || points(e.left)) || !Number.isInteger(e.codex) || (e.codex as number) < 0) return null;
  return { low: e.low as number, high: e.high as number, left: e.left as number | null, codex: e.codex as number };
}

/** A plan as shown: whole, or cut at PLAN_TEXT_MAX with "…". */
export function clipPlan(plan: string): string {
  return plan.length > PLAN_TEXT_MAX ? `${plan.slice(0, PLAN_TEXT_MAX - 1)}…` : plan;
}


/** A question prompt's questions, or undefined when they are malformed. */
function parseQuestions(v: unknown): AskedQuestion[] | undefined {
  if (!Array.isArray(v) || !v.length || v.length > 4) return undefined;
  const out: AskedQuestion[] = [];
  for (const x of v) {
    const q = obj(x);
    if (!q || !isStr(q.question) || !q.question || q.question.length > QUESTION_TEXT_MAX || !isStr(q.header) || typeof q.multiSelect !== 'boolean' || !Array.isArray(q.options) || q.options.length > 10) return undefined;
    const options: AskedQuestion['options'] = [];
    for (const y of q.options) {
      const o = obj(y);
      if (!o || !isStr(o.label) || !o.label || o.label.length > QUESTION_TEXT_MAX || !isStr(o.description)) return undefined;
      options.push({ label: o.label, description: o.description.slice(0, QUESTION_TEXT_MAX) });
    }
    out.push({ question: q.question, header: clipText(q.header), multiSelect: q.multiSelect, options });
  }
  return out;
}

function parseLaunch(v: unknown): CompanionLaunch | null {
  const l = obj(v);
  if (!l || !isId(l.agent) || !Array.isArray(l.agents) || !Array.isArray(l.folders) || l.agents.length > LAUNCH_ITEMS_MAX || l.folders.length > LAUNCH_ITEMS_MAX) return null;
  const agents: CompanionLaunch['agents'] = [];
  for (const a of l.agents) {
    const o = obj(a);
    if (!o || !isId(o.id) || !isStr(o.label)) return null;
    agents.push({ id: o.id, label: clipText(o.label) });
  }
  const folders: CompanionLaunch['folders'] = [];
  for (const f of l.folders) {
    const o = obj(f);
    if (!o || !isId(o.id) || !isStr(o.name) || !isStr(o.parent)) return null;
    folders.push({ id: o.id, name: clipText(o.name), parent: clipText(o.parent) });
  }
  return { agents, agent: l.agent, folders, ...(l.lead === true ? { lead: true } : {}) };
}

/** A window state as sent over any companion channel, or null. */
export function parseWindow(v: unknown): CompanionWindow | null {
  const w = obj(v);
  if (
    !w ||
    !isId(w.id) ||
    !isStr(w.name) ||
    !isStr(w.app) ||
    !isStr(w.scheme) ||
    typeof w.focused !== 'boolean' ||
    (w.plan !== 'free' && w.plan !== 'pro') ||
    typeof w.notifications !== 'boolean' ||
    typeof w.inbox !== 'boolean' ||
    !Array.isArray(w.panes) ||
    !Array.isArray(w.permissions)
  )
    return null;
  const panes = w.panes.map(parsePane);
  const permissions = w.permissions.map(parsePermission);
  if (panes.includes(null) || permissions.includes(null)) return null;
  const launch = w.launch === undefined ? null : parseLaunch(w.launch);
  return {
    id: w.id,
    name: w.name,
    app: w.app,
    // Only a plain scheme name goes into a URL the browser opens.
    scheme: SCHEME_RE.test(w.scheme) ? w.scheme : '',
    focused: w.focused,
    plan: w.plan,
    notifications: w.notifications,
    inbox: w.inbox,
    panes: panes as CompanionPane[],
    permissions: permissions as CompanionPermission[],
    ...(w.images === true ? { images: true as const } : {}),
    ...(w.answers === true ? { answers: true as const } : {}),
    ...(typeof w.pushKey === 'string' && PUSH_KEY_RE.test(w.pushKey) ? { pushKey: w.pushKey } : {}),
    ...(launch ? { launch } : {}),
  };
}

/** A message from a VS Code window, or null for anything else. */
export function parseServerMessage(text: string): ServerMessage | null {
  const m = json(text);
  if (!m) return null;
  switch (m.t) {
    case 'paired':
      return isId(m.token) ? { t: 'paired', token: m.token } : null;
    case 'refused':
      return REFUSED.includes(m.reason as RefusedReason) ? { t: 'refused', reason: m.reason as RefusedReason } : null;
    case 'state': {
      const window = parseWindow(m.window);
      return window ? { t: 'state', window } : null;
    }
    case 'pong':
      return { t: 'pong' };
    default:
      return null;
  }
}

/** Display text cut to COMPANION_TEXT_MAX. */
export function clipText(s: string): string {
  return s.length > COMPANION_TEXT_MAX ? `${s.slice(0, COMPANION_TEXT_MAX - 1)}…` : s;
}

// ---------------------------------------------------------------------------
// Pairing codes
// ---------------------------------------------------------------------------

/** A random code from CODE_ALPHABET, uniform (bytes past the last whole alphabet are drawn again). */
export function newPairingCode(randomBytes: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = '';
  while (code.length < PAIRING_CODE_LENGTH) {
    for (const b of randomBytes(PAIRING_CODE_LENGTH * 2)) {
      if (b < limit && code.length < PAIRING_CODE_LENGTH) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return code;
}

/** The code as typed (any case, spaces or a dash), or null when it cannot be one. */
export function normalizePairingCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]+/g, '');
  if (code.length !== PAIRING_CODE_LENGTH) return null;
  for (const c of code) if (!CODE_ALPHABET.includes(c)) return null;
  return code;
}

/** "ABC-DEF", easier to read and type. */
export function formatPairingCode(code: string): string {
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

// ---------------------------------------------------------------------------
// What the browser shows
// ---------------------------------------------------------------------------

export type Notice =
  | { id: string; kind: 'permission'; windowId: string; permission: CompanionPermission }
  | { id: string; kind: 'pane'; windowId: string; pane: CompanionPane };

export type NoticeRef = { kind: 'permission'; windowId: string; id: string } | { kind: 'pane'; windowId: string; key: string };

// Ids and keys are UUIDs; '|' never occurs in them.
const permissionNoticeId = (windowId: string, id: string) => `permission|${windowId}|${id}`;
const paneNoticeId = (windowId: string, p: CompanionPane) => `pane|${windowId}|${p.key}|${p.state}`;

/** What a notification id refers to. */
export function parseNoticeId(id: string): NoticeRef | null {
  const [kind, windowId, key] = id.split('|');
  if (!windowId || !key) return null;
  if (kind === 'permission') return { kind, windowId, id: key };
  if (kind === 'pane') return { kind, windowId, key };
  return null;
}

/** Everything in a window that waits for the user, by notification id. */
function waiting(w: CompanionWindow): Map<string, Notice> {
  const out = new Map<string, Notice>();
  const permissions = w.inbox ? w.permissions : [];
  for (const permission of permissions) out.set(permissionNoticeId(w.id, permission.id), { id: permissionNoticeId(w.id, permission.id), kind: 'permission', windowId: w.id, permission });
  const prompted = new Set(permissions.map((p) => p.paneKey));
  for (const pane of w.panes) {
    // A prompt that can be answered has its own notice, with the buttons.
    if (!pane.attention || (pane.state === 'permission' && prompted.has(pane.key))) continue;
    out.set(paneNoticeId(w.id, pane), { id: paneNoticeId(w.id, pane), kind: 'pane', windowId: w.id, pane });
  }
  return out;
}

/**
 * Notifications for a window update: show what newly waits for the user (unless
 * the window has focus, or notifications are off), clear what no longer waits.
 * `prev` is null for a window's first state, or after it went away; `next` null
 * when it went away.
 */
export function planNotices(prev: CompanionWindow | null, next: CompanionWindow | null): { show: Notice[]; clear: string[] } {
  const before = prev ? waiting(prev) : new Map<string, Notice>();
  const now = next ? waiting(next) : new Map<string, Notice>();
  const clear = [...before.keys()].filter((id) => !now.has(id));
  const show = next && next.notifications && !next.focused ? [...now.values()].filter((n) => !before.has(n.id)) : [];
  return { show, clear };
}

/** The editor extension's URI handler path that shows a pane. */
export const FOCUS_URI_PATH = '/focus';

/** Opens the editor at a pane: the OS hands it to the editor, which brings a window to the front. */
export function focusUri(scheme: string, paneKey: string): string | null {
  if (!SCHEME_RE.test(scheme)) return null;
  return `${scheme}://paneherd.paneherd${FOCUS_URI_PATH}?pane=${encodeURIComponent(paneKey)}`;
}

/** Panes that need the user, across windows: the toolbar badge. */
export function attentionCount(windows: Iterable<CompanionWindow>): number {
  let n = 0;
  for (const w of windows) for (const p of w.panes) if (p.attention) n++;
  return n;
}

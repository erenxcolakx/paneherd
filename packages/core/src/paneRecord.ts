// What a running pane needs to be picked up again when the extension restarts.
//
// A window reload or an extension update restarts the extension, but VS Code
// keeps the terminals and the CLI processes in them. The extension saves one
// record per live pane in the workspace's state on every change; after the
// restart it finds each record's terminal again and carries on. The hook server
// comes back on the same port with the same token (HookEndpoint), because the
// running processes keep posting their hooks to the address they started with.

import { isAgentId, type AgentId } from './agents.ts';
import { parsePaneStyle, type PaneStyle } from './appearance.ts';
import { PANE_STATES, type PaneState, type PaneStatus } from './status.ts';

export interface PaneRecord {
  key: string;
  agent: AgentId;
  launchSessionId: string;
  resumed: boolean;
  cwd: string;
  title: string | null;
  style: PaneStyle;
  launchedStyle: PaneStyle;
  status: PaneStatus;
  tracked: boolean;
  launchedAt: number;
  sessionStartedAt: number | null;
  prompts: number;
  /** The terminal's process id, once VS Code reported it. */
  pid: number | null;
  /** Arguments and environment of its own (a lead's or a worker's), for a restart. */
  extra: { args: string[]; env: Record<string, string> } | null;
}

export interface HookEndpoint {
  port: number;
  token: string;
}

const optString = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const optNumber = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function parseStatus(raw: unknown): PaneStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!PANE_STATES.includes(o.state as PaneState)) return null;
  const since = optNumber(o.since);
  if (since === null) return null;
  return {
    state: o.state as PaneState,
    attention: o.attention === true,
    sessionId: optString(o.sessionId),
    cwd: optString(o.cwd),
    message: optString(o.message),
    since,
  };
}

function parseRecord(raw: unknown): PaneRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const key = optString(o.key);
  const launchSessionId = optString(o.launchSessionId);
  const cwd = optString(o.cwd);
  const status = parseStatus(o.status);
  const launchedAt = optNumber(o.launchedAt);
  if (!key || !launchSessionId || !cwd || !status || launchedAt === null || !isAgentId(o.agent)) return null;
  const pid = optNumber(o.pid);
  return {
    key,
    agent: o.agent,
    launchSessionId,
    resumed: o.resumed === true,
    cwd,
    title: optString(o.title),
    style: parsePaneStyle(o.style),
    launchedStyle: parsePaneStyle(o.launchedStyle),
    status,
    tracked: o.tracked === true,
    launchedAt,
    sessionStartedAt: optNumber(o.sessionStartedAt),
    prompts: Math.max(0, optNumber(o.prompts) ?? 0),
    pid: pid !== null && Number.isInteger(pid) && pid > 0 ? pid : null,
    extra: parseExtra(o.extra),
  };
}

function parseExtra(v: unknown): PaneRecord['extra'] {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.args) || !o.args.every((a) => typeof a === 'string') || !o.env || typeof o.env !== 'object') return null;
  const env = Object.entries(o.env as Record<string, unknown>);
  if (!env.every(([, x]) => typeof x === 'string')) return null;
  return { args: o.args as string[], env: Object.fromEntries(env) as Record<string, string> };
}

/** Records as saved; anything malformed is dropped, as is a second record with the same key. */
export function parsePaneRecords(raw: unknown): PaneRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: PaneRecord[] = [];
  for (const r of raw) {
    const rec = parseRecord(r);
    if (rec && !out.some((x) => x.key === rec.key)) out.push(rec);
  }
  return out;
}

/** The token is the hook server's own (48 hex characters); the port a real TCP port. */
export function parseHookEndpoint(raw: unknown): HookEndpoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const port = optNumber(o.port);
  if (port === null || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof o.token !== 'string' || !/^[0-9a-f]{48}$/.test(o.token)) return null;
  return { port, token: o.token };
}

/**
 * The record for an open terminal. The pane key the terminal was started with
 * (its PANEHERD_PANE variable) finds it when VS Code still reports that;
 * otherwise the process id does, which VS Code keeps for a terminal whose
 * process survived.
 *
 * A terminal with a pane's key but another process is not that pane: after the
 * editor quits, VS Code can start a saved terminal's command line again (its
 * terminal.integrated.persistentSessionReviveProcess setting), and that new
 * process runs with hooks and a session the extension no longer serves.
 */
export function findPaneRecord(records: readonly PaneRecord[], terminal: { paneKey: string | null; pid: number | null }): PaneRecord | undefined {
  if (terminal.paneKey) {
    const r = records.find((x) => x.key === terminal.paneKey);
    return r && (r.pid === null || terminal.pid === null || r.pid === terminal.pid) ? r : undefined;
  }
  if (terminal.pid === null) return undefined;
  return records.find((r) => r.pid === terminal.pid);
}

/** A terminal started for one of these panes whose process is not the pane's own any more (see findPaneRecord). */
export function isRevivedPane(records: readonly PaneRecord[], terminal: { paneKey: string | null; pid: number | null }): boolean {
  return terminal.paneKey !== null && records.some((r) => r.key === terminal.paneKey) && !findPaneRecord(records, terminal);
}

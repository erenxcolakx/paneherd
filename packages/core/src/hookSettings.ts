// The per-pane settings file passed to `claude --settings <file>`.
//
// Hooks from --settings are added to the user's and project's hooks (they do
// not replace them). Each status event runs curl in exec form (no shell, so
// Git Bash, PowerShell and sh behave the same) to POST the hook's JSON input
// to the grid's local server. The URL names the pane and the event, so routing
// never depends on the body.
//
// Decision events (DECISION_HOOK_EVENTS) print the server's answer, which Claude
// reads as hook output; the others discard it. The optional status line posts
// Claude's status line input, which carries the account's usage limits.
//
// Verified against Claude Code 2.1.296: command hooks from --settings fire,
// while `type: "http"` hooks did not fire for SessionStart.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { DECISION_HOOK_EVENTS, STATUS_HOOK_EVENTS, type StatusHookEvent } from './status.ts';
import { findOnPath } from './claudeBinary.ts';

export const HOOK_TOKEN_HEADER = 'X-Paneherd-Token';

/**
 * How long a PermissionRequest hook waits for a decision from the sidebar.
 * Claude shows its own permission dialog meanwhile, so waiting blocks nothing;
 * when the time is up the hook ends without a decision.
 */
export const PERMISSION_WAIT_S = 60 * 60;

export interface PaneHookTarget {
  curlPath: string;
  platform: NodeJS.Platform;
  port: number;
  token: string;
  paneKey: string;
  /** Also install a status line that reports Claude's status line input (usage limits). */
  statusLine?: boolean;
}

export function hookUrl(t: Pick<PaneHookTarget, 'port' | 'paneKey'>, event: string): string {
  return `http://127.0.0.1:${t.port}/hook/${encodeURIComponent(t.paneKey)}/${encodeURIComponent(event)}`;
}

export function statusLineUrl(t: Pick<PaneHookTarget, 'port' | 'paneKey'>): string {
  return `http://127.0.0.1:${t.port}/statusline/${encodeURIComponent(t.paneKey)}`;
}

/** Characters that mean the same in cmd, PowerShell and POSIX shells, unquoted. */
const SAFE_PATH = /^[A-Za-z0-9_./:+@~-]+$/;

/**
 * A path for a command line that an agent hands to whatever shell it uses, with
 * forward slashes on Windows; null when it would need shell-specific quoting.
 */
export function shellSafePath(p: string, platform: NodeJS.Platform): string | null {
  const s = platform === 'win32' ? p.replace(/\\/g, '/') : p;
  return SAFE_PATH.test(s) ? s : null;
}

/** Windows 10+ ships curl.exe; macOS and Linux have it on PATH or in /usr/bin. */
export function findCurl(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  if (platform === 'win32') {
    const root = Object.entries(env).find(([k]) => k.toUpperCase() === 'SYSTEMROOT')?.[1] || 'C:\\Windows';
    const system = path.win32.join(root, 'System32', 'curl.exe');
    if (existsSync(system)) return system;
    return findOnPath('curl', env, platform);
  }
  return findOnPath('curl', env, platform) ?? (existsSync('/usr/bin/curl') ? '/usr/bin/curl' : null);
}

function curlArgs(t: PaneHookTarget, event: StatusHookEvent): { args: string[]; timeout: number } {
  const decision = DECISION_HOOK_EVENTS.includes(event);
  const maxTime = event === 'PermissionRequest' ? PERMISSION_WAIT_S + 10 : 3;
  return {
    args: [
      '--silent',
      // Decision hooks print the answer for Claude; --fail keeps an error page off
      // stdout. SessionStart and UserPromptSubmit stdout becomes Claude's context:
      // never let a response body (e.g. from whatever owns the port after the
      // editor closed) reach it.
      ...(decision ? ['--fail'] : ['--output', t.platform === 'win32' ? 'NUL' : '/dev/null']),
      '--connect-timeout', '1',
      '--max-time', String(maxTime),
      '--request', 'POST',
      '--header', `${HOOK_TOKEN_HEADER}: ${t.token}`,
      '--header', 'Content-Type: application/json',
      '--data-binary', '@-',
      hookUrl(t, event),
    ],
    // Synchronous on purpose: events reach the server in the order Claude emits
    // them. The server answers at once, except a PermissionRequest, which waits
    // for the sidebar while Claude's own dialog is already up.
    timeout: maxTime + 20,
  };
}

/**
 * Claude runs the status line through a shell (Git Bash, cmd or PowerShell on
 * Windows), so the command must mean the same in each: forward slashes, and only
 * double-quoted arguments. Null when curl's path would need shell-specific quoting.
 */
export function statusLineCommand(t: PaneHookTarget): string | null {
  const exe = t.platform === 'win32' ? t.curlPath.replace(/\\/g, '/') : t.curlPath;
  if (!/^[A-Za-z0-9_./:+-]+$/.test(exe) || !/^[A-Za-z0-9]+$/.test(t.token)) return null;
  return [
    exe,
    '--silent', '--fail',
    '--connect-timeout', '1',
    '--max-time', '2',
    '--request', 'POST',
    '--header', `"${HOOK_TOKEN_HEADER}: ${t.token}"`,
    '--header', '"Content-Type: application/json"',
    '--data-binary', '"@-"',
    statusLineUrl(t),
  ].join(' ');
}

export interface PaneSettings {
  hooks: Record<string, unknown[]>;
  statusLine?: { type: 'command'; command: string };
}

export function paneHookSettings(t: PaneHookTarget): PaneSettings {
  const hooks: Record<string, unknown[]> = {};
  for (const event of STATUS_HOOK_EVENTS) {
    const { args, timeout } = curlArgs(t, event);
    hooks[event] = [{ hooks: [{ type: 'command', command: t.curlPath, args, timeout }] }];
  }
  const command = t.statusLine ? statusLineCommand(t) : null;
  return command ? { hooks, statusLine: { type: 'command', command } } : { hooks };
}

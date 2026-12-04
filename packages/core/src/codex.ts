// Codex hooks, and where the OpenAI editor extension keeps its Codex binary.
//
// Claude Code takes a per-session settings file; Codex has no such flag. Its
// hooks come from `-c` overrides, and Codex runs a hook only once the user has
// trusted it, by a hash of the hook's definition. A definition that changed with
// every pane (port, token, pane key) could never stay trusted, so each hook
// here is the same text for every pane: it runs curl with a small config file,
// and curl reads the per-pane values from PANEHERD_* environment variables that
// the terminal sets. The config file's content is the same for every pane too.

import path from 'node:path';
import { HOOK_TOKEN_HEADER, shellSafePath } from './hookSettings.ts';
import type { StatusHookEvent } from './status.ts';

/** Where the OpenAI editor extension keeps the Codex binary it ships (probed, not assumed to exist). */
export function bundledCodex(extensionPath: string, platform: NodeJS.Platform, arch: string): string[] {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
  const cpu = arch === 'arm64' ? 'aarch64' : 'x86_64';
  return [path.join(extensionPath, 'bin', `${os}-${cpu}`, platform === 'win32' ? 'codex.exe' : 'codex')];
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** The events Paneherd listens to. They are Codex's names for what Claude Code calls the same. */
export const CODEX_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'] as const satisfies readonly StatusHookEvent[];

/** What the pane's terminal puts in the environment for the hooks' curl. */
export const CODEX_HOOK_ENV = { pane: 'PANEHERD_PANE', port: 'PANEHERD_PORT', token: 'PANEHERD_TOKEN' } as const;

// Give the phone a short window to answer, then let Codex show its own terminal prompt.
export const CODEX_PERMISSION_WAIT_S = 90;
const HOOK_TIMEOUT_S = 5;

/** `curl --variable` and `--expand-*` arrived in curl 8.3. */
export function curlExpandsVariables(versionOutput: string): boolean {
  const m = /^curl (\d+)\.(\d+)/.exec(versionOutput.trim());
  if (!m) return false;
  const major = Number(m[1]);
  return major > 8 || (major === 8 && Number(m[2]) >= 3);
}

export function codexHookFileName(event: string): string {
  return `codex-${event}.curlrc`;
}

/**
 * The curl config for one event. It sends the hook's JSON from stdin to the
 * server. Only PermissionRequest prints the decision JSON for Codex.
 */
export function codexCurlConfig(event: string, platform: NodeJS.Platform): string {
  const { pane, port, token } = CODEX_HOOK_ENV;
  const permission = event === 'PermissionRequest';
  return [
    'silent',
    ...(permission ? ['fail'] : [`output = "${platform === 'win32' ? 'NUL' : '/dev/null'}"`]),
    'connect-timeout = 1',
    `max-time = ${permission ? CODEX_PERMISSION_WAIT_S + 5 : 3}`,
    'request = "POST"',
    `variable = %${pane}`,
    `variable = %${port}`,
    `variable = %${token}`,
    `expand-header = "${HOOK_TOKEN_HEADER}: {{${token}}}"`,
    'header = "Content-Type: application/json"',
    'data-binary = "@-"',
    `expand-url = "http://127.0.0.1:{{${port}}}/hook/{{${pane}}}/${event}"`,
    '',
  ].join('\n');
}

/**
 * The `-c` arguments that install the hooks, or null when a path would need
 * shell quoting (the pane then runs without status).
 */
export function codexHookArgs(o: { curlPath: string; configDir: string; platform: NodeJS.Platform }): string[] | null {
  const curl = shellSafePath(o.curlPath, o.platform);
  const dir = shellSafePath(o.configDir, o.platform);
  if (!curl || !dir) return null;
  const args: string[] = [];
  for (const event of CODEX_HOOK_EVENTS) {
    const command = `${curl} -K ${dir}/${codexHookFileName(event)}`;
    const timeout = event === 'PermissionRequest' ? CODEX_PERMISSION_WAIT_S + 10 : HOOK_TIMEOUT_S;
    args.push('-c', `hooks.${event}=[{hooks=[{type='command',command='${command}',timeout=${timeout}}]}]`);
  }
  return args;
}

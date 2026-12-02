// The files that give one pane's agent its hooks, and the arguments and
// environment that point the agent at them. Codex is the exception: it trusts a
// hook by its text, so every Codex pane shares one set of files (codex.ts), and
// OpenCode, whose panes share one config folder with a plugin (opencode.ts).
//
// Claude Code takes the pane's settings file (hookSettings.ts). Copilot and
// Cursor take a plugin folder (--plugin-dir) whose hooks run `curl -K <file>`;
// the file holds the pane's URL and token. Copilot runs it as an argument
// list; Cursor through PowerShell or sh, so its paths must need no quoting.
// Qwen Code takes Claude Code's hooks format from a defaults file named in
// QWEN_CODE_SYSTEM_DEFAULTS_PATH, under the user's own settings; its hooks
// run through cmd.exe (Git Bash or PowerShell when the editor was started
// from one) or sh, so its paths must need no quoting either. Droid takes
// the same format in a settings file passed with --settings, which it adds
// to the user's own for that process.
// Each subscribes to the agent's own event names and posts them under Claude
// Code's (AgentDefinition.events).
//
// Gemini gets no hooks yet: it reads extra settings only from a file that an
// administrator owns, so there is no per-pane way in (see the research notes).

import path from 'node:path';
import { agentHookEvents, type AgentId } from './agents.ts';
import { HOOK_TOKEN_HEADER, hookUrl, paneHookSettings, shellSafePath, type PaneHookTarget } from './hookSettings.ts';
import type { StatusHookEvent } from './status.ts';

export interface PaneHookFilesTarget extends PaneHookTarget {
  /** The pane's own folder for these files. */
  dir: string;
}

export interface PaneHookSetup {
  files: { path: string; content: string }[];
  args: string[];
  env: Record<string, string>;
  /** Whether the hooks report from the start (Claude Code runs them without asking). */
  tracked: boolean;
}

/** How long one status hook may take; the server answers these at once. */
const HOOK_TIMEOUT_S = 5;

/** A curl config that posts the hook's JSON from stdin to the pane's URL for `event`. */
export function paneCurlConfig(t: PaneHookTarget, event: StatusHookEvent, o: { stdout?: string } = {}): string {
  return [
    'silent',
    // The response is never the hook's output: an agent may take what a hook prints as its own.
    `output = "${t.platform === 'win32' ? 'NUL' : '/dev/null'}"`,
    ...(o.stdout === undefined ? [] : [`write-out = "${o.stdout.replace(/["\\]/g, '\\$&')}"`]),
    'connect-timeout = 1',
    'max-time = 3',
    'request = "POST"',
    `header = "${HOOK_TOKEN_HEADER}: ${t.token}"`,
    'header = "Content-Type: application/json"',
    'data-binary = "@-"',
    `url = "${hookUrl(t, event)}"`,
    '',
  ].join('\n');
}

/** One curl config per event, in `dir`, by the agent's own event name. */
function curlConfigs(agent: AgentId, t: PaneHookTarget, dir: string, o: { stdout?: string } = {}) {
  return agentHookEvents(agent).map(({ native, event }) => ({ native, file: { path: path.join(dir, `${native}.curlrc`), content: paneCurlConfig(t, event, o) } }));
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

/** Claude Code's hooks format, each event running `curl -K` on its config; for agents that run hooks through a shell. */
function claudeStyleHooks(configs: { native: string }[], curl: string, safeDir: string) {
  return Object.fromEntries(configs.map((c) => [c.native, [{ matcher: '', hooks: [{ type: 'command', command: `${curl} -K ${safeDir}/${c.native}.curlrc`, timeout: HOOK_TIMEOUT_S }] }]]));
}

/** The settings file Qwen Code reads under the user's own; Paneherd's panes get one of their own. */
export const QWEN_DEFAULTS_ENV = 'QWEN_CODE_SYSTEM_DEFAULTS_PATH';

const PLUGIN_MANIFEST = { name: 'paneherd', description: 'Reports this session to Paneherd.', version: '1.0.0' };

/** What a pane running `agent` needs for its hooks; null when it gets none here. Not for Codex or OpenCode. */
export function paneHookSetup(agent: Exclude<AgentId, 'codex' | 'opencode'>, t: PaneHookFilesTarget): PaneHookSetup | null {
  switch (agent) {
    case 'claude': {
      const file = path.join(t.dir, 'settings.json');
      return { files: [{ path: file, content: json(paneHookSettings(t)) }], args: ['--settings', file], env: {}, tracked: true };
    }
    case 'copilot': {
      const dir = path.join(t.dir, 'copilot');
      const configs = curlConfigs(agent, t, path.join(dir, 'curl'));
      // exec + args: no shell, so no quoting and no PowerShell start-up per hook.
      const hooks = Object.fromEntries(configs.map((c) => [c.native, [{ type: 'command', exec: t.curlPath, args: ['-K', c.file.path], timeoutSec: HOOK_TIMEOUT_S }]]));
      return {
        files: [
          { path: path.join(dir, 'plugin.json'), content: json(PLUGIN_MANIFEST) },
          { path: path.join(dir, 'hooks.json'), content: json({ version: 1, hooks }) },
          ...configs.map((c) => c.file),
        ],
        args: ['--plugin-dir', dir],
        env: {},
        tracked: false,
      };
    }
    case 'cursor': {
      const dir = path.join(t.dir, 'cursor');
      const curl = shellSafePath(t.curlPath, t.platform);
      const curlDir = path.join(dir, 'curl');
      const safeDir = shellSafePath(curlDir, t.platform);
      if (!curl || !safeDir) return null;
      // Cursor reads a hook's stdout as JSON; an empty object lets everything go on as it would.
      const configs = curlConfigs(agent, t, curlDir, { stdout: '{}' });
      const hooks = Object.fromEntries(configs.map((c) => [c.native, [{ command: `${curl} -K ${safeDir}/${c.native}.curlrc`, timeout: HOOK_TIMEOUT_S }]]));
      return {
        files: [
          { path: path.join(dir, '.cursor-plugin', 'plugin.json'), content: json(PLUGIN_MANIFEST) },
          { path: path.join(dir, 'hooks', 'hooks.json'), content: json({ version: 1, hooks }) },
          ...configs.map((c) => c.file),
        ],
        args: ['--plugin-dir', dir],
        env: {},
        tracked: false,
      };
    }
    case 'qwen': {
      const dir = path.join(t.dir, 'qwen');
      const curl = shellSafePath(t.curlPath, t.platform);
      const curlDir = path.join(dir, 'curl');
      const safeDir = shellSafePath(curlDir, t.platform);
      if (!curl || !safeDir) return null;
      const configs = curlConfigs(agent, t, curlDir);
      // Each event's list is added to the user's own hooks for it, not put in their place.
      const file = path.join(dir, 'defaults.json');
      return { files: [{ path: file, content: json({ hooks: claudeStyleHooks(configs, curl, safeDir) }) }, ...configs.map((c) => c.file)], args: [], env: { [QWEN_DEFAULTS_ENV]: file }, tracked: true };
    }
    case 'droid': {
      const dir = path.join(t.dir, 'droid');
      const curl = shellSafePath(t.curlPath, t.platform);
      const curlDir = path.join(dir, 'curl');
      const safeDir = shellSafePath(curlDir, t.platform);
      if (!curl || !safeDir) return null;
      const configs = curlConfigs(agent, t, curlDir);
      const file = path.join(dir, 'settings.json');
      // Droid asks whether to trust the folder before its first hook runs.
      return { files: [{ path: file, content: json({ hooks: claudeStyleHooks(configs, curl, safeDir) }) }, ...configs.map((c) => c.file)], args: ['--settings', file], env: {}, tracked: false };
    }
    case 'gemini':
    case 'antigravity':
    case 'custom1':
    case 'custom2':
    case 'custom3':
      return null;
  }
}

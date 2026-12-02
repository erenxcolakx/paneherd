// `paneherd install` / `uninstall`: Paneherd's entries in Claude Code's user settings and,
// with --tmux, a marked block in ~/.tmux.conf.
//
// Only entries Paneherd wrote are ever changed or removed: hook groups whose command is
// `paneherd hook …` (or `node "…/node_modules/paneherd/dist/cli.cjs" hook …`, see cliCommand),
// a status line that is exactly Paneherd's, and the text between the tmux markers. The merge
// functions are pure so they can be tested on their own.

import { copyFile, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { writePrivate } from './paths.ts';

/** Events whose hooks Paneherd needs. PreToolUse is left out: it runs before every tool call. */
export const INSTALLED_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop', 'SessionEnd'] as const;

export const CLI_NAME = 'paneherd';
export const STATUS_LINE_COMMAND = `${CLI_NAME} statusline`;
/** A permission prompt may wait for the user this long (Claude Code's hook timeout, seconds). */
const PERMISSION_TIMEOUT_S = 3600;

/** The file a global npm install runs, as cliCommand writes it (forward slashes). */
const INSTALLED_FILE = /^[A-Za-z]:\/.*\/node_modules\/paneherd\/dist\/cli\.cjs$/i;
const NODE_FORM = /^node "([^"]*\/node_modules\/paneherd\/dist\/cli\.cjs)" /i;

/**
 * How Claude's hooks and status line call the CLI: `paneherd`, except on Windows with a global npm
 * install. There npm's `paneherd` wrapper is a shell script that adds about 0.4 s to every call, so
 * the hooks run node on the installed file. A copy that the next update moves or deletes (npx's
 * cache, pnpm's versioned store) keeps the name, and so does a path a shell would expand.
 */
export function cliCommand(entry: string | undefined, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32' || !entry) return CLI_NAME;
  const file = entry.replace(/\\/g, '/');
  if (!INSTALLED_FILE.test(file) || /\/(_npx|\.pnpm)\//i.test(file) || /["$`%!]/.test(file)) return CLI_NAME;
  return `node "${file}"`;
}

/** What follows the CLI in a command Paneherd wrote (`hook Stop`, `statusline`), or null. */
function ourSubcommand(command: unknown): string | null {
  if (typeof command !== 'string') return null;
  if (command.startsWith(`${CLI_NAME} `)) return command.slice(CLI_NAME.length + 1);
  const m = NODE_FORM.exec(command);
  return m ? command.slice(m[0].length) : null;
}

type Settings = Record<string, unknown>;

function isOurGroup(group: unknown): boolean {
  const hooks = group && typeof group === 'object' ? (group as { hooks?: unknown }).hooks : undefined;
  return Array.isArray(hooks) && hooks.some((h) => ourSubcommand((h as { command?: unknown })?.command)?.startsWith('hook ') === true);
}

function hooksOf(s: Settings): Record<string, unknown> {
  return s.hooks && typeof s.hooks === 'object' && !Array.isArray(s.hooks) ? { ...(s.hooks as Record<string, unknown>) } : {};
}

/** Settings without any Paneherd hook groups; events left empty are removed. */
export function withoutHooks(s: Settings): Settings {
  const hooks = hooksOf(s);
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isOurGroup(g));
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  const out = { ...s };
  if (Object.keys(hooks).length) out.hooks = hooks;
  else delete out.hooks;
  return out;
}

/**
 * Settings with one Paneherd hook group per event, after the user's own, calling the CLI as `cli`
 * (see cliCommand). Running it twice changes nothing; running it with another `cli` replaces ours.
 */
export function withHooks(s: Settings, cli = CLI_NAME): Settings {
  const out = withoutHooks(s);
  const hooks = hooksOf(out);
  for (const event of INSTALLED_EVENTS) {
    const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    const timeout = event === 'PermissionRequest' ? PERMISSION_TIMEOUT_S : 5;
    hooks[event] = [...groups, { hooks: [{ type: 'command', command: `${cli} hook ${event}`, timeout }] }];
  }
  return { ...out, hooks };
}

/** Whether the settings carry a status line Paneherd did not put there. */
export function hasOwnStatusLine(s: Settings): boolean {
  const v = s.statusLine;
  if (v === undefined || v === null) return false;
  const command = typeof v === 'object' ? (v as { command?: unknown }).command : undefined;
  return ourSubcommand(command) !== 'statusline';
}

export function withStatusLine(s: Settings, cli = CLI_NAME): Settings {
  return { ...s, statusLine: { type: 'command', command: `${cli} statusline` } };
}

export function withoutStatusLine(s: Settings): Settings {
  if (hasOwnStatusLine(s)) return s;
  const out = { ...s };
  delete out.statusLine;
  return out;
}

// -- tmux ---------------------------------------------------------------------

const BEGIN = '# >>> paneherd >>> (added by `paneherd install --tmux`; `paneherd uninstall` removes it)';
const END = '# <<< paneherd <<<';

/**
 * Appends to the user's status-right instead of replacing it, once even when the file is sourced
 * again (%if is decided when tmux reads the file). Widens status-right-length only when it is short.
 */
export const TMUX_BLOCK = [
  BEGIN,
  'set -g status-interval 5',
  '%if "#{e|<:#{status-right-length},90}"',
  'set -g status-right-length 90',
  '%endif',
  '%if "#{==:#{m:*paneherd status*,#{status-right}},0}"',
  'set -ga status-right " #(paneherd status --tmux)"',
  '%endif',
  'bind-key P display-popup -E -w 90% -h 70% "paneherd inbox --popup"',
  'run-shell -b "paneherd daemon --ensure"',
  END,
].join('\n');

export function withoutTmuxBlock(conf: string): string {
  const start = conf.indexOf(BEGIN);
  if (start < 0) return conf;
  const endAt = conf.indexOf(END, start);
  if (endAt < 0) return conf;
  let after = conf.slice(endAt + END.length);
  if (after.startsWith('\r\n')) after = after.slice(2);
  else if (after.startsWith('\n')) after = after.slice(1);
  let before = conf.slice(0, start);
  // Drop the blank line install put before the block.
  if (before.endsWith('\n\n')) before = before.slice(0, -1);
  return before + after;
}

export function withTmuxBlock(conf: string): string {
  const base = withoutTmuxBlock(conf);
  const sep = base === '' ? '' : base.endsWith('\n') ? '\n' : '\n\n';
  return `${base}${sep}${TMUX_BLOCK}\n`;
}

// -- files --------------------------------------------------------------------

export async function readSettings(file: string): Promise<Settings> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  if (!text.trim()) return {};
  // A file that is not JSON is the user's to fix: refuse rather than overwrite it.
  const parsed: unknown = JSON.parse(text.replace(/^﻿/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed as Settings;
}

/** Keep one copy of the file as it was before Paneherd first changed it. */
export async function backupOnce(file: string): Promise<string | null> {
  const backup = `${file}.paneherd-backup`;
  try {
    await stat(file);
  } catch {
    return null;
  }
  try {
    await stat(backup);
    return backup;
  } catch {
    await copyFile(file, backup);
    return backup;
  }
}

export async function writeSettings(file: string, s: Settings): Promise<void> {
  await writePrivate(file, `${JSON.stringify(s, null, 2)}\n`);
}

export async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
}

export function settingsFile(claudeDir: string): string {
  return path.join(claudeDir, 'settings.json');
}

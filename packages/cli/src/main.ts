// paneherd: the command line. Each command is a small function; this file routes to them.

import { access } from 'node:fs/promises';
import path from 'node:path';
import { parseUsageLimits, renderPaneStatusLine, writeMeterReport } from '@paneherd/core';
import { ensureDaemon, reloadDaemon, runDaemon, stopDaemon } from './daemonCtl.ts';
import { runHook } from './hookClient.ts';
import { runInbox } from './inboxTui.ts';
import {
  backupOnce,
  CLI_NAME,
  cliCommand,
  hasOwnStatusLine,
  readSettings,
  readText,
  settingsFile,
  STATUS_LINE_COMMAND,
  withHooks,
  withoutHooks,
  withoutStatusLine,
  withoutTmuxBlock,
  withStatusLine,
  withTmuxBlock,
  writeSettings,
} from './install.ts';
import { clearKey, licenseErrorText, loadLicense, storedKey, storeKey } from './license.ts';
import { paths, readConfig, writeConfig, writePrivate, type Paths } from './paths.ts';
import { ansi, plain, readSnapshot, statusText, tmuxLine } from './status.ts';
import { systemTmux } from './tmux.ts';

declare const PANEHERD_CLI_VERSION: string | undefined;
const VERSION = typeof PANEHERD_CLI_VERSION === 'string' ? PANEHERD_CLI_VERSION : 'dev';
const SITE = 'https://paneherd.com';

const HELP = `paneherd ${VERSION}: every Claude Code session at a glance, in any terminal or tmux.

Setup
  paneherd install [--tmux]   add Paneherd's hooks to Claude Code (and a block to ~/.tmux.conf)
  paneherd uninstall          remove everything install added

Daily use
  paneherd status             sessions, who needs you, 5-hour and weekly limits
  paneherd inbox              answer every session's permission prompts in one place
  paneherd status --tmux      the short line tmux shows (install --tmux sets it up)

More
  paneherd config live-usage on|off   ask Anthropic for the limits every 5 minutes (uses Claude Code's sign-in)
  paneherd daemon [--ensure]  run the background service (started for you when needed)
  paneherd stop               stop it
  paneherd hook <Event>       what Claude Code's hooks run (not for typing)
  paneherd statusline         what Claude Code's status line runs (not for typing)
`;

const write = (s: string) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);
const fail = (s: string) => {
  process.stderr.write(s.endsWith('\n') ? s : `${s}\n`);
  return 1;
};
const color = () => (process.stdout.isTTY && !process.env.NO_COLOR ? ansi : plain);

/** Whether a command (`paneherd`, `node`) resolves on PATH, which the installed hooks rely on. */
async function onPath(env: NodeJS.ProcessEnv, name: string): Promise<boolean> {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? [`${name}.cmd`, `${name}.exe`, name] : [name];
  for (const d of dirs)
    for (const n of names) {
      try {
        await access(path.join(d, n));
        return true;
      } catch {
        // next
      }
    }
  return false;
}

async function install(p: Paths, args: string[]): Promise<number> {
  const file = settingsFile(p.claudeDir);
  let settings;
  try {
    settings = await readSettings(file);
  } catch (e) {
    return fail(`Could not read ${file}: ${(e as Error).message}\nFix the file (it must be JSON) and run install again.`);
  }
  const backup = await backupOnce(file);
  // On Windows the hooks skip npm's slow wrapper when they can (see cliCommand); that needs node on PATH.
  let cli = cliCommand(process.argv[1]);
  if (cli !== CLI_NAME && !(await onPath(process.env, 'node'))) cli = CLI_NAME;
  let next = withHooks(settings, cli);
  const config = await readConfig(p);
  const ownLine = hasOwnStatusLine(settings);
  if (!ownLine) {
    next = withStatusLine(next, cli);
    config.installedStatusLine = true;
  }
  await writeSettings(file, next);
  await writeConfig(p, config);
  write(`✓ Hooks added to ${file}${backup ? ` (backup: ${path.basename(backup)})` : ''}`);
  if (ownLine)
    write(
      `  Your status line stays. For limits, either pipe Claude's input to \`${STATUS_LINE_COMMAND}\` in it,\n  or turn on: paneherd config live-usage on`,
    );
  else write(`✓ Status line set to \`${STATUS_LINE_COMMAND}\` (it records your 5-hour and weekly limits)`);

  if (args.includes('--tmux')) {
    const conf = await readText(p.tmuxConf);
    await writePrivate(p.tmuxConf, withTmuxBlock(conf));
    write(`✓ tmux: limits and waiting sessions in status-right, prefix + P opens the inbox (${p.tmuxConf})`);
    if (process.env.TMUX) {
      const ok = (await systemTmux.run(['source-file', p.tmuxConf])) !== null;
      write(ok ? '✓ tmux config reloaded' : `  Reload tmux to see it: tmux source-file ${p.tmuxConf}`);
    } else write(`  It applies the next time tmux starts, or now with: tmux source-file ${p.tmuxConf}`);
  }
  if (cli === CLI_NAME && !(await onPath(process.env, CLI_NAME))) write('! `paneherd` is not on your PATH, and the hooks call it by name. Install with: npm i -g paneherd');
  const ep = await ensureDaemon(p);
  write(ep ? '✓ Paneherd is running' : '! The daemon did not start; run `paneherd daemon` to see why');
  write('\nSessions already open pick the hooks up when they restart. Then try: paneherd status');
  return 0;
}

async function uninstall(p: Paths): Promise<number> {
  const file = settingsFile(p.claudeDir);
  try {
    const settings = await readSettings(file);
    const config = await readConfig(p);
    let next = withoutHooks(settings);
    if (config.installedStatusLine) next = withoutStatusLine(next);
    await writeSettings(file, next);
    await writeConfig(p, { ...config, installedStatusLine: false });
    write(`✓ Hooks removed from ${file}`);
  } catch (e) {
    fail(`Could not update ${file}: ${(e as Error).message}`);
  }
  const conf = await readText(p.tmuxConf);
  const without = withoutTmuxBlock(conf);
  if (without !== conf) {
    await writePrivate(p.tmuxConf, without);
    write(`✓ tmux block removed from ${p.tmuxConf}`);
    if (process.env.TMUX) write('  tmux keeps the old settings until it restarts.');
  }
  if (await stopDaemon(p)) write('✓ Daemon stopped');
  if (await storedKey(p)) write('Your license key stays in ~/.paneherd/cli; remove it with: paneherd license --clear');
  return 0;
}

async function statusline(p: Paths): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let body: unknown = null;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, ''));
  } catch {
    return 0;
  }
  const rateLimits = body && typeof body === 'object' ? (body as { rate_limits?: unknown }).rate_limits : undefined;
  await writeMeterReport(p.home, rateLimits).catch(() => undefined);
  const now = Date.now();
  const snap = await readSnapshot(p, now);
  const here = process.env.TMUX_PANE ?? null;
  const waiting = (snap?.sessions ?? [])
    .filter((s) => (s.state === 'permission' || s.state === 'question') && s.tmuxPane !== here)
    .map((s) => s.where ?? (s.cwd ? path.basename(s.cwd) : '?'));
  const cwd = (body as { workspace?: { current_dir?: unknown }; cwd?: unknown } | null)?.workspace?.current_dir ?? (body as { cwd?: unknown } | null)?.cwd;
  write(
    renderPaneStatusLine({
      name: typeof cwd === 'string' ? path.basename(cwd) : 'Claude',
      color: null,
      body,
      limits: parseUsageLimits(body, now),
      waiting,
      now,
      strings: { waiting: '{0} waiting', session: '5h', week: 'wk', context: 'ctx' },
    }),
  );
  return 0;
}

async function license(_p: Paths, _args: string[]): Promise<number> {
  // Keys from before 0.19.0 are not needed any more: every feature is on.
  write('Paneherd is free and every feature is on. No key needed.');
  return 0;
}

async function config(p: Paths, args: string[]): Promise<number> {
  if (args[0] !== 'live-usage' || (args[1] !== 'on' && args[1] !== 'off')) return fail('Usage: paneherd config live-usage on|off');
  const c = await readConfig(p);
  await writeConfig(p, { ...c, liveUsage: args[1] === 'on' });
  await reloadDaemon(p);
  write(
    args[1] === 'on'
      ? 'Live usage on: every 5 minutes Paneherd asks api.anthropic.com for your limits with the sign-in Claude Code keeps on this machine.'
      : 'Live usage off.',
  );
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  const p = paths();
  switch (cmd) {
    case 'hook': {
      const out = await runHook(args[0] ?? '', p, process.env, process.stdin);
      if (out) process.stdout.write(out);
      return 0;
    }
    case 'status': {
      const snap = await readSnapshot(p);
      if (args.includes('--tmux')) {
        process.stdout.write(tmuxLine(snap));
        return 0;
      }
      if (args.includes('--json')) {
        write(JSON.stringify(snap));
        return 0;
      }
      // Not running yet: start it, and show what it knows (limits) right away.
      const shown = snap ?? ((await ensureDaemon(p)) ? await readSnapshot(p) : null);
      write(statusText(shown, Date.now(), color()));
      return 0;
    }
    case 'inbox':
      return runInbox(p, { popup: args.includes('--popup') });
    case 'install':
      return install(p, args);
    case 'uninstall':
      return uninstall(p);
    case 'statusline':
      return statusline(p);
    case 'daemon':
      if (args.includes('--ensure')) return (await ensureDaemon(p)) ? 0 : fail('The daemon did not start.');
      if (!(await runDaemon(p))) write('Paneherd is already running.');
      return 0;
    case 'stop':
      write((await stopDaemon(p)) ? 'Stopped.' : 'Paneherd was not running.');
      return 0;
    case 'license':
      return license(p, args);
    case 'trial':
      write('Paneherd is free now: every feature is on, so there is nothing to try.');
      return 0;
    case 'config':
      return config(p, args);
    case '--version':
    case '-v':
    case 'version':
      write(VERSION);
      return 0;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      write(HELP);
      return 0;
    default:
      return fail(`Unknown command: ${cmd}\n\n${HELP}`);
  }
}

// Where the CLI keeps its files, and small helpers to read and write them.
//
// Everything lives in ~/.paneherd/cli/. PANEHERD_HOME moves the home directory (tests, and
// anyone who wants a second, separate setup); CLAUDE_CONFIG_DIR is honoured the way Claude
// Code honours it.

import path from 'node:path';
import { claudeConfigDir } from '@paneherd/core';
import { cliDir, homeDir, readJson, writePrivate } from './files.ts';

export { readJson, writePrivate };

export interface Paths {
  /** The user's home: where ~/.paneherd-meter/status.json (the usage report) lives. */
  home: string;
  dir: string;
  /** The running daemon's port, token and pid. */
  endpoint: string;
  /** The daemon's latest snapshot, for `status --tmux`, which must not wait on a request. */
  state: string;
  license: string;
  config: string;
  /** Usage readings over time, for the limit forecast. */
  pace: string;
  /** Claude Code's config folder (settings.json, .credentials.json). */
  claudeDir: string;
  tmuxConf: string;
}

export function paths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = homeDir(env);
  const dir = cliDir(env);
  return {
    home,
    dir,
    endpoint: path.join(dir, 'endpoint.json'),
    state: path.join(dir, 'state.json'),
    license: path.join(dir, 'license.json'),
    config: path.join(dir, 'config.json'),
    pace: path.join(dir, 'pace.json'),
    claudeDir: claudeConfigDir(env, home),
    tmuxConf: path.join(home, '.tmux.conf'),
  };
}

export interface CliConfig {
  /** Ask Anthropic for the limits every few minutes with Claude Code's own sign-in. */
  liveUsage?: boolean;
  /** Set when `install` put `paneherd statusline` in Claude's settings, so `uninstall` takes only its own. */
  installedStatusLine?: boolean;
}

export async function readConfig(p: Paths): Promise<CliConfig> {
  const c = await readJson<CliConfig>(p.config);
  return c && typeof c === 'object' ? c : {};
}

export async function writeConfig(p: Paths, c: CliConfig): Promise<void> {
  await writePrivate(p.config, `${JSON.stringify(c, null, 2)}\n`);
}

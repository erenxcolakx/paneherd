// A pane's hooks: the files that make its agent post status to the hook server,
// and the arguments and environment that point the agent at them. What goes in
// the files is decided in core (paneHookSetup); this writes them.
//
// Each pane's files live in <storage>/panes/<key>/ and are removed once the
// pane's process is gone, not when the extension stops: after a window reload
// or an extension update the process is still running and still reads them.
// Codex panes share one set of files instead (see codex.ts), and OpenCode panes
// one config folder with a plugin (see opencode.ts).

import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  CODEX_HOOK_ENV,
  CODEX_HOOK_EVENTS,
  OPENCODE_CONFIG_ENV,
  OPENCODE_PLUGIN_FILE,
  codexCurlConfig,
  codexHookArgs,
  codexHookFileName,
  curlExpandsVariables,
  opencodePlugin,
  paneHookSetup,
  type AgentId,
} from '@paneherd/core';
import type { PaneHooks } from './paneManager.ts';

export interface PaneHookOptions {
  storageDir: string;
  curlPath: string | null;
  /** Where the hook server listens now. */
  endpoint(): { port: number; token: string };
  /** Whether a Claude pane started in `cwd` gets the status line that reports usage limits. */
  statusLine(cwd: string): Promise<boolean>;
}

const NONE: PaneHooks = { args: [], env: {}, tracked: false };
/** The entry Paneherd owns in Antigravity's global hooks.json. */
const ANTIGRAVITY_HOOK_NAME = 'paneherd';

/**
 * The script every Antigravity hook runs. The hooks file is global, so it runs in every agy
 * session: outside a Paneherd pane (no PANEHERD_HOOK_PORT) it does nothing. It always exits 0
 * and prints nothing but the server's PreToolUse answer: agy blocks the tool when a PreToolUse
 * hook fails, and empty output leaves the call to agy's own permission policy. Kept outside
 * the extension's storage so a removed extension leaves a script that still does nothing.
 */
export function antigravityHookScript(curlPath: string, platform: NodeJS.Platform): { name: string; content: string } {
  const opts = '--silent --fail --connect-timeout 1 --request POST';
  if (platform === 'win32') {
    const curl = `"${curlPath}"`;
    const head = `--header "X-Paneherd-Token: %PANEHERD_HOOK_TOKEN%" --header "Content-Type: application/json" --data-binary @-`;
    const url = (ev: string) => `"http://127.0.0.1:%PANEHERD_HOOK_PORT%/hook/%PANEHERD_PANE%/${ev}"`;
    return {
      name: 'paneherd-hook.cmd',
      content: [
        '@echo off',
        'rem Paneherd: reports Antigravity CLI events to the Paneherd pane it runs in. Does nothing elsewhere.',
        'if not defined PANEHERD_HOOK_PORT exit /b 0',
        'if not defined PANEHERD_PANE exit /b 0',
        'if /i "%~1"=="PreToolUse" goto decide',
        `${curl} ${opts} --max-time 3 --output NUL ${head} ${url('%~1')} >NUL 2>NUL`,
        'exit /b 0',
        ':decide',
        `${curl} ${opts} --max-time 3610 ${head} ${url('PreToolUse')} 2>NUL`,
        'exit /b 0',
        '',
      ].join('\r\n'),
    };
  }
  const curl = `'${curlPath.replace(/'/g, "'\\''")}'`;
  const head = `--header "X-Paneherd-Token: $PANEHERD_HOOK_TOKEN" --header 'Content-Type: application/json' --data-binary @-`;
  const url = (ev: string) => `"http://127.0.0.1:$PANEHERD_HOOK_PORT/hook/$PANEHERD_PANE/${ev}"`;
  return {
    name: 'paneherd-hook.sh',
    content: [
      '#!/bin/sh',
      '# Paneherd: reports Antigravity CLI events to the Paneherd pane it runs in. Does nothing elsewhere.',
      '[ -n "$PANEHERD_HOOK_PORT" ] && [ -n "$PANEHERD_PANE" ] || exit 0',
      'if [ "$1" = PreToolUse ]; then',
      `  ${curl} ${opts} --max-time 3610 ${head} ${url('PreToolUse')} 2>/dev/null`,
      'else',
      `  ${curl} ${opts} --max-time 3 --output /dev/null ${head} ${url('$1')} >/dev/null 2>&1`,
      'fi',
      'exit 0',
      '',
    ].join('\n'),
  };
}

/** Paneherd's entry in hooks.json: agy's own event names, each posting Claude Code's name for it. */
export function antigravityHookEntry(scriptPath: string, platform: NodeJS.Platform): Record<string, unknown> {
  const run = (event: string, timeout: number) => ({
    type: 'command',
    command: platform === 'win32' ? `"${scriptPath}" ${event}` : `'${scriptPath.replace(/'/g, "'\\''")}' ${event}`,
    timeout,
  });
  return {
    SessionStart: [run('SessionStart', 5)],
    PreInvocation: [run('UserPromptSubmit', 5)],
    // Waits while Paneherd decides (its budget and shared-file guards); agy's default is 30 s.
    PreToolUse: [{ matcher: '', hooks: [run('PreToolUse', 3600)] }],
    PostToolUse: [{ matcher: '', hooks: [run('PostToolUse', 5)] }],
    Stop: [run('Stop', 5)],
  };
}

export class PaneHookFiles {
  readonly #o: PaneHookOptions;
  #codex: Promise<string[] | null> | undefined;
  #opencode: Promise<string | null> | undefined;

  constructor(o: PaneHookOptions) {
    this.#o = o;
  }

  #dir(key: string): string {
    return path.join(this.#o.storageDir, 'panes', key);
  }

  async install(agent: AgentId, key: string, cwd: string): Promise<PaneHooks> {
    const { port, token } = this.#o.endpoint();
    if (agent === 'antigravity') {
      if (!this.#o.curlPath) return NONE;
      await this.#installAntigravityHooks(this.#o.curlPath);
      return { args: [], env: { PANEHERD_HOOK_PORT: String(port), PANEHERD_HOOK_TOKEN: token }, tracked: true };
    }
    if (agent === 'opencode') {
      // The plugin posts with fetch: no curl needed. It reads the pane from PANEHERD_PANE, which every pane has.
      const dir = await this.#opencodeDir();
      return dir ? { args: [], env: { [OPENCODE_CONFIG_ENV]: dir, [CODEX_HOOK_ENV.port]: String(port), [CODEX_HOOK_ENV.token]: token }, tracked: true } : NONE;
    }
    const curlPath = this.#o.curlPath;
    if (!curlPath) return NONE;
    if (agent === 'codex') {
      const args = await this.#codexHooks(curlPath);
      // The hooks' curl reads these; the token's name keeps Codex from passing it on to the commands it runs.
      return args ? { args, env: { [CODEX_HOOK_ENV.port]: String(port), [CODEX_HOOK_ENV.token]: token }, tracked: false } : NONE;
    }
    const dir = this.#dir(key);
    const setup = paneHookSetup(agent, {
      curlPath,
      platform: process.platform,
      port,
      token,
      paneKey: key,
      dir,
      statusLine: agent === 'claude' && (await this.#o.statusLine(cwd)),
    });
    if (!setup) return NONE;
    for (const f of setup.files) {
      await mkdir(path.dirname(f.path), { recursive: true });
      // The files hold the window's hook token; keep them private to the user.
      await writeFile(f.path, f.content, { mode: 0o600 });
    }
    return { args: setup.args, env: setup.env, tracked: setup.tracked };
  }

  /** Antigravity reads hooks only from a workspace's .agents/ or the global ~/.gemini/config/hooks.json. */
  async #installAntigravityHooks(curlPath: string): Promise<void> {
    const dir = path.join(os.homedir(), '.gemini', 'config');
    const script = antigravityHookScript(curlPath, process.platform);
    const scriptPath = path.join(dir, script.name);
    const configPath = path.join(dir, 'hooks.json');
    let hooks: Record<string, unknown> = {};
    try {
      const existing = JSON.parse(await readFile(configPath, 'utf8')) as unknown;
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) hooks = existing as Record<string, unknown>;
    } catch (error) {
      // A file that is not JSON is the user's: leave it alone rather than replace it.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await mkdir(dir, { recursive: true });
    await writeFile(scriptPath, script.content, { mode: 0o755 });
    const entry = antigravityHookEntry(scriptPath, process.platform);
    if (JSON.stringify(hooks[ANTIGRAVITY_HOOK_NAME]) === JSON.stringify(entry)) return;
    hooks[ANTIGRAVITY_HOOK_NAME] = entry;
    await writeFile(configPath, JSON.stringify(hooks, null, 2));
  }

  remove(key: string): void {
    // Windows may hold the folder a moment after the process ends; a leftover folder does no harm.
    rm(this.#dir(key), { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }

  /** OpenCode's config folder for every OpenCode pane, with the plugin written in once; null when it cannot be written. */
  #opencodeDir(): Promise<string | null> {
    this.#opencode ??= (async () => {
      const dir = path.join(this.#o.storageDir, 'opencode');
      try {
        await mkdir(path.join(dir, 'plugins'), { recursive: true });
        await writeFile(path.join(dir, 'plugins', OPENCODE_PLUGIN_FILE), opencodePlugin());
        return dir;
      } catch {
        return null;
      }
    })();
    return this.#opencode;
  }

  /**
   * The `-c` hook arguments for Codex panes, prepared once: the curl config
   * files they point at are written to the extension's storage. Null when this
   * machine's curl is too old to read the environment, or a path needs quoting.
   */
  #codexHooks(curlPath: string): Promise<string[] | null> {
    this.#codex ??= (async () => {
      try {
        const { stdout } = await promisify(execFile)(curlPath, ['--version'], { timeout: 5000, windowsHide: true });
        if (!curlExpandsVariables(stdout)) return null;
        const configDir = path.join(this.#o.storageDir, 'codex');
        const args = codexHookArgs({ curlPath, configDir, platform: process.platform });
        if (!args) return null;
        await mkdir(configDir, { recursive: true });
        for (const event of CODEX_HOOK_EVENTS) await writeFile(path.join(configDir, codexHookFileName(event)), codexCurlConfig(event, process.platform));
        return args;
      } catch {
        return null;
      }
    })();
    return this.#codex;
  }
}

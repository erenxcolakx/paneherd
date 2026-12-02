// Locate an agent's CLI (resolveAgent in agents.ts) and build the command that launches it in a terminal.

import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

export interface ResolveOptions {
  /** Explicit path from the user's settings; wins when it exists. */
  configured?: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  /** Last-resort candidates, e.g. the binary bundled with the Claude Code editor extension. */
  fallbacks?: string[];
}

export type Resolution =
  | { ok: true; path: string; source: 'setting' | 'path' | 'known-location' | 'fallback' }
  | { ok: false; configuredMissing: string | null };

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isRunnable(p: string, platform: NodeJS.Platform): boolean {
  if (!isFile(p)) return false;
  if (platform === 'win32') return true;
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  // Windows environment names are case-insensitive (Path vs PATH).
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? env[key] : undefined;
}

/** Search PATH the way a shell would; on Windows prefer a real .exe over npm's .cmd shim. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const dirs = (envValue(env, 'PATH', platform) ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const ext of exts) {
    for (const dir of dirs) {
      const candidate = pathApi.join(dir.replace(/^"|"$/g, ''), name + ext);
      if (isRunnable(candidate, platform)) return candidate;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Launch command
// ---------------------------------------------------------------------------

export interface LaunchCommand {
  shellPath: string;
  /** An array is quoted by the terminal; a string is passed to Windows verbatim. */
  shellArgs: string[] | string;
}

/** Quote one argument for cmd.exe inside `cmd /d /s /c "<line>"`. */
function cmdQuote(arg: string): string {
  if (/["%^&|<>!\r\n]/.test(arg)) {
    throw new Error(`Argument cannot be passed safely through cmd.exe: ${arg}`);
  }
  return /[\s]/.test(arg) || arg === '' ? `"${arg}"` : arg;
}

/**
 * Batch files (npm's claude.cmd) cannot be the terminal's process on Windows,
 * so they run through cmd.exe with a pre-quoted command line. The arguments
 * Paneherd passes are flags, UUIDs and file paths, which never need cmd escaping;
 * anything else is rejected instead of being passed unsafely.
 */
export function launchCommand(exe: string, args: string[], platform: NodeJS.Platform, env: NodeJS.ProcessEnv): LaunchCommand {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
    const comspec = envValue(env, 'COMSPEC', platform) || 'C:\\Windows\\System32\\cmd.exe';
    const line = [exe, ...args].map(cmdQuote).join(' ');
    return { shellPath: comspec, shellArgs: `/d /s /c "${line}"` };
  }
  return { shellPath: exe, shellArgs: args };
}

// Where the CLI's own files live, and reading and writing them. No core code: the hook and the
// tmux status line load this on every call, so it stays small.

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** The home directory: PANEHERD_HOME moves it (tests, or a second, separate setup). */
export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PANEHERD_HOME || os.homedir();
}

/** ~/.paneherd/cli */
export function cliDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(homeDir(env), '.paneherd', 'cli');
}

/** The file as JSON, or null when it is missing or not JSON. */
export async function readJson<T = unknown>(file: string): Promise<T | null> {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, '')) as T;
  } catch {
    return null;
  }
}

/** Write beside the file and move it over, so a reader never sees half of it. Private to the user. */
export async function writePrivate(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  try {
    await rename(tmp, file);
  } catch {
    // Windows refuses to replace a file another process has open; write it in place instead.
    try {
      await writeFile(file, text, { mode: 0o600 });
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }
}

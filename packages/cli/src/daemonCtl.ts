// Starting and stopping the daemon from the other commands.

import { spawn } from 'node:child_process';
import { Daemon } from './daemon.ts';
import { liveEndpoint, request, type Endpoint } from './endpoint.ts';
import type { Paths } from './paths.ts';

/** The running daemon, starting one in the background when none answers. Null if it would not start. */
export async function ensureDaemon(p: Paths, env: NodeJS.ProcessEnv = process.env): Promise<Endpoint | null> {
  const live = await liveEndpoint(p);
  if (live) return live;
  const script = process.argv[1];
  if (!script) return null;
  const child = spawn(process.execPath, [...process.execArgv, script, 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true, env });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const ep = await liveEndpoint(p);
    if (ep) return ep;
  }
  return null;
}

/** Run the daemon in this process until it is told to stop. False when another one is already running. */
export async function runDaemon(p: Paths): Promise<boolean> {
  if (await liveEndpoint(p)) return false;
  const d = new Daemon(p);
  await d.start();
  const stop = () => void d.stop();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  await d.done;
  return true;
}

export async function stopDaemon(p: Paths): Promise<boolean> {
  const ep = await liveEndpoint(p);
  if (!ep) return false;
  await request(ep, 'POST', '/shutdown', { body: '{}', timeoutMs: 3000 }).catch(() => undefined);
  return true;
}

/** Ask a running daemon to re-read the license and config; nothing when none runs. */
export async function reloadDaemon(p: Paths): Promise<void> {
  const ep = await liveEndpoint(p);
  if (ep) await request(ep, 'POST', '/reload', { body: '{}', timeoutMs: 5000 }).catch(() => undefined);
}

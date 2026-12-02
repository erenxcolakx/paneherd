// Talking to the daemon: where it listens, and one request helper for every command.
//
// The daemon writes its port, token and pid to endpoint.json (private to the user). Every
// request carries the token; the daemon answers nothing without it.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import type { Paths } from './paths.ts';

/** Same header as core's HOOK_TOKEN_HEADER (a test keeps them equal); kept here so the hook path loads no core code. */
export const TOKEN_HEADER = 'X-Paneherd-Token';
/** The tmux pane (%3) a hook ran in. */
export const TMUX_PANE_HEADER = 'X-Paneherd-Tmux-Pane';

export interface Endpoint {
  port: number;
  token: string;
  pid: number;
}

export async function readEndpoint(p: Pick<Paths, 'endpoint'>): Promise<Endpoint | null> {
  let e: Partial<Endpoint> | null;
  try {
    e = JSON.parse(await readFile(p.endpoint, 'utf8')) as Partial<Endpoint> | null;
  } catch {
    return null;
  }
  if (!e || typeof e.port !== 'number' || typeof e.token !== 'string' || typeof e.pid !== 'number') return null;
  return { port: e.port, token: e.token, pid: e.pid };
}

export interface Reply {
  status: number;
  body: string;
}

export interface RequestOptions {
  body?: string | Buffer;
  headers?: Record<string, string>;
  /** Gives up after this long; none by default (a permission prompt may wait an hour). */
  timeoutMs?: number;
}

/** One request to the daemon. Rejects when it cannot be reached. */
export function request(ep: Endpoint, method: string, urlPath: string, o: RequestOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: ep.port,
        method,
        path: urlPath,
        headers: { [TOKEN_HEADER]: ep.token, ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...o.headers },
        // Not the global agent: since Node 19 it keeps sockets alive with a 5 s idle timeout,
        // which would end a permission prompt's request while the user is still deciding.
        agent: false,
        ...(o.timeoutMs !== undefined ? { timeout: o.timeoutMs } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    if (o.timeoutMs !== undefined) req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(o.body);
  });
}

/** The daemon answers to its token: it is running, and it is ours. */
export async function ping(ep: Endpoint): Promise<boolean> {
  try {
    return (await request(ep, 'GET', '/ping', { timeoutMs: 1500 })).status === 200;
  } catch {
    return false;
  }
}

/** The running daemon's endpoint, or null when none answers. */
export async function liveEndpoint(p: Paths): Promise<Endpoint | null> {
  const ep = await readEndpoint(p);
  return ep && (await ping(ep)) ? ep : null;
}

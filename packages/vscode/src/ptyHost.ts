// Paneherd's pty host: a small process of its own that runs the processes of panes in Paneherd's
// own terminal, so they outlive a window reload (the extension host ends, this does not). Built to
// dist/ptyHost.js and started detached by src/ptyClient.ts as the editor's Node:
//   <editor> dist/ptyHost.js <pipe> <token> <node-pty path> <log file>
// with ELECTRON_RUN_AS_NODE=1. Clients talk newline-delimited JSON over the pipe (see PtyRequest).
// A pty whose window went away is killed once no window took it back within ORPHAN_MS; with no
// ptys and no windows left, the host ends.

import * as net from 'node:net';
import { appendFileSync } from 'node:fs';
import type { PtyEvent, PtyRequest } from './ptyProtocol.ts';

interface NodePty {
  readonly pid: number;
  onData(cb: (d: string) => void): unknown;
  onExit(cb: (e: { exitCode: number }) => void): unknown;
  write(d: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

const [pipe, token, ptyPath, logFile] = process.argv.slice(2) as [string, string, string, string];
const log = (s: string) => {
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${s}\n`);
  } catch {
    // no log then
  }
};

/** How long a pty waits for a window to take it back (a reload takes seconds). */
const ORPHAN_MS = 60_000;
/** With nothing to run and nobody connected, the host ends after this. */
const IDLE_EXIT_MS = 15_000;
const REPLAY_MAX = 2 * 1024 * 1024;
const PID_WAIT_MS = 15_000;

interface Entry {
  id: string;
  pty: NodePty;
  pid: number | null;
  replay: string;
  exit: number | null;
  owner: Client | null;
  orphan: NodeJS.Timeout | null;
}

type Client = { send(e: PtyEvent): void; authed: boolean };

let ptyModule: { spawn(file: string, args: string[] | string, opts: object): NodePty };
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ptyModule = require(ptyPath);
} catch (err) {
  log(`node-pty did not load from ${ptyPath}: ${String(err)}`);
  process.exit(2);
}

const ptys = new Map<string, Entry>();
const clients = new Set<Client>();
let idle: NodeJS.Timeout | null = null;

function checkIdle(): void {
  if (idle) clearTimeout(idle);
  idle = null;
  if (ptys.size || clients.size) return;
  idle = setTimeout(() => {
    log('idle, exiting');
    // Closing removes the socket file on Linux and macOS.
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1_000).unref();
  }, IDLE_EXIT_MS);
}

function orphan(e: Entry): void {
  e.owner = null;
  if (e.orphan) clearTimeout(e.orphan);
  e.orphan = setTimeout(() => {
    log(`pty ${e.id} not taken back, killing`);
    drop(e, true);
  }, ORPHAN_MS);
}

function drop(e: Entry, kill: boolean): void {
  if (e.orphan) clearTimeout(e.orphan);
  ptys.delete(e.id);
  if (kill && e.exit === null) {
    try {
      e.pty.kill();
    } catch {
      // gone already
    }
  }
  checkIdle();
}

function waitPid(e: Entry): Promise<number | null> {
  const until = Date.now() + PID_WAIT_MS;
  return new Promise((resolve) => {
    const poll = () => {
      if (e.pty.pid > 0) return resolve(e.pty.pid);
      if (e.exit !== null || Date.now() > until) return resolve(null);
      setTimeout(poll, 50);
    };
    poll();
  });
}

function handle(c: Client, r: PtyRequest): void {
  if (r.t === 'hello') {
    c.authed = r.token === token;
    c.send({ t: 'hello', ok: c.authed });
    return;
  }
  if (!c.authed) return;
  switch (r.t) {
    case 'spawn': {
      let pty: NodePty;
      try {
        pty = ptyModule.spawn(r.file, r.args, { name: 'xterm-256color', cols: r.cols, rows: r.rows, cwd: r.cwd, env: r.env });
      } catch (err) {
        c.send({ t: 'spawned', id: r.id, pid: null, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const e: Entry = { id: r.id, pty, pid: null, replay: '', exit: null, owner: c, orphan: null };
      ptys.set(r.id, e);
      checkIdle();
      pty.onData((d) => {
        e.replay += d;
        if (e.replay.length > REPLAY_MAX) {
          // Keep the newer half, from a line start, so the replay does not begin mid-sequence.
          const cut = e.replay.indexOf('\n', e.replay.length - REPLAY_MAX / 2);
          e.replay = e.replay.slice(cut < 0 ? e.replay.length - REPLAY_MAX / 2 : cut + 1);
        }
        e.owner?.send({ t: 'data', id: e.id, d });
      });
      pty.onExit(({ exitCode }) => {
        e.exit = exitCode ?? -1;
        e.owner?.send({ t: 'exit', id: e.id, code: e.exit });
        // An owner saw it end; one that is gone gets the news when it attaches.
        if (e.owner) drop(e, false);
      });
      void waitPid(e).then((pid) => {
        e.pid = pid;
        e.owner?.send({ t: 'spawned', id: e.id, pid });
      });
      return;
    }
    case 'attach': {
      const e = ptys.get(r.id);
      if (!e) {
        c.send({ t: 'attached', id: r.id, found: false, pid: null, replay: '', exit: null });
        return;
      }
      if (e.orphan) clearTimeout(e.orphan);
      e.orphan = null;
      e.owner = c;
      c.send({ t: 'attached', id: e.id, found: true, pid: e.pid, replay: e.replay, exit: e.exit });
      if (e.exit !== null) drop(e, false);
      return;
    }
    case 'write':
      ptys.get(r.id)?.pty.write(r.d);
      return;
    case 'resize': {
      const e = ptys.get(r.id);
      if (!e || e.exit !== null) return;
      try {
        e.pty.resize(r.cols, r.rows);
      } catch {
        // ended in the meantime
      }
      return;
    }
    case 'kill': {
      const e = ptys.get(r.id);
      if (e) drop(e, true);
      return;
    }
  }
}

const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  const c: Client = {
    authed: false,
    send: (e) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(e)}\n`);
    },
  };
  clients.add(c);
  checkIdle();
  let buf = '';
  socket.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        handle(c, JSON.parse(line) as PtyRequest);
      } catch (err) {
        log(`bad request: ${String(err)}`);
      }
    }
  });
  const gone = () => {
    if (!clients.delete(c)) return;
    for (const e of ptys.values()) if (e.owner === c) orphan(e);
    checkIdle();
  };
  socket.on('close', gone);
  socket.on('error', gone);
});

server.on('error', (err) => {
  log(`server error: ${String(err)}`);
  process.exit(1);
});
server.listen(pipe, () => log(`listening on ${pipe}, pid ${process.pid}`));
checkIdle();

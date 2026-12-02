// The extension's side of the pty host (src/ptyHost.ts): finds the running host through a file in
// the extension's storage, or starts one, and hands out ptys that live in it.

import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { PtyEvent, PtyRequest } from './ptyProtocol.ts';

/** A process in the pty host, as WebSurface uses it. */
export interface RemotePty {
  readonly id: string;
  /** Known once the host reported it; null when it never did. */
  readonly pid: Promise<number | null>;
  onData(cb: (d: string) => void): void;
  onExit(cb: (code: number) => void): void;
  write(d: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  /** Stop taking its output, and leave it running for the next window to attach (reload). */
  detach(): void;
}

export interface SpawnRequest {
  file: string;
  args: string[] | string;
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

interface Stored {
  pipe: string;
  token: string;
}

const CONNECT_TIMEOUT_MS = 1_500;
const START_TIMEOUT_MS = 8_000;

class Remote implements RemotePty {
  readonly pid: Promise<number | null>;
  #gotPid: (pid: number | null) => void = () => {};
  #data: ((d: string) => void)[] = [];
  #exit: ((code: number) => void)[] = [];
  #ended = false;
  #detached = false;

  constructor(
    readonly id: string,
    private readonly client: PtyClient,
  ) {
    this.pid = new Promise((resolve) => (this.#gotPid = resolve));
  }

  onData(cb: (d: string) => void): void {
    this.#data.push(cb);
  }
  onExit(cb: (code: number) => void): void {
    this.#exit.push(cb);
  }
  write(d: string): void {
    if (!this.#ended) this.client.send({ t: 'write', id: this.id, d });
  }
  resize(cols: number, rows: number): void {
    if (!this.#ended) this.client.send({ t: 'resize', id: this.id, cols, rows });
  }
  kill(): void {
    if (this.#detached) return;
    this.client.send({ t: 'kill', id: this.id });
    this.ended(-1);
  }
  detach(): void {
    this.#detached = true;
    this.client.forget(this.id);
  }

  /** @internal */
  gotPid(pid: number | null): void {
    this.#gotPid(pid);
  }
  /** @internal */
  data(d: string): void {
    for (const cb of this.#data) cb(d);
  }
  /** @internal */
  ended(code: number): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#gotPid(null);
    this.client.forget(this.id);
    for (const cb of this.#exit) cb(code);
  }
}

export class PtyClient {
  readonly #socket: net.Socket;
  readonly #ptys = new Map<string, Remote>();
  readonly #attaching = new Map<string, (e: Extract<PtyEvent, { t: 'attached' }>) => void>();
  #closed = false;

  private constructor(socket: net.Socket) {
    this.#socket = socket;
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line) this.#event(JSON.parse(line) as PtyEvent);
      }
    });
    const lost = () => {
      if (this.#closed) return;
      this.#closed = true;
      // The host is gone, and with it every process it ran.
      for (const p of [...this.#ptys.values()]) p.ended(-1);
      for (const [id, done] of this.#attaching) done({ t: 'attached', id, found: false, pid: null, replay: '', exit: null });
      this.#attaching.clear();
    };
    socket.on('close', lost);
    socket.on('error', lost);
  }

  /** Connect to the host this machine's editor runs, starting it when there is none. */
  static async connect(storageDir: string, ptyPath: string, hostScript: string, execPath: string): Promise<PtyClient> {
    mkdirSync(storageDir, { recursive: true });
    const file = path.join(storageDir, 'pty-host.json');
    const stored = readStored(file);
    if (stored) {
      const c = await tryConnect(stored);
      if (c) return c;
    }
    const fresh: Stored = {
      pipe: process.platform === 'win32' ? `\\\\.\\pipe\\paneherd-pty-${randomBytes(8).toString('hex')}` : path.join(os.tmpdir(), `paneherd-pty-${randomBytes(6).toString('hex')}.sock`),
      token: randomBytes(24).toString('hex'),
    };
    const child = spawn(execPath, [hostScript, fresh.pipe, fresh.token, ptyPath, path.join(storageDir, 'pty-host.log')], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.unref();
    writeFileSync(file, JSON.stringify(fresh));
    const until = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < until) {
      const c = await tryConnect(fresh);
      if (c) return c;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Paneherd's pty host did not start (see ${path.join(storageDir, 'pty-host.log')})`);
  }

  get closed(): boolean {
    return this.#closed;
  }

  spawn(r: SpawnRequest): RemotePty {
    const id = randomBytes(12).toString('hex');
    const p = new Remote(id, this);
    this.#ptys.set(id, p);
    this.send({ t: 'spawn', id, ...r });
    return p;
  }

  /** Take over a pty a window before this one started; null when it is gone. */
  attach(id: string): Promise<{ pty: RemotePty; replay: string; exit: number | null } | null> {
    return new Promise((resolve) => {
      this.#attaching.set(id, (e) => {
        this.#attaching.delete(id);
        if (!e.found) return resolve(null);
        const p = new Remote(id, this);
        p.gotPid(e.pid);
        if (e.exit === null) this.#ptys.set(id, p);
        resolve({ pty: p, replay: e.replay, exit: e.exit });
      });
      if (this.#closed) this.#attaching.get(id)!({ t: 'attached', id, found: false, pid: null, replay: '', exit: null });
      else this.send({ t: 'attach', id });
    });
  }

  /** Let go of the host: its processes wait there for the next window (see ORPHAN_MS in ptyHost.ts). */
  dispose(): void {
    this.#closed = true;
    this.#socket.end();
  }

  /** @internal */
  send(r: PtyRequest): void {
    if (!this.#closed) this.#socket.write(`${JSON.stringify(r)}\n`);
  }

  /** @internal */
  forget(id: string): void {
    this.#ptys.delete(id);
  }

  #event(e: PtyEvent): void {
    switch (e.t) {
      case 'spawned': {
        const p = this.#ptys.get(e.id);
        if (!p) return;
        p.gotPid(e.pid);
        if (e.error) {
          p.data(`\r\n${e.error}\r\n`);
          p.ended(-1);
        }
        return;
      }
      case 'attached':
        this.#attaching.get(e.id)?.(e);
        return;
      case 'data':
        this.#ptys.get(e.id)?.data(e.d);
        return;
      case 'exit':
        this.#ptys.get(e.id)?.ended(e.code);
        return;
      case 'hello':
        return;
    }
  }

  /** @internal */
  static async handshake(socket: net.Socket, token: string): Promise<PtyClient | null> {
    return new Promise((resolve) => {
      let buf = '';
      const timer = setTimeout(() => done(null), CONNECT_TIMEOUT_MS);
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        let ok = false;
        try {
          ok = (JSON.parse(buf.slice(0, nl)) as PtyEvent).t === 'hello' && (JSON.parse(buf.slice(0, nl)) as { ok: boolean }).ok;
        } catch {
          ok = false;
        }
        done(ok ? socket : null, buf.slice(nl + 1));
      };
      const done = (s: net.Socket | null, rest = '') => {
        clearTimeout(timer);
        socket.off('data', onData);
        if (!s) {
          socket.destroy();
          return resolve(null);
        }
        const c = new PtyClient(s);
        if (rest) s.emit('data', rest);
        resolve(c);
      };
      socket.on('data', onData);
      socket.write(`${JSON.stringify({ t: 'hello', token } satisfies PtyRequest)}\n`);
    });
  }
}

function readStored(file: string): Stored | null {
  if (!existsSync(file)) return null;
  try {
    const o = JSON.parse(readFileSync(file, 'utf8')) as Partial<Stored>;
    return typeof o.pipe === 'string' && typeof o.token === 'string' ? { pipe: o.pipe, token: o.token } : null;
  } catch {
    return null;
  }
}

function tryConnect(s: Stored): Promise<PtyClient | null> {
  return new Promise((resolve) => {
    const socket = net.connect(s.pipe);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, CONNECT_TIMEOUT_MS);
    socket.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    socket.once('connect', () => {
      clearTimeout(timer);
      void PtyClient.handshake(socket, s.token).then(resolve);
    });
  });
}

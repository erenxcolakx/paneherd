// Local endpoint the panes' hooks POST to:
//   http://127.0.0.1:<port>/hook/<pane>/<event>   hook events
//   http://127.0.0.1:<port>/statusline/<pane>     status line input (usage limits)
//   http://127.0.0.1:<port>/mcp/<pane>            a lead pane's MCP server (orchestration.ts)
//
// Only 127.0.0.1, only with the per-window token, only for known events.
// Most requests are answered with an empty 204 right away (hook stdout would
// become Claude's context for some events, and Claude waits on the hook).
// Decision events (PreToolUse, PermissionRequest) are answered with whatever the
// handler returns: a JSON body for Claude, or 204 for "no decision". A handler
// may take its time; the signal aborts when the hook gives up and disconnects.
//
// <event> is always Claude Code's name for the event; each agent's hook
// configuration maps its own events to these, and its payload is read by the
// agent's parser (parseAgentHookEvent).
//
// After an extension restart the server comes back with the token and port it
// had, because the panes that are still running post to that address.

import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DECISION_HOOK_EVENTS, HOOK_TOKEN_HEADER, isStatusHookEvent, parseAgentHookEvent, type AgentId, type HookEvent, type McpHeaders, type McpReply } from '@paneherd/core';

const MAX_BODY = 4 * 1024 * 1024; // hook inputs can carry the last assistant message

/** Hook output to send back, or null for none. */
export type HookReply = object | null;

export interface HookHandlers {
  /** The agent a pane runs, which decides how its payloads read; undefined for a pane that is gone. */
  agentOf(paneKey: string): AgentId | undefined;
  onEvent(paneKey: string, ev: HookEvent, signal: AbortSignal): HookReply | Promise<HookReply>;
  /** The pane's status line input; returns the line to show, or null for none. */
  onStatusLine(paneKey: string, body: unknown): string | null;
  /** A lead pane's MCP request; null when the pane is no lead. */
  onMcp(paneKey: string, body: string, signal: AbortSignal, headers: McpHeaders): Promise<McpReply> | null;
}

type Route = { kind: 'hook'; paneKey: string; event: string } | { kind: 'statusline'; paneKey: string } | { kind: 'mcp'; paneKey: string };

function route(url: string | undefined): Route | null {
  const hook = /^\/hook\/([^/]+)\/([A-Za-z]+)$/.exec(url ?? '');
  if (hook && isStatusHookEvent(hook[2]!)) return { kind: 'hook', paneKey: decodeURIComponent(hook[1]!), event: hook[2]! };
  const status = /^\/statusline\/([^/]+)$/.exec(url ?? '');
  if (status) return { kind: 'statusline', paneKey: decodeURIComponent(status[1]!) };
  const mcp = /^\/mcp\/([^/]+)$/.exec(url ?? '');
  if (mcp) return { kind: 'mcp', paneKey: decodeURIComponent(mcp[1]!) };
  return null;
}

export class HookServer {
  readonly token: string;
  readonly #handlers: HookHandlers;
  #server: http.Server | null = null;
  #port = 0;

  /** `token`: the one an earlier run of the extension handed to panes that are still running. */
  constructor(handlers: HookHandlers, token?: string) {
    this.#handlers = handlers;
    this.token = token ?? randomBytes(24).toString('hex');
  }

  get port(): number {
    return this.#port;
  }

  /** Listen on `port` when it is free, otherwise on any free port. */
  async start(port = 0): Promise<number> {
    if (port) {
      try {
        return await this.#listen(port);
      } catch {
        // taken, by now, by something else
      }
    }
    return this.#listen(0);
  }

  #listen(port: number): Promise<number> {
    const server = http.createServer((req, res) => this.#handle(req, res));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        this.#server = server;
        this.#port = (server.address() as { port: number }).port;
        resolve(this.#port);
      });
    });
  }

  dispose(): void {
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = null;
  }

  #tokenOk(value: string | string[] | undefined): boolean {
    if (typeof value !== 'string' || value.length !== this.token.length) return false;
    return timingSafeEqual(Buffer.from(value), Buffer.from(this.token));
  }

  #handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reply = (status: number, body?: object) => {
      if (res.writableEnded || res.destroyed) return;
      const data = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
      res.writeHead(status, {
        'Content-Length': String(data?.length ?? 0),
        Connection: 'close',
        ...(data ? { 'Content-Type': 'application/json' } : {}),
      });
      res.end(data ?? undefined);
    };
    const r = route(req.url);
    if (req.headers.host !== `127.0.0.1:${this.#port}` || !this.#tokenOk(req.headers[HOOK_TOKEN_HEADER.toLowerCase()]) || !r) {
      req.resume();
      return reply(403);
    }
    // An MCP client also opens a GET stream for server messages; this server sends none.
    if (req.method !== 'POST') {
      req.resume();
      return reply(r.kind === 'mcp' ? 405 : 403);
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) overflow = true;
      else chunks.push(c);
    });
    req.on('end', () => {
      if (r.kind === 'mcp') return this.#mcp(r.paneKey, overflow ? null : Buffer.concat(chunks).toString('utf8'), req.headers, res);
      let body: unknown = null;
      if (!overflow) {
        try {
          // Cursor pipes the input through PowerShell, which puts a byte order mark first.
          body = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, ''));
        } catch {
          // keep the event; its details stay unknown
        }
      }
      if (r.kind === 'statusline') {
        let line: string | null = null;
        try {
          line = this.#handlers.onStatusLine(r.paneKey, body);
        } catch {
          // no line
        }
        if (!line || res.writableEnded || res.destroyed) return reply(204);
        // curl prints the body, and Claude shows what it prints as the status line.
        const data = Buffer.from(line, 'utf8');
        res.writeHead(200, { 'Content-Length': String(data.length), Connection: 'close', 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(data);
        return;
      }
      const ev = parseAgentHookEvent(this.#handlers.agentOf(r.paneKey) ?? 'claude', r.event, body);
      if (!DECISION_HOOK_EVENTS.includes(ev.name as (typeof DECISION_HOOK_EVENTS)[number])) {
        reply(204);
        // Already answered: nobody waits for what the handler returns.
        this.#handlers.onEvent(r.paneKey, ev, AbortSignal.abort());
        return;
      }
      // The hook disconnects when Claude stops waiting (timeout, interrupt, exit).
      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });
      let answer: HookReply | Promise<HookReply>;
      try {
        answer = this.#handlers.onEvent(r.paneKey, ev, ac.signal);
      } catch {
        answer = null;
      }
      Promise.resolve(answer).then(
        (out) => {
          if (this.#handlers.agentOf(r.paneKey) === 'antigravity') {
            const decision = antigravityDecision(out);
            return reply(decision ? 200 : 204, decision ?? undefined);
          }
          return reply(out ? 200 : 204, out ?? undefined);
        },
        () => reply(204),
      );
    });
    req.on('error', () => res.destroy());
  }

  #mcp(paneKey: string, body: string | null, headers: McpHeaders, res: http.ServerResponse): void {
    const send = (r: McpReply) => {
      if (res.writableEnded || res.destroyed) return;
      const data = r.body === null ? null : Buffer.from(r.body, 'utf8');
      res.writeHead(r.status, { 'Content-Length': String(data?.length ?? 0), Connection: 'close', ...(data ? { 'Content-Type': 'application/json' } : {}) });
      res.end(data ?? undefined);
    };
    if (body === null) return send({ status: 413, body: null });
    // A tool call can wait for workers for a long time; the client gives up by disconnecting.
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    const answer = this.#handlers.onMcp(paneKey, body, ac.signal, headers);
    if (!answer) return send({ status: 404, body: null });
    answer.then(send, () => send({ status: 500, body: null }));
  }
}

/**
 * Paneherd's PreToolUse answer (Claude Code's shape) in agy's. No answer, or "ask", stays empty:
 * agy then applies its own permission policy, where its "ask" would prompt even for calls the
 * policy lets through.
 */
function antigravityDecision(out: HookReply): HookReply {
  const hook = out && typeof out === 'object' ? (out as { hookSpecificOutput?: unknown }).hookSpecificOutput : null;
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return null;
  const h = hook as { permissionDecision?: unknown; permissionDecisionReason?: unknown };
  if (h.permissionDecision !== 'allow' && h.permissionDecision !== 'deny') return null;
  return { decision: h.permissionDecision, ...(typeof h.permissionDecisionReason === 'string' ? { reason: h.permissionDecisionReason } : {}) };
}

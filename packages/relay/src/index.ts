// The phone remote's relay (see packages/core/src/remote.ts). A room is one
// Durable Object; editor windows join it as hosts, phones as phones, and every
// text frame goes from one side to the other. The frames are sealed end to end:
// the relay reads none of them, keeps none of them, and logs nothing about them.
//
//   GET /v1/<room>?role=host|phone   (WebSocket)
//
// The room tells everyone how many of each side are there ({ t: 'peers' }), so an
// editor sends its state only while a phone listens. "ping" is answered with
// "pong" without waking the room.

interface Env {
  ROOMS: DurableObjectNamespace;
}

const ROOM_RE = /^\/v1\/([A-Za-z0-9_-]{43})$/;
const FRAME_MAX = 512 * 1024;
/** Windows times phones; a pairing room has one of each. */
const SOCKETS_MAX = 32;
/** Pages that may connect as a phone. Editors connect from Node and send no Origin. */
const PHONE_ORIGINS = [/^https:\/\/paneherd\.com$/, /^https:\/\/[a-z0-9-]+\.paneherd\.pages\.dev$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

type Role = 'host' | 'phone';

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/') return new Response('Paneherd relay\n', { headers: { 'content-type': 'text/plain' } });
    const m = ROOM_RE.exec(url.pathname);
    if (!m) return new Response('Not found\n', { status: 404 });
    if (req.method !== 'GET' || req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a WebSocket\n', { status: 426 });
    const role = url.searchParams.get('role');
    if (role !== 'host' && role !== 'phone') return new Response('Bad role\n', { status: 400 });
    const origin = req.headers.get('Origin');
    // A web page cannot pretend to be an editor, and only our own page may be a phone.
    if (role === 'host' ? origin !== null : !origin || !PHONE_ORIGINS.some((re) => re.test(origin))) return new Response('Forbidden\n', { status: 403 });
    return env.ROOMS.get(env.ROOMS.idFromName(m[1]!)).fetch(req);
  },
};

export class Room implements DurableObject {
  readonly #state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.#state = state;
    this.#state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(req: Request): Promise<Response> {
    const role = new URL(req.url).searchParams.get('role') as Role;
    if (this.#state.getWebSockets().length >= SOCKETS_MAX) return new Response('Room is full\n', { status: 429 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.#state.acceptWebSocket(server, [role]);
    this.#announce();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== 'string' || message.length > FRAME_MAX) {
      ws.close(1009, 'text frames up to 512 KiB');
      return;
    }
    const from = this.#state.getTags(ws)[0] as Role;
    for (const peer of this.#state.getWebSockets(from === 'host' ? 'phone' : 'host')) {
      try {
        peer.send(message);
      } catch {
        // Closing already; webSocketClose tells the others.
      }
    }
  }

  webSocketClose(ws: WebSocket, code: number): void {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {
      // Already closed.
    }
    this.#announce(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.#announce(ws);
  }

  /** How many of each side are here, to everyone; `leaving` no longer counts. */
  #announce(leaving?: WebSocket): void {
    const all = this.#state.getWebSockets().filter((ws) => ws !== leaving);
    const hosts = all.filter((ws) => this.#state.getTags(ws)[0] === 'host').length;
    const text = JSON.stringify({ t: 'peers', hosts, phones: all.length - hosts });
    for (const ws of all) {
      try {
        ws.send(text);
      } catch {
        // Closing.
      }
    }
  }
}

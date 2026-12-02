// Service worker: one WebSocket per VS Code window that runs Paneherd, found by
// trying COMPANION_PORTS on 127.0.0.1. Keeps the toolbar badge, raises
// notifications, and relays the popup's and notifications' answers.
//
// Workers stop when idle. A ping every COMPANION_PING_MS keeps an open
// connection (and the worker) alive; an alarm every 30 s starts the worker
// again to look for windows. What the popup shows is kept in session storage,
// which also lets a restarted worker know what it already notified about.

import {
  COMPANION_PING_MS,
  COMPANION_PORTS,
  COMPANION_PROTOCOL,
  attentionCount,
  normalizePairingCode,
  parseNoticeId,
  parseServerMessage,
  planNotices,
  type CompanionDecision,
  type CompanionWindow,
  type Notice,
  type ServerMessage,
} from '../../core/src/companion.ts';
import { TOKEN_KEY, VIEW_KEY, msg, type PairResult, type PopupRequest, type View } from './shared.ts';

const ICON = 'icons/icon128.png';
const SCAN_ALARM = 'scan';

interface Conn {
  port: number;
  ws: WebSocket;
  /** The window behind it, once it sent its state. */
  windowId: string | null;
}

/** Open or opening connections, by port. */
const conns = new Map<number, Conn>();
/** Each window's last state, by window id: the popup's view and the notifications' baseline. */
const windows = new Map<string, CompanionWindow>();
/** Windows a connection of this worker has reported; the others are left over from before a restart. */
const live = new Set<string>();
let token: string | null = null;

// ---------------------------------------------------------------- start-up

async function restore(): Promise<void> {
  const [local, session] = await Promise.all([chrome.storage.local.get(TOKEN_KEY), chrome.storage.session.get(VIEW_KEY)]);
  token = typeof local[TOKEN_KEY] === 'string' ? (local[TOKEN_KEY] as string) : null;
  const view = session[VIEW_KEY] as View | undefined;
  for (const w of Array.isArray(view?.windows) ? view.windows : []) {
    // Read back through the same parser as a live state.
    const m = parseServerMessage(JSON.stringify({ t: 'state', window: w }));
    if (m?.t === 'state') windows.set(m.window.id, m.window);
  }
}

const ready = restore().then(async () => {
  await scan();
  // Windows that did not come back closed while the worker was stopped.
  for (const id of [...windows.keys()]) if (!live.has(id)) dropWindow(id);
  await save();
});

void chrome.alarms.create(SCAN_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === SCAN_ALARM) void ready.then(scan);
});
setInterval(() => {
  for (const c of conns.values()) if (c.ws.readyState === WebSocket.OPEN && c.windowId) c.ws.send(JSON.stringify({ t: 'ping' }));
  void ready.then(scan);
}, COMPANION_PING_MS);

// ---------------------------------------------------------------- connections

/** Open a connection that starts with `first`; `settled` gets its first reply, or null when it closed without one. */
function open(port: number, first: object, settled: (m: ServerMessage | null) => void = () => {}): Conn {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const conn: Conn = { port, ws, windowId: null };
  conns.set(port, conn);
  let replied = false;
  const settle = (m: ServerMessage | null) => {
    if (replied) return;
    replied = true;
    settled(m);
  };
  ws.onopen = () => ws.send(JSON.stringify(first));
  ws.onmessage = (e) => {
    const m = typeof e.data === 'string' ? parseServerMessage(e.data) : null;
    if (!m) return;
    // A connection closed by closeAll may still deliver what was in flight.
    if (conns.get(port) === conn) onMessage(conn, m);
    settle(m);
  };
  ws.onclose = () => {
    if (conns.get(port) === conn) conns.delete(port);
    if (conn.windowId) {
      dropWindow(conn.windowId);
      void save();
    }
    settle(null);
  };
  return conn;
}

/** Say hello on every port without a connection; resolves when each attempt answered or failed. */
function scan(): Promise<void> {
  const t = token;
  if (!t) return Promise.resolve();
  const attempts = COMPANION_PORTS.filter((p) => !conns.has(p)).map(
    (port) => new Promise<void>((resolve) => open(port, { t: 'hello', v: COMPANION_PROTOCOL, token: t }, () => resolve())),
  );
  return Promise.all(attempts).then(() => undefined);
}

function closeAll(): void {
  for (const c of conns.values()) {
    // Its close arrives later, maybe after a new connection reported the same window.
    c.windowId = null;
    c.ws.close();
  }
  conns.clear();
  for (const id of [...windows.keys()]) dropWindow(id);
}

function onMessage(conn: Conn, m: ServerMessage): void {
  switch (m.t) {
    case 'paired':
      token = m.token;
      void chrome.storage.local.set({ [TOKEN_KEY]: m.token });
      return;
    case 'state': {
      if (conn.windowId && conn.windowId !== m.window.id) dropWindow(conn.windowId);
      conn.windowId = m.window.id;
      live.add(m.window.id);
      const prev = windows.get(m.window.id) ?? null;
      windows.set(m.window.id, m.window);
      notices(prev, m.window);
      void save();
      return;
    }
    case 'refused':
      // VS Code forgot this browser ("Disconnect Chrome Companions"): pair again.
      if (m.reason === 'token' && conn.windowId === null) void forget();
      return;
    case 'pong':
      return;
  }
}

function dropWindow(id: string): void {
  const prev = windows.get(id) ?? null;
  windows.delete(id);
  live.delete(id);
  notices(prev, null);
}

function connFor(windowId: string): Conn | undefined {
  for (const c of conns.values()) if (c.windowId === windowId && c.ws.readyState === WebSocket.OPEN) return c;
  return undefined;
}

// ---------------------------------------------------------------- what the user sees

async function save(): Promise<void> {
  const view: View = { paired: token !== null, windows: [...windows.values()] };
  await chrome.storage.session.set({ [VIEW_KEY]: view });
  const waiting = attentionCount(windows.values());
  await chrome.action.setBadgeBackgroundColor({ color: '#e8743b' });
  await chrome.action.setBadgeText({ text: waiting ? String(waiting) : '' });
  await chrome.action.setTitle({
    title: !token ? msg('titleUnpaired') : !windows.size ? msg('titleNoWindow') : waiting ? msg('titleWaiting', String(waiting)) : msg('titleIdle'),
  });
}

function notices(prev: CompanionWindow | null, next: CompanionWindow | null): void {
  const plan = planNotices(prev, next);
  for (const id of plan.clear) void chrome.notifications.clear(id);
  for (const n of plan.show) void notify(n);
}

function stateLabel(state: string): string {
  return msg(`state_${state}`);
}

async function notify(n: Notice): Promise<void> {
  const where = windows.get(n.windowId)?.name ?? '';
  if (n.kind === 'permission') {
    const p = n.permission;
    await chrome.notifications.create(n.id, {
      type: 'basic',
      iconUrl: ICON,
      title: `${p.title} · ${p.project}`,
      message: p.detail ? `${p.tool}: ${p.detail}` : p.tool,
      contextMessage: p.conflict ?? stateLabel('permission'),
      buttons: [{ title: msg('allow') }, { title: msg('deny') }],
      requireInteraction: true,
      priority: 2,
    });
    return;
  }
  const p = n.pane;
  await chrome.notifications.create(n.id, {
    type: 'basic',
    iconUrl: ICON,
    title: `${p.title} · ${p.project}`,
    message: p.alarm ?? stateLabel(p.state),
    contextMessage: where,
    priority: 1,
  });
}

// ---------------------------------------------------------------- actions

function decide(windowId: string, id: string, decision: CompanionDecision): void {
  connFor(windowId)?.ws.send(JSON.stringify({ t: 'decide', id, decision }));
  void chrome.notifications.clear(`permission|${windowId}|${id}`);
}

/** Show a pane: VS Code selects it; when the window is not in front, the OS brings it there. */
async function show(windowId: string, key: string): Promise<void> {
  const w = windows.get(windowId);
  connFor(windowId)?.ws.send(JSON.stringify({ t: 'focus', key }));
  if (!w || w.focused || !w.scheme) return;
  const hash = new URLSearchParams({ scheme: w.scheme, pane: key }).toString();
  await chrome.tabs.create({ url: `${chrome.runtime.getURL('open.html')}#${hash}` });
}

function browserName(): string {
  const brands = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands ?? [];
  return brands.find((b) => !/Not.?A.?Brand|Chromium/i.test(b.brand))?.brand ?? 'Chrome';
}

async function pair(input: string): Promise<PairResult> {
  const code = normalizePairingCode(input);
  if (!code) return { ok: false, reason: 'format' };
  // Pairing again replaces the token; connections that used the old one go.
  closeAll();
  const replies = await Promise.all(
    COMPANION_PORTS.map((port) => new Promise<ServerMessage | null>((resolve) => open(port, { t: 'pair', v: COMPANION_PROTOCOL, code, name: browserName() }, resolve))),
  );
  await save();
  if (replies.some((m) => m?.t === 'paired')) {
    await scan();
    return { ok: true };
  }
  if (replies.some((m) => m?.t === 'refused' && m.reason === 'version')) return { ok: false, reason: 'version' };
  if (replies.some((m) => m?.t === 'refused')) return { ok: false, reason: 'code' };
  return { ok: false, reason: 'nowindow' };
}

async function forget(): Promise<void> {
  token = null;
  await chrome.storage.local.remove(TOKEN_KEY);
  closeAll();
  await save();
}

async function onRequest(r: PopupRequest): Promise<unknown> {
  switch (r.t) {
    case 'pair':
      return pair(r.code);
    case 'decide':
      return decide(r.windowId, r.id, r.decision);
    case 'show':
      return show(r.windowId, r.key);
    case 'forget':
      return forget();
    case 'scan':
      return scan();
  }
}

chrome.runtime.onMessage.addListener((m, _sender, sendResponse) => {
  void ready.then(() => onRequest(m as PopupRequest)).then(sendResponse, () => sendResponse(undefined));
  return true;
});

chrome.notifications.onButtonClicked.addListener((id, index) => {
  const ref = parseNoticeId(id);
  if (ref?.kind === 'permission') void ready.then(() => decide(ref.windowId, ref.id, index === 0 ? 'allow' : 'deny'));
});

chrome.notifications.onClicked.addListener((id) => {
  const ref = parseNoticeId(id);
  if (!ref) return;
  void chrome.notifications.clear(id);
  void ready.then(() => {
    const key = ref.kind === 'pane' ? ref.key : windows.get(ref.windowId)?.permissions.find((p) => p.id === ref.id)?.paneKey;
    if (key) return show(ref.windowId, key);
  });
});

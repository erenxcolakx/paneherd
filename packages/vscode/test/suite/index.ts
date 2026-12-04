// Integration tests that run inside a real VS Code window (see test/run.mjs).
// Panes run test/fake-claude, which fires hooks through the exact curl command
// the extension writes; one optional test drives the real claude CLI.

import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { COMPANION_PROTOCOL, WS_OPCODE, WsReader, encodeFrame, paneColor, parsePaneRecords, parseServerMessage, type ServerMessage } from '@paneherd/core';
import type { PaneherdApi } from '../../src/extension.ts';
import type { Pane } from '../../src/paneManager.ts';

type Case = { name: string; fn: () => Promise<void>; skip?: string };
const cases: Case[] = [];
const test = (name: string, fn: () => Promise<void>, skip?: string) => cases.push({ name, fn, skip });

let api: PaneherdApi;
let ws: string;

/** `label` can be a function, for a message that describes the state at the timeout. */
async function waitFor(pred: () => boolean, label: string | (() => string), timeout = 20_000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for: ${typeof label === 'function' ? label() : label}`);
}

type LogEntry = { data?: string; busy?: boolean; hook?: string; code?: number; stdout?: string; statusLine?: string; started?: boolean; args?: string[]; exit?: number; env?: Record<string, string | null> };

function logOf(p: Pane): LogEntry[] {
  const file = path.join(p.cwd, `fake-${p.launchSessionId}.log`);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** Processes still running a session, for failure diagnostics. */
function aliveProcesses(sessionId: string): string {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${sessionId}*' } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`;
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim().replace(/\s+/g, ' ');
  } catch (err) {
    return `unknown: ${String(err)}`;
  }
}

function typed(p: Pane): string {
  return logOf(p).filter((e) => e.data !== undefined).map((e) => e.data).join('');
}

/** Groups that show at least one Paneherd terminal, and how many each holds. */
function terminalGroups(): number[] {
  const ours = new Set(api.panes.panes.map((p) => p.terminal.name));
  return vscode.window.tabGroups.all
    .map((g) => g.tabs.filter((t) => t.input instanceof vscode.TabInputTerminal && ours.has(t.label)).length)
    .filter((n) => n > 0);
}

const newSession = (cwd = ws) => vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd });
const live = () => api.panes.panes.filter((p) => p.status.state !== 'exited');
const hooksOf = (p: Pane, event: string) => logOf(p).filter((e) => e.hook === event);

/** Type a line into the fake CLI and press Enter, as broadcast does. */
function send(p: Pane, text: string): void {
  p.terminal.sendText(text, false);
  setTimeout(() => p.terminal.sendText('\r', false), 150);
}

/** Send a line; `ended` waits for the Stop that ends its turn, so the next turn cannot race it. */
function turn(p: Pane, text: string): { ended(): Promise<LogEntry> } {
  const stops = hooksOf(p, 'Stop').length;
  send(p, text);
  return { ended: () => nextHook(p, 'Stop', stops) };
}

/** The hookSpecificOutput a decision hook printed, or null for no decision. */
function output(e: LogEntry | undefined): Record<string, any> | null {
  if (!e?.stdout) return null;
  return JSON.parse(e.stdout).hookSpecificOutput;
}

/** What a pane was typed and the hooks it fired last, for a timeout message. */
function paneTail(p: Pane): string {
  const hooks = logOf(p).filter((e) => e.hook).slice(-4).map((e) => `${e.hook}:${e.code}`);
  return `${p.status.state}, typed ...${JSON.stringify(typed(p).slice(-60))}, last hooks [${hooks.join(' ')}]`;
}

async function pendingFor(p: Pane) {
  await waitFor(() => api.inbox.items.some((i) => i.paneKey === p.key), () => `prompt in the inbox (${paneTail(p)})`);
  return api.inbox.items.find((i) => i.paneKey === p.key)!;
}

/** Wait until the pane logs one more `event` than it had, and return that entry. */
async function nextHook(p: Pane, event: string, before: number): Promise<LogEntry> {
  await waitFor(() => hooksOf(p, event).length > before, () => `${event} answered (${paneTail(p)})`);
  return hooksOf(p, event)[before]!;
}

/** A Chrome companion as the browser extension connects: a WebSocket from an extension origin. */
function companionClient(port: number) {
  const socket = net.connect(port, '127.0.0.1');
  socket.write(
    [
      'GET / HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      `Origin: chrome-extension://${'e'.repeat(32)}`,
      '',
      '',
    ].join('\r\n'),
  );
  const reader = new WsReader(1 << 22, false);
  const got: (ServerMessage | 'closed')[] = [];
  let head: Buffer | null = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    if (head) {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      chunk = head.subarray(end + 4);
      head = null;
    }
    for (const ev of reader.push(chunk)) if (ev.kind === 'text') got.push(parseServerMessage(ev.text)!);
  });
  socket.on('close', () => got.push('closed'));
  socket.on('error', () => {});
  return {
    send: (m: object) => socket.write(encodeFrame(WS_OPCODE.text, JSON.stringify(m), true)),
    /** The first message (from the start) that matches, consuming it and those before it. */
    async until<T extends ServerMessage | 'closed'>(pred: (m: ServerMessage | 'closed') => m is T, label: string): Promise<T> {
      await waitFor(() => got.some(pred), label);
      const i = got.findIndex(pred);
      return got.splice(0, i + 1)[i] as T;
    },
    end: () => socket.destroy(),
  };
}
const isState = (m: ServerMessage | 'closed'): m is Extract<ServerMessage, { t: 'state' }> => m !== 'closed' && m.t === 'state';

// ---------------------------------------------------------------------------

test('opens panes as editor-area terminals in a grid; curl hooks report Ready with the launch session id', async () => {
  for (let i = 0; i < 4; i++) assert.ok(await newSession(), `pane ${i + 1} opened`);
  await waitFor(() => api.panes.panes.length === 4 && api.panes.panes.every((p) => p.status.state === 'ready'), 'four panes ready');
  for (const p of api.panes.panes) {
    assert.equal(p.status.sessionId, p.launchSessionId);
    assert.equal(p.status.attention, false);
    const started = logOf(p).find((e) => e.started)!;
    assert.equal(started.env!.PANEHERD_PANE, p.key);
    assert.equal(started.env!.CLAUDECODE, null, 'parent-session variables are not inherited');
    // The server sees the event before curl exits and the fake logs it.
    await waitFor(() => hooksOf(p, 'SessionStart').length > 0, 'SessionStart logged');
    assert.equal(hooksOf(p, 'SessionStart')[0]!.code, 0, 'curl exited cleanly');
  }
  assert.deepEqual(terminalGroups(), [1, 1, 1, 1]);
});

test('broadcast pastes multi-line text once, presses Enter, and hooks drive Working -> Your turn', async () => {
  assert.equal(api.license.entitlements.permissionInbox, true, 'every feature is on without a key');
  const [a, b, c] = api.panes.panes;
  const sent = await vscode.commands.executeCommand('paneherd.broadcast', { keys: [a!.key, b!.key], text: 'hello\nworld' });
  assert.equal(sent, 2);
  await waitFor(() => [a!, b!].every((p) => p.status.state === 'finished' && p.status.attention), 'both finished with attention');
  for (const p of [a!, b!]) {
    const text = typed(p);
    assert.match(text, /^\x1b\[200~hello[\r\n]world\x1b\[201~\r$/, JSON.stringify(text));
  }
  assert.equal(typed(c!), '', 'unselected panes get nothing');
  assert.equal(c!.status.state, 'ready');
  assert.match(api.statusBarText(), /2/);
  api.panes.focus(a!.key);
  assert.equal(a!.status.attention, false);
  assert.equal(b!.status.attention, true);
  assert.equal(api.panes.nextWaiting()?.key, b!.key);
});

test('single-line broadcast is typed without paste markers', async () => {
  const d = api.panes.panes[3]!;
  assert.equal(await vscode.commands.executeCommand('paneherd.broadcast', { keys: [d.key], text: 'one line' }), 1);
  await waitFor(() => d.status.state === 'finished', 'pane finished');
  assert.equal(typed(d), 'one line\r');
});

test('a slash command gets one Enter: no prompt is reported, and another Enter would pick in its menu', async () => {
  const d = api.panes.panes[3]!;
  assert.equal(api.panes.broadcast([d.key], '/model'), 1);
  await waitFor(() => typed(d).endsWith('/model\r'), 'typed and entered');
  await new Promise((r) => setTimeout(r, 6000));
  assert.equal(typed(d), 'one line\r/model\r');
  assert.equal(d.status.state, 'finished');
});

test('license keys: garbage is rejected, and every feature is on without a key', async () => {
  assert.equal(await vscode.commands.executeCommand('paneherd.enterLicense', 'PH1.not.valid'), false);
  const e = api.license.entitlements;
  assert.deepEqual([e.permissionInbox, e.conflictGuard, e.paneBudget, e.taskQueue, e.orchestration, e.usageForecast], [true, true, true, true, true, true]);
});

test('a 5th pane opens into a 3+2 grid on any plan', async () => {
  assert.ok(await newSession());
  await waitFor(() => live().length === 5 && api.panes.panes.every((p) => p.status.state !== 'starting'), 'fifth pane ready');
  assert.deepEqual(terminalGroups(), [1, 1, 1, 1, 1]);
});

test('permission inbox: the prompt waits for the sidebar; Allow reaches Claude and the tool runs', async () => {
  const p = live()[0]!;
  const prompts = hooksOf(p, 'PermissionRequest').length;
  const posts = hooksOf(p, 'PostToolUse').length;
  const t = turn(p, 'perm Bash npm install');
  const item = await pendingFor(p);
  assert.deepEqual(item.call, { name: 'Bash', input: { command: 'npm install' } });
  assert.equal(p.status.state, 'permission');
  assert.equal(hooksOf(p, 'PermissionRequest').length, prompts, 'the hook is still waiting');
  assert.ok(api.inbox.decide(item.id, 'allow'));
  assert.deepEqual(output(await nextHook(p, 'PermissionRequest', prompts)), { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } });
  await nextHook(p, 'PostToolUse', posts);
  assert.equal(api.inbox.items.length, 0);
  assert.equal(api.inbox.decide(item.id, 'deny'), false, 'a settled prompt takes no second answer');
  await t.ended();
});

test('permission inbox: Always applies the offered rules, Deny tells Claude, Terminal gives no decision', async () => {
  const p = live()[0]!;
  let n = hooksOf(p, 'PermissionRequest').length;
  const posts = hooksOf(p, 'PostToolUse').length;

  let t = turn(p, 'perm Bash rm -rf build');
  api.inbox.decide((await pendingFor(p)).id, 'always');
  assert.deepEqual(output(await nextHook(p, 'PermissionRequest', n++))?.decision, {
    behavior: 'allow',
    updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm -rf build' }], behavior: 'allow', destination: 'localSettings' }],
  });
  await t.ended();

  t = turn(p, 'perm Bash rm -rf /');
  api.inbox.decide((await pendingFor(p)).id, 'deny');
  const denied = output(await nextHook(p, 'PermissionRequest', n++))?.decision;
  assert.equal(denied?.behavior, 'deny');
  assert.match(denied?.message, /Paneherd/);
  await t.ended();

  t = turn(p, 'perm Bash ls');
  api.inbox.decide((await pendingFor(p)).id, 'terminal');
  assert.equal((await nextHook(p, 'PermissionRequest', n++)).stdout, '');
  await t.ended();
  assert.equal(hooksOf(p, 'PostToolUse').length, posts + 1, 'only the allowed call ran');
});

test('permission inbox: a plan is approved with its own input, with edits accepted, or sent back with a note', async () => {
  const p = live()[0]!;
  let n = hooksOf(p, 'PermissionRequest').length;
  const plan = '# Plan: add a limiter\n\n1. Add the middleware';

  let t = turn(p, 'plan # Plan: add a limiter\\n\\n1. Add the middleware');
  const item = await pendingFor(p);
  const shown = api.state().permissions.find((x) => x.id === item.id);
  assert.equal(shown?.plan, plan);
  assert.equal(shown?.detail, 'Plan: add a limiter');
  api.inbox.decide(item.id, 'allow');
  // A plain allow is ignored for a plan: it must carry the plan back as its input.
  assert.deepEqual(output(await nextHook(p, 'PermissionRequest', n++))?.decision, { behavior: 'allow', updatedInput: { plan } });
  await t.ended();

  t = turn(p, 'plan # Plan: add a limiter\\n\\n1. Add the middleware');
  api.inbox.decide((await pendingFor(p)).id, 'always');
  assert.deepEqual(output(await nextHook(p, 'PermissionRequest', n++))?.decision, {
    behavior: 'allow',
    updatedInput: { plan },
    updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
  });
  await t.ended();

  t = turn(p, 'plan # Plan: add a limiter\\n\\n1. Add the middleware');
  api.inbox.decide((await pendingFor(p)).id, 'deny', 'Keep the old API');
  const denied = output(await nextHook(p, 'PermissionRequest', n++))?.decision;
  assert.equal(denied?.behavior, 'deny');
  assert.match(denied?.message, /Keep the old API$/);
  await t.ended();
});

test('permission inbox: a prompt answered in the terminal leaves the inbox without a decision', async () => {
  const p = live()[1]!;
  const n = hooksOf(p, 'PermissionRequest').length;
  const t = turn(p, 'permterm Bash git push');
  await pendingFor(p);
  assert.equal((await nextHook(p, 'PermissionRequest', n)).stdout, '');
  assert.equal(api.inbox.items.length, 0);
  await t.ended();
});

test('Chrome companion: pairs with the code the command gives, sees the panes, answers a prompt and shows a pane; Disconnect forgets it', async () => {
  const code = await vscode.commands.executeCommand<string>('paneherd.pairCompanion', { show: false });
  assert.match(code, /^[A-Z2-9]{6}$/);
  const port = api.companion.port;
  assert.ok(port, 'listening');
  const browser = companionClient(port);
  browser.send({ t: 'pair', v: COMPANION_PROTOCOL, code, name: 'e2e' });
  await browser.until((m): m is Extract<ServerMessage, { t: 'paired' }> => m !== 'closed' && m.t === 'paired', 'paired');
  const first = await browser.until(isState, 'first state');
  assert.equal(first.window.scheme, vscode.env.uriScheme);
  assert.equal(first.window.plan, 'pro');
  assert.deepEqual(
    first.window.panes.map((x) => x.key),
    live().map((x) => x.key),
  );

  const p = live()[0]!;
  const prompts = hooksOf(p, 'PermissionRequest').length;
  const t = turn(p, 'perm Bash npm ci');
  const item = await pendingFor(p);
  const asked = await browser.until((m): m is Extract<ServerMessage, { t: 'state' }> => isState(m) && m.window.permissions.some((x) => x.id === item.id), 'the prompt reaches the browser');
  assert.deepEqual(
    asked.window.permissions.map((x) => [x.tool, x.detail, x.paneKey]),
    [['Bash', 'npm ci', p.key]],
  );
  assert.equal(asked.window.panes.find((x) => x.key === p.key)?.state, 'permission');
  browser.send({ t: 'decide', id: item.id, decision: 'allow' });
  assert.deepEqual(output(await nextHook(p, 'PermissionRequest', prompts)), { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } });
  await t.ended();

  const other = live()[1]!;
  browser.send({ t: 'focus', key: other.key });
  await waitFor(() => vscode.window.activeTerminal === other.terminal, 'the pane shown');

  await vscode.commands.executeCommand('paneherd.unpairCompanion');
  await browser.until((m): m is 'closed' => m === 'closed', 'disconnected');
  assert.equal(api.companion.port, null);
});

test('conflict guard: editing a file another pane just changed asks first, once', async () => {
  const [a, b] = live();
  const file = path.join(ws, 'shared.ts');
  const aPre = hooksOf(a!, 'PreToolUse').length;
  let t = turn(a!, `edit ${file}`);
  assert.equal((await nextHook(a!, 'PreToolUse', aPre)).stdout, '', 'the first writer is not stopped');
  await t.ended();

  const bPre = hooksOf(b!, 'PreToolUse').length;
  const bPosts = hooksOf(b!, 'PostToolUse').length;
  // Windows paths compare without case.
  t = turn(b!, `edit ${process.platform === 'win32' ? file.toUpperCase() : file}`);
  const ask = output(await nextHook(b!, 'PreToolUse', bPre));
  assert.equal(ask?.permissionDecision, 'ask');
  assert.match(ask?.permissionDecisionReason, /shared\.ts/i);
  const item = await pendingFor(b!);
  assert.match(item.conflict ?? '', /shared\.ts/i, 'the inbox says why');
  api.inbox.decide(item.id, 'allow');
  await nextHook(b!, 'PostToolUse', bPosts);
  await t.ended();

  t = turn(b!, `edit ${file}`);
  assert.equal((await nextHook(b!, 'PreToolUse', bPre + 1)).stdout, '', 'b wrote it last: no more asking');
  await t.ended();
});

test('usage limits: a pane status line reports the account limits; a folder with its own status line keeps it', async () => {
  const p = live()[0]!;
  const settings = JSON.parse(readFileSync(path.join(api.storageDir, 'panes', p.key, 'settings.json'), 'utf8'));
  assert.equal(settings.statusLine?.type, 'command');
  await turn(p, 'usage 42 13').ended();
  await waitFor(() => api.usage()?.fiveHour?.usedPercent === 42, 'usage reported');
  assert.equal(api.usage()!.sevenDay!.usedPercent, 13);
  assert.ok(api.usage()!.fiveHour!.resetsAt! > Date.now());
  // The only transcript spending in this window is this pane's, so it gets all 42 points.
  await waitFor(() => Math.round(api.forecast()?.bySession.get(api.panes.currentSessionId(p)) ?? 0) === 42, 'pane share of the session limit');
  const f = api.forecast()!;
  assert.ok(f.limitAt !== null || f.atReset !== null, 'a forecast');

  const own = path.join(ws, 'own-statusline');
  mkdirSync(path.join(own, '.claude'), { recursive: true });
  writeFileSync(path.join(own, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo mine' } }));
  const key = await newSession(own);
  assert.ok(key);
  const q = api.panes.get(key)!;
  await waitFor(() => q.status.state === 'ready', 'pane in a folder with its own status line');
  assert.equal(JSON.parse(readFileSync(path.join(api.storageDir, 'panes', key, 'settings.json'), 'utf8')).statusLine, undefined);
  api.panes.close(key);
  await waitFor(() => !api.panes.get(key), 'pane closed');
});

test('alarms: the same failing call repeated is flagged as a loop; a new prompt clears it', async () => {
  const p = live()[0]!;
  send(p, 'loop');
  await waitFor(() => p.activity.alarm?.kind === 'loop', 'loop alarm');
  assert.equal(p.activity.alarm!.tool, 'Bash');
  assert.equal(p.status.state, 'working');
  await turn(p, 'carry on').ended();
  assert.equal(p.activity.alarm, null);
});

const queuePrompt = (keys: string[], text: string) => vscode.commands.executeCommand<string | undefined>('paneherd.queue', { keys, text });

test('task queue: a busy pane takes its queued prompts one at a time, each once the turn before has ended', async () => {
  const p = live()[0]!;
  const t = turn(p, 'sleep 1500');
  await waitFor(() => p.status.state === 'working', 'pane busy');
  assert.ok(await queuePrompt([p.key], 'queued one'));
  assert.ok(await queuePrompt([p.key], 'queued two'));
  assert.equal(api.queue.countFor(p.key), 2);
  await t.ended();
  await waitFor(() => api.queue.items.length === 0, 'both queued prompts taken');
  await waitFor(() => p.status.state === 'finished', 'last queued turn finished');

  const data = logOf(p).filter((e) => e.data !== undefined);
  let from = -1;
  data.forEach((e, i) => {
    if (e.data!.includes('sleep')) from = i;
  });
  const after = data.slice(from + 1);
  assert.equal(after.map((e) => e.data).join(''), '\rqueued one\rqueued two\r');
  assert.ok(
    after.every((e) => !e.busy),
    `typed only while no turn was running: ${JSON.stringify(after)}`,
  );
});

test('task queue: a prompt for several panes goes to the first free one; Pause holds the queue; a task whose panes closed waits to be removed', async () => {
  const [a, b, c] = live();
  const t = turn(a!, 'sleep 4000');
  await waitFor(() => a!.status.state === 'working', 'a busy');
  assert.ok(['ready', 'finished'].includes(b!.status.state), `b is free: ${b!.status.state}`);
  assert.ok(await queuePrompt([a!.key, b!.key], 'shared task'));
  await waitFor(() => api.queue.items.length === 0, 'taken');
  assert.match(typed(b!), /shared task\r$/);
  assert.doesNotMatch(typed(a!), /shared task/);
  await waitFor(() => b!.status.state === 'finished', 'b done');

  api.queue.setPaused(true);
  assert.ok(await queuePrompt([b!.key], 'held task'));
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(api.queue.items[0]?.state, 'waiting');
  assert.doesNotMatch(typed(b!), /held task/);
  api.queue.setPaused(false);
  await waitFor(() => api.queue.items.length === 0, 'taken after Resume');
  assert.match(typed(b!), /held task\r$/);

  turn(c!, 'sleep 4000');
  await waitFor(() => c!.status.state === 'working', 'c busy');
  const orphan = await queuePrompt([c!.key], 'orphan task');
  api.panes.close(c!.key);
  await waitFor(() => !api.panes.get(c!.key), 'c closed');
  assert.deepEqual(
    api.queue.items.map((x) => [x.id, x.paneKeys.length, x.state]),
    [[orphan, 0, 'waiting']],
  );
  assert.ok(api.queue.remove(orphan!));
  assert.equal(api.queue.items.length, 0);
  await t.ended();
});

test('closing a pane removes it and its settings file; Arrange re-grids the rest', async () => {
  const victim = api.panes.panes[1]!;
  const settings = path.join(api.storageDir, 'panes', victim.key, 'settings.json');
  assert.ok(existsSync(settings));
  api.panes.close(victim.key);
  await waitFor(() => !api.panes.get(victim.key), 'pane removed');
  await waitFor(() => !existsSync(settings), 'settings file deleted');
  await vscode.commands.executeCommand('paneherd.arrange');
  const n = api.panes.panes.length;
  assert.deepEqual(terminalGroups(), Array(n).fill(1));
  assert.equal(vscode.window.tabGroups.all.length, n);
});

test('Restart relaunches a pane in place under the same session id', async () => {
  const p = api.panes.panes[0]!;
  const position = api.panes.panes.indexOf(p);
  const old = p.terminal;
  const r = await api.panes.restart(p.key);
  assert.ok(r.ok);
  assert.notEqual(p.terminal, old);
  await waitFor(() => p.status.state === 'ready', 'restarted pane ready');
  await waitFor(() => old.exitStatus !== undefined, 'old process gone');
  assert.equal(api.panes.panes.indexOf(p), position);
  assert.equal(logOf(p).filter((e) => e.started).length, 2, 'same session id launched again');
});

test('a new pane is named after its first prompt: its tab takes that name, then the pencil name, but keeps one the user gave it', async () => {
  const r = await api.panes.open({ cwd: ws });
  assert.ok(r.ok);
  const p = (r as { pane: Pane }).pane;
  const project = path.basename(ws);
  try {
    assert.equal(p.terminal.name, project);
    await waitFor(() => vscode.window.activeTerminal === p.terminal && p.status.state === 'ready', 'active and ready');
    await turn(p, 'fix the login form').ended();
    await waitFor(() => p.terminal.name === `fix the login form · ${project}`, 'tab named after the prompt');

    api.panes.setStyle(p.key, { ...p.style, name: 'Login' });
    await waitFor(() => p.terminal.name === `Login · ${project}`, 'tab takes the pencil name while the pane runs');
    assert.equal(p.launchedStyle.name, 'Login', 'the sidebar no longer waits for a restart');

    await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: 'mine' });
    await waitFor(() => p.terminal.name === 'mine', 'renamed by the user');
    api.panes.setStyle(p.key, { ...p.style, name: 'Other' });
    await new Promise((res) => setTimeout(res, 1_000));
    assert.equal(p.terminal.name, 'mine', "the user's own tab name stays");
  } finally {
    await closeAndWait(p);
  }
});

test('a CLI that exits, cleanly or not, leaves the grid', async () => {
  const [clean, crash] = api.panes.panes.filter((x) => x.status.state !== 'exited');
  clean!.terminal.sendText('\x03', false); // fake CLI: SessionEnd hook, then exit 0
  crash!.terminal.sendText('\x04', false); // fake CLI: exit 3 without any hook
  try {
    await waitFor(() => !api.panes.get(clean!.key) && !api.panes.get(crash!.key), 'both panes removed');
  } catch (err) {
    const lateFrom = Date.now();
    const late = await waitFor(() => !api.panes.get(clean!.key) && !api.panes.get(crash!.key), 'late', 40_000).then(
      () => `removed ${Math.round((Date.now() - lateFrom) / 1000)}s after the timeout`,
      () => `still there 40s after the timeout; terminal listed: ${vscode.window.terminals.includes(crash!.terminal)}`,
    );
    const left = [['clean', clean!], ['crash', crash!]].filter(([, p]) => api.panes.get((p as Pane).key)).map(([role, p]) => ({ role, state: (p as Pane).status.state, exitStatus: (p as Pane).terminal.exitStatus, log: logOf(p as Pane).map((e) => (e.started ? 'started' : e.hook ? 'hook:' + e.hook : e.exit !== undefined ? 'exit:' + e.exit : JSON.stringify(e.data))), alive: aliveProcesses((p as Pane).launchSessionId) }));
    throw new Error(`${(err as Error).message}; ${late}; still in the grid: ${JSON.stringify(left)}`);
  }
  assert.equal(logOf(clean!).find((e) => e.hook === 'SessionEnd')?.code, 0);
});

test('Arrange distributes six Paneherd webviews on the first click', async () => {
  const settings = vscode.workspace.getConfiguration('paneherd');
  const config = vscode.ConfigurationTarget.Global;
  const previous = settings.inspect<string>('terminal')?.globalValue;
  const codexPath = settings.inspect<string>('codexPath')?.globalValue;
  await settings.update('terminal', 'paneherd', config);
  const opened: Pane[] = [];
  const isPane = (tab: vscode.Tab) => tab.input instanceof vscode.TabInputWebview &&
    tab.input.viewType.endsWith('paneherd.pane');
  try {
    await settings.update('codexPath', process.env.PANEHERD_FAKE_CODEX, config);
    for (let i = 0; i < 6; i++) {
      const agent = i % 2 === 0 ? 'claude' : 'codex';
      const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: ws, agent });
      assert.ok(key, agent + ' pane opened');
      const pane = api.panes.get(key);
      assert.ok(pane);
      assert.equal(pane.agent, agent);
      opened.push(pane);
    }
    await vscode.commands.executeCommand('vscode.setEditorLayout', { groups: [{}] });
    await waitFor(() => vscode.window.tabGroups.all.some((group) => group.tabs.filter(isPane).length === 6), 'six tabs stacked');
    await vscode.commands.executeCommand('paneherd.arrange');
    const groups = vscode.window.tabGroups.all.filter((group) => group.tabs.some(isPane));
    assert.deepEqual(groups.map((group) => group.tabs.filter(isPane).length), [1, 1, 1, 1, 1, 1]);
  } finally {
    for (const pane of opened) api.panes.close(pane.key);
    await settings.update('codexPath', codexPath, config);
    await settings.update('terminal', previous, config);
  }
});

test("Paneherd's own terminal: a pane runs in a webview over a pty, with hooks, broadcast, its header, Restart and exits as in a VS Code terminal", async () => {
  const cfg = () => vscode.workspace.getConfiguration('paneherd');
  await cfg().update('terminal', 'paneherd', vscode.ConfigurationTarget.Global);
  const ours = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith('paneherd.pane'));
  type Header = { name: string; agent: string; project: string | null; badge: { label: string; tone: string } | null };
  const header = (p: Pane) => (p.surface as unknown as { header: Header | null }).header;
  const opened: Pane[] = [];
  // The Claude Code extension's lock file for this window's folder: its port reaches the pane (IDE link).
  const ideDir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'ide');
  mkdirSync(ideDir, { recursive: true });
  const lock = path.join(ideDir, '54321.lock');
  writeFileSync(lock, JSON.stringify({ pid: 1, workspaceFolders: [ws], ideName: 'Visual Studio Code', transport: 'ws' }));
  try {
    const before = ours().length;
    const r = await api.panes.open({ cwd: ws });
    assert.ok(r.ok, r.ok ? '' : r.error);
    const p = (r as { pane: Pane }).pane;
    opened.push(p);
    assert.throws(() => p.terminal, /VS Code terminal/, 'no VS Code terminal behind it');
    await waitFor(() => ours().length === before + 1, () => `a webview tab of its own: ${JSON.stringify(vscode.window.tabGroups.all.flatMap((g) => g.tabs).map((t) => [t.label, (t.input as { viewType?: string } | undefined)?.viewType]))}`);
    await waitFor(() => p.status.state === 'ready', () => `ready through hooks (${paneTail(p)})`);
    await waitFor(() => p.pid !== null, 'process id known');
    const start = logOf(p).find((e) => e.started)!;
    assert.equal(start.env?.PANEHERD_PANE, p.key);
    assert.equal(start.env?.TERM_PROGRAM, 'vscode', 'looks like a VS Code terminal to the CLI');
    assert.equal(start.env?.ELECTRON_RUN_AS_NODE, null, "the extension host's own variables stay out");
    assert.equal(start.env?.CLAUDECODE, null);
    assert.equal(start.env?.CLAUDE_CODE_SSE_PORT, null, 'no IDE link by default: the extension would open the bottom panel on every prompt');
    assert.equal(start.env?.CLAUDE_CODE_AUTO_CONNECT_IDE, 'false', 'nor one the CLI makes itself from TERM_PROGRAM');
    await waitFor(() => header(p)?.badge?.tone === 'ok', () => `header shows Ready (${JSON.stringify(header(p))})`);
    assert.equal(header(p)!.agent, 'Claude Code');

    assert.equal(api.panes.broadcast([p.key], 'hello\nweb'), 1);
    await waitFor(() => p.status.state === 'finished', () => `turn finished (${paneTail(p)})`);
    assert.match(typed(p), /^\x1b\[200~hello[\r\n]web\x1b\[201~\r$/, JSON.stringify(typed(p)));
    await waitFor(() => p.surface.name === `hello · ${path.basename(ws)}`, () => `tab named after the prompt (${p.surface.name})`);

    const old = p.surface;
    assert.ok((await api.panes.restart(p.key)).ok);
    assert.notEqual(p.surface, old);
    await waitFor(() => !old.isOpen(), 'old tab closed');
    await waitFor(() => p.status.state === 'ready', 'restarted pane ready');
    await waitFor(() => ours().length === before + 1, 'still one tab');

    await cfg().update('claudeIdeIntegration', true, vscode.ConfigurationTarget.Global);
    const r2 = await api.panes.open({ cwd: ws });
    assert.ok(r2.ok);
    const crash = (r2 as { pane: Pane }).pane;
    opened.push(crash);
    await waitFor(() => crash.status.state === 'ready', 'second pane ready');
    const start2 = logOf(crash).find((e) => e.started)!;
    assert.equal(start2.env?.CLAUDE_CODE_SSE_PORT, '54321', "turned on: the Claude Code extension's port, as its own terminals get it");
    assert.equal(start2.env?.CLAUDE_CODE_AUTO_CONNECT_IDE, null);
    p.surface.sendText('\x03'); // fake CLI: SessionEnd, exit 0 -> the tab closes
    crash.surface.sendText('\x04'); // fake CLI: exit 3 -> the tab stays to be read, the pane leaves the grid
    await waitFor(() => !api.panes.get(p.key) && !api.panes.get(crash.key), 'both left the grid');
    await waitFor(() => !p.surface.isOpen(), 'clean exit closed its tab');
    assert.ok(crash.surface.isOpen(), 'a failed exit keeps its tab');
    crash.surface.dispose();
    await waitFor(() => ours().length === before, 'tabs gone');
  } finally {
    rmSync(lock, { force: true });
    await cfg().update('terminal', undefined, vscode.ConfigurationTarget.Global);
    await cfg().update('claudeIdeIntegration', undefined, vscode.ConfigurationTarget.Global);
    for (const p of opened) if (api.panes.get(p.key)) await closeAndWait(p);
  }
});

// ---------------------------------------------------------------------------
// Codex panes and pane styles

type CodexLog = { started?: boolean; args?: string[]; sessionId?: string; env?: { PANEHERD_PANE: string | null; port: boolean; token: boolean }; hook?: string; code?: number | null; stderr?: string; data?: string };

function codexLogOf(p: Pane): CodexLog[] {
  const file = path.join(p.cwd, `fake-codex-${p.key}.log`);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const codexHooksOf = (p: Pane, event: string) => codexLogOf(p).filter((e) => e.hook === event);
const codexStarts = (p: Pane) => codexLogOf(p).filter((e) => e.started);

async function useFakeCodex(): Promise<void> {
  await vscode.workspace.getConfiguration('paneherd').update('codexPath', process.env.PANEHERD_FAKE_CODEX, vscode.ConfigurationTarget.Global);
}

function folder(name: string): string {
  const dir = path.join(ws, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function newCodex(cwd: string): Promise<Pane> {
  const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newCodexSession', { cwd });
  assert.ok(key, 'codex pane opened');
  return api.panes.get(key)!;
}

async function closeAndWait(...panes: Pane[]): Promise<void> {
  for (const p of panes) api.panes.close(p.key);
  await waitFor(() => panes.every((p) => !api.panes.get(p.key)), 'panes closed');
}

/** Type a line into a pane's CLI and press Enter, as the user would. */
function send2(p: Pane, text: string): void {
  p.terminal.sendText(text, false);
  setTimeout(() => {
    // The pane may have been closed by then.
    if (api.panes.get(p.key)?.terminal === p.terminal) p.terminal.sendText('\r', false);
  }, 150);
}

const tabOptions = (p: Pane) => p.terminal.creationOptions as vscode.TerminalOptions;

test('Codex panes start with the same hook arguments every time, report status through them, and stay out of the inbox', async () => {
  await useFakeCodex();
  const a = await newCodex(folder('codex-a'));
  const b = await newCodex(folder('codex-b'));
  try {
    assert.equal(a.agent, 'codex');
    await waitFor(() => [a, b].every((p) => codexStarts(p).length === 1), 'both Codex processes started');
    // Codex reports its session with the first prompt, so nothing is known before that.
    assert.equal(a.tracked, false);
    send2(a, 'fix the flaky test');
    send2(b, 'look at the logs');
    await waitFor(() => [a, b].every((p) => p.tracked && p.status.state === 'finished'), 'both Codex panes report through their hooks');
    const [startA, startB] = [codexStarts(a)[0]!, codexStarts(b)[0]!];
    // Codex trusts a hook by its text, so nothing about the pane may be in it.
    assert.deepEqual(startA.args, startB.args);
    assert.equal(startA.args!.filter((x) => x === '-c').length, 7);
    assert.ok(!startA.args!.join(' ').includes(a.key));
    assert.deepEqual(startA.env, { PANEHERD_PANE: a.key, port: true, token: true });
    assert.deepEqual(startB.env, { PANEHERD_PANE: b.key, port: true, token: true });
    // The curl config file turned the environment into this pane's URL and token.
    const first = codexHooksOf(a, 'SessionStart')[0]!;
    assert.equal(first.code, 0, first.stderr);
    assert.equal(a.status.sessionId, startA.sessionId, "Codex's own session id");
    assert.notEqual(a.status.sessionId, a.launchSessionId);
    assert.notEqual(a.status.sessionId, b.status.sessionId);

    assert.equal(a.title, 'fix the flaky test', 'the first prompt names a Codex pane');
    assert.equal(b.title, 'look at the logs');

    // Permission requests are status only: Codex keeps its own prompt, and nothing waits in the inbox.
    api.panes.broadcast([a.key], 'perm');
    await waitFor(() => a.status.state === 'permission' && a.status.attention, 'permission state');
    assert.equal(api.inbox.items.length, 0);
    await waitFor(() => a.status.state === 'finished', 'turn finished after the prompt was answered in the terminal');

    // A subagent's SessionStart is not the pane's session.
    const id = a.status.sessionId;
    api.panes.broadcast([a.key], 'subagent');
    await waitFor(() => codexHooksOf(a, 'SessionStart').length === 2, 'subagent SessionStart delivered');
    await waitFor(() => a.status.state === 'finished', 'back to your turn');
    assert.equal(a.status.sessionId, id);

    // Restart resumes by the id Codex reported.
    const r = await api.panes.restart(a.key);
    assert.ok(r.ok);
    await waitFor(() => codexStarts(a).length === 2, 'relaunched');
    assert.deepEqual(codexStarts(a)[1]!.args!.slice(0, 2), ['resume', id]);
    send2(a, 'carry on');
    await waitFor(() => a.tracked && a.status.state === 'finished' && a.status.sessionId === id, 'resumed under the same id');
  } finally {
    await closeAndWait(a, b);
  }
});

test('handing a Claude pane over opens a Codex pane in the same folder and sends it the brief', async () => {
  await useFakeCodex();
  const opened = await api.panes.open({ cwd: ws });
  assert.ok(opened.ok, opened.ok ? '' : opened.error);
  const from = (opened as { pane: Pane }).pane;
  await waitFor(() => from.status.state === 'ready', () => `the Claude pane is ready (${paneTail(from)})`);
  const key = await vscode.commands.executeCommand<string | undefined>('paneherd.handoff', from.key, 'codex');
  assert.ok(key, 'a pane opened');
  const next = api.panes.get(key!)!;
  try {
    assert.equal(next.agent, 'codex');
    assert.equal(next.cwd, from.cwd, 'it starts in the same folder');
    assert.match(next.title ?? '', /→ Codex/);
    // The brief is typed once its prompt is ready; the turn that follows is the proof it was submitted.
    await waitFor(() => next.tracked && next.status.state === 'finished', 'the Codex pane took the brief');
    assert.equal(from.status.state === 'exited', false, 'the old pane is left as it was');
  } finally {
    await closeAndWait(next, from);
  }
});

test("task queue: Claude's 5-hour limit used up holds Claude panes' tasks until the window has room again", async () => {
  const ra = await api.panes.open({ cwd: ws });
  const rb = await api.panes.open({ cwd: ws });
  assert.ok(ra.ok && rb.ok);
  const a = (ra as { pane: Pane }).pane;
  const b = (rb as { pane: Pane }).pane;
  try {
    await waitFor(() => a.status.state === 'ready' && b.status.state === 'ready', 'both panes ready');
    await turn(a, 'usage 99 10').ended();
    await waitFor(() => api.usage()?.fiveHour?.usedPercent === 99, 'limit nearly used up');
    assert.ok(await queuePrompt([a.key], 'limit task'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(api.queue.items[0]?.state, 'waiting', 'held back though the pane is free');
    assert.notEqual(api.queue.holdUntil, null);
    assert.doesNotMatch(typed(a), /limit task/);
    // Any pane's report moves the account's window: with room again, the task goes.
    await turn(b, 'usage 10 10').ended();
    await waitFor(() => api.queue.items.length === 0, 'taken once the window had room');
    assert.match(typed(a), /limit task\r$/);
    assert.equal(api.queue.holdUntil, null);
  } finally {
    await closeAndWait(a, b);
  }
});

test('context meter: a large context shows on the pane, with advice while it is idle and its cache is warm; a small one shows nothing', async () => {
  const r = await api.panes.open({ cwd: ws });
  assert.ok(r.ok);
  const p = (r as { pane: Pane }).pane;
  const ctx = () => (api.state().panes.find((x) => x.key === p.key) as { context?: { usedPercent: number; advise: boolean } | null } | undefined)?.context ?? null;
  try {
    await waitFor(() => p.status.state === 'ready', 'pane ready');
    await turn(p, 'usage 10 10 75').ended();
    await waitFor(() => ctx()?.usedPercent === 75, 'context 75% shown');
    await waitFor(() => ctx()?.advise === true, 'compact advised: idle with a warm cache');
    const t = turn(p, 'sleep 1500');
    await waitFor(() => p.status.state === 'working', 'pane busy');
    assert.equal(ctx()?.advise, false, 'no advice while it works');
    await t.ended();
    await turn(p, 'usage 10 10 20').ended();
    await waitFor(() => ctx() === null, 'a small context shows nothing');
  } finally {
    await closeAndWait(p);
  }
});

test('merge chip: a pane waiting in its own worktree shows uncommitted files, then ready to merge once they are committed', async () => {
  const repo = path.join(os.tmpdir(), `paneherd-merge-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  // The fake agent writes a log file into its folder; it is not what the chip is about.
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '*.log\n');
  const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: repo, worktree: true });
  assert.ok(key, 'pane opened');
  const p = api.panes.get(key!)!;
  const chip = () => (api.state().panes.find((x) => x.key === key) as { merge?: { kind: string; commits: number; changes: number } | null } | undefined)?.merge ?? null;
  try {
    await waitFor(() => p.status.state === 'ready', 'pane ready');
    assert.equal(chip(), null, 'a fresh worktree has nothing to merge');
    git(p.cwd, 'config', 'user.email', 't@example.com');
    git(p.cwd, 'config', 'user.name', 't');
    writeFileSync(path.join(p.cwd, 'work.txt'), 'x\n');
    await turn(p, 'say hi').ended();
    await waitFor(() => chip()?.kind === 'uncommitted' && chip()?.changes === 1, () => `uncommitted shown: ${JSON.stringify(chip())} status: ${git(p.cwd, 'status', '--porcelain')}`);
    git(p.cwd, 'add', '.');
    git(p.cwd, 'commit', '-q', '-m', 'work');
    await turn(p, 'say hi').ended();
    await waitFor(() => chip()?.kind === 'ready' && chip()?.commits === 1, () => `ready shown: ${JSON.stringify(chip())}`);
  } finally {
    await closeAndWait(p);
  }
});

test('token diet: the check finds an oversized CLAUDE.md in the open folder and cites the docs', async () => {
  const file = path.join(ws, 'CLAUDE.md');
  writeFileSync(file, Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n') + '\n');
  try {
    const page = await vscode.commands.executeCommand<string>('paneherd.tokenDiet');
    assert.match(page, /# Token diet/);
    assert.ok(page.includes(`${file} is 250 lines`), page);
    assert.match(page, /code\.claude\.com\/docs\/en\/costs/);
  } finally {
    rmSync(file, { force: true });
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  }
});

test('a Codex pane whose hooks are not trusted yet shows no status, but still takes broadcasts', async () => {
  await useFakeCodex();
  const dir = folder('codex-untrusted');
  writeFileSync(path.join(dir, 'untrusted'), '');
  const p = await newCodex(dir);
  try {
    await waitFor(() => codexStarts(p).length === 1, 'started');
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(p.tracked, false);
    assert.equal(p.status.state, 'starting');
    api.panes.broadcast([p.key], 'hello');
    await waitFor(() => codexLogOf(p).some((e) => e.data === 'hello'), 'typed without any status to wait for', 40_000);
    assert.equal(p.tracked, false);
  } finally {
    await closeAndWait(p);
  }
});

test('a Codex CLI that cannot be found is reported with the setting to fix', async () => {
  const cfg = vscode.workspace.getConfiguration('paneherd');
  await cfg.update('codexPath', path.join(ws, 'no-such-codex'), vscode.ConfigurationTarget.Global);
  try {
    const r = await api.panes.open({ cwd: ws, agent: 'codex' });
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.error, /Codex CLI was not found at .*no-such-codex \(paneherd\.codexPath\)/);
  } finally {
    await useFakeCodex();
  }
});

test('pane colors: each new pane gets the next free color; a chosen style reaches the tab when the pane restarts', async () => {
  await useFakeCodex();
  const a = (await api.panes.open({ cwd: ws }))!;
  const b = (await api.panes.open({ cwd: ws }))!;
  const c = (await api.panes.open({ cwd: folder('codex-style'), agent: 'codex' }))!;
  assert.ok(a.ok && b.ok && c.ok);
  const [p1, p2, p3] = [a, b, c].map((r) => (r as { pane: Pane }).pane) as [Pane, Pane, Pane];
  try {
    assert.ok(p1.style.color && p2.style.color && p3.style.color);
    assert.equal(new Set([p1.style.color, p2.style.color, p3.style.color]).size, 3);
    for (const p of [p1, p2, p3]) {
      const icon = tabOptions(p).iconPath as vscode.ThemeIcon;
      const wanted = paneColor(p.style.color!).theme;
      assert.equal((tabOptions(p).color as vscode.ThemeColor).id, wanted);
      assert.equal(icon.color?.id, wanted);
      assert.equal(icon.id, p.agent === 'codex' ? 'sparkle' : 'hubot');
    }

    // A tab cannot be restyled while it runs: the sidebar changes now, the tab at the next launch.
    const before = tabOptions(p1);
    api.panes.setStyle(p1.key, { name: 'API server', color: 'red', icon: 'rocket' });
    assert.equal(p1.style.color, 'red');
    assert.notEqual(p1.launchedStyle.color, 'red');
    assert.equal(tabOptions(p1), before);
    const r = await api.panes.restart(p1.key);
    assert.ok(r.ok);
    const after = tabOptions(p1);
    assert.equal((after.color as vscode.ThemeColor).id, 'terminal.ansiRed');
    assert.equal((after.iconPath as vscode.ThemeIcon).id, 'rocket');
    assert.match(after.name!, /^API server · /);
    assert.deepEqual(p1.launchedStyle, p1.style);

    // Turning auto colors off leaves new panes uncolored.
    const cfg = vscode.workspace.getConfiguration('paneherd');
    await cfg.update('autoColor', false, vscode.ConfigurationTarget.Global);
    try {
      const d = await api.panes.open({ cwd: ws });
      assert.ok(d.ok);
      const p4 = (d as { pane: Pane }).pane;
      try {
        assert.equal(p4.style.color, null);
        assert.equal(tabOptions(p4).color, undefined);
      } finally {
        await closeAndWait(p4);
      }
    } finally {
      await cfg.update('autoColor', undefined, vscode.ConfigurationTarget.Global);
    }
  } finally {
    await closeAndWait(p1, p2, p3);
  }
});

// ---------------------------------------------------------------------------
// Copilot, Gemini and Cursor panes (test/fake-agent), and picking panes up again

type AgentLog = { started?: boolean; args?: string[]; sessionId?: string; hook?: string; code?: number | null; stdout?: string; stderr?: string; data?: string };

function agentLogOf(p: Pane): AgentLog[] {
  const file = path.join(p.cwd, `fake-${p.agent}-${p.key}.log`);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const agentStarts = (p: Pane) => agentLogOf(p).filter((e) => e.started);

async function useFakeAgents(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('paneherd');
  for (const a of ['copilot', 'gemini', 'cursor']) await cfg.update(`${a}Path`, process.env[`PANEHERD_FAKE_${a.toUpperCase()}`], vscode.ConfigurationTarget.Global);
}

async function newAgentPane(agent: 'copilot' | 'gemini' | 'cursor', cwd: string): Promise<Pane> {
  const key = await vscode.commands.executeCommand<string | undefined>(`paneherd.new${agent[0]!.toUpperCase()}${agent.slice(1)}Session`, { cwd });
  assert.ok(key, `${agent} pane opened`);
  return api.panes.get(key)!;
}

test("copilot panes report status through their plugin hooks under Paneherd's event names; restart resumes the session", async () => {
  await useFakeAgents();
  const p = await newAgentPane('copilot', folder('copilot-a'));
  try {
    await waitFor(() => agentStarts(p).length === 1, 'started');
    const start = agentStarts(p)[0]!;
    assert.ok(start.args!.includes('--plugin-dir'));
    assert.deepEqual(start.args!.slice(0, 2), ['--session-id', p.launchSessionId], 'Paneherd picks the id');
    send2(p, 'fix the build');
    await waitFor(() => p.tracked && p.status.state === 'finished', 'the turn ends through the hooks');
    for (const e of agentLogOf(p).filter((x) => x.hook)) assert.equal(e.code, 0, `${e.hook}: ${e.stderr}`);
    assert.equal(p.status.sessionId, start.sessionId, "the agent's own session id");
    assert.equal(p.title, 'fix the build', 'the first prompt names the pane');
    assert.equal(p.prompts, 1);

    api.panes.broadcast([p.key], 'perm');
    await waitFor(() => p.status.state === 'permission', 'a permission prompt is reported');
    await waitFor(() => p.status.state === 'finished', 'turn finished after it was answered in the terminal');
    assert.equal(api.inbox.items.length, 0, 'status only: nothing waits in the inbox');

    const id = p.status.sessionId!;
    assert.ok((await api.panes.restart(p.key)).ok);
    await waitFor(() => agentStarts(p).length === 2, 'relaunched');
    assert.deepEqual(agentStarts(p)[1]!.args!.slice(0, 2), ['--session-id', id]);
    send2(p, 'carry on');
    await waitFor(() => p.tracked && p.status.state === 'finished' && p.status.sessionId === id, 'resumed under the same id');
  } finally {
    await closeAndWait(p);
  }
});

// Confirmed live against the real CLI (2026-10-20, docs/research/2026-10-19-agent-cli-hooks.md):
// beforeSubmitPrompt and stop never fire, headless or in a real terminal. Paneherd treats Cursor as
// quiet: its hooks (which the fake agent still answers, like the real plugin does) only carry the
// session id for resume/reattach; no Working/Ready/Finished is ever shown from them.
test('a Cursor pane stays untracked through its plugin hooks, but still resumes under the id they report', async () => {
  await useFakeAgents();
  const p = await newAgentPane('cursor', folder('cursor-a'));
  try {
    await waitFor(() => agentStarts(p).length === 1, 'started');
    const start = agentStarts(p)[0]!;
    assert.ok(start.args!.includes('--plugin-dir'));
    send2(p, 'fix the build');
    // No hook tells Paneherd the turn finished; wait out the fixed typing delay instead (#promptReady).
    await waitFor(() => agentLogOf(p).some((e) => e.hook === 'stop'), 'the full turn ran through the hooks', 20_000);
    assert.equal(p.status.sessionId, start.sessionId, 'the session id reaches the pane quietly');
    for (const e of agentLogOf(p).filter((x) => x.hook)) {
      assert.equal(e.code, 0, `${e.hook}: ${e.stderr}`);
      assert.equal(e.stdout, '{}', e.hook); // Cursor reads a hook's stdout as JSON.
    }
    assert.equal(p.tracked, false, 'never shown as tracked: there is no turn-finished signal to trust');
    assert.equal(p.status.state, 'starting', 'no Working/Ready/Finished from a hook that cannot resolve a turn');
    assert.equal(p.title, null, 'not named from the prompt: UserPromptSubmit is not acted on');
    assert.equal(p.prompts, 0);
    assert.equal(api.inbox.items.length, 0);

    const id = p.status.sessionId!;
    assert.equal(api.panes.resumableId(p), id, 'known from the hooks alone, with no prompt count to go by');
    assert.ok((await api.panes.restart(p.key)).ok);
    await waitFor(() => agentStarts(p).length === 2, 'relaunched');
    assert.deepEqual(agentStarts(p)[1]!.args!.slice(0, 2), ['--resume', id]);
  } finally {
    await closeAndWait(p);
  }
});

test('a Gemini pane runs without hooks: no status, broadcasts after a fixed wait, a new session on restart', async () => {
  await useFakeAgents();
  const p = await newAgentPane('gemini', folder('gemini-a'));
  try {
    await waitFor(() => agentStarts(p).length === 1, 'started');
    assert.deepEqual(agentStarts(p)[0]!.args, ['--session-id', p.launchSessionId]);
    api.panes.broadcast([p.key], 'hello');
    await waitFor(() => agentLogOf(p).some((e) => e.data === 'hello'), 'typed without any status to wait for', 40_000);
    assert.equal(p.tracked, false);
    assert.equal(api.panes.resumableId(p), null, 'nothing says the session took a prompt');
    const before = p.launchSessionId;
    assert.ok((await api.panes.restart(p.key)).ok);
    await waitFor(() => agentStarts(p).length === 2, 'relaunched');
    assert.notEqual(p.launchSessionId, before, 'a new id: Gemini refuses one that exists');
    assert.deepEqual(agentStarts(p)[1]!.args, ['--session-id', p.launchSessionId]);
  } finally {
    await closeAndWait(p);
  }
});

test('a local agent set up in settings opens like any agent, with its own arguments and no status', async () => {
  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('paneherd.addLocalAgent') && commands.includes('paneherd.manageLocalAgents'), 'add and manage are commands');
  const cfg = vscode.workspace.getConfiguration('paneherd');
  await cfg.update('custom2Path', process.env.PANEHERD_FAKE_GEMINI, vscode.ConfigurationTarget.Global);
  await cfg.update('custom2Label', 'My local agent', vscode.ConfigurationTarget.Global);
  await cfg.update('custom2ExtraArgs', ['--model', 'local model'], vscode.ConfigurationTarget.Global);
  const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: folder('local-agent'), agent: 'custom2' });
  try {
    assert.ok(key, 'local agent pane opened');
    const p = api.panes.get(key)!;
    assert.equal(p.agent, 'custom2');
    // The fake names its log after the launcher it was started through.
    const log = path.join(p.cwd, `fake-gemini-${p.key}.log`);
    const starts = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as AgentLog).filter((e) => e.started) : []);
    await waitFor(() => starts().length === 1, 'started');
    assert.deepEqual(starts()[0]!.args, ['--model', 'local model']);
    assert.equal(p.tracked, false);
  } finally {
    for (const k of ['custom2Path', 'custom2Label', 'custom2ExtraArgs']) await cfg.update(k, undefined, vscode.ConfigurationTarget.Global);
    if (key && api.panes.get(key)) await closeAndWait(api.panes.get(key)!);
  }
});

test("the sidebar's bell turns the notifications and the sound on and off together, and keeps the sound choice", async () => {
  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('paneherd.alertsOn') && commands.includes('paneherd.alertsOff'), 'the bell and the slashed bell are commands');
  const cfg = () => vscode.workspace.getConfiguration('paneherd');
  const now = () => ({ notifications: cfg().get<boolean>('notifications'), sound: cfg().get<string>('sound') });
  try {
    // The defaults: notifications without a sound, so the bell shows as off.
    assert.deepEqual(now(), { notifications: true, sound: 'off' });
    await vscode.commands.executeCommand('paneherd.alertsOn');
    assert.deepEqual(now(), { notifications: true, sound: 'needsYou' });
    await cfg().update('sound', 'finished', vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('paneherd.alertsOff');
    assert.deepEqual(now(), { notifications: false, sound: 'off' });
    // Off twice changes nothing.
    await vscode.commands.executeCommand('paneherd.alertsOff');
    assert.deepEqual(now(), { notifications: false, sound: 'off' });
    await vscode.commands.executeCommand('paneherd.alertsOn');
    assert.deepEqual(now(), { notifications: true, sound: 'finished' }, 'the choice from before it was turned off');
  } finally {
    for (const k of ['notifications', 'sound']) await cfg().update(k, undefined, vscode.ConfigurationTarget.Global);
  }
});

test('adopt: a terminal still running a pane from before an extension restart is picked up; one VS Code started again is closed', async () => {
  const fake = process.env.PANEHERD_FAKE_CLAUDE!;
  // Terminals as the extension would have left them, before it restarted.
  const start = (key: string, sessionId: string) =>
    vscode.window.createTerminal({ name: key.slice(0, 8), shellPath: process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : fake, shellArgs: process.platform === 'win32' ? `/d /s /c "${fake} --session-id ${sessionId}"` : ['--session-id', sessionId], cwd: ws, env: { PANEHERD_PANE: key }, location: vscode.TerminalLocation.Editor });
  const [kept, revived, gone] = [randomUUID(), randomUUID(), randomUUID()];
  const keptSession = randomUUID();
  const keptTerminal = start(kept, keptSession);
  const revivedTerminal = start(revived, randomUUID());
  const pid = await Promise.race([keptTerminal.processId, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 20_000))]);
  assert.ok(pid, 'the terminal started a process');
  const now = Date.now();
  const record = (key: string, over: Record<string, unknown>) => ({
    key,
    agent: 'claude',
    launchSessionId: keptSession,
    resumed: false,
    cwd: ws,
    title: 'Picked up',
    style: { name: null, color: 'green', icon: null },
    launchedStyle: { name: null, color: 'green', icon: null },
    status: { state: 'finished', attention: true, sessionId: keptSession, cwd: ws, message: null, since: now },
    tracked: true,
    launchedAt: now,
    sessionStartedAt: now,
    prompts: 2,
    pid,
    ...over,
  });
  const records = parsePaneRecords([record(kept, {}), record(revived, { pid: pid + 100_000, launchSessionId: randomUUID() }), record(gone, { pid: 1, launchSessionId: randomUUID() })]);
  assert.equal(records.length, 3);
  const unclaimed = await api.panes.adopt(records, true, 3000);
  assert.deepEqual(unclaimed.map((r) => r.key).sort(), [revived, gone].sort());
  const p = api.panes.get(kept);
  try {
    assert.ok(p, 'picked up');
    assert.equal(p.terminal, keptTerminal);
    assert.equal(p.pid, pid);
    // Attention is not checked: the picked-up terminal is the active one, so it counts as seen.
    assert.deepEqual([p.status.state, p.title, p.style.color, p.prompts], ['finished', 'Picked up', 'green', 2]);
    assert.equal(api.panes.get(revived), undefined);
    await waitFor(() => !vscode.window.terminals.includes(revivedTerminal), 'the terminal VS Code started again is closed');
    assert.equal(api.panes.findBySession(keptSession), p);
  } finally {
    if (p) await closeAndWait(p);
    else keptTerminal.dispose();
  }
});

const realCwd = process.env.PANEHERD_REAL_CLAUDE_CWD;
const realSkip = realCwd && process.env.PANEHERD_REAL_CLAUDE ? undefined : 'set PANEHERD_REAL_CLAUDE and PANEHERD_REAL_CLAUDE_CWD';
/** Real-CLI checks that answer from the inbox. */
const realProSkip = realSkip;

/** The real transcript of a session, from the real Claude config (the suite does not redirect it in this mode). */
function realTranscript(sessionId: string): string {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  for (const dir of readdirSync(projects)) {
    const file = path.join(projects, dir, `${sessionId}.jsonl`);
    if (existsSync(file)) return readFileSync(file, 'utf8');
  }
  return '';
}

/** What each tool call of a real session returned. */
function toolResults(sessionId: string): string[] {
  const out: string[] = [];
  for (const line of realTranscript(sessionId).split('\n')) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) if (c?.type === 'tool_result') out.push(typeof c.content === 'string' ? c.content : JSON.stringify(c.content));
  }
  return out;
}

/** A real prompt is slower to reach the inbox than a fake one. */
async function realPending(p: Pane) {
  await waitFor(() => api.inbox.items.some((i) => i.paneKey === p.key), 'real permission prompt in the inbox', 120_000);
  return api.inbox.items.find((i) => i.paneKey === p.key)!;
}

/**
 * Run `fn` on a real claude pane opened in PANEHERD_REAL_CLAUDE_CWD (a folder
 * Claude Code already trusts) with the haiku model and these arguments, plus
 * these paneherd settings. Closes the pane and puts the settings back after.
 */
async function withRealPane(args: string[], fn: (p: Pane) => Promise<void>, settings: Record<string, unknown> = {}): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('paneherd');
  const debugLog = path.join(ws, `real-claude-${Date.now()}.log`);
  const all: Record<string, unknown> = { extraArgs: ['--model', 'haiku', '--debug-file', debugLog, ...args], ...settings };
  await cfg.update('claudePath', process.env.PANEHERD_REAL_CLAUDE, vscode.ConfigurationTarget.Global);
  for (const [k, v] of Object.entries(all)) await cfg.update(k, v, vscode.ConfigurationTarget.Global);
  const key = await newSession(realCwd);
  try {
    assert.ok(key);
    const p = api.panes.get(key)!;
    try {
      await waitFor(() => p.status.state === 'ready', 'real claude ready', 120_000);
      assert.equal(p.status.sessionId, p.launchSessionId);
      await fn(p);
    } catch (err) {
      const tail = existsSync(debugLog) ? readFileSync(debugLog, 'utf8').split('\n').filter((l) => !/hooks module|MCP server/.test(l)).slice(-30).join('\n') : '(no debug log)';
      const state = `state ${p.status.state}${p.status.message ? ` (${p.status.message})` : ''}, exit ${JSON.stringify(p.terminal.exitStatus)}`;
      throw new Error(`${(err as Error).message}; ${state}\n--- claude debug log ---\n${tail}`);
    }
  } finally {
    await cfg.update('claudePath', process.env.PANEHERD_FAKE_CLAUDE, vscode.ConfigurationTarget.Global);
    for (const k of Object.keys(all)) await cfg.update(k, undefined, vscode.ConfigurationTarget.Global);
    if (key) {
      api.panes.close(key);
      await waitFor(() => !api.panes.get(key), 'real pane closed');
    }
  }
}

function lmsChatRunning(model: string): boolean {
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*lms*chat*${model}*' -and $_.Name -notlike 'powershell*' } | ForEach-Object { $_.ProcessId }`;
  return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim().length > 0;
}

// Optional: PANEHERD_REAL_LMS=<path to lms> and PANEHERD_REAL_LMS_MODEL=<a downloaded model> run LM Studio's
// `lms chat` as a custom agent (a local model), the way a user would set it up in settings.
test('a custom agent runs a local model through LM Studio and stays quiet like any untracked pane', async () => {
  const cfg = vscode.workspace.getConfiguration('paneherd');
  const model = process.env.PANEHERD_REAL_LMS_MODEL!;
  await cfg.update('custom1Path', process.env.PANEHERD_REAL_LMS, vscode.ConfigurationTarget.Global);
  await cfg.update('custom1Label', 'LM Studio', vscode.ConfigurationTarget.Global);
  await cfg.update('custom1ExtraArgs', ['chat', model], vscode.ConfigurationTarget.Global);
  const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: folder('custom-lms'), agent: 'custom1' });
  try {
    assert.ok(key, 'custom pane opened');
    const p = api.panes.get(key)!;
    assert.equal(p.agent, 'custom1');
    await waitFor(() => p.terminal.exitStatus === undefined && lmsChatRunning(model), 'lms chat is running', 60_000);
    send2(p, 'Reply with exactly: pong');
    await new Promise((r) => setTimeout(r, 15_000));
    assert.equal(p.terminal.exitStatus, undefined, 'the chat is still open after a prompt');
    assert.equal(p.status.state === 'exited', false);
  } finally {
    await cfg.update('custom1Path', undefined, vscode.ConfigurationTarget.Global);
    await cfg.update('custom1Label', undefined, vscode.ConfigurationTarget.Global);
    await cfg.update('custom1ExtraArgs', undefined, vscode.ConfigurationTarget.Global);
    if (key) api.panes.close(key);
  }
}, process.env.PANEHERD_REAL_LMS && process.env.PANEHERD_REAL_LMS_MODEL ? undefined : 'needs PANEHERD_REAL_LMS and PANEHERD_REAL_LMS_MODEL');

test('real claude CLI: hooks report status, the inbox answers a real permission prompt, the status line reports usage', async () => {
  // PANEHERD_REAL_NO_STATUSLINE=1: no status line, so typing waits on the fallback delay.
  const statusLine = !process.env.PANEHERD_REAL_NO_STATUSLINE;
  const started = Date.now();
  // Prompts even when the user's default mode would auto-approve.
  await withRealPane(['--permission-mode', 'default'], async (p) => {
    if (api.license.entitlements.permissionInbox) {
      // Right after SessionStart: broadcast itself must wait for Claude's prompt.
      api.panes.broadcast([p.key], 'Use the Bash tool to run exactly this command and nothing else: node -e "console.log(4242 * 2)"');
      await waitFor(() => p.status.state === 'working', 'real prompt submitted', 30_000);
      const item = await realPending(p);
      assert.equal(item.call.name, 'Bash');
      assert.match(String(item.call.input?.command), /4242/);
      api.inbox.decide(item.id, 'allow');
      await waitFor(() => p.status.state === 'finished', 'real turn finished', 120_000);
      assert.match(realTranscript(p.launchSessionId), /8484/, 'the allowed command ran');
    }
    if (statusLine) {
      await waitFor(() => (api.usage()?.observedAt ?? 0) > started, 'usage limits from the real status line', 60_000);
      console.log(`real usage: ${JSON.stringify(api.usage())}`);
      if ((api.usage()?.fiveHour?.usedPercent ?? 0) > 0) {
        // The pane's real transcript counts towards its share of the session limit.
        await waitFor(() => (api.forecast()?.bySession.get(api.panes.currentSessionId(p)) ?? 0) > 0, 'pane share from the real transcript', 30_000);
        const f = api.forecast()!;
        console.log(`real forecast: ${JSON.stringify({ ...f, bySession: Object.fromEntries(f.bySession) })}`);
      }
    }
  }, { usageLimits: statusLine });
}, realSkip);

test("real claude CLI: Always saves Claude's own rule, so the same command runs again without a prompt", async () => {
  // Claude saves the rule in the project's local settings; put the file back as it was. Never remove
  // the .claude folder: running Claude sessions watch it, and on Windows a watched folder that is
  // removed stays "delete pending", unreadable, and new sessions there hang until the watchers exit.
  const local = path.join(realCwd!, '.claude', 'settings.local.json');
  const before = existsSync(local) ? readFileSync(local, 'utf8') : null;
  // A command no earlier run can have allowed.
  const n = 1000 + Math.floor(Math.random() * 9000);
  const command = `node -e "console.log(${n} * 2)"`;
  try {
    await withRealPane(['--permission-mode', 'default'], async (p) => {
      let prompts = 0;
      const counting = api.inbox.onDidAdd((i) => {
        if (i.paneKey === p.key) prompts++;
      });
      try {
        api.panes.broadcast([p.key], `Use the Bash tool to run exactly this command: ${command} . After it finishes, run exactly the same command again in a second, separate Bash tool call. Then reply with the two outputs.`);
        const item = await realPending(p);
        console.log(`real suggestions: ${JSON.stringify(item.suggestions)}`);
        assert.ok(
          item.suggestions?.some((s: any) => s?.type === 'addRules' && s.destination === 'localSettings' && s.rules?.some((r: any) => r?.toolName === 'Bash')),
          'Claude offers a Bash rule for the local settings',
        );
        api.inbox.decide(item.id, 'always');
        await waitFor(() => p.status.state === 'finished' || prompts > 1, 'real turn finished', 180_000);
      } finally {
        counting.dispose();
      }
      assert.equal(prompts, 1, 'the second call did not ask');
      assert.equal(toolResults(p.launchSessionId).filter((r) => r.includes(String(n * 2))).length, 2, 'both calls ran');
      assert.ok(existsSync(local) && readFileSync(local, 'utf8').includes(String(n)), "the rule is where Claude's own dialog saves it");
    });
  } finally {
    if (before !== null) writeFileSync(local, before);
    else rmSync(local, { force: true });
  }
}, realProSkip);

test('real claude CLI: the conflict guard makes Claude ask even in acceptEdits, and the inbox says why', async () => {
  const control = path.join(ws, 'real-control.txt');
  const shared = path.join(ws, 'real-conflict.txt');
  // Another pane (the fake CLI) just changed the shared file.
  const otherKey = await newSession();
  assert.ok(otherKey);
  const other = api.panes.get(otherKey)!;
  try {
    await waitFor(() => other.status.state === 'ready', 'other pane ready');
    await turn(other, `edit ${shared}`).ended();
    // acceptEdits writes files in the working folders without asking; --add-dir makes the test workspace one.
    await withRealPane(['--permission-mode', 'acceptEdits', '--add-dir', ws], async (p) => {
      const write = (file: string, text: string) =>
        api.panes.broadcast([p.key], `Use the Write tool to create the file ${file} with exactly this content: ${text}. Do nothing else.`);

      write(control, 'control');
      await waitFor(() => p.status.state === 'finished', 'control turn finished', 120_000);
      assert.equal(readFileSync(control, 'utf8').trim(), 'control', 'a file nobody else changed is written without asking');
      assert.equal(api.inbox.items.length, 0);

      write(shared, 'hello from the real pane');
      await waitFor(() => api.inbox.items.some((i) => i.paneKey === p.key) || existsSync(shared), 'a prompt in the inbox, or the file written', 120_000);
      assert.equal(existsSync(shared), false, 'Claude asked instead of writing');
      const item = api.inbox.items.find((i) => i.paneKey === p.key)!;
      assert.equal(item.call.name, 'Write');
      assert.match(item.conflict ?? '', /real-conflict\.txt/, 'the inbox says why');
      api.inbox.decide(item.id, 'allow');
      await waitFor(() => p.status.state === 'finished', 'real turn finished', 120_000);
      assert.equal(readFileSync(shared, 'utf8').trim(), 'hello from the real pane');
    });
  } finally {
    api.panes.close(otherKey);
    await waitFor(() => !api.panes.get(otherKey), 'other pane closed');
  }
}, realProSkip);

test('real claude CLI: after Allow from the inbox a long command shows Working, raises the stall alarm, and clears it when done', async () => {
  const n = 1000 + Math.floor(Math.random() * 9000);
  await withRealPane(['--permission-mode', 'default'], async (p) => {
    api.panes.broadcast([p.key], `Use the Bash tool to run exactly this command and nothing else: node -e "setTimeout(() => console.log(${n} * 2), 90000)"`);
    const item = await realPending(p);
    api.inbox.decide(item.id, 'allow');
    assert.equal(p.status.state, 'working', 'the answer puts the pane back to work');
    assert.equal(p.status.attention, false);
    // 30 s of silence, checked every 30 s.
    await waitFor(() => p.activity.alarm?.kind === 'stalled', 'stall alarm', 75_000);
    assert.equal(p.status.state, 'working');
    await waitFor(() => p.status.state === 'finished', 'real turn finished', 150_000);
    assert.equal(p.activity.alarm, null);
    assert.ok(toolResults(p.launchSessionId).some((r) => r.includes(String(n * 2))), 'the command ran to the end');
  }, { stallMinutes: 0.5 });
}, realProSkip);

test('real claude CLI: a prompt queued while Claude works is typed in when the turn ends, as a prompt of its own', async () => {
  const queued = 'Reply with exactly the word OMEGA and nothing else.';
  await withRealPane(['--permission-mode', 'default'], async (p) => {
    const before = p.prompts;
    api.panes.broadcast([p.key], 'Use the Bash tool to run exactly this command and nothing else: node -e "setTimeout(() => console.log(4242), 8000)"');
    api.inbox.decide((await realPending(p)).id, 'allow');
    assert.equal(p.status.state, 'working');
    assert.ok(await queuePrompt([p.key], queued));
    await waitFor(() => api.queue.items.length === 0, 'queued prompt taken', 120_000);
    await waitFor(() => p.status.state === 'finished', 'queued turn finished', 120_000);
    assert.equal(p.prompts, before + 2, 'two prompts, one after the other');
    const transcript = realTranscript(p.launchSessionId);
    assert.ok(transcript.includes(JSON.stringify(queued)), 'the queued text arrived as it was written');
    assert.match(transcript, /OMEGA/);
  });
}, realProSkip);

test('own git worktree: a new pane runs in one under .claude/worktrees; closing it removes an untouched one and keeps one with changes', async () => {
  const repo = path.join(os.tmpdir(), `paneherd-wt-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'one');
  writeFileSync(path.join(repo, '.gitignore'), '.env\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
  const cfg = vscode.workspace.getConfiguration('paneherd');
  await cfg.update('worktreePort', 4300, vscode.ConfigurationTarget.Global);
  const ports = new Set<string>();
  const open = async () => {
    const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: repo, worktree: true });
    assert.ok(key, 'pane opened');
    const p = api.panes.get(key!)!;
    assert.ok(p.cwd.includes(`${path.sep}.claude${path.sep}worktrees${path.sep}paneherd-`), `runs in a worktree: ${p.cwd}`);
    assert.ok(existsSync(path.join(p.cwd, 'a.txt')), 'the worktree holds the repository files');
    assert.equal(readFileSync(path.join(p.cwd, '.env'), 'utf8'), 'SECRET=1\n', 'the ignored .env came along');
    const port = p.extra?.env.PORT;
    assert.ok(port && Number(port) >= 4300, `a PORT of its own: ${port}`);
    ports.add(port);
    return p;
  };
  try {
    const clean = await open();
    api.panes.close(clean.key);
    await waitFor(() => !existsSync(clean.cwd), 'untouched worktree removed after its pane closed');
    // The branch goes right after the folder, in a git call of its own.
    await waitFor(() => git('branch', '--list', 'paneherd/*') === '', 'and its branch');

    // A pane that took a prompt keeps its folder even when no file changed: its conversation is saved under it.
    const talked = await open();
    const sent = turn(talked, 'answer a question');
    await sent.ended();
    api.panes.close(talked.key);
    await waitFor(() => !api.panes.get(talked.key), 'pane closed');
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(existsSync(talked.cwd), 'a worktree whose pane took a prompt is kept so the session can be resumed');

    const dirty = await open();
    writeFileSync(path.join(dirty.cwd, 'work.txt'), 'in progress');
    api.panes.close(dirty.key);
    await waitFor(() => !api.panes.get(dirty.key), 'pane closed');
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(existsSync(path.join(dirty.cwd, 'work.txt')), 'a worktree with changes is kept');
    assert.equal(git('status', '--porcelain'), '', 'the main checkout never saw the change');
    // The first worktree was removed, so its port went back; the two kept ones hold two ports.
    assert.equal(ports.size, 2, `ports: ${[...ports].join(', ')}`);
  } finally {
    await cfg.update('worktreePort', undefined, vscode.ConfigurationTarget.Global);
    for (const p of api.panes.panes) if (p.cwd.startsWith(repo)) api.panes.close(p.key);
    await new Promise((r) => setTimeout(r, 500));
    // The editor may still hold a closed terminal's folder for a moment; the temp folder is not worth failing over.
    try {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // left in the temp folder
    }
  }
});

test('review worktrees: Show changes opens the branch against main; Commit, then Merge, bring it into main', async () => {
  const repo = path.join(os.tmpdir(), `paneherd-review-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: repo, worktree: true });
  assert.ok(key, 'pane opened');
  const dir = api.panes.get(key!)!.cwd;
  // Changed before the pane closes, so the worktree is kept (and New session / Delete join the menu).
  writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
  api.panes.close(key!);
  await waitFor(() => !api.panes.get(key!), 'pane closed');
  try {
    // The first item for a worktree with changes is Show changes.
    // Accepted until the command returns: the menu opens once git has answered, which takes a while on Windows.
    let done = false;
    const shown = vscode.commands.executeCommand('paneherd.reviewWorktrees', { dir }).then(() => (done = true));
    for (let i = 0; i < 20 && !done; i++) {
      await new Promise((r) => setTimeout(r, 500));
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    }
    await shown;
    const labels = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((tab) => tab.label));
    await waitFor(() => labels().some((l) => l.startsWith('Changes in ')), 'the changes editor opened').catch((e: Error) => {
      throw new Error(`${e.message}; tabs: ${labels().join(' | ')}`);
    });
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

    // Second item: Commit all changes…, then the message box (its default is the branch name).
    git(dir, 'config', 'user.email', 't@example.com');
    git(dir, 'config', 'user.name', 't');
    // Menus open once git has answered; a fixed pause per step keeps the keys in order.
    const settle = () => new Promise((r) => setTimeout(r, 6000));
    const committed = vscode.commands.executeCommand('paneherd.reviewWorktrees', { dir });
    await settle();
    await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await settle();
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await waitFor(() => git(dir, 'status', '--porcelain') === '', () => `the change was committed (left: ${JSON.stringify(git(dir, 'status', '--porcelain'))})`);
    // The menu comes back for the same worktree: Show changes, Merge into main, …
    await settle();
    await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await waitFor(() => readFileSync(path.join(repo, 'a.txt'), 'utf8').replace(/\r/g, '') === 'one\ntwo\n', 'merged into main');
    await settle();
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    await committed;
  } finally {
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    try {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // left in the temp folder
    }
  }
});

test('away digest and Claude profiles: a turn nobody watched is summed up; a profile pane runs under its own CLAUDE_CONFIG_DIR, resumes there and stays out of the limits', async () => {
  const dir = path.join(os.tmpdir(), `paneherd-away-e2e-${randomBytes(3).toString('hex')}`);
  const profileDir = path.join(os.tmpdir(), `paneherd-profile-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  const cfg = vscode.workspace.getConfiguration('paneherd');
  await cfg.update('claudeProfiles', { Work: profileDir }, vscode.ConfigurationTarget.Global);
  const row = (key: string) => api.state().panes.find((x) => x.key === key);
  try {
    assert.deepEqual(api.state().profiles, ['Work']);
    const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: dir, agent: 'claude', profile: 'Work' });
    assert.ok(key, 'profile pane opened');
    const p = api.panes.get(key!)!;
    await waitFor(() => p.status.state === 'ready', 'profile pane ready');
    assert.equal(logOf(p).find((e) => e.started)!.env!.CLAUDE_CONFIG_DIR, profileDir);
    assert.equal(row(key!)?.profile, 'Work');

    // Another pane takes the terminal focus, so nobody is looking at the first one.
    const otherKey = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: dir, agent: 'claude' });
    const other = api.panes.get(otherKey!)!;
    await waitFor(() => other.status.state === 'ready', 'second pane ready');
    assert.notEqual(logOf(other).find((e) => e.started)!.env!.CLAUDE_CONFIG_DIR, profileDir, 'a pane without a profile keeps the default folder');
    assert.equal(row(otherKey!)?.profile, null);
    other.terminal.show(false);
    await waitFor(() => vscode.window.activeTerminal === other.terminal, 'the second pane is the active terminal');

    // A profile pane's status line reports another account: the limits stay as they were.
    const before = api.usage();
    await turn(p, 'usage 77 66').ended();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(api.usage()?.fiveHour?.usedPercent ?? null, before?.fiveHour?.usedPercent ?? null, 'the default account limits are unchanged');

    const file = path.join(dir, 'x.ts');
    await turn(p, `edit ${file}`).ended();
    await waitFor(() => (row(key!)?.away?.line ?? '').startsWith('While you were away: 2 turns'), () => `away line (${JSON.stringify(row(key!)?.away)})`);
    const away = row(key!)!.away!;
    assert.match(away.line, /· 1 file/);
    assert.equal(away.seen, false);
    assert.ok(away.detail.includes(`Last: Did: edit ${file}.`), away.detail.join(' | '));
    assert.ok(away.detail.includes('Files: x.ts'), away.detail.join(' | '));
    assert.equal(row(otherKey!)?.away, null, 'the pane being looked at has nothing to report');

    // Its conversation is saved in the profile's folder; resuming it opens the pane under the profile again.
    const sessionId = p.status.sessionId!;
    const projects = path.join(profileDir, 'projects', 'p');
    mkdirSync(projects, { recursive: true });
    writeFileSync(path.join(projects, `${sessionId}.jsonl`), JSON.stringify({ type: 'user', cwd: dir, message: { role: 'user', content: 'hi' } }) + '\n');
    api.panes.close(key!);
    await waitFor(() => !api.panes.get(key!), 'profile pane closed');
    const again = await vscode.commands.executeCommand<string | undefined>('paneherd.resumeSession', { sessionId, cwd: dir });
    assert.ok(again, 'resumed');
    const resumed = api.panes.get(again!)!;
    await waitFor(() => Boolean(logOf(resumed).find((e) => e.started && e.args?.includes('--resume'))), 'resumed pane started');
    assert.equal(logOf(resumed).filter((e) => e.started).at(-1)!.env!.CLAUDE_CONFIG_DIR, profileDir);
  } finally {
    await cfg.update('claudeProfiles', undefined, vscode.ConfigurationTarget.Global);
    for (const p of api.panes.panes) if (p.cwd.startsWith(dir)) api.panes.close(p.key);
    await new Promise((r) => setTimeout(r, 500));
    for (const d of [dir, profileDir]) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      } catch {
        // left in the temp folder
      }
    }
  }
});

test('a session without permission prompts starts with the agent\'s flag, is marked, and keeps the flag through Restart', async () => {
  const dir = path.join(os.tmpdir(), `paneherd-skip-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  try {
    const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: dir, agent: 'claude', skipPermissions: true });
    assert.ok(key, 'pane opened');
    const p = api.panes.get(key!)!;
    await waitFor(() => p.status.state === 'ready', 'pane ready');
    assert.ok(logOf(p).find((e) => e.started)!.args!.includes('--dangerously-skip-permissions'));
    assert.equal(p.style.icon, 'zap');
    assert.ok((await api.panes.restart(key!)).ok);
    await waitFor(() => logOf(p).filter((e) => e.started).length === 2, 'restarted');
    assert.ok(logOf(p).filter((e) => e.started)[1]!.args!.includes('--dangerously-skip-permissions'), 'the flag stays after Restart');

    const plain = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: dir, agent: 'claude' });
    const q = api.panes.get(plain!)!;
    await waitFor(() => q.status.state === 'ready', 'plain pane ready');
    assert.ok(!logOf(q).find((e) => e.started)!.args!.includes('--dangerously-skip-permissions'), 'a plain pane asks as usual');
  } finally {
    for (const p of api.panes.panes) if (p.cwd.startsWith(dir)) api.panes.close(p.key);
    await new Promise((r) => setTimeout(r, 500));
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // left in the temp folder
    }
  }
});

// Last: a started trial cannot be undone, and the tests above expect the free plan.
test('lead session: its MCP server starts a worker in its own worktree at the tier\'s model, types the brief, and a wait returns when the worker\'s turn ends', async () => {
  const repo = path.join(os.tmpdir(), `paneherd-lead-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'one');
  git('add', '.');
  git('commit', '-q', '-m', 'first');

  const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newLeadSession', { cwd: repo, goal: 'split the work' });
  assert.ok(key, 'lead pane opened');
  const lead = api.panes.get(key!)!;
  const args = lead.extra!.args;
  assert.deepEqual(args.slice(-4), ['--allowedTools', 'mcp__paneherd', '--permission-mode', 'plan']);
  assert.ok(Number(lead.extra!.env.MCP_TOOL_TIMEOUT) > 60_000, 'tool calls may wait past the 60 s default');
  // The lead's own MCP config says where its server is and with which token.
  const mcp = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1]!, 'utf8')).mcpServers.paneherd;
  let id = 0;
  const call = async (method: string, params?: object) => {
    const r = await fetch(mcp.url, { method: 'POST', headers: { ...mcp.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    assert.equal(r.status, 200);
    return (await r.json()) as { result: any; error?: unknown };
  };
  const tool = async (name: string, a: object = {}) => {
    const r = (await call('tools/call', { name, arguments: a })).result;
    return { text: r.content[0].text as string, isError: r.isError === true };
  };
  assert.equal((await call('initialize', { protocolVersion: '2025-11-25' })).result.serverInfo.name, 'paneherd');
  assert.equal((await call('tools/list')).result.tools.length, 5);

  // A light task without a check runs at standard: Sonnet, medium effort.
  const started = await tool('spawn_worker', { task: 'say hi', tier: 'light', name: 'greeter' });
  assert.match(started.text, /^Started w1 at standard \(raised from light/);
  const worker = api.panes.panes.find((p) => p.title === 'w1 · greeter')!;
  assert.ok(worker, 'worker pane opened');
  assert.deepEqual(worker.extra!.args, ['--model', 'sonnet', '--effort', 'medium']);
  assert.ok(worker.cwd.includes(`${path.sep}.claude${path.sep}worktrees${path.sep}`), `runs in a worktree: ${worker.cwd}`);
  // The sidebar lists the worker right under its lead.
  const listed = api.state().panes;
  const at = listed.findIndex((p) => p.key === key);
  assert.equal(listed[at]!.isLead, true);
  assert.deepEqual([listed[at + 1]!.key, listed[at + 1]!.leadOf], [worker.key, key]);

  // The brief is typed in; the fake CLI ends the turn, and the wait returns it once.
  const waited = await tool('wait_for_workers', { timeout_s: 90 });
  assert.match(waited.text, /^w1 \(greeter\) finished its turn\./);
  assert.match((await tool('list_workers')).text, /^w1 · greeter · standard \(Claude Code sonnet, effort medium\) · finished/);
  assert.match((await tool('worker_result', { id: 'w1' })).text, /^w1 · greeter · finished · branch paneherd\//);
  assert.equal((await tool('worker_result', { id: 'w7' })).isError, true);
  assert.equal((await tool('wait_for_workers', { timeout_s: 1 })).text, 'Still running. Wait again, or check one with worker_result.', 'a reported turn is not reported again');

  // Claude moves a long wait to the background and ends its turn, but the lead still waits on its worker.
  const job = turn(worker, 'sleep 4000');
  await waitFor(() => worker.status.state === 'working', () => `the worker took the line (${paneTail(worker)})`);
  const waiting = tool('wait_for_workers', { timeout_s: 90 });
  await new Promise((r) => setTimeout(r, 500));
  await turn(lead, 'moved to the background').ended();
  assert.equal(lead.status.state, 'working', 'a lead inside wait_for_workers is not "Your turn"');
  assert.match((await waiting).text, /^w1 \(greeter\) finished its turn\./);
  await job.ended();
  // The lead did not carry on after the wait: the ending it held applies.
  await waitFor(() => lead.status.state === 'finished', () => `the held Stop applied (${paneTail(lead)})`, 25_000);

  // A worker pane has no MCP server of its own.
  const r = await fetch(mcp.url.replace(key!, worker.key), { method: 'POST', headers: { ...mcp.headers, 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  assert.equal(r.status, 404);

  // The lead's plan names its workers' tiers: the card says what it may cost of the 5-hour window.
  await turn(lead, 'usage 30 10').ended();
  await waitFor(() => Boolean(api.forecast()?.percentPerWeight), 'the window has a pace');
  const t = turn(lead, 'plan # Plan\\n1. Model\\n2. Tests\\n\\nPaneherd workers: heavy, light');
  const item = await pendingFor(lead);
  const shown = api.state().permissions.find((x) => x.id === item.id)!;
  const perWeight = api.forecast()!.percentPerWeight!;
  // Lead $0.5–1.5, heavy $2–6, light $0.05–0.2.
  assert.ok(Math.abs(shown.planCost!.low - 2.55e6 * perWeight) < 1e-6 && Math.abs(shown.planCost!.high - 7.7e6 * perWeight) < 1e-6, JSON.stringify(shown.planCost));
  assert.equal(shown.planCost!.codex, 0);
  api.inbox.decide(item.id, 'allow');
  await t.ended();

  // Paneherd runs a worker's done_when itself when its turn ends. A pass is reported with the turn,
  // and the check is kept with the branch for the merge queue.
  assert.match((await tool('spawn_worker', { task: 'pass', name: 'passer', done_when: 'node -e "process.exit(0)"' })).text, /^Started w2 /);
  const passed = await tool('wait_for_workers', { ids: ['w2'], timeout_s: 90 });
  assert.match(passed.text, /^w2 \(passer\) finished its turn\. Its done_when passed\./);
  assert.match((await tool('worker_result', { id: 'w2' })).text, /done_when `node -e "process\.exit\(0\)"`: passed when Paneherd ran it\./);
  const passer = api.panes.panes.find((p) => p.title === 'w2 · passer')!;
  const passerBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: passer.cwd, encoding: 'utf8' }).trim();
  assert.equal(git('config', '--get', `branch.${passerBranch}.paneherdCheck`), 'node -e "process.exit(0)"');
  // A failing one goes back to the worker to fix, twice, and only then reaches the lead, failed.
  assert.match((await tool('spawn_worker', { task: 'fail', name: 'failer', done_when: 'node -e "process.exit(3)"' })).text, /^Started w3 /);
  const failer = api.panes.panes.find((p) => p.title === 'w3 · failer')!;
  const failed = await tool('wait_for_workers', { ids: ['w3'], timeout_s: 120 });
  assert.match(failed.text, /^w3 \(failer\) finished its turn\. Its done_when failed after 2 fixes\./);
  const failedResult = (await tool('worker_result', { id: 'w3' })).text;
  assert.match(failedResult, /failed \(exit code 3\) when Paneherd ran it, after 2 failed runs sent back to the worker/);
  const typed = logOf(failer).map((e) => e.data ?? '').join('');
  assert.equal(typed.split('Paneherd ran your check').length - 1, 2, 'the failure was typed into the worker twice');
  await closeAndWait(worker, passer, failer, lead);
});

test('merge queue: oldest first, each rebased and checked; a pass lands, a failed check, a conflict and a branch that changed its tests do not', async () => {
  const repo = path.join(os.tmpdir(), `paneherd-mq-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(repo, { recursive: true });
  let clock = 1_800_000_000;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: `${clock} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` } }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  // The folder's check passes while state.txt says good.
  writeFileSync(path.join(repo, 'check.js'), "process.exit(require('fs').readFileSync('state.txt', 'utf8').trim() === 'good' ? 0 : 1);\n");
  writeFileSync(path.join(repo, 'state.txt'), 'good\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  const cfg = vscode.workspace.getConfiguration('paneherd');
  await cfg.update('mergeQueue.checkCommand', 'node check.js', vscode.ConfigurationTarget.Global);
  /** A worktree as Paneherd makes them, with one commit; `clock` orders them. */
  const worktree = (name: string, files: Record<string, string>) => {
    const dir = path.join(repo, '.claude', 'worktrees', `paneherd-${name}`);
    git(repo, 'worktree', 'add', '-q', '--no-track', '-b', `paneherd/${name}`, dir, 'main');
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), text);
    }
    clock += 60;
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', name);
    return { dir, branch: `paneherd/${name}`, head: git(dir, 'rev-parse', 'HEAD') };
  };
  const a = worktree('a', { 'a.txt': 'A\n' });
  const b = worktree('b', { 'state.txt': 'bad\n', 'b.txt': 'B\n' });
  const c = worktree('c', { 'a.txt': 'C\n' });
  const d = worktree('d', { 'src/x.test.js': 'test\n' });
  // Its lead's done_when, kept with the branch, comes before the folder's check (which would fail here).
  const e = worktree('e', { 'state.txt': 'bad\n', 'e.txt': 'E\n' });
  git(repo, 'config', `branch.${e.branch}.paneherdCheck`, 'node -e "process.exit(0)"');
  try {
    let done = false;
    const run = vscode.commands.executeCommand('paneherd.mergeQueue', { root: repo }).then(() => (done = true));
    // The list opens once git has answered; Enter takes the picked ones (all but d, which changed a test).
    for (let i = 0; i < 40 && !done; i++) {
      await new Promise((r) => setTimeout(r, 500));
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    }
    await run;
    const onMain = (f: string) => (existsSync(path.join(repo, f)) ? readFileSync(path.join(repo, f), 'utf8').replace(/\r/g, '') : null);
    assert.equal(onMain('a.txt'), 'A\n', 'a landed');
    assert.equal(onMain('b.txt'), null, 'b failed its check and did not land');
    assert.equal(onMain('e.txt'), 'E\n', 'e passed its own check and landed after b and c');
    assert.equal(onMain('src/x.test.js'), null, 'd changed a test, started unpicked, and was not merged');
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '', 'the main folder is clean');
    // History is linear: e on a on first, each fast-forwarded.
    assert.deepEqual(git(repo, 'log', '--format=%s', 'main').split('\n'), ['e', 'a', 'first']);
    // c conflicted with a: its rebase was undone, the worktree is as it was.
    assert.equal(git(c.dir, 'rev-parse', 'HEAD'), c.head, 'c is untouched');
    assert.equal(git(c.dir, 'status', '--porcelain'), '', 'c has no rebase left half done');
    // b was rebased onto main before its check, so its pane works on the newest main.
    assert.notEqual(git(b.dir, 'rev-parse', 'HEAD'), b.head, 'b was rebased');
    assert.equal(git(d.dir, 'rev-parse', 'HEAD'), d.head, 'd was not touched');
    void a;
  } finally {
    await cfg.update('mergeQueue.checkCommand', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    try {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // left in the temp folder
    }
  }
});

test('cross review: another agent opens read-only in the worktree, gets the diff, the task and the changed tests, and its verdict is kept with the branch', async () => {
  const repo = path.join(os.tmpdir(), `paneherd-xr-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  const dir = path.join(repo, '.claude', 'worktrees', 'paneherd-xr');
  const branch = 'paneherd/xr';
  git(repo, 'worktree', 'add', '-q', '--no-track', '-b', branch, dir, 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
  writeFileSync(path.join(dir, 'a.test.js'), 'assert(true)\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'work');
  git(repo, 'config', `branch.${branch}.paneherdTask`, 'Add a second line');
  let key: string | undefined;
  try {
    key = await vscode.commands.executeCommand<string | undefined>('paneherd.crossReview', { dir, agent: 'claude' });
    assert.ok(key, 'reviewer pane opened');
    const reviewer = api.panes.get(key!)!;
    assert.equal(path.normalize(reviewer.cwd).toLowerCase(), path.normalize(dir).toLowerCase(), 'it runs in the worktree');
    assert.deepEqual(reviewer.extra!.args.slice(0, 4), ['--disallowedTools', 'Edit', 'Write', 'NotebookEdit'], 'it cannot edit files');
    const typed = () => logOf(reviewer).map((e) => e.data ?? '').join('');
    await waitFor(() => typed().includes('VERDICT: changes requested'), () => `the brief was typed (${typed().slice(-300)})`, 30_000);
    const brief = typed();
    assert.match(brief, /do not edit, create or delete files/);
    assert.match(brief, /Add a second line/);
    assert.match(brief, /\+two/);
    assert.match(brief, /It changed tests or test settings: a\.test\.js/);
    // Its turn ends: the verdict (none from the fake CLI) is kept with the branch, with who reviewed.
    await waitFor(() => {
      try {
        return git(repo, 'config', '--get', `branch.${branch}.paneherdReview`) === 'none claude';
      } catch {
        return false;
      }
    }, 'the review was noted on the branch', 30_000);
  } finally {
    if (key && api.panes.get(key)) await closeAndWait(api.panes.get(key)!);
    try {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // left in the temp folder
    }
  }
});

test('start fresh: a stuck Claude pane gets Esc, then /clear, then its task back with why it stopped', async () => {
  const r = await api.panes.open({ cwd: ws });
  assert.ok(r.ok);
  const p = (r as { pane: Pane }).pane;
  try {
    await waitFor(() => p.status.state === 'ready', 'pane ready');
    await turn(p, 'Add a retry to the fetch helper').ended();
    send(p, 'loop');
    await waitFor(() => p.activity.alarm?.kind === 'loop', 'loop alarm');
    const before = p.status.sessionId;
    const at = typed(p).length;
    assert.equal(await vscode.commands.executeCommand<boolean>('paneherd.startFresh', p.key), true);
    const since = () => typed(p).slice(at);
    await waitFor(() => p.status.state === 'finished', () => `the brief ran (${JSON.stringify(since().slice(0, 200))})`);
    const text = since();
    // Esc ends the turn, /clear starts a new session, and only then is the brief pasted.
    assert.match(text, /^\x1b\/clear\r\x1b\[200~Your context in this session was cleared because you got stuck: you repeated the same Bash call \d+ times\./);
    assert.match(text, /The task you were given:[\r\n]> Add a retry to the fetch helper/);
    assert.equal(hooksOf(p, 'SessionStart').at(-1)?.code, 0);
    assert.notEqual(p.status.sessionId, before, 'the pane follows the new session');
    assert.equal(p.activity.alarm, null, 'the new prompt clears the alarm');
  } finally {
    if (api.panes.get(p.key)) await closeAndWait(p);
  }
});

test('a rule for every agent goes under ## Lessons in the main folder, once', async () => {
  const repo = path.join(os.tmpdir(), `paneherd-rule-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(repo, { recursive: true });
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    writeFileSync(path.join(repo, 'AGENTS.md'), '# Project\r\n\r\nUse pnpm.\r\n');
    const add = (rule: string) => vscode.commands.executeCommand<string[] | null>('paneherd.addAgentRule', { root: repo, rule, files: ['AGENTS.md', 'CLAUDE.md'] });
    assert.deepEqual(await add('  - Run npm test\nbefore saying done '), ['AGENTS.md', 'CLAUDE.md']);
    assert.equal(readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'), '# Project\r\n\r\nUse pnpm.\r\n\r\n## Lessons\r\n\r\n- Run npm test before saying done\r\n');
    assert.equal(readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8'), '## Lessons\n\n- Run npm test before saying done\n');
    await add('Run npm test before saying done');
    await add('Never edit generated files');
    assert.equal(readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8'), '## Lessons\n\n- Run npm test before saying done\n- Never edit generated files\n');
    assert.equal(await add('   '), null, 'an empty rule writes nothing');
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});

test('queue for later: a prompt left for a time waits for it, shows when it starts, then goes to a free pane', async () => {
  const r = await api.panes.open({ cwd: ws });
  assert.ok(r.ok);
  const p = (r as { pane: Pane }).pane;
  try {
    await waitFor(() => p.status.state === 'ready', 'pane ready');
    const at = Date.now() + 8_000;
    const id = await vscode.commands.executeCommand<string | undefined>('paneherd.queueLater', { keys: [p.key], text: 'later please', at });
    assert.ok(id, 'queued');
    const typed = () => logOf(p).map((e) => e.data ?? '').join('');
    await waitFor(() => api.state().queue.tasks.some((x) => x.id === id && x.startsAt === at), 'the sidebar says when it starts');
    await new Promise((res) => setTimeout(res, 5_000));
    assert.ok(!typed().includes('later please'), 'not typed before its time, though the pane is free');
    await waitFor(() => typed().includes('later please'), () => `typed once its time came (${typed().slice(-200)})`, 20_000);
    await waitFor(() => !api.state().queue.tasks.some((x) => x.id === id), 'it left the queue once the pane took it');
  } finally {
    await closeAndWait(p);
  }
});

test('Codex spill: with Claude\'s window short and Codex\'s roomy, a standard worker runs on Codex, a heavy one stays, and the plan card offers it', async () => {
  const cfg = vscode.workspace.getConfiguration('paneherd');
  const codexPath = cfg.inspect<string>('codexPath')?.globalValue;
  await cfg.update('codexPath', process.env.PANEHERD_FAKE_CODEX, vscode.ConfigurationTarget.Global);
  // Codex's limits as Codex logs them, in the suite's own CODEX_HOME.
  const day = path.join(process.env.CODEX_HOME!, 'sessions', '2026', '11', '16');
  mkdirSync(day, { recursive: true });
  const line = { timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 } } } };
  writeFileSync(path.join(day, `rollout-spill-${randomBytes(3).toString('hex')}.jsonl`), `${JSON.stringify(line)}\n`);
  await api.refreshCodexLimits();
  const repo = path.join(os.tmpdir(), `paneherd-spill-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'one');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newLeadSession', { cwd: repo, goal: 'spill' });
  const lead = api.panes.get(key!)!;
  const opened: Pane[] = [lead];
  try {
    const args = lead.extra!.args;
    const mcp = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1]!, 'utf8')).mcpServers.paneherd;
    const tool = async (name: string, a: object = {}) => {
      const r = await fetch(mcp.url, { method: 'POST', headers: { ...mcp.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: a } }) });
      return ((await r.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
    };
    await waitFor(() => lead.status.state === 'ready' || lead.status.state === 'finished', 'lead ready');
    // Claude's 5-hour window at 95%.
    await turn(lead, 'usage 95 10').ended();
    await waitFor(() => api.usage()?.fiveHour?.usedPercent === 95, 'Claude at 95%');
    const std = await tool('spawn_worker', { task: 'std', name: 'std', tier: 'standard' });
    assert.match(std, /Codex.*runs on Codex instead of Claude Code: Claude's 5-hour window is 95% used/);
    const stdPane = api.panes.panes.find((p) => p.title === 'w1 · std')!;
    opened.push(stdPane);
    assert.equal(stdPane.agent, 'codex');
    // The tier's effort reaches Codex through the codex.cmd shim on Windows: no quotes.
    assert.deepEqual(stdPane.extra!.args, ['-c', 'model_reasoning_effort=medium']);
    const heavy = await tool('spawn_worker', { task: 'heavy', name: 'heavy', tier: 'heavy' });
    assert.doesNotMatch(heavy, /runs on Codex/);
    const heavyPane = api.panes.panes.find((p) => p.title === 'w2 · heavy')!;
    opened.push(heavyPane);
    assert.equal(heavyPane.agent, 'claude', 'heavy stays on Claude');
    // A plan that may not fit: its card offers to run its light and standard workers on Codex.
    await waitFor(() => Boolean(api.forecast()?.percentPerWeight), 'the window has a pace', 30_000);
    const t = turn(lead, 'plan # Plan\\n\\nPaneherd workers: heavy, standard, light');
    const item = await pendingFor(lead);
    const shown = api.state().permissions.find((x) => x.id === item.id)!;
    assert.deepEqual(shown.planCost?.spill, { workers: 2, codexUsed: 12, chosen: false });
    api.inbox.decide(item.id, 'deny');
    await t.ended();
  } finally {
    await closeAndWait(...opened.filter((p) => api.panes.get(p.key)));
    await cfg.update('codexPath', codexPath, vscode.ConfigurationTarget.Global);
  }
});

test('while you were away: coming back after long enough sums up the turns nobody watched; a short absence shows nothing', async () => {
  const dir = path.join(os.tmpdir(), `paneherd-back-e2e-${randomBytes(3).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  const aKey = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: dir, agent: 'claude' });
  const a = api.panes.get(aKey!)!;
  await waitFor(() => a.status.state === 'ready', 'first pane ready');
  const bKey = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd: dir, agent: 'claude' });
  const b = api.panes.get(bKey!)!;
  try {
    await waitFor(() => b.status.state === 'ready', 'second pane ready');
    // The second pane has the focus, so nobody watches the first one's turn.
    b.terminal.show(false);
    await new Promise((r) => setTimeout(r, 500));
    await turn(a, 'did the work').ended();
    await waitFor(() => (a.away?.turns ?? 0) >= 1, 'the turn was noted as unwatched');
    assert.equal(api.cameBack(5 * 60_000), null, 'five minutes away is not long enough');
    const text = api.cameBack(2 * 3_600_000);
    assert.match(text ?? '', /^While you were away \(2h 00m\): 1 turn ended/);
  } finally {
    await closeAndWait(a, b);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // left in the temp folder
    }
  }
});

// ---------------------------------------------------------------------------

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension<PaneherdApi>('paneherd.paneherd');
  assert.ok(ext, 'extension present');
  api = await ext.activate();
  ws = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  await api.license.clear();
  await vscode.workspace.getConfiguration('paneherd').update('claudePath', process.env.PANEHERD_FAKE_CLAUDE, vscode.ConfigurationTarget.Global);

  // PANEHERD_TEST_ONLY: a regular expression; only matching tests run.
  const only = process.env.PANEHERD_TEST_ONLY ? new RegExp(process.env.PANEHERD_TEST_ONLY) : null;
  const failed: string[] = [];
  for (const c of cases) {
    if (c.skip || (only && !only.test(c.name))) {
      console.log(`SKIP ${c.name} (${c.skip ?? 'not selected'})`);
      continue;
    }
    try {
      await c.fn();
      console.log(`PASS ${c.name}`);
    } catch (err) {
      failed.push(c.name);
      console.log(`FAIL ${c.name}\n${err instanceof Error ? err.stack : err}`);
    }
  }
  for (const p of api.panes.panes) api.panes.close(p.key);
  await api.license.clear();
  if (failed.length) throw new Error(`${failed.length} failed`);
}

// Marketplace screenshots, taken inside the test window (see test/run.mjs with
// PANEHERD_SCREENSHOTS=<output folder>). Four real claude panes (haiku) work on
// the demo project; the window is captured through the DevTools protocol.

import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { PaneherdApi } from '../../src/extension.ts';
import type { Pane } from '../../src/paneManager.ts';

const out = process.env.PANEHERD_SCREENSHOTS!;
const port = Number(process.env.PANEHERD_DEBUG_PORT);
const width = 1600;
const height = 1000;
let api: PaneherdApi;

async function waitFor(pred: () => boolean, label: string, timeout = 180_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A DevTools session on the workbench page. */
async function devtools() {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
  const page = targets.find((t) => t.type === 'page' && /workbench/.test(t.url));
  assert.ok(page, `workbench page among ${targets.map((t) => t.url).join(', ')}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const waiting = new Map<number, (msg: any) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    waiting.get(msg.id)?.(msg);
  };
  const call = (method: string, params: object = {}) =>
    new Promise<any>((resolve, reject) => {
      const n = ++id;
      waiting.set(n, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  return { call, close: () => ws.close() };
}

type DevTools = Awaited<ReturnType<typeof devtools>>;

async function rectOf(dt: DevTools, selector: string) {
  const r = await dt.call('Runtime.evaluate', {
    expression: `JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect() ?? null)`,
    returnByValue: true,
  });
  const rect = JSON.parse(r.result.value);
  assert.ok(rect, `element ${selector}`);
  return rect as { x: number; y: number; width: number; height: number };
}

async function shot(dt: DevTools, name: string, clip?: { x: number; y: number; width: number; height: number }) {
  const { data } = await dt.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
  writeFileSync(path.join(out, `${name}.png`), Buffer.from(data, 'base64'));
  console.log(`wrote ${name}.png`);
}

const pending = (p: Pane) => api.inbox.items.some((i) => i.paneKey === p.key);

export async function run(): Promise<void> {
  mkdirSync(out, { recursive: true });
  const ext = vscode.extensions.getExtension<PaneherdApi>('paneherd.paneherd');
  assert.ok(ext, 'extension present');
  api = await ext.activate();
  const cwd = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  assert.equal(await vscode.commands.executeCommand('paneherd.enterLicense', process.env.PANEHERD_TEST_LICENSE), true);

  const cfg = vscode.workspace.getConfiguration('paneherd');
  await cfg.update('claudePath', process.env.PANEHERD_REAL_CLAUDE, vscode.ConfigurationTarget.Global);
  await cfg.update('extraArgs', ['--model', 'haiku', '--permission-mode', 'default', '--setting-sources', 'project,local'], vscode.ConfigurationTarget.Global);

  const dt = await devtools();
  await dt.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
  await vscode.commands.executeCommand('workbench.action.closePanel');
  await vscode.commands.executeCommand('workbench.view.extension.paneherd');
  await api.endTour();
  // The real Claude history of this machine stays out of the pictures.
  api.onlySessionsIn(cwd);
  await sleep(1500);

  const prompts = [
    'Add input validation to POST /todos in src/server.js: answer 400 with an error message when title is missing or blank.',
    'Add a short "API" section to README.md that lists the endpoints in src/server.js.',
    'In three short bullet points, explain how src/store.js stores todos.',
    'Add a DELETE /todos/:id endpoint to src/server.js that answers 204, or 404 when the todo does not exist.',
  ];
  const panes: Pane[] = [];
  try {
    for (let i = 0; i < prompts.length; i++) {
      const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd });
      assert.ok(key, 'pane opened');
      panes.push(api.panes.get(key)!);
    }
    await vscode.commands.executeCommand('paneherd.arrange');
    for (const p of panes) await waitFor(() => p.status.state === 'ready', `pane ${p.key} ready`);
    panes.forEach((p, i) => api.panes.broadcast([p.key], prompts[i]!));

    // The explainer finishes; the others stop at a permission prompt.
    const [edit, docs, explain, del] = panes as [Pane, Pane, Pane, Pane];
    await waitFor(() => explain.status.state === 'finished', 'explainer finished');
    await waitFor(() => pending(edit) && pending(docs) && pending(del), 'three permission prompts');
    assert.ok(await vscode.commands.executeCommand('paneherd.queue', { keys: [edit.key], text: 'Then add a test for the new validation to test/.' }));
    await vscode.commands.executeCommand('workbench.view.extension.paneherd');
    await sleep(2500);
    await vscode.commands.executeCommand('notifications.clearAll');
    await sleep(500);

    // Without the title bar, which names the window an Extension Development Host.
    const title = await rectOf(dt, '.part.titlebar');
    await shot(dt, 'grid', { x: 0, y: title.height, width, height: height - title.height });
    const sidebar = await rectOf(dt, '.part.sidebar');
    await shot(dt, 'sidebar', { x: sidebar.x, y: sidebar.y, width: sidebar.width, height: sidebar.height });
  } catch (err) {
    console.log(`pane states: ${panes.map((p) => `${p.status.state}${p.status.message ? ` (${p.status.message})` : ''}`).join(', ')}; inbox ${api.inbox.items.length}`);
    await shot(dt, 'failure').catch(() => {});
    throw err;
  } finally {
    dt.close();
    for (const p of api.panes.panes) api.panes.close(p.key);
    await cfg.update('claudePath', undefined, vscode.ConfigurationTarget.Global);
    await cfg.update('extraArgs', undefined, vscode.ConfigurationTarget.Global);
    await api.license.clear();
  }
}

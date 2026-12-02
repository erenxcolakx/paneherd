// The Marketplace demo GIF, recorded inside the test window (see test/run.mjs with
// PANEHERD_SCREENSHOTS=<folder> and PANEHERD_SCENE=gif). Real claude panes (haiku)
// work on the demo project while frames are captured through the DevTools protocol;
// test/screenshots/frames-to-gif.mjs turns them into the GIF.

import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { PaneherdApi } from '../../src/extension.ts';
import type { Pane } from '../../src/paneManager.ts';

const out = process.env.PANEHERD_SCREENSHOTS!;
const port = Number(process.env.PANEHERD_DEBUG_PORT);
const width = 1280;
const height = 800;
const FPS = 4;
let api: PaneherdApi;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, label: string, timeout = 180_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await sleep(250);
  }
}

async function devtools() {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
  const page = targets.find((t) => t.type === 'page' && /workbench/.test(t.url));
  assert.ok(page, 'workbench page');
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

const pending = (p: Pane) => api.inbox.items.some((i) => i.paneKey === p.key);

export async function run(): Promise<void> {
  const frames = path.join(out, 'frames');
  mkdirSync(frames, { recursive: true });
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

  // Frames at FPS until `recording` is cleared.
  let recording = true;
  let n = 0;
  const recorder = (async () => {
    while (recording) {
      const t0 = Date.now();
      // The test window's own toasts ("Pro unlocked", "extensions disabled") are not part of the demo.
      if (n % 8 === 0) void vscode.commands.executeCommand('notifications.clearAll');
      try {
        const { data } = await dt.call('Page.captureScreenshot', { format: 'jpeg', quality: 80, captureBeyondViewport: false });
        writeFileSync(path.join(frames, `f${String(n++).padStart(5, '0')}.jpg`), Buffer.from(data, 'base64'));
      } catch {
        // a frame lost during a layout change is not worth stopping for
      }
      await sleep(Math.max(0, 1000 / FPS - (Date.now() - t0)));
    }
  })();

  const prompts = [
    'Add input validation to POST /todos in src/server.js: answer 400 with an error message when title is missing or blank.',
    'Add a DELETE /todos/:id endpoint to src/server.js that answers 204, or 404 when the todo does not exist.',
    'In three short bullet points, explain how src/store.js stores todos.',
  ];
  const panes: Pane[] = [];
  try {
    await sleep(1500);
    for (let i = 0; i < prompts.length; i++) {
      const key = await vscode.commands.executeCommand<string | undefined>('paneherd.newSession', { cwd });
      assert.ok(key, 'pane opened');
      panes.push(api.panes.get(key)!);
      await sleep(600);
    }
    await vscode.commands.executeCommand('paneherd.arrange');
    for (const p of panes) await waitFor(() => p.status.state === 'ready', `pane ${p.key} ready`);
    await sleep(800);
    panes.forEach((p, i) => api.panes.broadcast([p.key], prompts[i]!));

    const [edit, del, explain] = panes as [Pane, Pane, Pane];
    await waitFor(() => explain.status.state === 'finished', 'explainer finished');
    await waitFor(() => pending(edit) && pending(del), 'two permission prompts');
    await vscode.commands.executeCommand('workbench.view.extension.paneherd');
    await vscode.commands.executeCommand('notifications.clearAll');
    await sleep(3500);

    // Answer every permission prompt from the sidebar inbox, one at a time so each is seen.
    const settle = async (panesToWatch: Pane[]) => {
      const end = Date.now() + 180_000;
      while (panesToWatch.some((p) => p.status.state !== 'finished')) {
        assert.ok(Date.now() < end, 'panes finished');
        const item = api.inbox.items.find((i) => panesToWatch.some((p) => p.key === i.paneKey));
        if (item) {
          await sleep(2200);
          api.inbox.decide(item.id, 'allow');
        }
        await sleep(400);
      }
    };
    await settle([edit, del]);
    await vscode.commands.executeCommand('notifications.clearAll');
    await sleep(1500);

    // The budget: set it under what the editing pane has used, then ask for more work.
    const share = api.forecast()?.bySession.get(api.panes.currentSessionId(edit)) ?? null;
    console.log(`edit pane share: ${share}`);
    assert.ok(share !== null && share > 0, 'a known usage share (needs Claude to have reported its limits)');
    await cfg.update('paneBudget', share * 0.5, vscode.ConfigurationTarget.Global);
    api.panes.broadcast([edit.key], 'Then add a test for the new validation to test/.');
    await waitFor(() => pending(edit), 'the budget question', 120_000);
    await vscode.commands.executeCommand('notifications.clearAll');
    await sleep(4500);
  } catch (err) {
    console.log(`pane states: ${panes.map((p) => `${p.status.state}${p.status.message ? ` (${p.status.message})` : ''}`).join(', ')}; inbox ${api.inbox.items.length}`);
    throw err;
  } finally {
    recording = false;
    await recorder;
    console.log(`wrote ${n} frames`);
    dt.close();
    for (const p of api.panes.panes) api.panes.close(p.key);
    await cfg.update('claudePath', undefined, vscode.ConfigurationTarget.Global);
    await cfg.update('extraArgs', undefined, vscode.ConfigurationTarget.Global);
    await cfg.update('paneBudget', undefined, vscode.ConfigurationTarget.Global);
    await api.license.clear();
  }
}

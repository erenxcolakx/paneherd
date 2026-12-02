// The built extension in a real Chrome against the real companion server.
//
// Starts CompanionServer (as a VS Code window would) on the real port range,
// launches Chrome headless with a throwaway profile, loads dist/extension over
// the DevTools pipe, and drives the popup like a user: pair, see the badge and
// notifications, answer a prompt, show a pane, survive a worker restart, and
// get unpaired.
//
//   node build.mjs && node test/smoke.ts
//
// CHROME_PATH picks the browser (default: the standard Windows/macOS/Linux
// install). PANEHERD_SHOTS=<folder> saves popup screenshots there.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import { CompanionServer, type CompanionAuth } from '../../vscode/src/companionServer.ts';
import type { CompanionPane, CompanionPermission, CompanionWindow } from '../../core/src/companion.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, '..', 'dist', 'extension');
const shots = process.env.PANEHERD_SHOTS ? path.resolve(process.env.PANEHERD_SHOTS) : null;

function chromePath(): string {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ];
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) throw new Error('Chrome not found; set CHROME_PATH');
  return found;
}

// ---------------------------------------------------------------- DevTools over a pipe

type Json = Record<string, any>;

class Cdp {
  #id = 0;
  #pending = new Map<number, { resolve(v: Json): void; reject(e: Error): void; method: string }>();
  #listeners: ((m: Json) => void)[] = [];
  #buf = '';
  readonly #out: Writable;

  constructor(out: Writable, input: Readable) {
    this.#out = out;
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      this.#buf += chunk;
      let i: number;
      while ((i = this.#buf.indexOf('\0')) >= 0) {
        const m = JSON.parse(this.#buf.slice(0, i)) as Json;
        this.#buf = this.#buf.slice(i + 1);
        if (typeof m.id === 'number' && this.#pending.has(m.id)) {
          const p = this.#pending.get(m.id)!;
          this.#pending.delete(m.id);
          if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`));
          else p.resolve(m.result ?? {});
        } else for (const l of this.#listeners) l(m);
      }
    });
  }

  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    const id = ++this.#id;
    this.#out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    return new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject, method }));
  }

  on(fn: (m: Json) => void): void {
    this.#listeners.push(fn);
  }
}

// ---------------------------------------------------------------- helpers

async function waitFor<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, label: string, timeout = 15_000): Promise<T> {
  const end = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
      last = v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for: ${label} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

class MemoryAuth implements CompanionAuth {
  tokens = new Map<string, string>();
  check(token: string, origin: string): boolean {
    return this.tokens.get(origin) === token;
  }
  async issue(origin: string): Promise<string> {
    const token = crypto.randomUUID();
    this.tokens.set(origin, token);
    return token;
  }
}

const pane = (key: string, over: Partial<CompanionPane> = {}): CompanionPane => ({ key, title: `Fix the ${key} tests`, project: 'todo-api', state: 'working', attention: false, alarm: null, ...over });
const permission = (id: string, paneKey: string): CompanionPermission => ({
  id,
  paneKey,
  title: `Fix the ${paneKey} tests`,
  project: 'todo-api',
  tool: 'Bash',
  detail: 'npm test -- --watch=false',
  conflict: null,
  canAlways: true,
  since: Date.now(),
});
const window = (over: Partial<CompanionWindow> = {}): CompanionWindow => ({
  id: 'win-1',
  name: 'todo-api',
  app: 'Visual Studio Code',
  scheme: 'vscode',
  focused: false,
  plan: 'pro',
  notifications: true,
  inbox: true,
  panes: [],
  permissions: [],
  ...over,
});

// ---------------------------------------------------------------- run

const auth = new MemoryAuth();
const calls: string[] = [];
let current = window();
const server = new CompanionServer(auth, {
  snapshot: () => current,
  decide: (id, d) => calls.push(`decide ${id} ${d}`),
  focus: (key) => calls.push(`focus ${key}`),
});
const setWindow = (w: CompanionWindow) => {
  current = w;
  server.push(w);
};

const profile = mkdtempSync(path.join(os.tmpdir(), 'paneherd-chrome-'));
const chrome = spawn(
  chromePath(),
  [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--lang=en-US',
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] },
);
let chromeLog = '';
chrome.stderr!.setEncoding('utf8');
chrome.stderr!.on('data', (d: string) => (chromeLog = (chromeLog + d).slice(-4000)));
const cdp = new Cdp(chrome.stdio[3] as Writable, chrome.stdio[4] as Readable);
const log: string[] = [];
cdp.on((m) => {
  if (m.method === 'Runtime.consoleAPICalled') log.push(`console.${m.params.type}: ${m.params.args.map((a: Json) => a.value ?? a.description).join(' ')}`);
  if (m.method === 'Runtime.exceptionThrown') log.push(`exception: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
  if (m.method === 'Log.entryAdded') log.push(`log.${m.params.entry.level} (${m.params.entry.source}): ${m.params.entry.text}`);
});

let failed = false;
const step = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed = true;
    console.log(`FAIL ${name}\n${e instanceof Error ? e.stack : e}`);
    throw e;
  }
};

try {
  const port = await server.start();
  assert.ok(port, 'a companion port is free');
  const { id: extId } = await cdp.send('Extensions.loadUnpacked', { path: extensionDir });

  /** Attach to the extension's service worker (again, after it was stopped). */
  const worker = async (): Promise<string> => {
    const target = await waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return (targetInfos as Json[]).find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
    }, 'service worker');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    return sessionId;
  };
  let sw = await worker();
  const inWorker = async (expr: string): Promise<any> => {
    const r = await cdp.send('Runtime.evaluate', { expression: `(async () => (${expr}))()`, awaitPromise: true, returnByValue: true }, sw);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const badge = () => inWorker('chrome.action.getBadgeText({})');
  const notifications = async () => Object.keys(await inWorker('chrome.notifications.getAll()')).sort();

  /** A tab with the popup page, as the toolbar button would open it. */
  const popup = async () => {
    const { targetId } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html` });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 600, deviceScaleFactor: 2, mobile: false }, sessionId);
    const run = async (expr: string): Promise<any> => {
      const r = await cdp.send('Runtime.evaluate', { expression: `(async () => (${expr}))()`, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    const text = () => run('document.body.innerText');
    const shot = async (name: string) => {
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      await new Promise((r) => setTimeout(r, 300));
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
      writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
    };
    const close = () => cdp.send('Target.closeTarget', { targetId });
    const enterCode = async (code: string) => {
      await waitFor(() => run(`!!document.getElementById('code')`), 'pairing form');
      await run(`(document.getElementById('code').value = ${JSON.stringify(code)}, document.querySelector('form').requestSubmit(), true)`);
    };
    return { run, text, shot, close, enterCode };
  };

  await step('unpaired: no badge, the popup asks for a code', async () => {
    assert.equal(await badge(), '');
    const p = await popup();
    await waitFor(async () => (await p.text()).includes('Connect to VS Code'), 'pairing view');
    await p.shot('1-pair');
    // Not a code, then a wrong one: told why, nothing paired.
    await p.enterCode('hello');
    await waitFor(async () => (await p.text()).includes('Enter the 6 characters'), 'format error');
    server.pair();
    await p.enterCode('AAA-AAA');
    await waitFor(async () => (await p.text()).includes('did not accept this code'), 'code error');
    await p.close();
  });

  await step('pairing with the code VS Code shows connects, and the window appears', async () => {
    setWindow(window({ panes: [pane('auth'), pane('db', { state: 'ready' })] }));
    const code = server.pair();
    const p = await popup();
    await p.enterCode(`${code.slice(0, 3)}-${code.slice(3)}`.toLowerCase());
    await waitFor(async () => (await p.text()).includes('Fix the auth tests'), 'panes in the popup');
    assert.equal(server.clientCount, 1);
    assert.match(await p.text(), /Working · todo-api/);
    await p.close();
  });

  await step('a waiting pane and a permission prompt: badge 2, a notification each', async () => {
    setWindow(window({ panes: [pane('auth', { state: 'permission', attention: true }), pane('db', { state: 'finished', attention: true })], permissions: [permission('p1', 'auth')] }));
    await waitFor(async () => (await badge()) === '2', 'badge 2');
    assert.deepEqual(await waitFor(async () => ((await notifications()).length === 2 ? notifications() : null), 'two notifications'), ['pane|win-1|db|finished', 'permission|win-1|p1']);
  });

  await step('Allow in the popup reaches VS Code', async () => {
    const p = await popup();
    await waitFor(async () => (await p.text()).includes('npm test -- --watch=false'), 'permission card');
    await p.shot('2-permission');
    await p.run(`(document.querySelector('.permission button.primary').click(), true)`);
    await waitFor(() => calls.includes('decide p1 allow'), 'decide reached the server');
    // VS Code answers: the prompt goes, so does its notification.
    setWindow(window({ panes: [pane('auth', { state: 'working' }), pane('db', { state: 'finished', attention: true })] }));
    await waitFor(async () => (await notifications()).join() === 'pane|win-1|db|finished', 'permission notification cleared');
    await waitFor(async () => (await badge()) === '1', 'badge 1');
    await p.close();
  });

  await step('Show focuses the pane and opens the editor link, in a tab that closes itself', async () => {
    const p = await popup();
    await waitFor(async () => (await p.text()).includes('Your turn'), 'finished pane');
    await p.shot('3-panes');
    await p.run(`([...document.querySelectorAll('.pane')].find((b) => b.textContent.includes('db')).click(), true)`);
    await waitFor(() => calls.includes('focus db'), 'focus reached the server');
    const opener = await waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return (targetInfos as Json[]).find((t) => t.url.includes('/open.html#'));
    }, 'opener tab');
    assert.match(opener.url, /open\.html#scheme=vscode&pane=db$/);
    await waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return !(targetInfos as Json[]).some((t) => t.url.includes('/open.html#'));
    }, 'opener tab closed', 15_000);
    await p.close();
  });

  await step('the window has focus: nothing new is notified, the badge still counts', async () => {
    setWindow(window({ focused: true, panes: [pane('auth', { state: 'finished', attention: true }), pane('db', { state: 'finished', attention: true })] }));
    await waitFor(async () => (await badge()) === '2', 'badge 2');
    assert.deepEqual(await notifications(), ['pane|win-1|db|finished']);
  });

  await step('a restarted worker reconnects without notifying again', async () => {
    await cdp.send('Target.detachFromTarget', { sessionId: sw });
    const { targetInfos } = await cdp.send('Target.getTargets');
    const target = (targetInfos as Json[]).find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
    await cdp.send('Target.closeTarget', { targetId: target!.targetId });
    await waitFor(() => server.clientCount === 0, 'old connection closed');
    // Opening the popup wakes the worker, as clicking the toolbar button would.
    const p = await popup();
    await waitFor(() => server.clientCount === 1, 'reconnected');
    sw = await worker();
    await waitFor(async () => (await badge()) === '2', 'badge restored');
    assert.deepEqual(await notifications(), ['pane|win-1|db|finished']);
    await p.close();
  });

  await step('free plan: no notifications, the popup says what Pro adds', async () => {
    setWindow(window({ plan: 'free', notifications: false, inbox: false, panes: [pane('auth', { state: 'permission', attention: true })] }));
    await waitFor(async () => (await badge()) === '1', 'badge 1');
    const p = await popup();
    await waitFor(async () => (await p.text()).includes('With Paneherd Pro, answer permission prompts here'), 'Pro note');
    await p.shot('4-free');
    assert.deepEqual(await notifications(), []);
    await p.close();
  });

  await step('unpaired in VS Code: the browser forgets its token and asks for a code again', async () => {
    auth.tokens.clear();
    server.disconnectAll();
    await waitFor(async () => (await inWorker(`chrome.storage.local.get('token')`)).token === undefined, 'token forgotten', 45_000);
    assert.equal(await badge(), '');
    const p = await popup();
    await waitFor(async () => (await p.text()).includes('Connect to VS Code'), 'pairing view again');
    await p.close();
  });
  await step('chrome://extensions lists no errors for the extension', async () => {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'chrome://extensions' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const info = await waitFor(async () => {
      const r = await cdp.send('Runtime.evaluate', { expression: `chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extId)})`, awaitPromise: true, returnByValue: true }, sessionId);
      return r.result?.value;
    }, 'extension info');
    assert.deepEqual({ manifest: info.manifestErrors, runtime: info.runtimeErrors.map((e: Json) => e.message) }, { manifest: [], runtime: [] });
    assert.deepEqual(info.warnings ?? [], []);
  });
  if (shots) {
    await step('Web Store images', async () => {
      const png = (name: string) => `data:image/png;base64,${readFileSync(path.join(shots, `${name}.png`)).toString('base64')}`;
      const icon = `data:image/png;base64,${readFileSync(path.join(extensionDir, 'icons', 'icon128.png')).toString('base64')}`;
      const font = `font-family: 'Segoe UI', system-ui, sans-serif; color: #e6edf3;`;
      const page = async (name: string, width: number, height: number, html: string) => {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Page.enable', {}, sessionId);
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
        const { frameTree } = await cdp.send('Page.getFrameTree', {}, sessionId);
        await cdp.send('Page.setDocumentContent', { frameId: frameTree.frame.id, html: `<body style="margin:0;width:${width}px;height:${height}px;overflow:hidden;background:#16181b;${font}">${html}</body>` }, sessionId);
        await new Promise((r) => setTimeout(r, 500));
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
        writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
        await cdp.send('Target.closeTarget', { targetId });
      };
      const popupImg = (name: string) => `<img src="${png(name)}" style="width:300px;height:500px;object-fit:cover;object-position:top;border-radius:12px;border:1px solid #3d444d;box-shadow:0 12px 40px #0008">`;
      await page(
        'store-screenshot',
        1280,
        800,
        `<div style="display:flex;align-items:center;gap:56px;height:100%;padding:0 72px;box-sizing:border-box">
          <div style="flex:1">
            <img src="${icon}" width="72" height="72">
            <h1 style="font-size:44px;line-height:1.15;margin:20px 0 16px">Know when a Claude Code pane needs you, from Chrome</h1>
            <p style="font-size:21px;line-height:1.5;color:#9198a1;margin:0">The badge counts waiting panes. Answer permission prompts with Allow, Always or Deny, or jump to the pane in VS Code.</p>
            <p style="font-size:17px;color:#e8743b;margin-top:28px">Local only: talks to the Paneherd editor extension over 127.0.0.1</p>
          </div>
          ${popupImg('2-permission')}${popupImg('3-panes')}
        </div>`,
      );
      await page(
        'store-promo',
        440,
        280,
        `<div style="display:flex;flex-direction:column;justify-content:center;height:100%;padding:0 36px;box-sizing:border-box">
          <div style="display:flex;align-items:center;gap:14px"><img src="${icon}" width="56" height="56"><span style="font-size:30px;font-weight:700">Paneherd</span></div>
          <p style="font-size:19px;line-height:1.4;margin:18px 0 0">Claude Code panes that need you, on your Chrome toolbar.</p>
        </div>`,
      );
    });
  }
} catch {
  failed = true;
} finally {
  server.stop();
  await cdp.send('Browser.close').catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  if (chrome.exitCode === null) chrome.kill();
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  // Refused connections to ports without an editor window are expected.
  const noise = log.filter((l) => !/^log\.verbose/.test(l) && !/\(network\): WebSocket connection to/.test(l));
  if (noise.length) console.log(`\nextension console:\n  ${noise.slice(-40).join('\n  ')}`);
  if (failed && chromeLog) console.log(`\nchrome stderr (tail):\n${chromeLog}`);
}
process.exit(failed ? 1 : 0);

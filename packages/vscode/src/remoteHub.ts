// The phone remote in a window: one RemoteLink per paired phone, the status bar
// item that says a phone is connected, and the commands that pair and disconnect
// phones. The protocol is in @paneherd/core (remote.ts), the sockets in remoteLink.ts.

import * as vscode from 'vscode';
import { createHash, randomBytes } from 'node:crypto';
import qrcode from 'qrcode-generator';
import { type CompanionWindow } from '@paneherd/core';
import { RemoteLink, startPairing, type LinkHandlers } from './remoteLink.ts';
import type { RemoteDevices } from './remoteDevices.ts';
import { sendPush, vapidKeys } from './webPush.ts';
import type { PhoneNotification } from './phoneNotify.ts';

const t = vscode.l10n.t;

export interface RemoteHubOptions {
  windowId: string;
  relay(): string;
  page(): string;
  handlers: Omit<LinkHandlers, 'onPhones' | 'onPush'>;
}

export class RemoteHub implements vscode.Disposable {
  readonly #devices: RemoteDevices;
  readonly #opts: RemoteHubOptions;
  /** Device id -> its link, and the relay it was opened on. */
  readonly #links = new Map<string, { link: RemoteLink; relay: string }>();
  readonly #status: vscode.StatusBarItem;
  #panel: vscode.WebviewPanel | null = null;

  constructor(devices: RemoteDevices, opts: RemoteHubOptions) {
    this.#devices = devices;
    this.#opts = opts;
    this.#status = vscode.window.createStatusBarItem('paneherd.remote', vscode.StatusBarAlignment.Left, 99);
    this.#status.name = t('Paneherd phone remote');
    this.#status.command = 'paneherd.unpairPhones';
  }

  /** Open a link for every paired phone, close the links of phones that were disconnected. */
  reconcile(): void {
    const relay = this.#opts.relay();
    const ids = new Set(this.#devices.devices.map((d) => d.id));
    for (const [id, l] of this.#links) {
      if (ids.has(id) && l.relay === relay) continue;
      void l.link.close();
      this.#links.delete(id);
    }
    for (const d of this.#devices.devices) {
      if (this.#links.has(d.id)) continue;
      const link = new RemoteLink(relay, d.secret, this.#opts.windowId, {
        ...this.#opts.handlers,
        onPhones: () => this.#showStatus(),
        onPush: (sub) => void this.#devices.setPush(d.id, sub),
      });
      this.#links.set(d.id, { link, relay });
      void link.start();
    }
    this.#showStatus();
  }

  /** The window changed: tell the phones that are listening. */
  push(window: CompanionWindow): void {
    for (const { link } of this.#links.values()) link.push(window);
  }

  /** Notify every phone that asked to be; one that unsubscribed for good is forgotten. */
  notify(n: PhoneNotification): void {
    for (const d of this.#devices.devices) {
      if (!d.push) continue;
      const sub = d.push;
      // A later notification about the same pane replaces one the push service has not delivered yet.
      const topic = createHash('sha256').update(n.tag).digest('base64url').slice(0, 32);
      void sendPush(sub, n, vapidKeys(d.secret), { topic }).then((r) => {
        if (r === 'gone') void this.#devices.setPush(d.id, null, sub.endpoint);
      });
    }
  }

  #showStatus(): void {
    const phones = [...this.#links.values()].reduce((n, l) => n + l.link.phones, 0);
    if (!phones) return this.#status.hide();
    this.#status.text = `$(device-mobile) ${phones}`;
    this.#status.tooltip = phones === 1 ? t('A phone is connected to Paneherd. Click to disconnect phones.') : t('{0} phones are connected to Paneherd. Click to disconnect phones.', phones);
    this.#status.show();
  }

  /** "Pair a Phone…": a one-time QR code, then the user's say before the phone is let in. */
  async pair(): Promise<void> {
    if (this.#panel) return this.#panel.reveal();
    const allow = async (name: string) => {
      const yes = t('Allow');
      const pick = await vscode.window.showWarningMessage(
        t('Let “{0}” control Paneherd?', name),
        {
          modal: true,
          detail: t(
            'It will see your panes, their recent conversations and your permission prompts, can answer the prompts, can start sessions in your recent folders, and can type prompts into your panes, which agents may act on. Allow it only if you just scanned the code with your own phone.',
          ),
        },
        yes,
      );
      return pick === yes;
    };
    let pairing;
    try {
      pairing = await startPairing(this.#opts.relay(), this.#opts.page(), allow);
    } catch {
      void vscode.window.showErrorMessage(t('Could not start pairing. Check your connection and try again.'));
      return;
    }
    const panel = vscode.window.createWebviewPanel('paneherd.pairPhone', t('Pair a Phone'), vscode.ViewColumn.Active, { enableScripts: true });
    this.#panel = panel;
    panel.webview.html = pairingHtml(panel.webview, pairing.url, pairing.expires);
    panel.webview.onDidReceiveMessage((m: { type?: string }) => {
      if (m.type === 'copy') {
        void vscode.env.clipboard.writeText(pairing.url);
        void vscode.window.showWarningMessage(t('Pairing link copied. Open it only on your own phone: it works once, for 5 minutes.'));
      }
    });
    panel.onDidDispose(() => {
      this.#panel = null;
      pairing.cancel();
    });
    const device = await pairing.done;
    if (!device) {
      if (this.#panel === panel) void panel.webview.postMessage({ type: 'expired' });
      return;
    }
    const saved = await this.#devices.add(device.name, device.secret);
    void vscode.window.showInformationMessage(t('“{0}” is paired. It can now see and answer your panes.', saved.name));
    if (this.#panel === panel) panel.dispose();
  }

  /** "Disconnect Phones…": one, several, or all of them. */
  async unpair(): Promise<void> {
    const devices = this.#devices.devices;
    if (!devices.length) {
      void vscode.window.showInformationMessage(t('No phones are paired.'));
      return;
    }
    const items = devices.map((d) => ({ label: d.name, description: t('paired {0}', new Date(d.pairedAt).toLocaleDateString()), id: d.id, picked: devices.length === 1 }));
    const picks = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: t('Phones to disconnect; they will need to be paired again') });
    if (!picks?.length) return;
    await this.#devices.remove(picks.map((p) => p.id));
    void vscode.window.showInformationMessage(picks.length === 1 ? t('“{0}” is disconnected.', picks[0]!.label) : t('{0} phones are disconnected.', picks.length));
  }

  dispose(): void {
    for (const { link } of this.#links.values()) void link.close();
    this.#links.clear();
    this.#status.dispose();
    this.#panel?.dispose();
  }
}

function pairingHtml(webview: vscode.Webview, url: string, expires: number): string {
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const svg = qr.createSvgTag({ cellSize: 6, margin: 3, scalable: true });
  const nonce = randomBytes(16).toString('base64');
  const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:;`;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); display: grid; place-items: center; min-height: 100vh; margin: 0; }
  main { max-width: 420px; padding: 24px; text-align: center; }
  h1 { font-size: 1.4em; margin: 0 0 6px; }
  p { color: var(--vscode-descriptionForeground); line-height: 1.5; margin: 0 0 16px; }
  .qr { width: 260px; height: 260px; margin: 8px auto 16px; padding: 10px; background: #fff; border-radius: 12px; }
  .qr svg { width: 100%; height: 100%; display: block; }
  .qr.gone { opacity: 0.1; }
  .row { display: flex; gap: 8px; justify-content: center; align-items: center; flex-wrap: wrap; }
  button { min-height: 32px; padding: 0 14px; border: 0; border-radius: 4px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); cursor: pointer; font: inherit; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .time { font-variant-numeric: tabular-nums; color: var(--vscode-descriptionForeground); }
  .note { margin-top: 18px; font-size: 0.92em; border-left: 3px solid var(--vscode-editorWarning-foreground); text-align: left; padding: 6px 10px; }
</style></head>
<body><main>
  <h1>${esc(t('Pair a phone'))}</h1>
  <p>${esc(t('Scan this code with your phone’s camera. Your phone opens paneherd.com/remote, and VS Code asks you to allow it.'))}</p>
  <div class="qr" id="qr" role="img" aria-label="${esc(t('QR code for pairing a phone'))}">${svg}</div>
  <div class="row"><span class="time" id="time"></span><button id="copy">${esc(t('Copy link'))}</button></div>
  <p class="note">${esc(t('The code works once, for 5 minutes. Do not share it or a screenshot of it: whoever opens it can ask to control your agents.'))}</p>
</main>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const expires = ${expires};
  const time = document.getElementById('time');
  const tick = () => {
    const s = Math.max(0, Math.round((expires - Date.now()) / 1000));
    time.textContent = s ? ${JSON.stringify(t('Expires in'))} + ' ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') : ${JSON.stringify(t('Expired. Run Pair a Phone again.'))};
    if (!s) expired();
  };
  const expired = () => { document.getElementById('qr').classList.add('gone'); document.getElementById('copy').disabled = true; clearInterval(timer); time.textContent = ${JSON.stringify(t('Expired. Run Pair a Phone again.'))}; };
  const timer = setInterval(tick, 1000); tick();
  document.getElementById('copy').addEventListener('click', () => vscode.postMessage({ type: 'copy' }));
  window.addEventListener('message', (e) => { if (e.data && e.data.type === 'expired') expired(); });
</script>
</body></html>`;
}

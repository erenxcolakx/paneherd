// The toolbar popup: pairing, then every window's permission prompts and panes.
// It reads what the service worker saved and asks the worker to act.

import type { CompanionDecision, CompanionPane, CompanionPermission, CompanionWindow } from '../../core/src/companion.ts';
import { TOKEN_KEY, VIEW_KEY, msg, type PairResult, type PopupRequest, type View } from './shared.ts';

const root = document.getElementById('root')!;
const send = <T = unknown>(r: PopupRequest) => chrome.runtime.sendMessage<T>(r);

type Child = Node | string | null | false;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const c of children) if (c) e.append(c);
  return e;
}

function button(label: string, cls: string, onClick: (b: HTMLButtonElement) => void, title?: string): HTMLButtonElement {
  const b = h('button', { class: cls, type: 'button', ...(title ? { title } : {}) }, label);
  b.addEventListener('click', () => onClick(b));
  return b;
}

// ---------------------------------------------------------------- pairing

function pairingView(): HTMLElement {
  const input = h('input', { id: 'code', placeholder: 'ABC-DEF', maxlength: '9', autocomplete: 'off', spellcheck: 'false', 'aria-label': msg('codeLabel') });
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { class: 'primary', type: 'submit' }, msg('connect'));
  const form = h('form', { class: 'pair' }, input, submit);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    submit.disabled = true;
    error.textContent = msg('connecting');
    const r = await send<PairResult>({ t: 'pair', code: input.value });
    submit.disabled = false;
    if (r?.ok) return void load();
    error.textContent = msg(`pairError_${r?.reason ?? 'nowindow'}`);
    input.select();
  });
  queueMicrotask(() => input.focus());
  return h(
    'section',
    { class: 'intro' },
    h('h1', {}, msg('pairTitle')),
    h('ol', {}, h('li', {}, msg('pairStep1')), h('li', {}, msg('pairStep2')), h('li', {}, msg('pairStep3'))),
    form,
    error,
  );
}

// ---------------------------------------------------------------- windows

function decide(w: CompanionWindow, p: CompanionPermission, decision: CompanionDecision, card: HTMLElement): void {
  for (const b of card.querySelectorAll('button')) b.disabled = true;
  void send({ t: 'decide', windowId: w.id, id: p.id, decision });
}

function permissionView(w: CompanionWindow, p: CompanionPermission): HTMLElement {
  const card = h(
    'div',
    { class: 'permission' },
    h('div', { class: 'title' }, p.title, h('span', { class: 'muted' }, ` · ${p.project}`)),
    h('div', { class: 'call' }, h('strong', {}, p.tool), p.detail ? h('code', {}, p.detail) : null),
    p.conflict ? h('div', { class: 'conflict' }, p.conflict) : null,
  );
  card.append(
    h(
      'div',
      { class: 'actions' },
      button(msg('allow'), 'primary', () => decide(w, p, 'allow', card)),
      p.canAlways ? button(msg('always'), '', () => decide(w, p, 'always', card), msg('alwaysTitle')) : null,
      button(msg('deny'), '', () => decide(w, p, 'deny', card)),
      button(msg('show'), 'link', () => void send({ t: 'show', windowId: w.id, key: p.paneKey })),
    ),
  );
  return card;
}

function paneView(w: CompanionWindow, p: CompanionPane): HTMLElement {
  const row = h(
    'button',
    { class: `pane state-${p.state}${p.attention ? ' attention' : ''}${p.alarm ? ' alarm' : ''}`, type: 'button', title: msg('showTitle') },
    h('span', { class: 'dot', 'aria-hidden': 'true' }),
    h(
      'span',
      { class: 'text' },
      h('span', { class: 'title' }, p.title),
      h('span', { class: 'meta' }, h('span', { class: 'state' }, msg(`state_${p.state}`)), ` · ${p.project}`),
      p.alarm ? h('span', { class: 'alarm-text' }, p.alarm) : null,
    ),
  );
  row.addEventListener('click', () => void send({ t: 'show', windowId: w.id, key: p.key }));
  return row;
}

function windowView(w: CompanionWindow, multiple: boolean): HTMLElement {
  const section = h('section', { class: 'window' });
  if (multiple) section.append(h('h2', {}, w.name, h('span', { class: 'muted' }, ` · ${w.app}`)));
  if (w.permissions.length) section.append(h('h3', {}, msg('permissions')), ...w.permissions.map((p) => permissionView(w, p)));
  section.append(h('h3', {}, msg('panes')));
  section.append(w.panes.length ? h('div', { class: 'panes' }, ...w.panes.map((p) => paneView(w, p))) : h('p', { class: 'muted' }, msg('noPanes')));
  if (w.plan === 'free') section.append(h('p', { class: 'pro' }, msg('proInbox')));
  return section;
}

function footer(): HTMLElement {
  return h('footer', {}, button(msg('forget'), 'link', () => void send({ t: 'forget' }).then(load), msg('forgetTitle')));
}

// ---------------------------------------------------------------- render

let shown: 'pair' | 'windows' | null = null;

function render(paired: boolean, view: View | undefined): void {
  if (!paired) {
    // Do not wipe a code being typed.
    if (shown !== 'pair') root.replaceChildren(pairingView());
    shown = 'pair';
    return;
  }
  shown = 'windows';
  const windows = view?.windows ?? [];
  if (!windows.length) {
    root.replaceChildren(h('section', { class: 'intro' }, h('h1', {}, msg('waitingTitle')), h('p', { class: 'muted' }, msg('waitingText'))), footer());
    return;
  }
  root.replaceChildren(...windows.map((w) => windowView(w, windows.length > 1)), footer());
}

async function load(): Promise<void> {
  const [local, session] = await Promise.all([chrome.storage.local.get(TOKEN_KEY), chrome.storage.session.get(VIEW_KEY)]);
  render(typeof local[TOKEN_KEY] === 'string', session[VIEW_KEY] as View | undefined);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === 'session' && VIEW_KEY in changes) || (area === 'local' && TOKEN_KEY in changes)) void load();
});
document.documentElement.lang = msg('@@ui_locale').replace('_', '-');
void load();
// Look for windows now rather than at the next alarm.
void send({ t: 'scan' });

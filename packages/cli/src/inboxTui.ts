// `paneherd inbox`: every waiting permission prompt in one terminal screen. Made for a tmux
// popup (prefix + P after `install --tmux`) but works in any terminal.
//
//   ↑/↓ or j/k  select      a  allow       A  always allow (the rule Claude offered)
//   d  deny (a plan: send back with a note)  t/Enter  go to the session's tmux pane      q  quit
//
// Answering is Pro; the list and going to the pane are free.

import http from 'node:http';
import { HOOK_TOKEN_HEADER } from '@paneherd/core';
import { ensureDaemon } from './daemonCtl.ts';
import { request, type Endpoint } from './endpoint.ts';
import type { Paths } from './paths.ts';
import { isSnapshot, type InboxView, type Snapshot } from './snapshot.ts';
import { ansi, duration, shortPath, tmuxLine } from './status.ts';
import { jumpTo, systemTmux, type Tmux } from './tmux.ts';

const ESC = '\u001b[';
const c = ansi;

/** Cut to `width` visible characters (input has no escape codes). */
export function fit(text: string, width: number): string {
  const one = text.replace(/\s+/g, ' ');
  return one.length > width ? `${one.slice(0, Math.max(0, width - 1))}…` : one;
}

export function wrap(text: string, width: number, maxLines: number): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    let line = raw.replace(/\t/g, '  ');
    if (!line) out.push('');
    while (line.length) {
      out.push(line.slice(0, width));
      line = line.slice(width);
    }
    if (out.length >= maxLines) break;
  }
  return out.length > maxLines ? [...out.slice(0, maxLines - 1), '…'] : out;
}

function label(i: InboxView): string {
  return i.plan ? 'Plan' : i.question ? 'Question' : i.tool;
}

/** The screen for a snapshot: plain text with ANSI styles, one string per line. */
export function renderInbox(s: Snapshot, selectedId: string | null, message: string | null, note: string | null, width: number, height: number, now: number): string[] {
  const lines: string[] = [];
  const n = s.inbox.length;
  const head = `${c.bold('Paneherd inbox')} ${c.dim('·')} ${n ? c.color(33, `${n} waiting`) : c.dim('nothing waiting')}`;
  lines.push(head, '');
  const sel = s.inbox.find((i) => i.id === selectedId) ?? s.inbox[0];
  for (const i of s.inbox) {
    const mark = i === sel ? c.color(36, '▸') : ' ';
    const where = (i.where ?? i.tmuxPane ?? '').padEnd(10);
    const folder = fit(shortPath(i.cwd), 22).padEnd(22);
    const tool = fit(label(i), 10).padEnd(10);
    const age = duration(now - i.since);
    const room = Math.max(10, width - 2 - 11 - 23 - 11 - age.length - 3);
    const text = `${mark} ${where} ${folder} ${tool} ${fit(i.detail ?? '', room).padEnd(room)} ${c.dim(age)}`;
    lines.push(i === sel ? c.bold(text) : text);
  }
  if (!n) lines.push(c.dim('  Prompts from your Claude sessions show up here while they wait.'));
  if (sel) {
    lines.push('', c.dim(`── ${[sel.where ?? sel.tmuxPane, shortPath(sel.cwd)].filter(Boolean).join(' · ')} `.padEnd(Math.min(width, 60), '─')));
    const body = sel.plan ?? (sel.detail ? `${label(sel)}: ${sel.detail}` : label(sel));
    const room = Math.max(3, height - lines.length - 6);
    for (const l of wrap(body, Math.max(20, width - 2), room)) lines.push(`  ${l}`);
  }
  lines.push('');
  if (note !== null) lines.push(`${c.color(33, 'Note for Claude')} ${c.dim('(Enter sends, Esc cancels)')}: ${note}█`);
  else if (sel) {
    const keys = sel.question ? 'd skip   t go to pane to answer' : sel.plan ? 'a approve   A approve + auto-accept edits   d send back with a note   t go to pane' : 'a allow   A always allow   d deny   t go to pane';
    lines.push(c.dim(`${keys}   ↑↓ select   q quit`));
  } else lines.push(c.dim('q quit'));
  if (message) lines.push(c.color(33, message));
  // The status line's view of everything else, without tmux's styles.
  lines.push(c.dim(tmuxLine(s, now).replace(/#\[[^\]]*\]/g, '')));
  return lines;
}

function subscribe(ep: Endpoint, onSnapshot: (s: Snapshot) => void, onEnd: () => void): () => void {
  const req = http.get({ host: '127.0.0.1', port: ep.port, path: '/events', headers: { [HOOK_TOKEN_HEADER]: ep.token } }, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      return onEnd();
    }
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buf += chunk;
      let at: number;
      while ((at = buf.indexOf('\n\n')) >= 0) {
        const event = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const data = event
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6))
          .join('\n');
        if (!data) continue;
        try {
          const s: unknown = JSON.parse(data);
          if (isSnapshot(s)) onSnapshot(s);
        } catch {
          // skip a broken event
        }
      }
    });
    res.on('end', onEnd);
    res.on('error', onEnd);
  });
  req.on('error', onEnd);
  return () => req.destroy();
}

export interface InboxOptions {
  /** Started from the tmux popup: leave once you go to a pane, so the popup closes. */
  popup: boolean;
  tmux?: Tmux;
}

export async function runInbox(p: Paths, o: InboxOptions): Promise<number> {
  const tmux = o.tmux ?? systemTmux;
  const out = process.stdout;
  const input = process.stdin;
  if (!input.isTTY || !out.isTTY) {
    process.stderr.write('paneherd inbox needs a terminal. For a one-off look, use: paneherd status\n');
    return 1;
  }
  const ep = await ensureDaemon(p);
  if (!ep) {
    process.stderr.write('Could not start the Paneherd daemon. Try: paneherd daemon\n');
    return 1;
  }

  let snap: Snapshot | null = null;
  let selected: string | null = null;
  let message: string | null = null;
  let note: { id: string; text: string } | null = null;
  let done!: (code: number) => void;
  const finished = new Promise<number>((r) => (done = r));

  const draw = () => {
    if (!snap) return;
    if (!snap.inbox.some((i) => i.id === selected)) selected = snap.inbox[0]?.id ?? null;
    const lines = renderInbox(snap, selected, message, note?.text ?? null, out.columns || 80, out.rows || 24, Date.now());
    out.write(`${ESC}H${ESC}2J${lines.join('\n')}`);
  };
  const say = (m: string) => {
    message = m;
    draw();
  };

  out.write(`${ESC}?1049h${ESC}?25l`);
  const restore = () => out.write(`${ESC}?25h${ESC}?1049l`);
  const unsubscribe = subscribe(
    ep,
    (s) => {
      snap = s;
      draw();
    },
    () => {
      message = 'The Paneherd daemon stopped.';
      draw();
      done(1);
    },
  );
  const ticker = setInterval(draw, 1000);
  out.on('resize', draw);

  const current = () => snap?.inbox.find((i) => i.id === selected) ?? null;
  const move = (d: number) => {
    if (!snap?.inbox.length) return;
    const at = Math.max(0, snap.inbox.findIndex((i) => i.id === selected));
    selected = snap.inbox[Math.min(snap.inbox.length - 1, Math.max(0, at + d))]!.id;
    message = null;
    draw();
  };
  const send = async (id: string, decision: 'allow' | 'always' | 'deny', text?: string) => {
    try {
      const r = await request(ep, 'POST', '/decide', { body: JSON.stringify({ id, decision, note: text }), timeoutMs: 5000 });
      if (r.status === 402) say('This session cannot answer prompts from the inbox. Answer in its terminal.');
      else if (r.status === 404) say('That prompt was already answered.');
      else if (r.status !== 200) say(`The daemon refused that (${r.status}).`);
      else message = null;
    } catch {
      say('Could not reach the Paneherd daemon.');
    }
  };
  const go = async () => {
    const i = current();
    if (!i) return;
    if (!i.tmuxPane) return say('That session is not in tmux: answer it in its own terminal.');
    if (!(await jumpTo(tmux, i.tmuxPane))) return say('tmux could not switch to that pane.');
    if (o.popup) done(0);
  };

  input.setRawMode(true);
  input.setEncoding('utf8');
  input.resume();
  input.on('data', (key: string) => {
    if (key === '\u0003') return done(0);
    if (note) {
      if (key === '\r' || key === '\n') {
        const n = note;
        note = null;
        void send(n.id, 'deny', n.text);
      } else if (key === '\u001b') note = null;
      else if (key === '\u007f' || key === '\b') note = { ...note, text: note.text.slice(0, -1) };
      else if (!key.startsWith('\u001b')) note = { ...note, text: note.text + key.replace(/[\r\n]/g, ' ') };
      return draw();
    }
    const i = current();
    switch (key) {
      case 'q':
      case '\u001b':
        return done(0);
      case '\u001b[A':
      case 'k':
        return move(-1);
      case '\u001b[B':
      case 'j':
        return move(1);
      case 't':
      case '\r':
        return void go();
      case 'a':
      case 'A':
        if (!i) return;
        if (i.question) return say('Questions are answered in the session: press t to go there.');
        return void send(i.id, key === 'A' ? 'always' : 'allow');
      case 'd':
        if (!i) return;
        if (i.plan && snap?.plan === 'pro') {
          note = { id: i.id, text: '' };
          message = null;
          return draw();
        }
        return void send(i.id, 'deny');
    }
  });

  const code = await finished;
  clearInterval(ticker);
  unsubscribe();
  input.setRawMode(false);
  input.pause();
  restore();
  return code;
}

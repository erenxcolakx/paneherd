// The few tmux commands Paneherd runs. Every one is best effort: without tmux, or outside its
// server, they quietly do nothing.

import { execFile } from 'node:child_process';

export interface Tmux {
  /** stdout, or null when tmux is missing or the command failed. */
  run(args: string[]): Promise<string | null>;
}

let missing = false;

export const systemTmux: Tmux = {
  run(args) {
    if (missing) return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile('tmux', args, { timeout: 3000, windowsHide: true }, (err, stdout) => {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') missing = true;
        resolve(err ? null : stdout);
      });
    });
  },
};

/** Redraw every client's status line now instead of at the next status-interval. */
export async function refreshStatus(t: Tmux): Promise<void> {
  const clients = await t.run(['list-clients', '-F', '#{client_name}']);
  for (const c of clients?.split('\n').filter(Boolean) ?? []) await t.run(['refresh-client', '-S', '-t', c]);
}

/** A message in every client's status line for a few seconds. */
export async function notify(t: Tmux, text: string): Promise<void> {
  const clients = await t.run(['list-clients', '-F', '#{client_name}']);
  // tmux expands #… in messages; a literal # is written ##.
  const safe = text.replace(/#/g, '##');
  for (const c of clients?.split('\n').filter(Boolean) ?? []) await t.run(['display-message', '-c', c, '-d', '4000', safe]);
}

/** The ids (%3) of every pane the server has, or null when tmux does not answer. */
export async function livePanes(t: Tmux): Promise<Set<string> | null> {
  const out = await t.run(['list-panes', '-a', '-F', '#{pane_id}']);
  return out === null ? null : new Set(out.split('\n').filter(Boolean));
}

/** "session:window.pane" for a pane id. */
export async function paneLabel(t: Tmux, pane: string): Promise<string | null> {
  const out = await t.run(['display-message', '-p', '-t', pane, '#{session_name}:#{window_index}.#{pane_index}']);
  return out?.trim() || null;
}

/** Bring a pane to the front of the client this runs in. */
export async function jumpTo(t: Tmux, pane: string): Promise<boolean> {
  const ok = (await t.run(['switch-client', '-t', pane])) !== null;
  await t.run(['select-window', '-t', pane]);
  return (await t.run(['select-pane', '-t', pane])) !== null || ok;
}

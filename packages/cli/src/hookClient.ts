// `paneherd hook <Event>`: what Claude Code runs for each hook event once `paneherd install` has
// put it in ~/.claude/settings.json. The hook is global, so it runs in every Claude session:
//
//   - inside a Paneherd pane in VS Code (PANEHERD_PANE is set), the extension's own hooks
//     already report, so this does nothing;
//   - with no daemon running, it does nothing, and Claude's own dialog stays in charge;
//   - otherwise it passes the event on, and for PermissionRequest prints the inbox's answer.
//
// It always exits 0 and prints nothing but that answer: a failing hook would show an error in
// every session. It is on the path of every hook event, so it loads as little as it can: no core, no daemon.

import { readEndpoint, request, TMUX_PANE_HEADER } from './endpoint.ts';

async function readStdin(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks);
}

/** The output for Claude, or null for none. Never throws. */
export async function runHook(event: string, p: { endpoint: string }, env: NodeJS.ProcessEnv, stdin: NodeJS.ReadableStream): Promise<string | null> {
  try {
    // The daemon checks the name against the events it knows.
    if (env.PANEHERD_PANE || !/^[A-Za-z]+$/.test(event)) return null;
    const body = await readStdin(stdin);
    const ep = await readEndpoint(p);
    if (!ep) return null;
    const decision = event === 'PermissionRequest';
    const pane = env.TMUX_PANE && /^%\d+$/.test(env.TMUX_PANE) ? env.TMUX_PANE : null;
    const r = await request(ep, 'POST', `/hook/${event}`, {
      body,
      headers: pane ? { [TMUX_PANE_HEADER]: pane } : {},
      // A prompt waits for the user; anything else must not hold Claude up.
      timeoutMs: decision ? undefined : 2000,
    });
    return decision && r.status === 200 && r.body ? r.body : null;
  } catch {
    return null;
  }
}

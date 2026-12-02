// Stand-in for the Copilot, Gemini and Cursor CLIs in integration tests. The
// first argument says which one (the fake-<agent> launchers pass it).
//
// - Reads its hooks where the real CLI does: Copilot and Cursor from
//   --plugin-dir (Paneherd gives Gemini none). It fires a hook the way the real
//   CLI does, Copilot's as an argument list and Cursor's through a shell, with
//   the JSON payload on stdin and the terminal's environment, so the
//   extension's real hook command and curl config files are what is exercised.
// - Sessions: Copilot and Gemini take --session-id (Gemini resumes with
//   --resume <id>, Copilot with --session-id again); Cursor picks its own chat
//   id and resumes with --resume <id>, without a sessionStart then. Copilot
//   fires SessionStart with the first prompt, the others when they start.
// - A folder that holds a file named `untrusted` simulates a folder the agent
//   does not trust: no hook runs.
// - Records everything to <cwd>/fake-<agent>-<pane>.log: what it was started
//   with, every hook's exit code and stdout, and every byte typed.
// - On Enter, acts on the line typed so far:
//     perm            the agent's "needs permission" event (none for Cursor),
//                     then a tool run, then the end of the turn
//     anything else   the prompt, then the end of the turn
//   On Ctrl+C: SessionEnd hook, then exit 0.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const [agent, ...args] = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const pane = process.env.PANEHERD_PANE ?? 'none';
const log = path.join(process.cwd(), `fake-${agent}-${pane}.log`);
const record = (entry) => appendFileSync(log, JSON.stringify(entry) + '\n');
const readJson = (file) => (file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);

/** Per agent: its hook commands by event name, its session id, and how its payloads look. */
const AGENTS = {
  copilot: {
    hooks() {
      const config = readJson(opt('--plugin-dir') && path.join(opt('--plugin-dir'), 'hooks.json'));
      return (event) => {
        const h = config?.hooks?.[event]?.[0];
        return h && { exec: h.exec, args: h.args };
      };
    },
    sessionId: () => opt('--session-id') ?? randomUUID(),
    startsWithPrompt: true,
    events: { start: 'SessionStart', prompt: 'UserPromptSubmit', perm: 'Notification', preTool: null, postTool: 'PostToolUse', stop: 'Stop', end: null },
    // Notification keeps Copilot's own field names.
    payload: (id, event, extra) => (event === 'Notification' ? { sessionId: id, cwd: process.cwd(), hook_event_name: event, ...extra } : { session_id: id, cwd: process.cwd(), hook_event_name: event, ...extra }),
    permission: { notification_type: 'permission_prompt', message: 'Copilot wants to run ls' },
  },
  gemini: {
    hooks: () => () => undefined,
    sessionId: () => opt('--session-id') ?? opt('--resume') ?? randomUUID(),
    events: { start: 'SessionStart', prompt: 'BeforeAgent', perm: 'Notification', preTool: 'BeforeTool', postTool: 'AfterTool', stop: 'AfterAgent', end: 'SessionEnd' },
    payload: (id, event, extra) => ({ session_id: id, cwd: process.cwd(), hook_event_name: event, timestamp: new Date().toISOString(), ...extra }),
    permission: { notification_type: 'ToolPermission', message: 'Allow ls?', details: {} },
  },
  cursor: {
    hooks() {
      const config = readJson(opt('--plugin-dir') && path.join(opt('--plugin-dir'), 'hooks', 'hooks.json'));
      return (event) => {
        const command = config?.hooks?.[event]?.[0]?.command;
        return command && { command };
      };
    },
    sessionId: () => opt('--resume') ?? randomUUID(),
    resumeSkipsStart: true,
    events: { start: 'sessionStart', prompt: 'beforeSubmitPrompt', perm: null, preTool: null, postTool: 'postToolUse', stop: 'stop', end: 'sessionEnd' },
    payload: (id, event, extra) => ({ conversation_id: id, generation_id: randomUUID(), hook_event_name: event, workspace_roots: [process.cwd()], ...extra }),
    permission: null,
  },
};

const spec = AGENTS[agent];
if (!spec) throw new Error(`unknown agent ${agent}`);
const sessionId = spec.sessionId();
const hookFor = spec.hooks();
const trusted = !existsSync(path.join(process.cwd(), 'untrusted'));

function run(hook, payload) {
  return new Promise((resolve) => {
    const child = hook.exec ? spawn(hook.exec, hook.args ?? [], { stdio: ['pipe', 'pipe', 'pipe'] }) : spawn(hook.command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    child.on('error', (err) => resolve({ code: null, stdout, stderr: String(err) }));
    child.stdin.end(payload);
  });
}

async function fire(kind, extra = {}) {
  const event = spec.events[kind];
  const hook = event && hookFor(event);
  if (!hook || !trusted) return;
  record({ hook: event, ...(await run(hook, JSON.stringify(spec.payload(sessionId, event, extra)))) });
}

record({ started: true, args, sessionId, env: { PANEHERD_PANE: process.env.PANEHERD_PANE ?? null } });
process.stdout.write(`FAKE ${agent.toUpperCase()} ${sessionId}\r\n> `);
const startSource = opt('--resume') ? 'resume' : 'startup';
let started = Boolean(spec.resumeSkipsStart && opt('--resume'));
if (!started && !spec.startsWithPrompt) {
  started = true;
  await fire('start', { source: startSource });
}

async function onLine(line) {
  const text = line.trim();
  await fire('prompt', { prompt: line });
  if (!started) {
    started = true;
    await fire('start', { source: startSource });
  }
  if (text === 'perm') {
    await fire('preTool', { tool_name: 'run_shell_command', tool_input: { command: 'ls' } });
    if (spec.permission) await fire('perm', spec.permission);
    await new Promise((r) => setTimeout(r, 500));
    await fire('postTool', { tool_name: 'run_shell_command', tool_input: { command: 'ls' }, tool_response: 'x' });
  }
  setTimeout(() => void fire('stop', { status: 'completed', stop_reason: 'end_turn', prompt_response: 'done' }), 200);
}

let line = '';
let pasting = false;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (d) => {
  record({ data: d });
  if (d.includes('\x03')) {
    await fire('end', { reason: 'exit' });
    process.exit(0);
  }
  // The terminal's own reports (cursor position, focus) are not typing.
  for (const part of d.replace(/\x1b\[\d+;\d+R|\x1b\[[IO]/g, '').split(/(\x1b\[20[01]~|\r)/)) {
    if (part === '\x1b[200~' || part === '\x1b[201~') pasting = part === '\x1b[200~';
    else if (part === '\r' && !pasting) {
      const typed = line;
      line = '';
      await onLine(typed);
    } else line += part;
  }
});

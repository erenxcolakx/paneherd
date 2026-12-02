// Stand-in for the codex CLI in integration tests.
//
// - Reads the `-c hooks.<Event>=[{hooks=[{type='command',command='...'}]}]`
//   overrides like Codex does and fires each hook by running its command line
//   through a shell, with the JSON payload on stdin and the terminal's
//   environment, so the extension's real hook command, curl config file and
//   PANEHERD_* variables are what is exercised.
// - A folder that holds a file named `untrusted` simulates a user who has not
//   trusted the hooks yet: none of them runs.
// - Records everything to <cwd>/fake-codex-<pane>.log: what it was started with
//   (arguments, whether the hook variables were set) and every byte typed.
// - Codex picks the session id itself: a new session gets a random one, and
//   `resume <id>` keeps that id. Like the real Codex (0.162), it reports
//   SessionStart with the first prompt, not when it opens.
// - On Enter, acts on the line typed so far:
//     perm            a PermissionRequest, answered in the terminal a moment later
//     subagent        a SessionStart from a subagent (not the pane's session)
//     anything else   UserPromptSubmit, then Stop
//   On Ctrl+C: SessionEnd hook, then exit 0.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const args = process.argv.slice(2);
const resumeId = args[0] === 'resume' ? args[1] : null;
const sessionId = resumeId ?? randomUUID();
const pane = process.env.PANEHERD_PANE ?? 'none';
const log = path.join(process.cwd(), `fake-codex-${pane}.log`);
const record = (entry) => appendFileSync(log, JSON.stringify(entry) + '\n');

const hooks = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '-c') continue;
  const m = /^hooks\.([A-Za-z]+)=\[\{hooks=\[\{type='command',command='([^']*)',timeout=(\d+)\}\]\}\]$/.exec(args[i + 1] ?? '');
  if (m) hooks[m[1]] = m[2];
}
const trusted = !existsSync(path.join(process.cwd(), 'untrusted'));

function run(command, payload) {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    child.on('error', (err) => resolve({ code: null, stdout, stderr: String(err) }));
    child.stdin.end(payload);
  });
}

async function fire(event, extra = {}) {
  const command = hooks[event];
  if (!command || !trusted) return;
  const payload = JSON.stringify({ session_id: sessionId, cwd: process.cwd(), hook_event_name: event, model: 'fake', transcript_path: null, ...extra });
  record({ hook: event, ...(await run(command, payload)) });
}

record({
  started: true,
  args,
  sessionId,
  env: { PANEHERD_PANE: process.env.PANEHERD_PANE ?? null, port: Boolean(process.env.PANEHERD_PORT), token: Boolean(process.env.PANEHERD_TOKEN) },
});
process.stdout.write(`FAKE CODEX ${sessionId}\r\n> `);

let started = false;

async function onLine(line) {
  if (!started) {
    started = true;
    await fire('SessionStart', { source: resumeId ? 'resume' : 'startup' });
  }
  const text = line.trim();
  if (text === 'subagent') {
    await fire('SessionStart', { source: 'startup', agent_id: 'sub-1', agent_type: 'explorer', session_id: 'child-session' });
  } else if (text === 'perm') {
    await fire('UserPromptSubmit', { prompt: text, turn_id: 't1' });
    const pending = fire('PermissionRequest', { turn_id: 't1', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await new Promise((r) => setTimeout(r, 500));
    await fire('PostToolUse', { turn_id: 't1', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: 'x' });
    await pending;
  } else {
    await fire('UserPromptSubmit', { prompt: line, turn_id: 't1' });
  }
  setTimeout(() => void fire('Stop', { turn_id: 't1', last_assistant_message: 'done' }), 200);
}

let line = '';
let pasting = false;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (d) => {
  record({ data: d });
  if (d.includes('\x03')) {
    await fire('SessionEnd', { reason: 'prompt_input_exit' });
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

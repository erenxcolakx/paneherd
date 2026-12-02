// Stand-in for the claude CLI in integration tests.
//
// - Reads --settings like the real CLI and fires hooks by running the exact
//   command + args the extension wrote (so the curl transport is exercised), and
//   runs the status line command through a shell, as Claude does.
// - Records every byte typed into the terminal to <cwd>/fake-<session>.log, with
//   whether a turn was running, and each hook's exit code and stdout (decision
//   hooks answer there).
// - On Enter, acts on the line typed so far:
//     perm <Tool> <arg>   PermissionRequest; PostToolUse if the answer allows it
//     permterm <Tool> <arg>  PermissionRequest answered in the terminal meanwhile
//     plan <text>         PermissionRequest for ExitPlanMode with this plan (\n for line breaks)
//     edit <file>         PreToolUse Edit; on "ask", a PermissionRequest first
//     usage <5h> <7d> [<ctx>]  a transcript reply with token usage, then status line
//                         input with those usage percentages (and, with <ctx>, a context window that full)
//     loop                the same Bash call four times
//     sleep <ms>          a turn that takes that long
//     /clear              SessionEnd (clear), then SessionStart (clear) with a new session id
//     /<command>          a local command: no hook at all
//   A lone Esc ends the turn without a hook, as Claude's interrupt does.
//     anything else       UserPromptSubmit, then Stop
//   On Ctrl+C: SessionEnd hook, then exit 0. On Ctrl+D: exit 3 without any hook.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const sessionId = opt('--session-id') ?? opt('--resume') ?? 'none';
/** The session the hooks report: /clear starts a new one in the same process. */
let currentSession = sessionId;
const settingsFile = opt('--settings');
const settings = settingsFile ? JSON.parse(readFileSync(settingsFile, 'utf8')) : { hooks: {} };
const log = path.join(process.cwd(), `fake-${sessionId}.log`);
const record = (entry) => appendFileSync(log, JSON.stringify(entry) + '\n');

function runChild(child, payload) {
  return new Promise((resolve) => {
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.on('exit', (code) => resolve({ code, stdout }));
    child.on('error', (err) => resolve({ code: null, stdout, error: String(err) }));
    child.stdin.end(payload);
  });
}

async function fire(event, extra = {}) {
  const hook = settings.hooks?.[event]?.[0]?.hooks?.[0];
  if (!hook) return { code: null, stdout: '' };
  const payload = JSON.stringify({ session_id: currentSession, cwd: process.cwd(), hook_event_name: event, ...extra });
  const r = await runChild(spawn(hook.command, hook.args ?? [], { stdio: ['pipe', 'pipe', 'ignore'] }), payload);
  record({ hook: event, ...r });
  return r;
}

async function statusLine(input) {
  const command = settings.statusLine?.command;
  if (!command) return record({ statusLine: 'none' });
  const r = await runChild(spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'ignore'] }), JSON.stringify(input));
  record({ statusLine: 'ran', ...r });
}

const decision = (stdout) => {
  try {
    return JSON.parse(stdout).hookSpecificOutput ?? null;
  } catch {
    return null;
  }
};

async function permission(tool, input) {
  // The rule Claude Code 2.1.296 offers for a Bash command: that exact command, in the project's local settings.
  const suggestion = { type: 'addRules', rules: [{ toolName: tool, ruleContent: input.command ?? input.file_path }], behavior: 'allow', destination: 'localSettings' };
  const r = await fire('PermissionRequest', { tool_name: tool, tool_input: input, permission_suggestions: [suggestion] });
  if (decision(r.stdout)?.decision?.behavior === 'allow') await fire('PostToolUse', { tool_name: tool, tool_input: input, tool_response: {} });
}

/** From a submitted line until its Stop. */
let busy = false;
let clears = 0;

async function onLine(line) {
  const [cmd, ...rest] = line.trim().split(' ');
  const arg = rest.join(' ');
  if (cmd === '/clear') {
    await fire('SessionEnd', { reason: 'clear' });
    currentSession = `${sessionId}-clear${++clears}`;
    await fire('SessionStart', { source: 'clear' });
    return;
  }
  if (cmd.startsWith('/')) return;
  busy = true;
  await fire('UserPromptSubmit', { prompt: line });
  switch (cmd) {
    case 'perm': {
      const [tool, ...more] = rest;
      const target = more.join(' ');
      await permission(tool, tool === 'Edit' || tool === 'Write' ? { file_path: target } : { command: target });
      break;
    }
    case 'plan': {
      // ExitPlanMode with this text as the plan (\n for line breaks).
      const input = { plan: arg.replace(/\\n/g, '\n') };
      const r = await fire('PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: input });
      if (decision(r.stdout)?.decision?.behavior === 'allow') await fire('PostToolUse', { tool_name: 'ExitPlanMode', tool_input: input, tool_response: {} });
      break;
    }
    case 'permterm': {
      // The user answers Claude's own dialog while the hook still waits: the tool runs.
      const input = { command: rest.slice(1).join(' ') };
      const pending = fire('PermissionRequest', { tool_name: rest[0], tool_input: input });
      await new Promise((r) => setTimeout(r, 500));
      await fire('PostToolUse', { tool_name: rest[0], tool_input: input, tool_response: {} });
      await pending;
      break;
    }
    case 'edit': {
      const input = { file_path: arg, old_string: 'a', new_string: 'b' };
      const pre = await fire('PreToolUse', { tool_name: 'Edit', tool_input: input });
      if (decision(pre.stdout)?.permissionDecision === 'ask') await permission('Edit', input);
      else await fire('PostToolUse', { tool_name: 'Edit', tool_input: input, tool_response: {} });
      break;
    }
    case 'usage': {
      const [five, seven, ctx] = rest.map(Number);
      const projects = path.join(process.env.CLAUDE_CONFIG_DIR ?? '', 'projects', 'fake');
      if (process.env.CLAUDE_CONFIG_DIR) {
        mkdirSync(projects, { recursive: true });
        const reply = { type: 'assistant', timestamp: new Date().toISOString(), message: { id: `msg-${Date.now()}`, model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 100 }, content: [] } };
        appendFileSync(path.join(projects, `${sessionId}.jsonl`), JSON.stringify(reply) + '\n');
      }
      const now = Math.floor(Date.now() / 1000);
      await statusLine({ session_id: sessionId, ...(Number.isFinite(ctx) ? { context_window: { used_percentage: ctx, context_window_size: 1000000 } } : {}), rate_limits: { five_hour: { used_percentage: five, resets_at: now + 3600 }, seven_day: { used_percentage: seven, resets_at: now + 3 * 86400 } } });
      break;
    }
    case 'loop':
      for (let i = 0; i < 4; i++) {
        await fire('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' } });
        await fire('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command: 'npm test' } });
      }
      return; // the turn goes on: no Stop
    case 'sleep':
      await new Promise((r) => setTimeout(r, Number(arg)));
      break;
  }
  setTimeout(() => {
    busy = false;
    void fire('Stop', { last_assistant_message: `Did: ${line.trim()}. Nothing else.` });
  }, 200);
}

record({ started: true, args, env: { PANEHERD_PANE: process.env.PANEHERD_PANE ?? null, CLAUDECODE: process.env.CLAUDECODE ?? null, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null, TERM_PROGRAM: process.env.TERM_PROGRAM ?? null, ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? null, CLAUDE_CODE_SSE_PORT: process.env.CLAUDE_CODE_SSE_PORT ?? null, CLAUDE_CODE_AUTO_CONNECT_IDE: process.env.CLAUDE_CODE_AUTO_CONNECT_IDE ?? null } });
process.stdout.write(`FAKE CLAUDE ${sessionId}\r\n> `);

// Listen before reporting SessionStart: tests type as soon as the pane is Ready.
let line = '';
/** Inside a bracketed paste, where Enter is part of the text. */
let pasting = false;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (d) => {
  record({ data: d, busy });
  if (d.includes('\x03')) {
    await fire('SessionEnd', { reason: 'prompt_input_exit' });
    record({ exit: 0 });
    process.exit(0);
  }
  if (d === '\x1b') {
    busy = false;
    line = '';
    return;
  }
  if (d.includes('\x04')) {
    record({ exit: 3 });
    process.exit(3);
  }
  // A slow pty can deliver typing and its Enter in one chunk. The terminal's own reports
  // (ConPTY asks for the cursor position when a pane is resized) are not typing.
  for (const part of d.replace(/\x1b\[\d+;\d+R|\x1b\[[IO]/g, '').split(/(\x1b\[20[01]~|\r)/)) {
    if (part === '\x1b[200~' || part === '\x1b[201~') pasting = part === '\x1b[200~';
    else if (part === '\r' && !pasting) {
      const typed = line;
      line = '';
      await onLine(typed);
    } else line += part;
  }
});
await fire('SessionStart', { source: args.includes('--resume') ? 'resume' : 'startup' });

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, AGENT_IDS, agentHookEvents, parseAgentHookEvent, reduceAgentStatus, resolveAgent } from '../src/agents.ts';
import { paneHookSetup, QWEN_DEFAULTS_ENV } from '../src/agentHooks.ts';
import { initialStatus, reduceStatus, STATUS_HOOK_EVENTS } from '../src/status.ts';

const launch = (sessionId: string | null, resume: boolean) => ({ sessionId, resume, hookArgs: ['--hooks'], extraArgs: ['--x'] });

test('every agent posts only events Paneherd knows, each under one name', () => {
  for (const id of AGENT_IDS) {
    const events = agentHookEvents(id);
    if (id.startsWith('custom')) {
      // A custom local agent has no hooks: it runs in a pane without status.
      assert.equal(events.length, 0, id);
      continue;
    }
    assert.ok(events.length > 0, id);
    for (const { event } of events) assert.ok((STATUS_HOOK_EVENTS as readonly string[]).includes(event), `${id}: ${event}`);
    assert.ok(events.some((e) => e.event === 'Stop'), `${id} reports the end of a turn`);
  }
});

test('only Claude Code has the full feature set', () => {
  assert.deepEqual(
    AGENT_IDS.filter((id) => AGENTS[id].full),
    ['claude'],
  );
});

test('launch arguments: a new session and a resumed one, hooks and extra arguments after', () => {
  assert.deepEqual(AGENTS.claude.args(launch('s1', false)), ['--session-id', 's1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.claude.args(launch('s1', true)), ['--resume', 's1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.codex.args(launch(null, false)), ['--hooks', '--x']);
  assert.deepEqual(AGENTS.codex.args(launch('s1', true)), ['resume', 's1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.gemini.args(launch('s1', false)), ['--session-id', 's1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.gemini.args(launch('s1', true)), ['--resume', 's1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.antigravity.args(launch(null, false)), ['--hooks', '--x']);
  assert.deepEqual(AGENTS.antigravity.args(launch('c1', true)), ['--conversation', 'c1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.cursor.args(launch(null, false)), ['--hooks', '--x']);
  assert.deepEqual(AGENTS.cursor.args(launch('c1', true)), ['--resume', 'c1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.opencode.args(launch(null, false)), ['--hooks', '--x']);
  assert.deepEqual(AGENTS.opencode.args(launch('ses_1', true)), ['--session', 'ses_1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.qwen.args(launch('q1', false)), ['--session-id', 'q1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.qwen.args(launch('q1', true)), ['--resume', 'q1', '--hooks', '--x']);
  assert.deepEqual(AGENTS.droid.args(launch(null, false)), ['--hooks', '--x']);
  assert.deepEqual(AGENTS.droid.args(launch('d1', true)), ['--resume', 'd1', '--hooks', '--x']);
  // An agent that picks its id gets none for a new session.
  for (const id of AGENT_IDS) if (!AGENTS[id].idAtStart) assert.ok(!AGENTS[id].args(launch(null, false)).some((a) => a === 'resume' || a.startsWith('--session') || a === '--resume'), id);
});

test("Gemini's events read as Claude Code's: a tool waiting for confirmation is a permission prompt, AfterAgent ends the turn", () => {
  const map = Object.fromEntries(agentHookEvents('gemini').map((e) => [e.native, e.event]));
  assert.equal(map.BeforeAgent, 'UserPromptSubmit');
  assert.equal(map.AfterAgent, 'Stop');
  let s = initialStatus(0);
  s = reduceStatus(s, parseAgentHookEvent('gemini', 'SessionStart', { session_id: 'g1', cwd: '/w', source: 'startup' }), 1);
  assert.equal(s.state, 'ready');
  assert.equal(s.sessionId, 'g1');
  s = reduceStatus(s, parseAgentHookEvent('gemini', 'UserPromptSubmit', { session_id: 'g1', prompt: 'hi' }), 2);
  s = reduceStatus(s, parseAgentHookEvent('gemini', 'Notification', { session_id: 'g1', notification_type: 'ToolPermission', message: 'Allow shell?' }), 3);
  assert.equal(s.state, 'permission');
  assert.equal(s.message, 'Allow shell?');
  s = reduceStatus(s, parseAgentHookEvent('gemini', 'Stop', { session_id: 'g1' }), 4);
  assert.equal(s.state, 'finished');
});

test("Copilot's SessionStart landing after its first prompt keeps the pane Working; Claude Code's still means Ready", () => {
  // The order the real Copilot 1.0.98 delivered them in: both hooks run at once.
  const body = { session_id: 'p1', cwd: '/w' };
  let s = reduceAgentStatus('copilot', initialStatus(0), parseAgentHookEvent('copilot', 'UserPromptSubmit', { ...body, prompt: 'hi' }), 1);
  s = reduceAgentStatus('copilot', s, parseAgentHookEvent('copilot', 'SessionStart', { ...body, source: 'new' }), 2);
  assert.deepEqual([s.state, s.since, s.sessionId], ['working', 1, 'p1']);
  s = reduceAgentStatus('copilot', s, parseAgentHookEvent('copilot', 'Stop', body), 3);
  assert.equal(s.state, 'finished');
  // In order, SessionStart then the prompt, as before.
  s = reduceAgentStatus('copilot', s, parseAgentHookEvent('copilot', 'SessionStart', { session_id: 'p2', source: 'new' }), 4);
  assert.deepEqual([s.state, s.sessionId], ['ready', 'p2']);
  const working = reduceStatus(initialStatus(0), parseAgentHookEvent('claude', 'UserPromptSubmit', { session_id: 'c1' }), 1);
  assert.equal(reduceAgentStatus('claude', working, parseAgentHookEvent('claude', 'SessionStart', { session_id: 'c2', source: 'clear' }), 2).state, 'ready');
});

test("Cursor's conversation id is the session id, and its workspace the folder", () => {
  const ev = parseAgentHookEvent('cursor', 'SessionStart', { conversation_id: 'c1', generation_id: 'g', workspace_roots: ['/w'] });
  assert.equal(ev.sessionId, 'c1');
  assert.equal(ev.cwd, '/w');
  assert.equal(parseAgentHookEvent('cursor', 'Stop', { session_id: 's9' }).sessionId, 's9');
  assert.equal(parseAgentHookEvent('cursor', 'Stop', 'not json').sessionId, null);
});

test("Antigravity's conversationId is the session id, and its workspace the folder", () => {
  const ev = parseAgentHookEvent('antigravity', 'SessionStart', { conversationId: 'a1', workspacePaths: ['/w'] });
  assert.equal(ev.sessionId, 'a1');
  assert.equal(ev.cwd, '/w');
  const prompt = parseAgentHookEvent('antigravity', 'UserPromptSubmit', { conversationId: 'a1', lastUserInput: 'fix it' });
  assert.equal(prompt.prompt, 'fix it');
  const tool = parseAgentHookEvent('antigravity', 'PreToolUse', { conversationId: 'a1', toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } });
  assert.equal(tool.toolName, 'run_command');
  assert.deepEqual(tool.toolInput, { CommandLine: 'npm test' });
  assert.equal(parseAgentHookEvent('antigravity', 'Stop', { conversationId: 'a9' }).sessionId, 'a9');
  // PreInvocation runs before each model call of a turn: only the first is the prompt.
  assert.equal(parseAgentHookEvent('antigravity', 'UserPromptSubmit', { conversationId: 'a1', invocationNum: 0, lastUserInput: 'x' }).name, 'UserPromptSubmit');
  assert.equal(parseAgentHookEvent('antigravity', 'UserPromptSubmit', { conversationId: 'a1', invocationNum: 2, lastUserInput: 'x' }).name, 'PostToolUse');
  assert.equal(parseAgentHookEvent('antigravity', 'PostToolUse', { conversationId: 'a1', error: '' }).name, 'PostToolUse');
  assert.equal(parseAgentHookEvent('antigravity', 'PostToolUse', { conversationId: 'a1', error: 'exit 1' }).name, 'PostToolUseFailure');
  // Other agents' payloads cannot rename an event.
  assert.equal(parseAgentHookEvent('claude', 'UserPromptSubmit', { invocationNum: 2, paneherd_event: 'Stop' }).name, 'UserPromptSubmit');
});

test("Claude Code's and Codex's payloads are read as they come", () => {
  const body = { session_id: 'x', tool_name: 'Bash', tool_input: { command: 'ls' } };
  assert.deepEqual(parseAgentHookEvent('claude', 'PreToolUse', body), parseAgentHookEvent('codex', 'PreToolUse', body));
  assert.equal(parseAgentHookEvent('claude', 'PreToolUse', body).toolName, 'Bash');
});

test('an agent is found on PATH under its own command name, then where its installer puts it', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'paneherd-agents-'));
  const exe = (name: string) => (process.platform === 'win32' ? `${name}.cmd` : name);
  const touch = (p: string) => {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, '');
    if (process.platform !== 'win32') chmodSync(p, 0o755);
  };
  try {
    const bin = path.join(root, 'bin');
    touch(path.join(bin, exe('gemini')));
    touch(path.join(bin, exe('agent')));
    const env = { PATH: bin, Path: bin };
    assert.equal(resolveAgent('gemini', { env, platform: process.platform, home: root }).ok, true);
    // `agent` alone is too common a name to be taken for Cursor's.
    assert.equal(resolveAgent('cursor', { env, platform: process.platform, home: root }).ok, false);
    const installed =
      process.platform === 'win32' ? path.join(root, 'local', 'cursor-agent', 'cursor-agent.cmd') : path.join(root, '.local', 'bin', 'cursor-agent');
    touch(installed);
    assert.deepEqual(resolveAgent('cursor', { env: { ...env, LOCALAPPDATA: path.join(root, 'local') }, platform: process.platform, home: root }), {
      ok: true,
      path: installed,
      source: 'known-location',
    });
    assert.equal(resolveAgent('antigravity', { env, platform: process.platform, home: root }).ok, false);
    const agy =
      process.platform === 'win32' ? path.join(root, 'local', 'agy', 'bin', 'agy.exe') : path.join(root, '.local', 'bin', 'agy');
    touch(agy);
    assert.deepEqual(
      resolveAgent('antigravity', {
        env: { ...env, LOCALAPPDATA: path.join(root, 'local') },
        platform: process.platform,
        home: root,
      }),
      { ok: true, path: agy, source: 'known-location' },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Qwen Code panes get Claude Code's hooks in a defaults file of their own, run through curl with paths that need no quoting", () => {
  const setup = paneHookSetup('qwen', { port: 4711, token: 'tok', paneKey: 'p1', platform: 'win32', curlPath: 'C:\\Windows\\System32\\curl.exe', dir: 'C:\\s\\panes\\p1' })!;
  assert.deepEqual(setup.args, []);
  const file = setup.files.find((f) => f.path.endsWith('defaults.json'))!;
  assert.equal(setup.env[QWEN_DEFAULTS_ENV], file.path);
  const { hooks } = JSON.parse(file.content);
  assert.deepEqual(Object.keys(hooks), [...STATUS_HOOK_EVENTS]);
  assert.deepEqual(hooks.Stop, [{ matcher: '', hooks: [{ type: 'command', command: 'C:/Windows/System32/curl.exe -K C:/s/panes/p1/qwen/curl/Stop.curlrc', timeout: 5 }] }]);
  const stop = setup.files.find((f) => f.path.endsWith('Stop.curlrc'))!;
  assert.ok(stop.content.includes('url = "http://127.0.0.1:4711/hook/p1/Stop"'));
  // A path that would need quoting gets no hooks rather than broken ones.
  assert.equal(paneHookSetup('qwen', { port: 4711, token: 'tok', paneKey: 'p1', platform: 'win32', curlPath: 'C:\\Program Files\\curl.exe', dir: 'C:\\s\\p1' }), null);
});

test("Qwen Code's idle notification, which it also sends as a tool starts, leaves a working pane working", () => {
  let s = initialStatus(0);
  const ev = (name: string, body: Record<string, unknown>, at: number) => (s = reduceAgentStatus('qwen', s, parseAgentHookEvent('qwen', name, { session_id: 'q1', ...body }), at));
  ev('SessionStart', { source: 'startup' }, 1);
  ev('UserPromptSubmit', { prompt: 'make a folder' }, 2);
  ev('PreToolUse', { tool_name: 'run_shell_command', tool_input: { command: 'mkdir x' } }, 3);
  ev('Notification', { notification_type: 'idle_prompt', message: 'Qwen Code is waiting for your input' }, 4);
  assert.equal(s.state, 'working');
  ev('PermissionRequest', { tool_name: 'run_shell_command', tool_input: { command: 'mkdir x' } }, 5);
  ev('Notification', { notification_type: 'permission_prompt', message: 'Permission needed' }, 6);
  assert.equal(s.state, 'permission');
  ev('PostToolUse', { tool_name: 'run_shell_command' }, 7);
  // The turn goes on after a tool with a UserPromptSubmit whose prompt is empty.
  ev('UserPromptSubmit', { prompt: '' }, 8);
  assert.equal(s.state, 'working');
  ev('Stop', {}, 9);
  ev('Notification', { notification_type: 'idle_prompt' }, 10);
  assert.equal(s.state, 'finished');
  assert.equal(s.sessionId, 'q1');
});

test('Droid panes take their hooks with --settings and report a permission prompt as a Notification', () => {
  const setup = paneHookSetup('droid', { port: 4711, token: 'tok', paneKey: 'p2', platform: 'win32', curlPath: 'C:\\Windows\\System32\\curl.exe', dir: 'C:\\s\\panes\\p2' })!;
  const file = setup.files.find((f) => f.path.endsWith('settings.json'))!;
  assert.deepEqual(setup.args, ['--settings', file.path]);
  assert.equal(setup.tracked, false);
  const { hooks } = JSON.parse(file.content);
  assert.deepEqual(Object.keys(hooks), ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd']);
  assert.equal(hooks.Notification[0].hooks[0].command, 'C:/Windows/System32/curl.exe -K C:/s/panes/p2/droid/curl/Notification.curlrc');
  let s = initialStatus(0);
  const ev = (name: string, body: Record<string, unknown>) => (s = reduceAgentStatus('droid', s, parseAgentHookEvent('droid', name, { session_id: 'd1', ...body }), 1));
  ev('SessionStart', { source: 'startup' });
  ev('UserPromptSubmit', { prompt: 'make a folder' });
  ev('PreToolUse', { tool_name: 'Execute', tool_input: { command: 'mkdir x', riskLevel: 'high' } });
  ev('Notification', { notification_type: 'permission_prompt', message: 'Factory CLI needs permission to execute 1 tool(s)' });
  assert.equal(s.state, 'permission');
  ev('PostToolUse', { tool_name: 'Execute' });
  assert.equal(s.state, 'working');
  ev('Stop', {});
  assert.equal(s.state, 'finished');
  assert.equal(s.sessionId, 'd1');
});

test('every built-in agent can start without permission prompts; custom agents cannot', () => {
  for (const id of AGENT_IDS) {
    const flags = AGENTS[id].skipPermissions;
    if (id.startsWith('custom')) assert.deepEqual(flags, [], id);
    else assert.ok(flags.length > 0 && flags.every((f) => /^(--)?[a-z-]+$/.test(f)), id);
  }
  // The flags go after the hooks, where a pane's own arguments go.
  assert.deepEqual(AGENTS.claude.args({ sessionId: 's', resume: false, hookArgs: ['--settings', 'h'], extraArgs: AGENTS.claude.skipPermissions }), [
    '--session-id',
    's',
    '--settings',
    'h',
    '--dangerously-skip-permissions',
  ]);
  // Codex takes them after its resume subcommand too (`codex resume --help` lists both).
  assert.deepEqual(AGENTS.codex.args({ sessionId: 's', resume: true, hookArgs: [], extraArgs: AGENTS.codex.skipPermissions }), ['resume', 's', '--ask-for-approval', 'never', '--sandbox', 'workspace-write']);
});

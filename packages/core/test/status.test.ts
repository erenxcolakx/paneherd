import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acknowledge, initialStatus, markExited, parseHookEvent, permissionAnswered, reduceStatus, type PaneStatus } from '../src/status.ts';
import { paneHookSettings, statusLineCommand, HOOK_TOKEN_HEADER, PERMISSION_WAIT_S } from '../src/hookSettings.ts';
import { permissionRequestOutput, preToolUseAskOutput } from '../src/hookOutput.ts';

function run(events: [string, Record<string, unknown>?][], start: PaneStatus = initialStatus(0)): PaneStatus {
  let s = start;
  let t = 1;
  for (const [name, body] of events) s = reduceStatus(s, parseHookEvent(name, body ?? {}), t++);
  return s;
}

test('a normal turn: ready -> working -> finished raises attention once', () => {
  let s = run([['SessionStart', { session_id: 'a', source: 'startup', cwd: '/p' }]]);
  assert.equal(s.state, 'ready');
  assert.equal(s.attention, false);
  assert.equal(s.sessionId, 'a');
  assert.equal(s.cwd, '/p');

  s = run([['UserPromptSubmit'], ['PreToolUse'], ['PostToolUse'], ['Stop']], s);
  assert.equal(s.state, 'finished');
  assert.equal(s.attention, true);

  s = acknowledge(s);
  assert.equal(s.attention, false);
  // idle_prompt ~60 s later must not re-raise what the user already saw
  s = run([['Notification', { notification_type: 'idle_prompt', message: 'waiting' }]], s);
  assert.equal(s.state, 'finished');
  assert.equal(s.attention, false);
});

test('permission prompts raise attention and clear when tools resume', () => {
  let s = run([['SessionStart'], ['UserPromptSubmit'], ['PermissionRequest']]);
  assert.equal(s.state, 'permission');
  assert.equal(s.attention, true);
  s = run([['Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }]], s);
  assert.equal(s.state, 'permission');
  assert.equal(s.message, 'Claude needs your permission to use Bash');
  s = run([['PostToolUse']], s);
  assert.equal(s.state, 'working');
  assert.equal(s.attention, false);
  assert.equal(s.message, null);
});

test('a prompt answered from the sidebar puts the pane back to work; other states stay', () => {
  const waiting = run([['SessionStart'], ['UserPromptSubmit'], ['PermissionRequest', { message: 'Bash' }]]);
  const s = permissionAnswered(waiting, 99);
  assert.equal(s.state, 'working');
  assert.equal(s.attention, false);
  assert.equal(s.message, null);
  assert.equal(s.since, 99);
  const finished = run([['Stop']], waiting);
  assert.equal(permissionAnswered(finished, 99), finished, 'a turn that already ended is not revived');
});

test('questions from Claude are distinct from permission prompts', () => {
  const s = run([['SessionStart'], ['UserPromptSubmit'], ['Notification', { notification_type: 'elicitation_dialog', message: 'Pick one' }]]);
  assert.equal(s.state, 'question');
  assert.equal(s.attention, true);
});

test('idle_prompt after a missed Stop still finishes the turn', () => {
  const s = run([['SessionStart'], ['UserPromptSubmit'], ['Notification', { notification_type: 'idle_prompt' }]]);
  assert.equal(s.state, 'finished');
  assert.equal(s.attention, true);
});

test('/clear keeps the pane alive and tracks the new session id', () => {
  const s = run([
    ['SessionStart', { session_id: 'old' }],
    ['SessionEnd', { session_id: 'old', reason: 'clear' }],
    ['SessionStart', { session_id: 'new', source: 'clear' }],
  ]);
  assert.equal(s.state, 'ready');
  assert.equal(s.sessionId, 'new');
});

test('SessionEnd for other reasons is revived by a later SessionStart, but process exit is final', () => {
  let s = run([['SessionStart', { session_id: 'a' }], ['SessionEnd', { reason: 'resume' }]]);
  assert.equal(s.state, 'exited');
  s = run([['SessionStart', { session_id: 'b', source: 'resume' }]], s);
  assert.equal(s.state, 'ready');
  assert.equal(s.sessionId, 'b');
  s = markExited(s, 99);
  assert.equal(s.state, 'exited');
  assert.equal(s.since, 99);
  assert.equal(markExited(s, 100).since, 99);
});

test('unknown events and malformed bodies keep known facts', () => {
  let s = run([['SessionStart', { session_id: 'a', cwd: '/p' }]]);
  s = reduceStatus(s, parseHookEvent('Stop', 'not json'), 5);
  assert.equal(s.state, 'finished');
  assert.equal(s.sessionId, 'a');
  assert.equal(s.cwd, '/p');
  const before = s;
  s = reduceStatus(s, parseHookEvent('SomethingNew', { session_id: 42 }), 6);
  assert.deepEqual(s, before);
});

test('tool events carry the tool, its input and the permission suggestions', () => {
  const ev = parseHookEvent('PermissionRequest', {
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    permission_suggestions: [{ type: 'addRules', behavior: 'allow' }],
  });
  assert.equal(ev.toolName, 'Bash');
  assert.deepEqual(ev.toolInput, { command: 'npm test' });
  assert.deepEqual(ev.permissionSuggestions, [{ type: 'addRules', behavior: 'allow' }]);
  const odd = parseHookEvent('PreToolUse', { tool_name: 7, tool_input: ['x'], permission_suggestions: 'no' });
  assert.equal(odd.toolName, null);
  assert.equal(odd.toolInput, null);
  assert.equal(odd.permissionSuggestions, null);
});

test('a hook event carries the submitted prompt and says whether a subagent sent it', () => {
  const own = parseHookEvent('UserPromptSubmit', { session_id: 's', prompt: 'fix the bug' });
  assert.equal(own.prompt, 'fix the bug');
  assert.equal(own.subagent, false);
  const sub = parseHookEvent('SessionStart', { session_id: 'child', agent_id: 'a1', agent_type: 'explorer' });
  assert.equal(sub.subagent, true);
  assert.equal(sub.prompt, null);
  assert.equal(parseHookEvent('Stop', null).subagent, false);
});

type CommandHook = { type: string; command: string; args: string[]; timeout: number };
const hookOf = (settings: { hooks: Record<string, unknown[]> }, event: string) => (settings.hooks[event]?.[0] as { hooks: CommandHook[] }).hooks[0]!;

test('per-pane settings run curl without a shell, post to a pane-and-event URL and discard responses', () => {
  const settings = paneHookSettings({ curlPath: 'C:\\Windows\\System32\\curl.exe', platform: 'win32', port: 4321, token: 'tok', paneKey: 'p 1' });
  const h = hookOf(settings, 'Stop');
  assert.equal(h.type, 'command');
  assert.equal(h.command, 'C:\\Windows\\System32\\curl.exe');
  assert.equal(h.args.at(-1), 'http://127.0.0.1:4321/hook/p%201/Stop');
  assert.ok(h.args.includes(`${HOOK_TOKEN_HEADER}: tok`));
  assert.equal(h.args[h.args.indexOf('--output') + 1], 'NUL');
  assert.equal(h.args[h.args.indexOf('--data-binary') + 1], '@-');
  const posix = paneHookSettings({ curlPath: '/usr/bin/curl', platform: 'linux', port: 1, token: 't', paneKey: 'k' });
  const ph = hookOf(posix, 'SessionStart');
  assert.equal(ph.args[ph.args.indexOf('--output') + 1], '/dev/null');
  assert.deepEqual(Object.keys(settings.hooks).sort(), [
    'Notification', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit',
  ]);
  assert.equal(settings.statusLine, undefined, 'no status line unless asked for');
});

test('decision hooks print the answer, and only a PermissionRequest waits long', () => {
  const settings = paneHookSettings({ curlPath: '/usr/bin/curl', platform: 'linux', port: 1, token: 't', paneKey: 'k' });
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    const h = hookOf(settings, event);
    assert.ok(!h.args.includes('--output'), `${event} keeps stdout`);
    assert.ok(h.args.includes('--fail'), `${event} keeps error pages off stdout`);
  }
  const maxTime = (event: string) => Number(hookOf(settings, event).args[hookOf(settings, event).args.indexOf('--max-time') + 1]);
  assert.ok(maxTime('PermissionRequest') > PERMISSION_WAIT_S);
  assert.ok(hookOf(settings, 'PermissionRequest').timeout > maxTime('PermissionRequest'), 'Claude does not kill curl before it gives up');
  assert.equal(maxTime('PreToolUse'), 3);
  assert.ok(hookOf(settings, 'PreToolUse').timeout > 3);
});

test('decision outputs match the hook output schema', () => {
  assert.deepEqual(permissionRequestOutput({ behavior: 'allow' }), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  assert.deepEqual(permissionRequestOutput({ behavior: 'allow', updatedPermissions: [{ type: 'addRules' }] }), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedPermissions: [{ type: 'addRules' }] } },
  });
  assert.deepEqual(permissionRequestOutput({ behavior: 'allow', updatedInput: { questions: [], answers: { q: 'a' } } }), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { questions: [], answers: { q: 'a' } } } },
  });
  assert.deepEqual(permissionRequestOutput({ behavior: 'deny', message: 'no' }), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'no' } },
  });
  assert.deepEqual(preToolUseAskOutput('why'), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'why' } });
});

test('the status line command needs no shell-specific quoting, or is left out', () => {
  const win = paneHookSettings({ curlPath: 'C:\\Windows\\System32\\curl.exe', platform: 'win32', port: 4321, token: 'abc123', paneKey: 'k', statusLine: true });
  assert.equal(win.statusLine?.type, 'command');
  assert.ok(win.statusLine!.command.startsWith('C:/Windows/System32/curl.exe '));
  assert.ok(win.statusLine!.command.endsWith(' http://127.0.0.1:4321/statusline/k'));
  assert.ok(!win.statusLine!.command.includes("'"));
  const spaced = paneHookSettings({ curlPath: 'C:\\Program Files\\Git\\mingw64\\bin\\curl.exe', platform: 'win32', port: 1, token: 'abc', paneKey: 'k', statusLine: true });
  assert.equal(spaced.statusLine, undefined);
  assert.equal(statusLineCommand({ curlPath: '/usr/bin/curl', platform: 'linux', port: 1, token: 'a;b', paneKey: 'k' }), null);
});

test('a subagent or in-process teammate neither ends the turn nor takes over the session id', () => {
  const tm = { session_id: 'teammate', agent_id: 'researcher@team', cwd: '/elsewhere' };
  let s = run([
    ['SessionStart', { session_id: 'lead', source: 'startup', cwd: '/p' }],
    ['UserPromptSubmit', { session_id: 'lead', prompt: 'split it' }],
    ['SessionStart', { ...tm, source: 'startup' }],
    ['PreToolUse', { ...tm, tool_name: 'Read' }],
    ['Stop', tm],
  ]);
  assert.equal(s.state, 'working');
  assert.equal(s.sessionId, 'lead');
  assert.equal(s.cwd, '/p');
  // A teammate's permission prompt shows in the lead's pane and needs the user there.
  s = run([['PermissionRequest', { ...tm, tool_name: 'Bash' }]], s);
  assert.equal(s.state, 'permission');
  assert.equal(s.sessionId, 'lead');
  s = run([['SessionEnd', { ...tm, reason: 'other' }], ['Stop', { session_id: 'lead' }]], s);
  assert.equal(s.state, 'finished');
  assert.equal(s.sessionId, 'lead');
});

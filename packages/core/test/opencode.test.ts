import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS, parseAgentHookEvent } from '../src/agents.ts';
import { CODEX_HOOK_ENV } from '../src/codex.ts';
import { HOOK_TOKEN_HEADER } from '../src/hookSettings.ts';
import { OPENCODE_HOOK_EVENTS, opencodePlugin } from '../src/opencode.ts';

type Hooks = Record<string, (...a: any[]) => Promise<void>>;
type Post = { url: string; token: string; body: Record<string, unknown> };

/** Load the plugin as OpenCode would, with the pane's environment and a fetch that records the posts. */
async function load(t: TestContext, env: Record<string, string | undefined>): Promise<{ hooks: Hooks; posts: Post[]; env: NodeJS.ProcessEnv }> {
  const posts: Post[] = [];
  const saved = { env: { ...process.env }, fetch: globalThis.fetch };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  // The plugin posts with the global fetch whenever a hook runs: it stays swapped until the test ends.
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    posts.push({ url, token: (init.headers as Record<string, string>)[HOOK_TOKEN_HEADER]!, body: JSON.parse(String(init.body)) });
    return new Response('{}');
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = saved.fetch;
  });
  try {
    // A fresh module each time: it reads the environment when it loads.
    const mod = await import(`data:text/javascript;base64,${Buffer.from(opencodePlugin() + `\n// ${Math.random()}`).toString('base64')}`);
    const hooks = (await mod.Paneherd({ directory: '/work' })) as Hooks;
    return { hooks, posts, env: { ...process.env } };
  } finally {
    process.env = saved.env;
  }
}

const PANE = { [CODEX_HOOK_ENV.pane]: 'p1', [CODEX_HOOK_ENV.port]: '4321', [CODEX_HOOK_ENV.token]: 'tok' };

test('OpenCode plugin: a turn posts Claude Code events to the pane, in its fields; child sessions are left out', async (t) => {
  const { hooks, posts, env } = await load(t, PANE);
  assert.equal(env[CODEX_HOOK_ENV.token], undefined, 'the commands OpenCode runs do not see the token');
  const ev = (type: string, properties: object) => hooks.event!({ event: { type, properties } });
  await ev('session.created', { info: { id: 'ses_1' } });
  await ev('session.created', { info: { id: 'ses_child', parentID: 'ses_1' } });
  await hooks['chat.message']!({ sessionID: 'ses_1' }, { parts: [{ type: 'text', text: 'fix it' }, { type: 'text', text: 'ctx', synthetic: true }] });
  await hooks['tool.execute.before']!({ tool: 'bash', sessionID: 'ses_1' }, { args: { command: 'ls' } });
  await ev('permission.asked', { sessionID: 'ses_1', permission: 'bash', patterns: ['ls'] });
  await ev('permission.replied', { sessionID: 'ses_1', reply: 'once' });
  await hooks['tool.execute.after']!({ tool: 'bash', sessionID: 'ses_1', args: { command: 'ls' } }, {});
  await hooks['tool.execute.before']!({ tool: 'read', sessionID: 'ses_child' }, { args: {} });
  await ev('message.part.updated', { part: { type: 'tool', tool: 'edit', sessionID: 'ses_1', state: { status: 'error' } } });
  await ev('question.asked', { sessionID: 'ses_1', questions: [{ question: 'Which one?' }] });
  await ev('session.idle', { sessionID: 'ses_child' });
  await ev('session.idle', { sessionID: 'ses_1' });

  assert.ok(posts.every((p) => p.token === 'tok' && p.url.startsWith('http://127.0.0.1:4321/hook/p1/') && p.body.cwd === '/work'));
  const seen = posts.map((p) => [p.url.split('/').pop(), p.body.session_id ?? null]);
  assert.deepEqual(seen, [
    ['SessionStart', null],
    ['SessionStart', 'ses_1'],
    ['UserPromptSubmit', 'ses_1'],
    ['PreToolUse', 'ses_1'],
    ['Notification', 'ses_1'],
    ['PreToolUse', 'ses_1'],
    ['PostToolUse', 'ses_1'],
    ['PostToolUseFailure', 'ses_1'],
    ['Notification', 'ses_1'],
    ['Stop', 'ses_1'],
  ]);
  assert.equal(posts[2]!.body.prompt, 'fix it');
  assert.deepEqual([posts[3]!.body.tool_name, posts[3]!.body.tool_input], ['bash', { command: 'ls' }]);
  assert.deepEqual([posts[4]!.body.notification_type, posts[4]!.body.message], ['permission_prompt', 'bash: ls']);
  assert.equal(posts[5]!.body.tool_name, undefined, 'an answered prompt is Working again, not a tool call');
  assert.deepEqual([posts[8]!.body.notification_type, posts[8]!.body.message], ['elicitation_dialog', 'Which one?']);

  // Every name it posts is one OpenCode panes subscribe to, and reads as Claude Code's.
  assert.ok(seen.every(([name]) => (OPENCODE_HOOK_EVENTS as readonly string[]).includes(name as string)));
  const permission = parseAgentHookEvent('opencode', 'Notification', posts[4]!.body);
  assert.deepEqual([permission.sessionId, permission.notificationType], ['ses_1', 'permission_prompt']);
  assert.deepEqual(Object.keys(AGENTS.opencode.events).sort(), [...OPENCODE_HOOK_EVENTS].sort());
});

test('OpenCode plugin: outside a Paneherd pane it does nothing', async (t) => {
  const { hooks, posts } = await load(t, { [CODEX_HOOK_ENV.pane]: undefined, [CODEX_HOOK_ENV.port]: undefined, [CODEX_HOOK_ENV.token]: undefined });
  assert.deepEqual(hooks, {});
  assert.equal(posts.length, 0);
});

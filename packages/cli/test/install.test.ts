import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliCommand, hasOwnStatusLine, INSTALLED_EVENTS, STATUS_LINE_COMMAND, TMUX_BLOCK, withHooks, withoutHooks, withoutStatusLine, withoutTmuxBlock, withStatusLine, withTmuxBlock } from '../src/install.ts';

const userHook = { hooks: [{ type: 'command', command: 'say done' }] };

test('install adds one group per event after the user own, and twice is the same as once', () => {
  const before = { model: 'opus', hooks: { Stop: [userHook], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] }] } };
  const once = withHooks(before);
  assert.deepEqual(withHooks(once), once);
  const hooks = once.hooks as Record<string, unknown[]>;
  for (const e of INSTALLED_EVENTS) assert.equal(hooks[e]!.filter((g) => JSON.stringify(g).includes('paneherd hook')).length, 1, e);
  assert.deepEqual(hooks.Stop![0], userHook);
  assert.deepEqual(hooks.PreToolUse, before.hooks.PreToolUse);
  assert.equal(once.model, 'opus');
  const permission = (hooks.PermissionRequest![0] as { hooks: { command: string; timeout: number }[] }).hooks[0]!;
  assert.deepEqual(permission, { type: 'command', command: 'paneherd hook PermissionRequest', timeout: 3600 });
});

test('uninstall leaves exactly what the user had', () => {
  const before = { hooks: { Stop: [userHook] }, permissions: { allow: ['Bash(ls)'] } };
  assert.deepEqual(withoutHooks(withHooks(before)), before);
  assert.deepEqual(withoutHooks(withHooks({})), {});
});

test('the status line is ours only when it is exactly ours', () => {
  assert.equal(hasOwnStatusLine({}), false);
  assert.equal(hasOwnStatusLine(withStatusLine({})), false);
  assert.equal(hasOwnStatusLine({ statusLine: { type: 'command', command: 'ccstatusline' } }), true);
  assert.deepEqual(withoutStatusLine(withStatusLine({ a: 1 })), { a: 1 });
  const theirs = { statusLine: { type: 'command', command: 'ccstatusline' } };
  assert.deepEqual(withoutStatusLine(theirs), theirs);
  assert.equal((withStatusLine({}).statusLine as { command: string }).command, STATUS_LINE_COMMAND);
});

const GLOBAL_WIN = 'C:\\nvm4w\\nodejs\\node_modules\\paneherd\\dist\\cli.cjs';
const NODE_CLI = 'node "C:/nvm4w/nodejs/node_modules/paneherd/dist/cli.cjs"';

test('on Windows a global install calls node on the installed file, everything else calls paneherd', () => {
  assert.equal(cliCommand(GLOBAL_WIN, 'win32'), NODE_CLI);
  assert.equal(cliCommand('C:\\Program Files\\nodejs\\node_modules\\paneherd\\dist\\cli.cjs', 'win32'), 'node "C:/Program Files/nodejs/node_modules/paneherd/dist/cli.cjs"');
  assert.equal(cliCommand('/usr/local/lib/node_modules/paneherd/dist/cli.cjs', 'linux'), 'paneherd');
  assert.equal(cliCommand(GLOBAL_WIN, 'darwin'), 'paneherd');
  assert.equal(cliCommand(undefined, 'win32'), 'paneherd');
  // Copies that move or vanish on the next update, a checkout, and paths a shell would expand.
  assert.equal(cliCommand('C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\1f2e\\node_modules\\paneherd\\dist\\cli.cjs', 'win32'), 'paneherd');
  assert.equal(cliCommand('C:\\Users\\a\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\paneherd@0.1.1\\node_modules\\paneherd\\dist\\cli.cjs', 'win32'), 'paneherd');
  assert.equal(cliCommand('C:\\code\\agent-grid\\packages\\cli\\dist\\cli.cjs', 'win32'), 'paneherd');
  assert.equal(cliCommand('C:\\Users\\a%b\\npm\\node_modules\\paneherd\\dist\\cli.cjs', 'win32'), 'paneherd');
});

test('hooks written with node are ours too: reinstall swaps them, uninstall removes them', () => {
  const before = { hooks: { Stop: [userHook] } };
  const viaNode = withHooks(before, NODE_CLI);
  const stop = (viaNode.hooks as Record<string, { hooks: { command: string }[] }[]>).Stop!;
  assert.equal(stop[1]!.hooks[0]!.command, `${NODE_CLI} hook Stop`);
  assert.deepEqual(withoutHooks(viaNode), before);
  // 0.1.0 wrote `paneherd hook …`; installing again on Windows leaves one group per event.
  const upgraded = withHooks(withHooks(before), NODE_CLI);
  assert.deepEqual(upgraded, viaNode);
  assert.deepEqual(withHooks(viaNode), withHooks(before));
  // Someone else's tool that happens to be called through node stays.
  const theirs = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "C:/tools/notify/dist/cli.cjs" hook Stop' }] }] } };
  assert.deepEqual(withoutHooks(theirs), theirs);
});

test('a status line written with node is ours too', () => {
  const ours = withStatusLine({}, NODE_CLI);
  assert.equal((ours.statusLine as { command: string }).command, `${NODE_CLI} statusline`);
  assert.equal(hasOwnStatusLine(ours), false);
  assert.deepEqual(withoutStatusLine(ours), {});
  assert.equal(hasOwnStatusLine({ statusLine: { type: 'command', command: `${NODE_CLI} statusline | other` } }), true);
});

test('the tmux block goes in once and comes out cleanly', () => {
  const conf = 'set -g mouse on\nset -g status-right "%H:%M"\n';
  const once = withTmuxBlock(conf);
  assert.equal(withTmuxBlock(once), once);
  assert.ok(once.startsWith(conf));
  assert.ok(once.includes(TMUX_BLOCK));
  assert.equal(withoutTmuxBlock(once), conf);
  assert.equal(withoutTmuxBlock(withTmuxBlock('')), '');
  assert.equal(withoutTmuxBlock(withTmuxBlock('set -g mouse on')), 'set -g mouse on\n');
  // A file the user edited after install, with the block in the middle.
  assert.equal(withoutTmuxBlock(`${once}bind r source-file ~/.tmux.conf\n`), `${conf}bind r source-file ~/.tmux.conf\n`);
});

test('the hook path sends the same token header the core defines', async () => {
  const { HOOK_TOKEN_HEADER } = await import('@paneherd/core');
  const { TOKEN_HEADER } = await import('../src/endpoint.ts');
  assert.equal(TOKEN_HEADER, HOOK_TOKEN_HEADER);
});

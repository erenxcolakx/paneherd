import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODEX_HOOK_EVENTS, CODEX_PERMISSION_WAIT_S, bundledCodex, codexCurlConfig, codexHookArgs, curlExpandsVariables } from '../src/codex.ts';
import { AGENTS, resolveAgent } from '../src/agents.ts';

function touch(p: string) {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, '');
  if (process.platform !== 'win32') chmodSync(p, 0o755);
}

test('codex is found in the setting, on PATH, in known locations, then in the editor extension', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'paneherd-codex-'));
  try {
    const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const configured = path.join(root, 'cfg', exe);
    const onPath = path.join(root, 'bin', exe);
    const bundled = path.join(root, 'ext', exe);
    touch(configured);
    touch(onPath);
    touch(bundled);
    const base = { env: { PATH: path.join(root, 'bin'), Path: path.join(root, 'bin') }, platform: process.platform, home: root, fallbacks: [bundled] };
    assert.deepEqual(resolveAgent('codex', { ...base, configured }), { ok: true, path: configured, source: 'setting' });
    assert.deepEqual(resolveAgent('codex', base), { ok: true, path: onPath, source: 'path' });
    assert.deepEqual(resolveAgent('codex', { ...base, env: {} }), { ok: true, path: bundled, source: 'fallback' });
    assert.deepEqual(resolveAgent('codex', { ...base, env: {}, fallbacks: [], configured: path.join(root, 'gone') }), { ok: false, configuredMissing: path.join(root, 'gone') });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the OpenAI extension keeps codex under bin/<os>-<cpu>', () => {
  assert.deepEqual(bundledCodex('/ext', 'linux', 'x64'), [path.join('/ext', 'bin', 'linux-x86_64', 'codex')]);
  assert.deepEqual(bundledCodex('/ext', 'darwin', 'arm64'), [path.join('/ext', 'bin', 'macos-aarch64', 'codex')]);
  assert.deepEqual(bundledCodex('C:/ext', 'win32', 'x64'), [path.join('C:/ext', 'bin', 'windows-x86_64', 'codex.exe')]);
});

test('curl 8.3 is the first with --variable and --expand-url', () => {
  assert.equal(curlExpandsVariables('curl 8.21.0 (x86_64-w64-mingw32) libcurl/8.21.0'), true);
  assert.equal(curlExpandsVariables('curl 8.3.0 (x86_64-pc-linux-gnu)'), true);
  assert.equal(curlExpandsVariables('curl 9.0.0'), true);
  assert.equal(curlExpandsVariables('curl 8.2.1 (x86_64-pc-linux-gnu)'), false);
  assert.equal(curlExpandsVariables('curl 7.81.0 (x86_64-pc-linux-gnu)'), false);
  assert.equal(curlExpandsVariables('something else'), false);
});

test("every pane gets the same hook text, so Codex's approval of it lasts", () => {
  const a = codexHookArgs({ curlPath: 'C:\\Windows\\System32\\curl.exe', configDir: 'C:\\Users\\me\\AppData\\Roaming\\Code\\globalStorage\\paneherd\\codex', platform: 'win32' });
  assert.ok(a);
  assert.equal(a.length, CODEX_HOOK_EVENTS.length * 2);
  for (let i = 0; i < CODEX_HOOK_EVENTS.length; i++) {
    const event = CODEX_HOOK_EVENTS[i]!;
    assert.equal(a[i * 2], '-c');
    assert.equal(
      a[i * 2 + 1],
      `hooks.${event}=[{hooks=[{type='command',command='C:/Windows/System32/curl.exe -K C:/Users/me/AppData/Roaming/Code/globalStorage/paneherd/codex/codex-${event}.curlrc',timeout=${event === 'PermissionRequest' ? CODEX_PERMISSION_WAIT_S + 10 : 5}}]}]`,
    );
  }
  // Nothing in the arguments names a pane, a port or a token.
  assert.ok(!a.join(' ').match(/PANEHERD|hook\/|127\.0\.0\.1/));
});

test('hooks are skipped rather than quoted when a path would need shell quoting', () => {
  assert.equal(codexHookArgs({ curlPath: '/usr/bin/curl', configDir: '/home/some user/codex', platform: 'linux' }), null);
  assert.equal(codexHookArgs({ curlPath: '/usr/bin/curl', configDir: "/home/o'neil/codex", platform: 'linux' }), null);
  assert.ok(codexHookArgs({ curlPath: '/usr/bin/curl', configDir: '/home/me/codex', platform: 'linux' }));
});

test('the curl config reads pane, port and token from the environment and prints nothing', () => {
  const win = codexCurlConfig('Stop', 'win32');
  assert.match(win, /^variable = %PANEHERD_PANE$/m);
  assert.match(win, /^variable = %PANEHERD_PORT$/m);
  assert.match(win, /^variable = %PANEHERD_TOKEN$/m);
  assert.match(win, /^expand-header = "X-Paneherd-Token: \{\{PANEHERD_TOKEN\}\}"$/m);
  assert.match(win, /^expand-url = "http:\/\/127\.0\.0\.1:\{\{PANEHERD_PORT\}\}\/hook\/\{\{PANEHERD_PANE\}\}\/Stop"$/m);
  assert.match(win, /^output = "NUL"$/m);
  assert.match(codexCurlConfig('Stop', 'linux'), /^output = "\/dev\/null"$/m);
  assert.equal(codexCurlConfig('Stop', 'linux'), codexCurlConfig('Stop', 'linux'));
});

test('Codex permission hook prints the decision and waits for a phone answer', () => {
  const config = codexCurlConfig('PermissionRequest', 'win32');
  assert.match(config, /^fail$/m);
  assert.match(config, new RegExp(`^max-time = ${CODEX_PERMISSION_WAIT_S + 5}$`, 'm'));
  assert.doesNotMatch(config, /^output = /m);
  assert.match(config, /\/PermissionRequest"$/m);
});

test('a new session starts plainly and a known one resumes by id, hooks after the subcommand', () => {
  const args = AGENTS.codex.args;
  assert.deepEqual(args({ sessionId: null, resume: false, hookArgs: ['-c', 'a=1'], extraArgs: ['-m', 'x'] }), ['-c', 'a=1', '-m', 'x']);
  assert.deepEqual(args({ sessionId: 'abc', resume: true, hookArgs: ['-c', 'a=1'], extraArgs: [] }), ['resume', 'abc', '-c', 'a=1']);
});

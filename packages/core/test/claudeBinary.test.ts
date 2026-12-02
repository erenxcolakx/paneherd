import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findOnPath, launchCommand } from '../src/claudeBinary.ts';
import { resolveAgent } from '../src/agents.ts';

function tmp() {
  return mkdtempSync(path.join(os.tmpdir(), 'paneherd-bin-'));
}

function touch(p: string, exec = true) {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, '');
  if (exec && process.platform !== 'win32') chmodSync(p, 0o755);
}

test('windows PATH search prefers claude.exe over the npm .cmd shim and ignores PATH case', { skip: process.platform !== 'win32' }, () => {
  const root = tmp();
  try {
    const npm = path.join(root, 'npm');
    const bin = path.join(root, 'bin');
    touch(path.join(npm, 'claude.cmd'));
    touch(path.join(bin, 'claude.exe'));
    assert.equal(findOnPath('claude', { Path: `${npm};"${bin}"` }, 'win32'), path.join(bin, 'claude.exe'));
    assert.equal(findOnPath('claude', { Path: npm }, 'win32'), path.join(npm, 'claude.cmd'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('posix PATH search requires the executable bit', { skip: process.platform === 'win32' }, () => {
  const root = tmp();
  try {
    touch(path.join(root, 'a', 'claude'), false);
    touch(path.join(root, 'b', 'claude'));
    assert.equal(findOnPath('claude', { PATH: `${root}/a:${root}/b` }, process.platform), path.join(root, 'b', 'claude'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolution order: setting, PATH, known locations, fallbacks; a missing setting is reported', () => {
  const root = tmp();
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  try {
    const home = path.join(root, 'home');
    const known = path.join(home, '.local', 'bin', exe);
    const fallback = path.join(root, 'ext', exe);
    const configured = path.join(root, 'custom', exe);
    touch(fallback);
    const env = { PATH: path.join(root, 'empty') };
    assert.deepEqual(resolveAgent('claude', { env, platform: process.platform, home, fallbacks: [fallback] }), { ok: true, path: fallback, source: 'fallback' });
    touch(known);
    assert.deepEqual(resolveAgent('claude', { env, platform: process.platform, home, fallbacks: [fallback] }), { ok: true, path: known, source: 'known-location' });
    touch(configured);
    assert.deepEqual(resolveAgent('claude', { configured, env, platform: process.platform, home }), { ok: true, path: configured, source: 'setting' });
    const nowhere = path.join(root, 'nowhere');
    assert.deepEqual(resolveAgent('claude', { configured: path.join(root, 'missing'), env, platform: process.platform, home: nowhere }), {
      ok: false,
      configuredMissing: path.join(root, 'missing'),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('launch command: executables run directly, batch shims through cmd.exe with quoting', () => {
  assert.deepEqual(launchCommand('/usr/local/bin/claude', ['--resume', 'x'], 'darwin', {}), {
    shellPath: '/usr/local/bin/claude',
    shellArgs: ['--resume', 'x'],
  });
  assert.deepEqual(launchCommand('C:\\bin\\claude.exe', ['--settings', 'C:\\A B\\s.json'], 'win32', {}), {
    shellPath: 'C:\\bin\\claude.exe',
    shellArgs: ['--settings', 'C:\\A B\\s.json'],
  });
  assert.deepEqual(
    launchCommand('C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\claude.cmd', ['--settings', 'C:\\A B\\s.json', '--session-id', 'abc'], 'win32', { ComSpec: 'C:\\Windows\\cmd.exe' }),
    {
      shellPath: 'C:\\Windows\\cmd.exe',
      shellArgs: '/d /s /c ""C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\claude.cmd" --settings "C:\\A B\\s.json" --session-id abc"',
    },
  );
  assert.throws(() => launchCommand('C:\\npm\\claude.cmd', ['--append-system-prompt', 'a & b'], 'win32', {}));
});

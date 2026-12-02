import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { signLicense } from '@paneherd/core';
import { Daemon } from '../src/daemon.ts';
import { request, type Endpoint } from '../src/endpoint.ts';
import { runHook } from '../src/hookClient.ts';
import { paths, type Paths } from '../src/paths.ts';
import type { Snapshot } from '../src/snapshot.ts';
import { readSnapshot, statusText, tmuxLine } from '../src/status.ts';
import type { Tmux } from '../src/tmux.ts';

const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};

/** A tmux that knows one pane and records what it was asked. */
function fakeTmux(): Tmux & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push(args);
      if (args[0] === 'list-panes') return '%7\n';
      if (args[0] === 'list-clients') return '/dev/pts/1\n';
      if (args[0] === 'display-message' && args[1] === '-p') return 'work:2.0\n';
      return '';
    },
  };
}

async function setup(o: { pub?: string } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'paneherd-cli-'));
  const p = paths({ PANEHERD_HOME: home });
  const tmux = fakeTmux();
  const d = new Daemon(p, { tmux, refreshMs: 60_000, publicKeyPem: o.pub });
  const ep = await d.start();
  return { home, p, d, ep, tmux, cleanup: async () => (await d.stop(), await rm(home, { recursive: true, force: true })) };
}

const hook = (p: Paths, event: string, body: object, env: NodeJS.ProcessEnv = {}) => runHook(event, p, env, Readable.from([Buffer.from(JSON.stringify(body))]));
const state = async (ep: Endpoint): Promise<Snapshot> => JSON.parse((await request(ep, 'GET', '/state')).body) as Snapshot;
const until = async (f: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
};

test('hooks drive session state, known by tmux pane, written for the status line', async () => {
  const t = await setup();
  try {
    assert.equal(await hook(t.p, 'SessionStart', { session_id: 'a', cwd: '/w/api' }, { TMUX_PANE: '%7' }), null);
    await hook(t.p, 'UserPromptSubmit', { session_id: 'a', cwd: '/w/api', prompt: 'go' }, { TMUX_PANE: '%7' });
    await until(async () => (await state(t.ep)).sessions[0]?.where === 'work:2.0');
    const s = await state(t.ep);
    assert.equal(s.sessions.length, 1);
    assert.deepEqual([s.sessions[0]!.key, s.sessions[0]!.state, s.sessions[0]!.cwd], ['tmux:%7', 'working', '/w/api']);
    await until(async () => (await readSnapshot(t.p))?.sessions[0]?.state === 'working');
    assert.match(tmuxLine(await readSnapshot(t.p)), /●1/);
    assert.ok(t.tmux.calls.some((c) => c[0] === 'refresh-client'));
  } finally {
    await t.cleanup();
  }
});

test('inside a VS Code pane, or with no daemon, the hook does nothing', async () => {
  const t = await setup();
  try {
    await hook(t.p, 'SessionStart', { session_id: 'x' }, { PANEHERD_PANE: 'p1' });
    assert.equal((await state(t.ep)).sessions.length, 0);
  } finally {
    await t.cleanup();
  }
  // Stopped: endpoint.json is gone, and the hook returns at once with nothing.
  assert.equal(await hook(t.p, 'PermissionRequest', { session_id: 'x', tool_name: 'Bash', tool_input: {} }), null);
});

test('without a key the prompt is listed and answering it works (free since 0.19.0)', async () => {
  const t = await setup();
  try {
    const answer = hook(t.p, 'PermissionRequest', { session_id: 'b', cwd: '/w', tool_name: 'Bash', tool_input: { command: 'rm -rf dist' } });
    await until(async () => (await state(t.ep)).inbox.length === 1);
    const s = await state(t.ep);
    assert.deepEqual([s.inbox[0]!.tool, s.inbox[0]!.detail], ['Bash', 'rm -rf dist']);
    assert.equal(s.sessions[0]!.state, 'permission');
    const r = await request(t.ep, 'POST', '/decide', { body: JSON.stringify({ id: s.inbox[0]!.id, decision: 'allow' }) });
    assert.equal(r.status, 200);
    const out = JSON.parse((await answer)!) as { hookSpecificOutput: { decision: unknown } };
    assert.deepEqual(out.hookSpecificOutput.decision, { behavior: 'allow' });
    assert.equal((await state(t.ep)).inbox.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('Pro: the inbox answer reaches Claude through the hook', async () => {
  const k = keys();
  const t = await setup({ pub: k.pub });
  try {
    await mkdir(t.p.dir, { recursive: true });
    await writeFile(t.p.license, JSON.stringify({ key: signLicense({ v: 1, plan: 'pro', sub: 'me@example.com', lid: 'L1', iat: 1, exp: null }, k.priv) }));
    await request(t.ep, 'POST', '/reload', { body: '{}' });
    const answer = hook(t.p, 'PermissionRequest', {
      session_id: 'c',
      tool_name: 'Edit',
      tool_input: { file_path: '/w/a.ts' },
      permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    });
    await until(async () => (await state(t.ep)).inbox.length === 1);
    const s = await state(t.ep);
    assert.equal(s.plan, 'pro');
    const r = await request(t.ep, 'POST', '/decide', { body: JSON.stringify({ id: s.inbox[0]!.id, decision: 'always' }) });
    assert.equal(r.status, 200);
    const out = JSON.parse((await answer)!) as { hookSpecificOutput: { decision: unknown } };
    assert.deepEqual(out.hookSpecificOutput.decision, { behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });
    assert.equal((await state(t.ep)).sessions[0]!.state, 'working');
  } finally {
    await t.cleanup();
  }
});

test('limits come from the usage report', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'paneherd-cli-'));
  const now = Date.now();
  await mkdir(path.join(home, '.paneherd-meter'), { recursive: true });
  const resets = Math.floor((now + 3 * 3600_000) / 1000);
  await writeFile(path.join(home, '.paneherd-meter', 'status.json'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 42, resets_at: resets }, seven_day: { used_percentage: 18 } } }));
  const p = paths({ PANEHERD_HOME: home });
  const d = new Daemon(p, { tmux: fakeTmux(), refreshMs: 60_000 });
  try {
    await d.start();
    const s = d.snapshot();
    assert.equal(s.limits?.fiveHour?.usedPercent, 42);
    assert.equal(s.limits?.fiveHour?.resetsAt, resets * 1000);
    assert.equal(s.limits?.fiveHour?.forecast, null);
    assert.equal(s.limits?.sevenDay?.usedPercent, 18);
    assert.match(tmuxLine(s, now), /5h #\[fg=green\]42%/);
    assert.match(statusText(s, now), /5-hour\s+42%/);
    assert.doesNotMatch(statusText(s, now), /Pro/);
  } finally {
    await d.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test('requests without the token, or for another host, are refused', async () => {
  const t = await setup();
  try {
    assert.equal((await request({ ...t.ep, token: 'x'.repeat(48) }, 'GET', '/state')).status, 403);
    const status = await new Promise<number>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: t.ep.port, path: '/state', headers: { Host: 'evil.example', 'X-Paneherd-Token': t.ep.token } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on('error', reject);
    });
    assert.equal(status, 403);
    const ep = JSON.parse(await readFile(t.p.endpoint, 'utf8')) as Endpoint;
    assert.equal(ep.port, t.ep.port);
  } finally {
    await t.cleanup();
  }
});

test('a prompt can wait longer than an idle socket timeout (Node agents use 5 s)', async () => {
  const k = keys();
  const t = await setup({ pub: k.pub });
  try {
    await mkdir(t.p.dir, { recursive: true });
    await writeFile(t.p.license, JSON.stringify({ key: signLicense({ v: 1, plan: 'pro', sub: 'me@example.com', lid: 'L1', iat: 1, exp: null }, k.priv) }));
    await request(t.ep, 'POST', '/reload', { body: '{}' });
    const answer = hook(t.p, 'PermissionRequest', { session_id: 'd', tool_name: 'Bash', tool_input: { command: 'make' } });
    await new Promise((r) => setTimeout(r, 6500));
    const s = await state(t.ep);
    assert.equal(s.inbox.length, 1, 'the prompt is still waiting after 6.5 s');
    await request(t.ep, 'POST', '/decide', { body: JSON.stringify({ id: s.inbox[0]!.id, decision: 'allow' }) });
    assert.match(String(await answer), /"behavior":"allow"/);
  } finally {
    await t.cleanup();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { findOwnStatusLine, isWindowCurrent, parseUsageLimits, readMeterReport, writeMeterReport } from '../src/usageLimits.ts';
import { findCurl, statusLineCommand, HOOK_TOKEN_HEADER } from '../src/hookSettings.ts';

test('rate limits from the status line input, in ms and clamped', () => {
  const body = {
    model: { id: 'x' },
    rate_limits: { five_hour: { used_percentage: 42.5, resets_at: 1_800_000_000 }, seven_day: { used_percentage: 130, resets_at: 1_800_500_000 } },
  };
  assert.deepEqual(parseUsageLimits(body, 7), {
    fiveHour: { usedPercent: 42.5, resetsAt: 1_800_000_000_000 },
    sevenDay: { usedPercent: 100, resetsAt: 1_800_500_000_000 },
    observedAt: 7,
  });
});

test('missing windows stay missing; no windows is no report', () => {
  assert.deepEqual(parseUsageLimits({ rate_limits: { seven_day: { used_percentage: 3 } } }, 1), {
    fiveHour: null,
    sevenDay: { usedPercent: 3, resetsAt: null },
    observedAt: 1,
  });
  assert.equal(parseUsageLimits({ rate_limits: { five_hour: { used_percentage: 'x' } } }, 1), null);
  assert.equal(parseUsageLimits({ model: {} }, 1), null, 'API-key accounts have no rate_limits');
  assert.equal(parseUsageLimits(null, 1), null);
  assert.ok(isWindowCurrent({ usedPercent: 1, resetsAt: 10 }, 9));
  assert.ok(!isWindowCurrent({ usedPercent: 1, resetsAt: 10 }, 10));
  assert.ok(isWindowCurrent({ usedPercent: 1, resetsAt: null }, 10));
});

test('a status line of the user or the project is found; an unreadable settings file is unknown', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-statusline-'));
  try {
    const config = path.join(root, 'config');
    const cwd = path.join(root, 'proj');
    await mkdir(path.join(cwd, '.claude'), { recursive: true });
    await mkdir(config, { recursive: true });
    assert.deepEqual(await findOwnStatusLine(config, cwd), { kind: 'none' });
    await writeFile(path.join(config, 'settings.json'), '\uFEFF{"hooks":{},"statusLine":null}');
    assert.deepEqual(await findOwnStatusLine(config, cwd), { kind: 'none' });
    await writeFile(path.join(cwd, '.claude', 'settings.local.json'), '{"statusLine":{"type":"command","command":"x"}}');
    assert.deepEqual(await findOwnStatusLine(config, cwd), { kind: 'set', file: path.join(cwd, '.claude', 'settings.local.json') });
    await writeFile(path.join(cwd, '.claude', 'settings.json'), '{ not json');
    assert.deepEqual(await findOwnStatusLine(config, cwd), { kind: 'unknown', file: path.join(cwd, '.claude', 'settings.json') });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the Usage Meter extension's own status line does not count as the user's, but a wrapped one does", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ag-statusline-meter-'));
  try {
    const config = path.join(root, 'config');
    const cwd = path.join(root, 'proj');
    await mkdir(config, { recursive: true });
    const set = (command: string) => writeFile(path.join(config, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command } }));
    await set('mkdir -p "$HOME/.paneherd-meter"; i=$(cat); printf x');
    assert.deepEqual(await findOwnStatusLine(config, cwd), { kind: 'none' });
    await set('powershell -NoProfile -File "C:/Users/a/.paneherd-meter/write-status.ps1"');
    assert.deepEqual(await findOwnStatusLine(config, cwd), { kind: 'none' });
    await set('mkdir -p "$HOME/.paneherd-meter"; i=$(cat); printf \'%s\' "$i" | (my-statusline\n)');
    assert.deepEqual(await findOwnStatusLine(config, cwd), { kind: 'set', file: path.join(config, 'settings.json') });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The status line runs through whatever shell Claude uses, so the command is run
// through each shell present here against a real server.
const curl = findCurl(process.env, process.platform);

function shells(): { name: string; run: (cmd: string) => ReturnType<typeof spawn> }[] {
  const list: { name: string; run: (cmd: string) => ReturnType<typeof spawn> }[] = [{ name: 'default shell', run: (cmd) => spawn(cmd, { shell: true }) }];
  if (process.platform === 'win32') {
    list.push({ name: 'PowerShell', run: (cmd) => spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd]) });
    const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => existsSync(p));
    if (bash) list.push({ name: 'Git Bash', run: (cmd) => spawn(bash, ['-c', cmd]) });
  } else if (spawnSync('bash', ['-c', 'true']).status === 0) {
    list.push({ name: 'bash', run: (cmd) => spawn('bash', ['-c', cmd]) });
  }
  return list;
}

test('the status line command posts stdin with the token in every shell', { skip: curl ? false : 'curl not found' }, async () => {
  const got: { token: unknown; url: string | undefined; body: string }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      got.push({ token: req.headers[HOOK_TOKEN_HEADER.toLowerCase()], url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const cmd = statusLineCommand({ curlPath: curl!, platform: process.platform, port, token: 'abc123', paneKey: 'pane-1' });
    assert.ok(cmd);
    for (const sh of shells()) {
      got.length = 0;
      const child = sh.run(cmd);
      child.stdin!.end('{"rate_limits":{"five_hour":{"used_percentage":5}}}');
      let out = '';
      child.stdout!.on('data', (d) => (out += d));
      const code = await new Promise((r) => child.on('exit', r));
      assert.equal(code, 0, `${sh.name} exit`);
      assert.equal(out.trim(), '', `${sh.name} prints nothing for an empty answer`);
      assert.deepEqual(got, [{ token: 'abc123', url: '/statusline/pane-1', body: '{"rate_limits":{"five_hour":{"used_percentage":5}}}' }], sh.name);
    }
  } finally {
    server.close();
  }
});

test("the Usage Meter's saved report is read with the file's write time as its age", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ag-meter-'));
  try {
    assert.equal(await readMeterReport(home), null, 'no file yet');
    const dir = path.join(home, '.paneherd-meter');
    await mkdir(dir);
    const file = path.join(dir, 'status.json');
    await writeFile(file, JSON.stringify({ model: {}, rate_limits: { five_hour: { used_percentage: 71, resets_at: 1_800_000_000 } } }));
    const when = new Date('2026-10-21T14:59:00Z');
    await utimes(file, when, when);
    const r = await readMeterReport(home);
    assert.deepEqual(r?.limits, { fiveHour: { usedPercent: 71, resetsAt: 1_800_000_000_000 }, sevenDay: null, observedAt: when.getTime() });
    assert.deepEqual(r?.rateLimits, { five_hour: { used_percentage: 71, resets_at: 1_800_000_000 } });
    await writeFile(file, '{ not json');
    assert.equal(await readMeterReport(home), null, 'a half-written or foreign file is no report');
    await writeFile(file, JSON.stringify({ model: {} }));
    assert.equal(await readMeterReport(home), null, 'input without limits is no report');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('a pane can leave the same report the Usage Meter reads', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ag-meter-w-'));
  try {
    const rateLimits = { five_hour: { used_percentage: 71, resets_at: 1_800_000_000 }, seven_day: { used_percentage: 12, resets_at: 1_800_500_000 } };
    await writeMeterReport(home, rateLimits);
    const r = await readMeterReport(home);
    assert.deepEqual(r?.rateLimits, rateLimits);
    assert.equal(r?.limits.fiveHour?.usedPercent, 71);
    assert.equal(r?.limits.sevenDay?.usedPercent, 12);
    await writeMeterReport(home, null);
    assert.deepEqual((await readMeterReport(home))?.rateLimits, rateLimits, 'missing limits leave the file alone');
    await writeMeterReport(home, { five_hour: { used_percentage: 80, resets_at: 1_800_000_000 } });
    assert.equal((await readMeterReport(home))?.limits.fiveHour?.usedPercent, 80);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

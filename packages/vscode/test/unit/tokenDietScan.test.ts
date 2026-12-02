import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanTokenDiet } from '../../src/tokenDietScan.ts';

function setup(): { dir: string; home: string; done(): void } {
  const root = mkdtempSync(path.join(tmpdir(), 'diet-'));
  const dir = path.join(root, 'proj');
  const home = path.join(root, 'home');
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  mkdirSync(home, { recursive: true });
  return { dir, home, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('instruction files are counted by lines and bytes; a missing file is skipped', async () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'CLAUDE.md'), 'a\nb\nc\n');
    writeFileSync(path.join(s.dir, 'AGENTS.md'), 'x'.repeat(2048));
    writeFileSync(path.join(s.home, 'CLAUDE.md'), '');
    const { input, checked } = await scanTokenDiet([s.dir], s.home, {});
    assert.equal(input.instructionFiles.find((f) => f.path === path.join(s.dir, 'CLAUDE.md'))!.lines, 3);
    assert.equal(input.instructionFiles.find((f) => f.kind === 'agents')!.bytes, 2048);
    assert.equal(input.instructionFiles.length, 3);
    assert.ok(checked.some((c) => c.endsWith('AGENTS.md (2 KiB)')));
  } finally {
    s.done();
  }
});

test('MCP servers are counted from .mcp.json; a broken file counts as none', async () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, '.mcp.json'), JSON.stringify({ mcpServers: { a: {}, b: {} } }));
    assert.equal((await scanTokenDiet([s.dir], s.home, {})).input.mcpServers[0]!.count, 2);
    writeFileSync(path.join(s.dir, '.mcp.json'), '{ nope');
    assert.deepEqual((await scanTokenDiet([s.dir], s.home, {})).input.mcpServers, []);
  } finally {
    s.done();
  }
});

test('tool search off is read from the environment and from settings files', async () => {
  const s = setup();
  try {
    assert.equal((await scanTokenDiet([s.dir], s.home, {})).input.toolSearchOff, false);
    assert.equal((await scanTokenDiet([s.dir], s.home, { ENABLE_TOOL_SEARCH: 'false' })).input.toolSearchOff, true);
    writeFileSync(path.join(s.dir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'false' } }));
    assert.equal((await scanTokenDiet([s.dir], s.home, {})).input.toolSearchOff, true);
    rmSync(path.join(s.dir, '.claude', 'settings.local.json'));
    writeFileSync(path.join(s.home, 'settings.json'), JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'true' } }));
    assert.equal((await scanTokenDiet([s.dir], s.home, {})).input.toolSearchOff, false);
  } finally {
    s.done();
  }
});

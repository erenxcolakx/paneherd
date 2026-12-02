import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promptWithImages, savePhoneImages } from '../../src/phoneImages.ts';

const png = { type: 'image/png' as const, bytes: new Uint8Array([137, 80, 78, 71]) };
const jpg = { type: 'image/jpeg' as const, bytes: new Uint8Array([255, 216, 255]) };

async function temp(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'paneherd-phone-'));
}

test('images are saved in the pane folder, which ignores itself, and named relative to it', async () => {
  const cwd = await temp();
  try {
    const names = await savePhoneImages(cwd, os.tmpdir(), [png, jpg], new Date(2026, 9, 20, 22, 5, 9).getTime());
    assert.equal(names.length, 2);
    assert.match(names[0]!, /^\.paneherd\/phone\/20261020-220509-[0-9a-f]{6}\.png$/);
    assert.match(names[1]!, /^\.paneherd\/phone\/20261020-220509-[0-9a-f]{6}\.jpg$/);
    assert.deepEqual([...(await readFile(path.join(cwd, names[0]!)))], [...png.bytes]);
    assert.equal(await readFile(path.join(cwd, '.paneherd', '.gitignore'), 'utf8'), '*\n');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a .gitignore the user wrote is kept, and week-old images are removed', async () => {
  const cwd = await temp();
  try {
    await mkdir(path.join(cwd, '.paneherd', 'phone'), { recursive: true });
    await writeFile(path.join(cwd, '.paneherd', '.gitignore'), 'phone/\n');
    const old = path.join(cwd, '.paneherd', 'phone', 'old.png');
    const recent = path.join(cwd, '.paneherd', 'phone', 'recent.png');
    await writeFile(old, 'x');
    await writeFile(recent, 'x');
    const now = Date.now();
    await utimes(old, new Date(now - 8 * 86400_000), new Date(now - 8 * 86400_000));
    await savePhoneImages(cwd, os.tmpdir(), [png], now);
    assert.equal(await readFile(path.join(cwd, '.paneherd', '.gitignore'), 'utf8'), 'phone/\n');
    const left = await readdir(path.join(cwd, '.paneherd', 'phone'));
    assert.ok(!left.includes('old.png'));
    assert.ok(left.includes('recent.png'));
    assert.equal(left.length, 2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a folder that cannot be written falls back to an absolute path elsewhere', async () => {
  const fallback = await temp();
  const blocker = path.join(fallback, 'not-a-folder');
  await writeFile(blocker, 'x');
  try {
    const names = await savePhoneImages(blocker, fallback, [png]);
    assert.equal(names.length, 1);
    assert.ok(path.isAbsolute(names[0]!));
    assert.ok(names[0]!.startsWith(fallback));
    assert.deepEqual([...(await readFile(names[0]!))], [...png.bytes]);
  } finally {
    await rm(fallback, { recursive: true, force: true });
  }
});

test('the prompt names each image on its own line after the text', () => {
  assert.equal(promptWithImages('what is wrong here?', ['.paneherd/phone/a.jpg']), 'what is wrong here?\n\n(Image from phone: .paneherd/phone/a.jpg)');
  assert.equal(promptWithImages('', ['a.png', 'b.png']), '(Image from phone: a.png)\n(Image from phone: b.png)');
});

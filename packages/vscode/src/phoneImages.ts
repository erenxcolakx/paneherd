// Images sent from the phone with a prompt. A terminal takes only text, so each
// image is saved to a file and its path goes into the prompt; Claude Code, Codex
// and the rest read an image from a path. The files go in the pane's own folder,
// under .paneherd/phone: an agent reads there without asking (a permission prompt
// for a file outside its folder is one the phone may not be able to answer), and
// the .gitignore in .paneherd keeps them out of the repo. No vscode imports.

import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { RemoteImage } from './remoteLink.ts';

/** Images older than this are removed when the next one is saved. */
const KEEP_MS = 7 * 24 * 3600_000;
const EXT: Record<RemoteImage['type'], string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

function stamp(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

/** Write the images under `root`/.paneherd/phone; their paths, relative to `root` with forward slashes. */
async function saveUnder(root: string, images: readonly RemoteImage[], now: number): Promise<string[]> {
  const base = path.join(root, '.paneherd');
  const dir = path.join(base, 'phone');
  await mkdir(dir, { recursive: true });
  // `flag: 'wx'` leaves a .gitignore the user wrote alone.
  await writeFile(path.join(base, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined);
  await prune(dir, now);
  const out: string[] = [];
  for (const image of images) {
    const name = `${stamp(now)}-${randomBytes(3).toString('hex')}.${EXT[image.type]}`;
    await writeFile(path.join(dir, name), image.bytes);
    out.push(`.paneherd/phone/${name}`);
  }
  return out;
}

async function prune(dir: string, now: number): Promise<void> {
  for (const name of await readdir(dir).catch(() => [])) {
    const file = path.join(dir, name);
    const s = await stat(file).catch(() => null);
    if (s?.isFile() && now - s.mtimeMs > KEEP_MS) await rm(file, { force: true }).catch(() => undefined);
  }
}

/**
 * Save the images for a pane working in `cwd` and return how the prompt names
 * them: relative to `cwd`, or absolute under `fallback` when `cwd` cannot be
 * written (a read-only folder).
 */
export async function savePhoneImages(cwd: string, fallback: string, images: readonly RemoteImage[], now = Date.now()): Promise<string[]> {
  if (!images.length) return [];
  try {
    return await saveUnder(cwd, images, now);
  } catch {
    const names = await saveUnder(fallback, images, now);
    return names.map((n) => path.join(fallback, n));
  }
}

/** The prompt as typed into the pane: the text, then a line per image. */
export function promptWithImages(text: string, paths: readonly string[]): string {
  const lines = paths.map((p) => `(Image from phone: ${p})`);
  return [text.trim(), lines.join('\n')].filter(Boolean).join('\n\n');
}

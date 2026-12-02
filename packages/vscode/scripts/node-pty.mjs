// Puts Paneherd's own copy of node-pty into dist/node-pty for the vsix: the JavaScript and the
// prebuilt N-API binaries the npm package ships (Windows x64/arm64, macOS x64/arm64; there are none
// for Linux, where Paneherd uses the editor's own node-pty). The package is checked against a
// pinned hash. Debug symbols, tests and the optional conpty.dll build stay out.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '1.1.0';
const INTEGRITY = 'sha512-20JqtutY6JPXTUnL0ij1uad7Qe1baT46lyolh2sSENDd4sTzKZ4nmAFkeAARDKwmlLjPx6XKRlwRUxwjOy+lUg==';
const PLATFORMS = ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64'];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist', 'node-pty');
const stamp = path.join(out, '.paneherd-version');
if (existsSync(stamp) && readFileSync(stamp, 'utf8') === `${VERSION} ${INTEGRITY}`) process.exit(0);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'paneherd-node-pty-'));
try {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const name = execFileSync(npm, ['pack', `node-pty@${VERSION}`, '--silent', '--pack-destination', tmp], { encoding: 'utf8', shell: process.platform === 'win32' }).trim().split(/\r?\n/).pop();
  const tgz = path.join(tmp, name);
  const got = `sha512-${createHash('sha512').update(readFileSync(tgz)).digest('base64')}`;
  if (got !== INTEGRITY) throw new Error(`node-pty ${VERSION} does not match its pinned hash: ${got}`);
  // Relative, from the folder itself: GNU tar takes "C:" in a path for a remote host.
  execFileSync('tar', ['-xzf', name], { cwd: tmp });
  const pkg = path.join(tmp, 'package');

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(path.join(pkg, 'package.json'), path.join(out, 'package.json'));
  cpSync(path.join(pkg, 'LICENSE'), path.join(out, 'LICENSE'));
  // All of lib/, its worker/ and shared/ folders too (the Windows console worker runs from lib/worker).
  cpSync(path.join(pkg, 'lib'), path.join(out, 'lib'), {
    recursive: true,
    filter: (src) => !/\.(test\.js|js\.map|d\.ts)$/.test(src),
  });
  for (const p of PLATFORMS) {
    const from = path.join(pkg, 'prebuilds', p);
    const to = path.join(out, 'prebuilds', p);
    mkdirSync(to, { recursive: true });
    for (const f of readdirSync(from, { withFileTypes: true })) if (f.isFile() && !f.name.endsWith('.pdb')) cpSync(path.join(from, f.name), path.join(to, f.name));
  }
  writeFileSync(stamp, `${VERSION} ${INTEGRITY}`);
  console.log(`node-pty ${VERSION} -> ${path.relative(root, out)} (${PLATFORMS.join(', ')})`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

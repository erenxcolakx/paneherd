// Builds the unpacked extension into dist/extension; --zip also writes
// dist/paneherd-companion-<version>.zip for the Chrome Web Store.
// The manifest's version comes from package.json.
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'dist', 'extension');
const { version } = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8'));

rmSync(out, { recursive: true, force: true });
cpSync(path.join(here, 'static'), out, { recursive: true });
const manifestFile = path.join(out, 'manifest.json');
writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(readFileSync(manifestFile, 'utf8')), version }, null, 2) + '\n');

// Not minified: the Web Store reviews readable code.
const common = { bundle: true, platform: 'browser', target: 'chrome116', logLevel: 'warning', legalComments: 'none' };
await esbuild.build({ ...common, entryPoints: [path.join(here, 'src', 'background.ts')], format: 'esm', outfile: path.join(out, 'background.js') });
await esbuild.build({ ...common, entryPoints: [path.join(here, 'src', 'popup.ts'), path.join(here, 'src', 'open.ts')], format: 'iife', outdir: out });

if (process.argv.includes('--zip')) {
  const zip = path.join(here, 'dist', `paneherd-companion-${version}.zip`);
  writeFileSync(zip, zipDir(out));
  console.log(`packaged ${path.relative(here, zip)}`);
} else {
  console.log(`built ${path.relative(here, out)} (${version})`);
}

/** A zip of every file under `dir`, deflated, with forward-slash names and a fixed date. */
function zipDir(dir) {
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dir);
  const local = [];
  const central = [];
  let offset = 0;
  // 2026-01-01 00:00 in DOS time: the same input gives the same zip.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const file of files) {
    const name = Buffer.from(path.relative(dir, file).split(path.sep).join('/'), 'utf8');
    const data = readFileSync(file);
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(dosTime, 12);
    entry.writeUInt16LE(dosDate, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += header.length + name.length + packed.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

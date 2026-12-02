// Bundles the extension (and the shared core) into dist/extension.js, Paneherd's pty host into
// dist/ptyHost.js, and the webview of Paneherd's own terminal into dist/term.js + dist/term.css.
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const extension = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

// The pty host runs as a process of its own (see src/ptyHost.ts).
const ptyHost = { ...extension, entryPoints: ['src/ptyHost.ts'], outfile: 'dist/ptyHost.js', external: [] };

const webview = {
  entryPoints: ['webview/term.ts'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  outfile: 'dist/term.js',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

if (watch) {
  for (const options of [extension, ptyHost, webview]) await (await esbuild.context(options)).watch();
} else {
  await Promise.all([esbuild.build(extension), esbuild.build(ptyHost), esbuild.build(webview)]);
}

// Bundles the CLI and the shared core with no runtime dependencies into two CommonJS files:
//   dist/cli.cjs   the entry: the hook and `status --tmux` (run constantly) without the core
//   dist/main.cjs  every other command, loaded by cli.cjs only when needed
// CommonJS because Node starts it faster than ES modules, and the hook runs on every event.
// Not an npm workspace: the extension's package is already named "paneherd". @paneherd/core
// resolves through the repo root's node_modules.
import * as esbuild from 'esbuild';
import { readFileSync, rmSync } from 'node:fs';

const here = (f) => new URL(f, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const { version } = JSON.parse(readFileSync(here('./package.json'), 'utf8'));

const common = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
  define: { PANEHERD_CLI_VERSION: JSON.stringify(version) },
};

rmSync(here('./dist'), { recursive: true, force: true });
await Promise.all([
  esbuild.build({
    ...common,
    entryPoints: [here('./src/cli.ts')],
    outfile: here('./dist/cli.cjs'),
    banner: { js: '#!/usr/bin/env node' },
    define: { ...common.define, PANEHERD_MAIN_MODULE: JSON.stringify('./main.cjs') },
  }),
  esbuild.build({ ...common, entryPoints: [here('./src/main.ts')], outfile: here('./dist/main.cjs') }),
]);

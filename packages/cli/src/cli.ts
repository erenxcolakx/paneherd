// The entry point. Claude runs `paneherd hook …` on every hook event and tmux runs
// `paneherd status --tmux` every few seconds, so those two load only what they need;
// everything else loads main.ts and the shared core.

import path from 'node:path';
import { cliDir } from './files.ts';
import { runHook } from './hookClient.ts';
import { readSnapshot, tmuxLine } from './status.ts';

/** The rest of the CLI: a separate file in the package (main.cjs), the source file in tests and dev. */
declare const PANEHERD_MAIN_MODULE: string | undefined;
const MAIN = typeof PANEHERD_MAIN_MODULE === 'string' ? PANEHERD_MAIN_MODULE : './main.ts';

const argv = process.argv.slice(2);
const [cmd, ...args] = argv;

async function run(): Promise<number> {
  if (cmd === 'hook') {
    const out = await runHook(args[0] ?? '', { endpoint: path.join(cliDir(), 'endpoint.json') }, process.env, process.stdin);
    if (out) process.stdout.write(out);
    return 0;
  }
  if (cmd === 'status' && args.includes('--tmux')) {
    process.stdout.write(tmuxLine(await readSnapshot({ state: path.join(cliDir(), 'state.json') })));
    return 0;
  }
  const mod = (await import(MAIN)) as { main?: (a: string[]) => Promise<number>; default?: { main: (a: string[]) => Promise<number> } };
  return (mod.main ?? mod.default!.main)(argv);
}

run().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`paneherd: ${(e as Error)?.message ?? String(e)}
`);
    process.exitCode = 1;
  },
);

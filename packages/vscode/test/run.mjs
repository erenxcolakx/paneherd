// Runs test/suite inside VS Code. Uses an installed VS Code when it can find one
// (VSCODE_EXECUTABLE, or the default per-user install on Windows / app bundle on
// macOS); otherwise @vscode/test-electron downloads the stable build.
//
// Optional real-CLI check: set PANEHERD_REAL_CLAUDE=<path to claude> and
// PANEHERD_REAL_CLAUDE_CWD=<a folder you already trust in Claude Code>.
// It sends one small prompt to the haiku model.
// PANEHERD_TEST_ONLY=<regex> runs only the tests whose names match.
//
// PANEHERD_SCREENSHOTS=<folder> runs test/screenshots instead: the Marketplace
// screenshots, with real claude panes working on a copy of test/screenshots/demo
// in PANEHERD_SCREENSHOT_PROJECT (a short path Claude Code already trusts).
// PANEHERD_SCENE=gif records the demo GIF's frames instead (see screenshots/gif.ts).
import { runTests } from '@vscode/test-electron';
import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..');
const repoRoot = path.resolve(extensionRoot, '..', '..');
const work = path.join(repoRoot, '.e2e');
const shots = process.env.PANEHERD_SCREENSHOTS ? path.resolve(process.env.PANEHERD_SCREENSHOTS) : null;
const debugPort = 9339;

await esbuild.build({
  entryPoints: [path.join(here, shots ? 'screenshots' : 'suite', shots && process.env.PANEHERD_SCENE === 'gif' ? 'gif.ts' : 'index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: path.join(extensionRoot, 'dist', 'test', 'suite.js'),
  external: ['vscode'],
  logLevel: 'warning',
});

function installedVsCode() {
  if (process.env.VSCODE_EXECUTABLE) return process.env.VSCODE_EXECUTABLE;
  const candidates =
    process.platform === 'win32'
      ? [path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe')]
      : process.platform === 'darwin'
        ? ['/Applications/Visual Studio Code.app/Contents/MacOS/Electron']
        : [];
  return candidates.find((p) => existsSync(p));
}

// A test license, only when this machine has the vendor signing key.
let license;
try {
  license = execFileSync(process.execPath, [path.join(repoRoot, 'tools', 'issue-license.mjs'), '--sub', shots ? 'you@example.com' : 'e2e@paneherd.test', '--days', '1'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
} catch {
  license = undefined;
}

// The last run's test window may still be letting go of these files.
rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
let workspace = path.join(work, 'workspace');
mkdirSync(workspace, { recursive: true });
if (shots) {
  if (!process.env.PANEHERD_REAL_CLAUDE || !process.env.PANEHERD_SCREENSHOT_PROJECT || !license) {
    throw new Error('screenshots need PANEHERD_REAL_CLAUDE, PANEHERD_SCREENSHOT_PROJECT and the signing key');
  }
  // Copied over, never removed: claude sessions may still watch the folder.
  workspace = path.resolve(process.env.PANEHERD_SCREENSHOT_PROJECT);
  cpSync(path.join(here, 'screenshots', 'demo'), workspace, { recursive: true, force: true });
  const settings = path.join(work, 'user', 'User');
  mkdirSync(settings, { recursive: true });
  writeFileSync(
    path.join(settings, 'settings.json'),
    JSON.stringify({
      'workbench.colorTheme': 'Default Dark Modern',
      'workbench.startupEditor': 'none',
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'workbench.tips.enabled': false,
      'workbench.layoutControl.enabled': false,
      'chat.disableAIFeatures': true,
      'chat.commandCenter.enabled': false,
      'window.commandCenter': false,
      'terminal.integrated.fontSize': 13,
      'telemetry.telemetryLevel': 'off',
    }),
  );
}
const fake = path.join(extensionRoot, 'test', 'fake-claude', process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude');
if (process.platform !== 'win32') chmodSync(fake, 0o755);
const fakeCodex = path.join(extensionRoot, 'test', 'fake-codex', process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex');
if (process.platform !== 'win32') chmodSync(fakeCodex, 0o755);
/** Copilot, Gemini and Cursor share one fake (test/fake-agent), told apart by its launcher. */
const fakeAgents = Object.fromEntries(
  ['copilot', 'gemini', 'cursor'].map((a) => {
    const file = path.join(extensionRoot, 'test', 'fake-agent', process.platform === 'win32' ? `fake-${a}.cmd` : `fake-${a}`);
    if (process.platform !== 'win32') chmodSync(file, 0o755);
    return [`PANEHERD_FAKE_${a.toUpperCase()}`, file];
  }),
);

// When this script runs from a terminal inside VS Code (or an extension), the
// inherited ELECTRON_RUN_AS_NODE would start Code.exe as plain Node, and the
// VSCODE_* handles would tie the test window to the running editor.
for (const k of Object.keys(process.env)) {
  if (/^(ELECTRON_|VSCODE_(?!EXECUTABLE$)|CLAUDE_CODE_(AUTO_CONNECT_IDE|SSE_PORT)$)/i.test(k)) delete process.env[k];
}

const vscodeExecutablePath = installedVsCode();
console.log(`VS Code: ${vscodeExecutablePath ?? 'downloading stable'}`);
try {
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: extensionRoot,
    extensionTestsPath: path.join(extensionRoot, 'dist', 'test', 'suite.js'),
    launchArgs: [
      workspace,
      '--user-data-dir', path.join(work, 'user'),
      '--extensions-dir', path.join(work, 'extensions'),
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      ...(shots ? [`--remote-debugging-port=${debugPort}`] : []),
    ],
    extensionTestsEnv: {
      // The user's own settings (a status line, say) must not change what the
      // suite sees. The real-CLI check needs the real config to be signed in.
      ...(process.env.PANEHERD_REAL_CLAUDE ? {} : { CLAUDE_CONFIG_DIR: path.join(work, 'claude-config') }),
      // Codex's limits come from its session logs: the suite writes its own, never reads the user's.
      CODEX_HOME: path.join(work, 'codex-home'),
      PANEHERD_FAKE_CLAUDE: fake,
      PANEHERD_FAKE_CODEX: fakeCodex,
      ...fakeAgents,
      PANEHERD_TEST_LICENSE: license ?? '',
      PANEHERD_REAL_CLAUDE: process.env.PANEHERD_REAL_CLAUDE ?? '',
      PANEHERD_REAL_CLAUDE_CWD: process.env.PANEHERD_REAL_CLAUDE_CWD ?? '',
      PANEHERD_TEST_ONLY: process.env.PANEHERD_TEST_ONLY ?? '',
      PANEHERD_REAL_NO_STATUSLINE: process.env.PANEHERD_REAL_NO_STATUSLINE ?? '',
      PANEHERD_SCREENSHOTS: shots ?? '',
      PANEHERD_DEBUG_PORT: String(debugPort),
      // A test run must not update the user's claude while their sessions hold it open.
      DISABLE_AUTOUPDATER: '1',
      // Claude Code would find the user's own editor, connect, and then show "disconnected".
      ...(shots ? { CLAUDE_CODE_AUTO_CONNECT_IDE: 'false' } : {}),
      // Must not leak into panes (checked by the suite).
      CLAUDECODE: '1',
    },
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  // The test window's processes can hold files for a few seconds after it closes. A leftover
  // folder is not a test failure: the next run removes it before it starts.
  if (!process.env.KEEP_E2E) {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
    } catch (err) {
      console.warn(`Could not remove ${work}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

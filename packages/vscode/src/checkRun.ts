// Runs a check command (a test run, a worker's done_when) in a folder, with a time limit.
//
// The command goes through the shell, as the user would type it. On a timeout or a stop
// the whole process tree is ended (taskkill /T on Windows, the process group elsewhere),
// so a test runner's children do not keep running after the check is over.

import { spawn } from 'node:child_process';

export interface CheckResult {
  passed: boolean;
  /** The exit code; null when it was ended (time limit, stop). */
  code: number | null;
  timedOut: boolean;
  stopped: boolean;
  /** stdout and stderr together, in the order they came, cut to the last `OUTPUT_MAX` characters. */
  output: string;
}

const OUTPUT_MAX = 200_000;

export function runCheck(cwd: string, command: string, timeoutMs: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<CheckResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let stopped = false;
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      // CI=1: test runners skip watch mode and interactive prompts; FORCE_COLOR=0: plain text for the tail.
      env: { ...process.env, ...env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const add = (b: Buffer) => {
      output += b.toString('utf8');
      if (output.length > OUTPUT_MAX * 1.5) output = output.slice(-OUTPUT_MAX);
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    const kill = () => {
      if (child.exitCode !== null || !child.pid) return;
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => {
      stopped = true;
      kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const ended = timedOut || stopped;
      resolve({ passed: !ended && code === 0, code: ended ? null : code, timedOut, stopped, output: output.slice(-OUTPUT_MAX) });
    };
    child.on('error', (e) => {
      output += `\n${e.message}`;
      done(null);
    });
    child.on('close', (code) => done(code));
    if (signal?.aborted) onAbort();
  });
}

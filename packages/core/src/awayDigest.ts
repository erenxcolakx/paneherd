// While you were away: what a pane did while the user was not looking at it.
//
// Built from the hook events the pane already reports, with no model call: turns
// finished and how long they ran, files written, test and build runs and whether
// they passed, permission prompts, and the gist of the agent's last message. A
// closing message that claims more than the hooks saw is noted too (claimCheck).
// Like claimCheck, test and build runs are recognized from the command text.

import { checkClaims, initialEvidence, isBuildCommand, isTestCommand, reduceEvidence, type FindingKind, type TurnEvidence } from './claimCheck.ts';
import type { HookEvent } from './status.ts';
import { writtenFile } from './toolCalls.ts';

export interface RunCount {
  runs: number;
  failed: number;
  /** Whether the last run passed; null before any. */
  lastPassed: boolean | null;
}

export interface AwayDigest {
  /** When it began: the first event while the user was not looking. */
  since: number;
  /** When the user looked at the pane again; null while still away. */
  seenAt: number | null;
  /** Turns that ended. */
  turns: number;
  /** Time spent working in those turns (ms), from each prompt to its end. */
  busyMs: number;
  /** Start of the turn under way, or null between turns. */
  turnStart: number | null;
  /** Files written, each once, the latest last. */
  files: string[];
  tests: RunCount;
  builds: RunCount;
  permissions: number;
  /** The first sentence of the last closing message, or null. */
  gist: string | null;
  /** What the last closing message claimed that the hooks did not see. */
  findings: FindingKind[];
  evidence: TurnEvidence;
}

const MAX_FILES = 50;
const GIST_MAX = 160;

const noRuns = (): RunCount => ({ runs: 0, failed: 0, lastPassed: null });

export function startAway(now: number): AwayDigest {
  return {
    since: now,
    seenAt: null,
    turns: 0,
    busyMs: 0,
    turnStart: null,
    files: [],
    tests: noRuns(),
    builds: noRuns(),
    permissions: 0,
    gist: null,
    findings: [],
    evidence: initialEvidence(),
  };
}

/** The first sentence of a message, without Markdown marks, cut to fit one line. */
export function gistOf(message: string): string | null {
  const plain = message
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/^\s*(?:#+|[-*>]|\d+\.)\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, '$1$2')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return null;
  const first = plain.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? plain;
  return first.length > GIST_MAX ? `${first.slice(0, GIST_MAX - 1).trimEnd()}…` : first;
}

const counted = (c: RunCount, passed: boolean): RunCount => ({ runs: c.runs + 1, failed: c.failed + (passed ? 0 : 1), lastPassed: passed });

/** Feed one hook event in. Subagents' events count toward the files and runs, not the turns. */
export function reduceAway(d: AwayDigest, ev: HookEvent, now: number): AwayDigest {
  const evidence = reduceEvidence(d.evidence, ev);
  switch (ev.name) {
    case 'UserPromptSubmit':
      return ev.subagent ? { ...d, evidence } : { ...d, evidence, turnStart: d.turnStart ?? now };
    case 'PermissionRequest':
      return { ...d, evidence, permissions: d.permissions + 1 };
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const passed = ev.name === 'PostToolUse';
      const c = ev.toolInput?.command;
      const cmd = (ev.toolName === 'Bash' || ev.toolName === 'PowerShell') && typeof c === 'string' ? c : null;
      if (cmd && isTestCommand(cmd)) return { ...d, evidence, tests: counted(d.tests, passed) };
      if (cmd && isBuildCommand(cmd)) return { ...d, evidence, builds: counted(d.builds, passed) };
      const file = passed ? writtenFile({ name: ev.toolName ?? '', input: ev.toolInput }) : null;
      if (!file) return { ...d, evidence };
      const files = [...d.files.filter((f) => f !== file), file].slice(-MAX_FILES);
      return { ...d, evidence, files };
    }
    case 'Stop': {
      if (ev.subagent) return { ...d, evidence };
      const busyMs = d.busyMs + (d.turnStart === null ? 0 : Math.max(0, now - d.turnStart));
      const gist = ev.lastMessage ? gistOf(ev.lastMessage) : d.gist;
      const findings = ev.lastMessage ? checkClaims(evidence, ev.lastMessage).map((f) => f.kind) : [];
      return { ...d, evidence, turns: d.turns + 1, busyMs, turnStart: null, gist, findings };
    }
    default:
      return { ...d, evidence };
  }
}

export interface AwayText {
  /** One line for the pane's row. */
  line: string;
  /** The whole digest, a fact per line, for a tooltip or the phone. */
  detail: string[];
}

type Translate = (s: string, ...args: (string | number)[]) => string;

const fill: Translate = (s, ...args) => s.replace(/\{(\d+)\}/g, (_, i: string) => String(args[Number(i)] ?? ''));

function minutes(ms: number): number {
  return Math.max(1, Math.round(ms / 60_000));
}

function runText(c: RunCount, kind: 'tests' | 'build', t: Translate): string | null {
  if (!c.runs) return null;
  if (kind === 'tests') return c.lastPassed ? t('tests passed') : t('tests failed');
  return c.lastPassed ? t('build passed') : t('build failed');
}

const baseName = (f: string) => f.split(/[\\/]/).pop() ?? f;

/** What to show, or null when no turn ended while the user was away. */
export function describeAway(d: AwayDigest | null, t: Translate = fill, findingText?: (k: FindingKind) => string): AwayText | null {
  if (!d || d.turns === 0) return null;
  const head = d.turns === 1 ? t('While you were away: 1 turn, {0} min', minutes(d.busyMs)) : t('While you were away: {0} turns, {1} min', d.turns, minutes(d.busyMs));
  const parts = [head];
  if (d.files.length) parts.push(d.files.length === 1 ? t('1 file') : t('{0} files', d.files.length));
  const tests = runText(d.tests, 'tests', t);
  const builds = runText(d.builds, 'build', t);
  if (tests) parts.push(tests);
  if (builds) parts.push(builds);
  if (d.findings.length) parts.push('⚠');
  const detail: string[] = [];
  if (d.gist) detail.push(t('Last: {0}', d.gist));
  if (d.files.length) {
    const shown = d.files.slice(-5).reverse().map(baseName).join(', ');
    detail.push(d.files.length > 5 ? t('Files: {0} and {1} more', shown, d.files.length - 5) : t('Files: {0}', shown));
  }
  if (d.tests.runs) detail.push(t('Test runs: {0}, {1} failed; the last {2}', d.tests.runs, d.tests.failed, d.tests.lastPassed ? t('passed') : t('failed')));
  if (d.builds.runs) detail.push(t('Builds and type checks: {0}, {1} failed; the last {2}', d.builds.runs, d.builds.failed, d.builds.lastPassed ? t('passed') : t('failed')));
  if (d.permissions) detail.push(d.permissions === 1 ? t('1 permission prompt') : t('{0} permission prompts', d.permissions));
  if (findingText) for (const k of d.findings) detail.push(`⚠ ${findingText(k)}`);
  return { line: parts.join(' · '), detail };
}

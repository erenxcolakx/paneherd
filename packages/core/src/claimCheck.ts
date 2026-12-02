// Claim check: what the agent said it did against what its hooks saw.
//
// When a turn ends, the agent's closing message often says "all tests pass" or
// "the build is clean". The hooks know whether a test or build command ran during
// the turn, whether it failed, and which files were written afterwards. This
// module compares the two and reports a mismatch as a short warning.
//
// It is a plain pattern match on the closing message, no model. It only reads
// Claude Code's tool hooks, so other agents are never checked. A warning says what
// was and was not seen; it does not say the agent lied. Tests run through a pipe
// (`npm test | tail`) report the pipe's exit code, so a failure there is not seen.

import type { HookEvent } from './status.ts';
import { writtenFile } from './toolCalls.ts';

export type CheckKind = 'test' | 'build';

export interface Check {
  kind: CheckKind;
  /** Position in the turn's event order, to compare with the writes. */
  n: number;
  passed: boolean;
}

export interface Write {
  n: number;
  file: string;
}

/** What the hooks saw in one turn, from the prompt to the Stop. */
export interface TurnEvidence {
  n: number;
  checks: Check[];
  writes: Write[];
}

export type FindingKind = 'tests-failed' | 'tests-not-run' | 'tests-stale' | 'tests-edited' | 'build-failed' | 'build-not-run' | 'build-stale';

export interface Finding {
  kind: FindingKind;
}

const KEEP = 60;

export function initialEvidence(): TurnEvidence {
  return { n: 0, checks: [], writes: [] };
}

const TEST_COMMAND =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|e2e)\b|\bnpx\s+(?:vitest|jest|playwright)\b|\b(?:vitest|jest|pytest|rspec|phpunit)\b|\bcargo\s+(?:test|nextest)\b|\bgo\s+test\b|\bdotnet\s+test\b|\bmvn\s+(?:\S+\s+)*test\b|\bgradlew?\s+(?:\S+\s+)*test\b|\bnode\s+(?:\S+\s+)*--test\b|\bmake\s+test\b/;

const BUILD_COMMAND =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|typecheck|type-check|tsc|compile)\b|\btsc\b|\bnpx\s+(?:tsc|vite\s+build|next\s+build|esbuild)\b|\b(?:vite|next|esbuild|webpack|rollup)\s+build\b|\bcargo\s+(?:build|check)\b|\bgo\s+(?:build|vet)\b|\bdotnet\s+build\b|\bmvn\s+(?:\S+\s+)*(?:compile|package|verify)\b|\bgradlew?\s+(?:\S+\s+)*(?:build|assemble)\b|\b(?:mypy|pyright)\b|\bmake(?:\s+all)?\s*$/;

/** Whether a shell command looks like running a test suite. A guess from the command text. */
export function isTestCommand(command: string): boolean {
  return TEST_COMMAND.test(command);
}

/** Whether a shell command looks like a build or a type check. A guess from the command text. */
export function isBuildCommand(command: string): boolean {
  return !isTestCommand(command) && BUILD_COMMAND.test(command);
}

const TEST_FILE = /(?:^|[\\/])(?:tests?|__tests__|spec|e2e)[\\/]|[._-](?:test|spec)\.[a-z0-9]+$|(?:^|[\\/])test_[^\\/]*$|_test\.(?:go|py|rs)$/i;

/** Whether a path looks like a test file. */
export function isTestFile(file: string): boolean {
  return TEST_FILE.test(file);
}

const NOT_CODE = /\.(?:md|mdx|txt|rst|adoc)$/i;

function shellCommand(ev: HookEvent): string | null {
  const c = ev.toolInput?.command;
  return (ev.toolName === 'Bash' || ev.toolName === 'PowerShell') && typeof c === 'string' ? c : null;
}

function kindOf(cmd: string): CheckKind | null {
  return isTestCommand(cmd) ? 'test' : isBuildCommand(cmd) ? 'build' : null;
}

/** Feed one hook event into the turn's evidence. A new prompt of the user's own starts a new turn. */
export function reduceEvidence(prev: TurnEvidence, ev: HookEvent): TurnEvidence {
  if (ev.name === 'UserPromptSubmit') return ev.subagent ? prev : initialEvidence();
  if (ev.name !== 'PostToolUse' && ev.name !== 'PostToolUseFailure') return prev;
  const n = prev.n + 1;
  const passed = ev.name === 'PostToolUse';
  const cmd = shellCommand(ev);
  const kind = cmd ? kindOf(cmd) : null;
  if (kind) return { ...prev, n, checks: [...prev.checks, { kind, n, passed }].slice(-KEEP) };
  const file = passed ? writtenFile({ name: ev.toolName ?? '', input: ev.toolInput }) : null;
  if (file) return { ...prev, n, writes: [...prev.writes, { n, file }].slice(-KEEP) };
  return prev;
}

// Claim detection. Text inside code is dropped first, so quoted test output is not read as a claim.

const TESTS_CLAIM = [
  /\b(?:all|every)\s+(?:\d+\s+|the\s+|of\s+the\s+)*(?:unit\s+|e2e\s+|integration\s+|core\s+)*tests?\s+(?:are\s+|is\s+|now\s+|still\s+)*(?:pass(?:ed|es|ing)?|green|succeed(?:s|ed)?|succeeding)\b/,
  /\btests?\s+(?:are\s+|is\s+|now\s+|all\s+|still\s+)*(?:pass(?:ed|es|ing)?|green)\b/,
  /\b(?:test\s+)?suite\s+(?:now\s+|still\s+)?(?:pass(?:es|ed)?|is\s+green|is\s+passing)\b/,
  /\b\d+\s*(?:\/\s*\d+\s*)?(?:tests?\s+)?(?:pass(?:ed|ing)?)\b/,
  /\b(?:tüm\s+)?testler\s+(?:geçti|geçiyor|başarılı)\b/,
];

const BUILD_CLAIM = [
  /\b(?:build|builds|compile|compiles|compilation|typecheck|type-check|type\s+check|tsc)\s+(?:now\s+|still\s+)?(?:pass(?:es|ed)?|succe(?:ed|eds|eded|ss|ssful|ssfully)|is\s+clean|are\s+clean|clean|is\s+green|ok)\b/,
  /\bno\s+(?:type|compile|compilation|build|typescript)\s+errors?\b/,
  /\b(?:builds?|compiles?)\s+(?:successfully|cleanly|without\s+errors)\b/,
  /\btype-?checks?\s+(?:cleanly|clean)\b/,
];

/** Sentences that doubt, ask or promise instead of reporting. */
const NOT_A_REPORT = /\b(?:not|no longer|n't|never|fail(?:s|ed|ing|ure|ures)?|broken|break|should|would|could|might|may|will|expect(?:ed)?\s+to|need(?:s)?\s+to|once|if|unless|until|whether|to\s+(?:make\s+sure|check|verify)|please|can\s+run|you\s+can|try|yet|still\s+(?:fail|broken))\b|değil|başarısız|\?\s*$/i;

function stripCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

function sentences(text: string): string[] {
  return stripCode(text)
    .split(/(?<=[.!?:;])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface Claims {
  tests: boolean;
  build: boolean;
}

/** Which things the closing message says are working. */
export function findClaims(text: string): Claims {
  const claims: Claims = { tests: false, build: false };
  for (const raw of sentences(text)) {
    const s = raw.toLowerCase();
    if (NOT_A_REPORT.test(s)) continue;
    if (TESTS_CLAIM.some((re) => re.test(s))) claims.tests = true;
    if (BUILD_CLAIM.some((re) => re.test(s))) claims.build = true;
  }
  return claims;
}

function check(ev: TurnEvidence, kind: CheckKind): Finding[] {
  const mine = ev.checks.filter((c) => c.kind === kind);
  const last = mine.at(-1);
  const codeWrites = ev.writes.filter((w) => !NOT_CODE.test(w.file));
  const word = kind === 'test' ? 'tests' : 'build';
  if (!last) return codeWrites.length > 0 ? [{ kind: `${word}-not-run` } as Finding] : [];
  if (!last.passed) return [{ kind: `${word}-failed` } as Finding];
  const out: Finding[] = [];
  if (codeWrites.some((w) => w.n > last.n)) out.push({ kind: `${word}-stale` } as Finding);
  if (kind === 'test') {
    const firstFail = mine.find((c) => !c.passed);
    if (firstFail && ev.writes.some((w) => w.n > firstFail.n && isTestFile(w.file))) out.push({ kind: 'tests-edited' });
  }
  return out;
}

/** What the closing message claims that the hooks did not see. Empty when nothing is off. */
export function checkClaims(ev: TurnEvidence, closingMessage: string): Finding[] {
  const claims = findClaims(closingMessage);
  return [...(claims.tests ? check(ev, 'test') : []), ...(claims.build ? check(ev, 'build') : [])];
}

/** One line for the sidebar, saying what was and was not seen. */
export function describeFinding(f: Finding, t: (s: string) => string = (s) => s): string {
  switch (f.kind) {
    case 'tests-failed':
      return t('Said the tests pass, but the last test run failed');
    case 'tests-not-run':
      return t('Said the tests pass, but no test run was seen after it changed files');
    case 'tests-stale':
      return t('Tests passed, but files changed after the last test run');
    case 'tests-edited':
      return t('Edited test files after a test run failed, then said the tests pass');
    case 'build-failed':
      return t('Said the build is clean, but the last build or type check failed');
    case 'build-not-run':
      return t('Said the build is clean, but no build or type check was seen after it changed files');
    case 'build-stale':
      return t('Build passed, but files changed after the last build or type check');
  }
}

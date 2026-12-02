import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conflictBrief, failureBrief, guessCheckCommand, isTestPath, landCounts, outputTail, testScript, testScriptChanged, testsTouched } from '../src/landing.ts';

test('isTestPath: test files and test runner settings, not ordinary code', () => {
  for (const f of ['src/a.test.ts', 'tests/x.py', 'pkg/__tests__/y.js', 'a_test.go', 'vitest.config.ts', 'jest.config.js', 'conftest.py', 'sub/pytest.ini', '.mocharc.json', 'playwright.config.mts', 'src\b.spec.tsx']) {
    assert.ok(isTestPath(f), f);
  }
  for (const f of ['src/a.ts', 'README.md', 'package.json', 'src/testing-utils.ts', 'contest.py']) assert.ok(!isTestPath(f), f);
  assert.deepEqual(testsTouched(['a.ts', 'a.test.ts', 'vitest.config.ts']), ['a.test.ts', 'vitest.config.ts']);
});

test('testScript: the real test script, not npm init placeholder or a broken file', () => {
  assert.equal(testScript('{"scripts":{"test":"vitest run"}}'), 'vitest run');
  assert.equal(testScript('{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}'), null);
  assert.equal(testScript('{"name":"x"}'), null);
  assert.equal(testScript('not json'), null);
  assert.equal(testScript(null), null);
  assert.ok(testScriptChanged('{"scripts":{"test":"vitest run"}}', '{"scripts":{"test":"exit 0"}}'));
  assert.ok(!testScriptChanged('{"scripts":{"test":"vitest run"},"a":1}', '{"scripts":{"test":"vitest run"},"a":2}'));
});

test('guessCheckCommand: npm test first, then the language runner', () => {
  assert.equal(guessCheckCommand(['package.json', 'Cargo.toml'], '{"scripts":{"test":"node --test"}}'), 'npm test');
  assert.equal(guessCheckCommand(['package.json', 'Cargo.toml'], '{"name":"x"}'), 'cargo test');
  assert.equal(guessCheckCommand(['go.mod'], null), 'go test ./...');
  assert.equal(guessCheckCommand(['PyProject.toml'], null), 'python -m pytest');
  assert.equal(guessCheckCommand(['README.md'], null), null);
});

test('outputTail: the last lines, without colour codes, cut to size', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
  const t = outputTail(`\x1b[31m${lines}\x1b[0m\n\n`);
  assert.equal(t.split('\n').length, 40);
  assert.ok(t.endsWith('line 99'));
  assert.ok(!t.includes('\x1b'));
  assert.equal(outputTail('progress 1\rprogress 2\r\ndone'), 'progress 1\nprogress 2\ndone');
  const long = outputTail('x'.repeat(10_000));
  assert.equal(long.length, 4000);
  assert.ok(long.startsWith('…'));
});

test('briefs tell the pane what failed and not to game the tests', () => {
  const f = failureBrief({ kind: 'failed', command: 'npm test', code: 1, tail: 'AssertionError' }, 'main');
  assert.match(f, /npm test/);
  assert.match(f, /exit code 1/);
  assert.match(f, /AssertionError/);
  assert.match(f, /not by changing or skipping the tests/);
  assert.match(failureBrief({ kind: 'timedOut', command: 'npm test', minutes: 10, tail: '' }, 'main'), /did not finish in 10 minutes/);
  assert.match(conflictBrief(['a.ts', 'b.ts'], 'main'), /conflicts in a\.ts, b\.ts/);
});

test('landCounts', () => {
  assert.deepEqual(
    landCounts([{ kind: 'merged', commits: 1 }, { kind: 'failed', command: 'x', code: 1, tail: '' }, { kind: 'timedOut', command: 'x', minutes: 1, tail: '' }, { kind: 'conflict', files: [] }, { kind: 'moved' }, { kind: 'skipped' }]),
    { merged: 1, failed: 2, conflicts: 1, other: 1 },
  );
});

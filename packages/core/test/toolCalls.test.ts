import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askedQuestions, promptSettledBy, proposedPlan, describeToolCall, fileKey, toolSignature, writtenFile } from '../src/toolCalls.ts';
import { CONFLICT_WINDOW_MS, FileWrites } from '../src/fileConflicts.ts';

test('signatures ignore key order and tell tools and inputs apart', () => {
  assert.equal(toolSignature({ name: 'Grep', input: { a: 1, b: [1, { c: 2, d: 3 }] } }), toolSignature({ name: 'Grep', input: { b: [1, { d: 3, c: 2 }], a: 1 } }));
  assert.notEqual(toolSignature({ name: 'Grep', input: { a: 1 } }), toolSignature({ name: 'Glob', input: { a: 1 } }));
  assert.notEqual(toolSignature({ name: 'Grep', input: { a: 1 } }), toolSignature({ name: 'Grep', input: { a: 2 } }));
  assert.notEqual(toolSignature({ name: 'Grep', input: null }), toolSignature({ name: 'Grep', input: {} }));
});

test('file-writing tools name their file; others write none', () => {
  assert.equal(writtenFile({ name: 'Edit', input: { file_path: 'C:\\p\\a.ts' } }), 'C:\\p\\a.ts');
  assert.equal(writtenFile({ name: 'MultiEdit', input: { file_path: '/p/a.ts' } }), '/p/a.ts');
  assert.equal(writtenFile({ name: 'Write', input: { file_path: '/p/a.ts', content: '' } }), '/p/a.ts');
  assert.equal(writtenFile({ name: 'NotebookEdit', input: { notebook_path: '/p/n.ipynb' } }), '/p/n.ipynb');
  assert.equal(writtenFile({ name: 'Read', input: { file_path: '/p/a.ts' } }), null);
  assert.equal(writtenFile({ name: 'Bash', input: { command: 'echo > a.ts' } }), null);
  assert.equal(writtenFile({ name: 'Edit', input: null }), null);
});

test('file keys compare like the file system does', () => {
  assert.equal(fileKey('C:\\P\\src\\..\\A.ts', null, 'win32'), fileKey('c:\\p\\a.ts', null, 'win32'));
  assert.equal(fileKey('src/a.ts', 'C:\\p', 'win32'), 'c:\\p\\src\\a.ts');
  assert.notEqual(fileKey('/p/A.ts', null, 'linux'), fileKey('/p/a.ts', null, 'linux'));
  assert.equal(fileKey('/p/A.ts', null, 'darwin'), fileKey('/p/a.ts', null, 'darwin'));
  assert.equal(fileKey('a.ts', null, 'linux'), null, 'a relative path without a folder cannot be placed');
});

test('descriptions show what a person needs to decide', () => {
  assert.equal(describeToolCall({ name: 'Bash', input: { command: 'rm -rf build', description: 'clean' } }), 'rm -rf build');
  assert.equal(describeToolCall({ name: 'Write', input: { file_path: '/p/a.ts', content: 'x' } }), '/p/a.ts');
  assert.equal(describeToolCall({ name: 'WebFetch', input: { url: 'https://example.com', prompt: 'p' } }), 'https://example.com');
  assert.equal(describeToolCall({ name: 'mcp__srv__do', input: { b: 1, a: 'x' } }), '{"a":"x","b":1}');
  assert.equal(describeToolCall({ name: 'Bash', input: { command: 'x'.repeat(1000) } })!.length, 400);
  assert.equal(describeToolCall({ name: 'Task', input: null }), null);
  assert.equal(describeToolCall({ name: 'ExitPlanMode', input: { plan: '\n# Plan: add a limiter\n\n## Steps\n1. x' } }), 'Plan: add a limiter');
});

test('a plan: the text of an ExitPlanMode call, nothing for an empty one or another tool', () => {
  assert.equal(proposedPlan({ name: 'ExitPlanMode', input: { plan: '# Plan\n1. x' } }), '# Plan\n1. x');
  assert.equal(proposedPlan({ name: 'ExitPlanMode', input: { plan: '  ' } }), null);
  assert.equal(proposedPlan({ name: 'ExitPlanMode', input: {} }), null);
  assert.equal(proposedPlan({ name: 'Bash', input: { plan: 'x' } }), null);
});

test('an AskUserQuestion call gives its questions and options', () => {
  const input = {
    questions: [
      { question: 'Run it?', header: 'Run', multiSelect: false, options: [{ label: 'Yes', description: 'about 12k tokens' }, { label: 'No' }] },
      { question: 'Which tests?', header: 'Tests', multiSelect: true, options: [{ label: 'Unit' }, { label: 'E2E' }] },
      { question: 'Anything else?', kind: 'text' },
    ],
  };
  assert.deepEqual(askedQuestions({ name: 'AskUserQuestion', input }), [
    { question: 'Run it?', header: 'Run', multiSelect: false, options: [{ label: 'Yes', description: 'about 12k tokens' }, { label: 'No', description: '' }] },
    { question: 'Which tests?', header: 'Tests', multiSelect: true, options: [{ label: 'Unit', description: '' }, { label: 'E2E', description: '' }] },
    { question: 'Anything else?', header: '', multiSelect: false, options: [] },
  ]);
  assert.equal(askedQuestions({ name: 'Bash', input }), null);
  assert.equal(askedQuestions({ name: 'AskUserQuestion', input: {} }), null);
  assert.equal(askedQuestions({ name: 'AskUserQuestion', input: { questions: [{ header: 'no text' }] } }), null);
});

test('a write by another live pane conflicts until this pane writes the file itself', () => {
  const w = new FileWrites();
  const live = new Set(['a', 'b']);
  const isLive = (k: string) => live.has(k);
  w.record('f', 'a', 1000);
  assert.deepEqual(w.conflict('f', 'b', 2000, isLive), { paneKey: 'a', at: 1000 });
  assert.equal(w.conflict('f', 'a', 2000, isLive), null, 'own writes never conflict');
  assert.equal(w.conflict('g', 'b', 2000, isLive), null);
  w.record('f', 'b', 3000);
  assert.equal(w.conflict('f', 'b', 4000, isLive), null, 'b wrote after a');
  w.record('f', 'a', 5000);
  assert.deepEqual(w.conflict('f', 'b', 6000, isLive), { paneKey: 'a', at: 5000 });
  assert.equal(w.conflict('f', 'b', 5000 + CONFLICT_WINDOW_MS + 1, isLive), null, 'old writes expire');
  live.delete('a');
  assert.equal(w.conflict('f', 'b', 6000, isLive), null, 'closed panes do not count');
  w.prune(6000, 'a');
  live.add('a');
  assert.equal(w.conflict('f', 'b', 6000, isLive), null, 'pruned with the closed pane');
});

test('a plan or question answered in the terminal clears its prompt, a busy tool does not', () => {
  const ev = (name: string, toolName: string | null, toolInput: Record<string, unknown> | null = null, subagent = false) => ({ name, toolName, toolInput, subagent });
  const plan = { name: 'ExitPlanMode', input: { plan: '# Plan' } };
  const ask = { name: 'AskUserQuestion', input: { questions: [] } };
  const bash = { name: 'Bash', input: { command: 'npm test' } };
  // The same call finishing settles any prompt.
  assert.equal(promptSettledBy(bash, ev('PostToolUse', 'Bash', { command: 'npm test' })), true);
  // A plan comes back with a changed input, a question with its answers.
  assert.equal(promptSettledBy(plan, ev('PostToolUse', 'ExitPlanMode', { plan: '# Plan (edited)', filePath: 'p.md' })), true);
  assert.equal(promptSettledBy(ask, ev('PostToolUse', 'AskUserQuestion', { questions: [], answers: { q: 'a' } })), true);
  // Or the agent goes on to another tool.
  assert.equal(promptSettledBy(plan, ev('PreToolUse', 'Bash', { command: 'ls' })), true);
  assert.equal(promptSettledBy(ask, ev('PostToolUse', 'Read', { file_path: 'a' })), true);
  // The prompt's own PreToolUse came first and settles nothing.
  assert.equal(promptSettledBy(plan, ev('PreToolUse', 'ExitPlanMode', { plan: '# Plan' })), false);
  // An ordinary tool's prompt stays while other tools run, and a subagent's events never count.
  assert.equal(promptSettledBy(bash, ev('PostToolUse', 'Read', { file_path: 'a' })), false);
  assert.equal(promptSettledBy(bash, ev('PreToolUse', 'Grep', {})), false);
  assert.equal(promptSettledBy(plan, ev('PostToolUse', 'Bash', { command: 'ls' }, true)), false);
  assert.equal(promptSettledBy(plan, ev('Notification', null)), false);
});

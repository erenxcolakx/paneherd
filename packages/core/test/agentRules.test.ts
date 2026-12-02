import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addRule, cleanRule, defaultRuleFiles, importsAgentsMd, RULE_MAX } from '../src/agentRules.ts';

test('a rule is one clean line', () => {
  assert.equal(cleanRule('  - Run   npm test\nbefore saying done  '), 'Run npm test before saying done');
  assert.equal(cleanRule('* keep it'), 'keep it');
  assert.equal(cleanRule('   \n '), null);
  const long = cleanRule('x'.repeat(RULE_MAX + 50))!;
  assert.equal(long.length, RULE_MAX);
  assert.ok(long.endsWith('…'));
});

test('a new or empty file gets the Lessons section with the rule', () => {
  assert.equal(addRule(null, 'Run npm test'), '## Lessons\n\n- Run npm test\n');
  assert.equal(addRule('  \n', 'Run npm test'), '## Lessons\n\n- Run npm test\n');
});

test('a file without the section gets it at the end, after one blank line', () => {
  assert.equal(addRule('# Project\n\nUse pnpm.\n\n\n', 'Run npm test'), '# Project\n\nUse pnpm.\n\n## Lessons\n\n- Run npm test\n');
});

test('a rule goes at the end of an existing section, before the next heading', () => {
  const before = '# P\n\n## Lessons\n\n- One\n\n## Style\n\nTabs.\n';
  assert.equal(addRule(before, 'Two'), '# P\n\n## Lessons\n\n- One\n- Two\n\n## Style\n\nTabs.\n');
  // A subsection belongs to it; the rule goes after it.
  const sub = '## Lessons\n\n- One\n\n### Old\n\n- Zero\n';
  assert.equal(addRule(sub, 'Two'), '## Lessons\n\n- One\n\n### Old\n\n- Zero\n- Two\n');
  // An empty section at the end of the file.
  assert.equal(addRule('# P\n\n## Lessons\n', 'Two'), '# P\n\n## Lessons\n\n- Two\n');
});

test('CRLF files stay CRLF, and a rule already there is not added again', () => {
  const crlf = '# P\r\n\r\n## Lessons\r\n\r\n- One\r\n';
  assert.equal(addRule(crlf, 'Two'), '# P\r\n\r\n## Lessons\r\n\r\n- One\r\n- Two\r\n');
  assert.equal(addRule(crlf, 'One'), crlf);
});

test('default files: the ones there, CLAUDE.md left out when it imports AGENTS.md, both when neither is', () => {
  assert.deepEqual(defaultRuleFiles({}), ['AGENTS.md', 'CLAUDE.md']);
  assert.deepEqual(defaultRuleFiles({ 'CLAUDE.md': '# c' }), ['CLAUDE.md']);
  assert.deepEqual(defaultRuleFiles({ 'AGENTS.md': '# a', 'CLAUDE.md': '# c' }), ['AGENTS.md', 'CLAUDE.md']);
  assert.deepEqual(defaultRuleFiles({ 'AGENTS.md': '# a', 'CLAUDE.md': '# c\n@AGENTS.md\n' }), ['AGENTS.md']);
  assert.equal(importsAgentsMd('See @AGENTS.md for more'), false);
  assert.equal(importsAgentsMd('@./AGENTS.md'), true);
});

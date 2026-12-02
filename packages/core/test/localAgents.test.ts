import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_IDS } from '../src/agents.ts';
import { CUSTOM_AGENT_IDS, LOCAL_AGENT_PRESETS, freeCustomSlot, isCustomAgentId, joinArgs, labelFromPath, splitArgs } from '../src/localAgents.ts';

test('custom slots are agents, and only they count as custom', () => {
  for (const id of CUSTOM_AGENT_IDS) assert.ok((AGENT_IDS as readonly string[]).includes(id));
  assert.equal(isCustomAgentId('custom2'), true);
  assert.equal(isCustomAgentId('claude'), false);
  assert.equal(isCustomAgentId(undefined), false);
});

test('the first slot without a path is free', () => {
  assert.equal(freeCustomSlot(() => undefined), 'custom1');
  assert.equal(freeCustomSlot((id) => (id === 'custom1' ? '/bin/aider' : '  ')), 'custom2');
  assert.equal(freeCustomSlot(() => '/bin/x'), null);
});

test('arguments split on spaces outside quotes and join back', () => {
  assert.deepEqual(splitArgs(''), []);
  assert.deepEqual(splitArgs('  run   qwen2.5-coder '), ['run', 'qwen2.5-coder']);
  assert.deepEqual(splitArgs('--model "ollama_chat/qwen 2" --name \'a "b"\''), ['--model', 'ollama_chat/qwen 2', '--name', 'a "b"']);
  assert.deepEqual(splitArgs('--x ""'), ['--x', '']);
  for (const args of [['run', 'm'], ['a b', 'c"d', 'e\'f', '']]) assert.deepEqual(splitArgs(joinArgs(args)), args);
});

test('a picked executable is named after its file', () => {
  assert.equal(labelFromPath('C:\\tools\\aider.exe'), 'aider');
  assert.equal(labelFromPath('/usr/local/bin/my-agent'), 'my-agent');
  assert.equal(labelFromPath('C:\\npm\\opencode.CMD'), 'opencode');
});

test('presets have distinct commands and an install page', () => {
  assert.equal(new Set(LOCAL_AGENT_PRESETS.map((p) => p.command)).size, LOCAL_AGENT_PRESETS.length);
  for (const p of LOCAL_AGENT_PRESETS) assert.match(p.url, /^https:\/\//);
});

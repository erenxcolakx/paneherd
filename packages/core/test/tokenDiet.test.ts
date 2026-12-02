import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditTokenDiet, renderTokenDiet } from '../src/tokenDiet.ts';

const none = { instructionFiles: [], mcpServers: [], toolSearchOff: false };

test('nothing to report on a lean setup', () => {
  assert.deepEqual(auditTokenDiet({ ...none, instructionFiles: [{ path: 'CLAUDE.md', kind: 'claude', lines: 200, bytes: 9000 }] }), []);
});

test('a CLAUDE.md over 200 lines is flagged; an AGENTS.md is judged by Codex\'s byte cap, not lines', () => {
  const f = auditTokenDiet({
    ...none,
    instructionFiles: [
      { path: 'a/CLAUDE.md', kind: 'claude', lines: 201, bytes: 100 },
      { path: 'b/AGENTS.md', kind: 'agents', lines: 900, bytes: 1000 },
      { path: 'c/AGENTS.md', kind: 'agents', lines: 5, bytes: 40_000 },
    ],
  });
  assert.equal(f.length, 2);
  assert.match(f[0]!.text, /a\/CLAUDE\.md is 201 lines/);
  assert.match(f[1]!.text, /c\/AGENTS\.md is 39 KiB/);
});

test('tool search off is a warning with the server count; many servers with it on is a note', () => {
  const off = auditTokenDiet({ ...none, toolSearchOff: true, mcpServers: [{ path: '.mcp.json', count: 1 }] });
  assert.equal(off[0]!.level, 'warn');
  assert.match(off[0]!.text, /1 configured MCP server is sent/);
  const many = auditTokenDiet({ ...none, mcpServers: [{ path: 'x', count: 4 }, { path: 'y', count: 3 }] });
  assert.equal(many[0]!.level, 'info');
  assert.match(many[0]!.text, /^7 MCP servers/);
  assert.deepEqual(auditTokenDiet({ ...none, mcpServers: [{ path: 'x', count: 5 }] }), []);
});

test('the page lists findings with their docs, and what was looked at', () => {
  const md = renderTokenDiet(auditTokenDiet({ ...none, toolSearchOff: true }), ['CLAUDE.md (12 lines)']);
  assert.match(md, /\*\*Check\*\*: Tool search is turned off/);
  assert.match(md, /\(\[docs\]\(https:\/\/code\.claude\.com\/docs\/en\/mcp\)\)/);
  assert.match(md, /- CLAUDE\.md \(12 lines\)/);
  assert.match(renderTokenDiet([], []), /Nothing stands out/);
  assert.match(renderTokenDiet([], []), /No instruction files or MCP configuration found/);
});

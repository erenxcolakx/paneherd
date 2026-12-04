// The hook server over real sockets: what a pane's hook gets back, and how the
// server comes back for panes that outlived an extension restart.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HOOK_TOKEN_HEADER, type AgentId, type HookEvent } from '@paneherd/core';
import { HookServer, type HookHandlers } from '../../src/hookServer.ts';
import { antigravityHookEntry, antigravityHookScript } from '../../src/paneHooks.ts';

function handlers(agents: Record<string, AgentId> = {}) {
  const events: { key: string; ev: HookEvent }[] = [];
  const h: HookHandlers = {
    agentOf: (key) => agents[key],
    onEvent: (key, ev) => {
      events.push({ key, ev });
      return null;
    },
    onStatusLine: () => null,
    onMcp: () => null,
  };
  return { h, events };
}

function request(port: number, url: string, token: string, method: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body);
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers: { [HOOK_TOKEN_HEADER]: token, 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function post(port: number, url: string, token: string, body: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: url, method: 'POST', headers: { [HOOK_TOKEN_HEADER]: token, 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('a server started with an earlier token and port takes both, so running panes reach it', async () => {
  const first = new HookServer(handlers().h);
  const port = await first.start();
  const token = first.token;
  first.dispose();
  const { h, events } = handlers({ pane: 'claude' });
  const again = new HookServer(h, token);
  try {
    assert.equal(await again.start(port), port);
    assert.equal(again.token, token);
    assert.equal(await post(port, '/hook/pane/Stop', token, { session_id: 's' }), 204);
    assert.equal(events[0]?.ev.sessionId, 's');
  } finally {
    again.dispose();
  }
});

test('when the old port is taken, the server listens elsewhere', async () => {
  const taken = new HookServer(handlers().h);
  const port = await taken.start();
  const other = new HookServer(handlers().h);
  try {
    const got = await other.start(port);
    assert.notEqual(got, port);
    assert.equal(other.port, got);
  } finally {
    taken.dispose();
    other.dispose();
  }
});

test("each pane's payload is read the way its agent writes it; a wrong token or unknown event is refused", async () => {
  const { h, events } = handlers({ c: 'cursor', g: 'gemini' });
  const server = new HookServer(h);
  const port = await server.start();
  try {
    assert.equal(await post(port, '/hook/c/SessionStart', server.token, { conversation_id: 'chat-1', workspace_roots: ['/w'] }), 204);
    assert.equal(await post(port, '/hook/g/Notification', server.token, { session_id: 'g1', notification_type: 'ToolPermission' }), 204);
    assert.equal(await post(port, '/hook/c/Stop', 'f'.repeat(48), {}), 403);
    assert.equal(await post(port, '/hook/c/AfterAgent', server.token, {}), 403);
    assert.deepEqual(
      events.map((e) => [e.key, e.ev.name, e.ev.sessionId, e.ev.notificationType]),
      [
        ['c', 'SessionStart', 'chat-1', null],
        ['g', 'Notification', 'g1', 'permission_prompt'],
      ],
    );
  } finally {
    server.dispose();
  }
});

test("Antigravity gets Paneherd's PreToolUse answer in its own shape, and nothing when there is none", async () => {
  const answers: unknown[] = [
    { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Denied from Paneherd' } },
    null,
    // agy's "ask" would prompt even for calls its policy lets through: leave those to the policy.
    { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } },
  ];
  const h: HookHandlers = {
    ...handlers({ a: 'antigravity' }).h,
    onEvent: (_key, ev) => {
      assert.equal(ev.name, 'PreToolUse');
      assert.equal(ev.toolName, 'run_command');
      return answers.shift() as never;
    },
  };
  const server = new HookServer(h);
  const port = await server.start();
  const call = () => request(port, '/hook/a/PreToolUse', server.token, 'POST', JSON.stringify({ conversationId: 'a1', toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } }));
  try {
    assert.deepEqual(await call(), { status: 200, body: '{"decision":"deny","reason":"Denied from Paneherd"}' });
    assert.deepEqual(await call(), { status: 204, body: '' });
    assert.deepEqual(await call(), { status: 204, body: '' });
  } finally {
    server.dispose();
  }
});

test('Codex permission hook returns a phone decision in its expected JSON shape', async () => {
  const decision = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
  const h: HookHandlers = {
    ...handlers({ c: 'codex' }).h,
    onEvent: (_key, ev) => {
      assert.equal(ev.name, 'PermissionRequest');
      assert.equal(ev.toolName, 'exec_command');
      assert.deepEqual(ev.toolInput, { cmd: 'docker exec db psql' });
      return decision;
    },
  };
  const server = new HookServer(h);
  const port = await server.start();
  try {
    const reply = await request(port, '/hook/c/PermissionRequest', server.token, 'POST', JSON.stringify({ tool_name: 'exec_command', tool_input: { cmd: 'docker exec db psql' } }));
    assert.deepEqual(reply, { status: 200, body: JSON.stringify(decision) });
  } finally {
    server.dispose();
  }
});

test('the Antigravity hook script does nothing outside a Paneherd pane and never fails', () => {
  for (const platform of ['win32', 'linux'] as const) {
    const { name, content } = antigravityHookScript(platform === 'win32' ? 'C:\\Program Files (x86)\\curl\\curl.exe' : "/opt/it's/curl", platform);
    assert.equal(name, platform === 'win32' ? 'paneherd-hook.cmd' : 'paneherd-hook.sh');
    const lines = content.split(/\r?\n/);
    assert.ok(lines.findIndex((l) => /PANEHERD_HOOK_PORT/.test(l) && /exit/.test(l)) < lines.findIndex((l) => /curl/.test(l)), 'checks for a pane before posting');
    assert.equal(lines.filter((l) => /^\s*exit (\/b )?\d/.test(l)).every((l) => /exit (\/b )?0/.test(l)), true, 'every exit is 0');
    assert.match(content, /--fail/);
  }
  const entry = antigravityHookEntry('C:\\Users\\a b\\.gemini\\config\\paneherd-hook.cmd', 'win32') as Record<string, Array<Record<string, unknown>>>;
  assert.deepEqual(Object.keys(entry), ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop']);
  const pre = (entry.PreToolUse![0]!.hooks as Array<Record<string, unknown>>)[0]!;
  assert.equal(pre.command, '"C:\\Users\\a b\\.gemini\\config\\paneherd-hook.cmd" PreToolUse');
  assert.equal(pre.timeout, 3600, "waits past agy's 30 s default");
  assert.equal(entry.PreInvocation![0]!.command, '"C:\\Users\\a b\\.gemini\\config\\paneherd-hook.cmd" UserPromptSubmit');
});

test("a lead pane's MCP requests reach their handler with the raw body; other panes get 404, a GET 405, a wrong token 403", async () => {
  const { h } = handlers();
  const seen: string[] = [];
  h.onMcp = (key, body) => (key === 'lead' ? (seen.push(body), Promise.resolve({ status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{}}' })) : null);
  const server = new HookServer(h);
  const port = await server.start();
  try {
    const r = await request(port, '/mcp/lead', server.token, 'POST', '{"jsonrpc":"2.0","id":1,"method":"ping"}');
    assert.deepEqual(r, { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{}}' });
    assert.deepEqual(seen, ['{"jsonrpc":"2.0","id":1,"method":"ping"}']);
    assert.equal((await request(port, '/mcp/worker', server.token, 'POST', '{}')).status, 404);
    assert.equal((await request(port, '/mcp/lead', server.token, 'GET', '')).status, 405);
    assert.equal((await request(port, '/mcp/lead', 'f'.repeat(48), 'POST', '{}')).status, 403);
    assert.equal((await request(port, '/hook/lead/Stop', server.token, 'GET', '')).status, 403);
  } finally {
    server.dispose();
  }
});

test('the status line route answers with the line to print, or nothing', async () => {
  const seen: unknown[] = [];
  const h: HookHandlers = {
    ...handlers().h,
    onStatusLine: (key, body) => {
      seen.push(body);
      if (key === 'boom') throw new Error('boom');
      return key === 'a' ? '\u001b[36m●\u001b[0m api' : null;
    },
  };
  const server = new HookServer(h);
  const port = await server.start();
  try {
    assert.deepEqual(await request(port, '/statusline/a', server.token, 'POST', '{"model":{"display_name":"Opus"}}'), { status: 200, body: '\u001b[36m●\u001b[0m api' });
    assert.deepEqual(await request(port, '/statusline/b', server.token, 'POST', '{}'), { status: 204, body: '' });
    assert.deepEqual(await request(port, '/statusline/boom', server.token, 'POST', '{}'), { status: 204, body: '' });
    assert.deepEqual(seen[0], { model: { display_name: 'Opus' } });
  } finally {
    server.dispose();
  }
});

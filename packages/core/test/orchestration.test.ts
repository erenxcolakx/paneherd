import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CAPS,
  DEFAULT_TIERS,
  LEAD_TOOLS,
  RESULT_TEXT_MAX,
  clipResult,
  effectiveTier,
  groupUnderLeads,
  planCost,
  planWorkers,
  handleMcp,
  leadMcpConfig,
  parseSpawn,
  spawnRefusal,
  tierArgs,
  workerBrief,
  type LeadTools,
  type SpawnRequest,
} from '../src/orchestration.ts';

const spawn = (over: Partial<SpawnRequest> = {}): SpawnRequest => ({
  task: 'Add a limiter',
  brief: '',
  contextFiles: [],
  files: [],
  kind: null,
  tier: 'standard',
  agent: null,
  name: null,
  doneWhen: null,
  ...over,
});

test('spawn_worker arguments: a task is needed, the rest is read or left out', () => {
  assert.deepEqual(parseSpawn({}), { error: 'task is required: what the worker should get done.' });
  assert.deepEqual(parseSpawn({ task: '  ' }), { error: 'task is required: what the worker should get done.' });
  assert.deepEqual(parseSpawn({ task: ' Add a limiter ', tier: 'huge', kind: 'other', agent: 'gemini', files: ['a.ts', 7, ' '], context_files: 'x' }), spawn({ files: ['a.ts'] }));
  assert.deepEqual(parseSpawn({ task: 't', tier: 'light', kind: 'tests', agent: 'codex', name: 'n'.repeat(60), done_when: 'npm test' }), spawn({ task: 't', tier: 'light', kind: 'tests', agent: 'codex', name: 'n'.repeat(40), doneWhen: 'npm test' }));
});

test('a light task needs a check, a narrow scope and a simple kind, or it runs at standard', () => {
  assert.equal(effectiveTier(spawn({ tier: 'light', doneWhen: 'npm test' })), 'light');
  assert.equal(effectiveTier(spawn({ tier: 'light' })), 'standard', 'no done_when');
  assert.equal(effectiveTier(spawn({ tier: 'light', doneWhen: 'npm test', kind: 'bugfix' })), 'standard');
  assert.equal(effectiveTier(spawn({ tier: 'light', doneWhen: 'npm test', files: Array.from({ length: 9 }, (_, i) => `f${i}`) })), 'standard');
  assert.equal(effectiveTier(spawn({ tier: 'heavy' })), 'heavy');
});

test('tier arguments: Claude Code takes --model and --effort, Codex -m and a reasoning effort', () => {
  assert.deepEqual(tierArgs(DEFAULT_TIERS.light), ['--model', 'haiku', '--effort', 'low']);
  assert.deepEqual(tierArgs({ agent: 'codex', model: '', effort: 'low' }), ['-c', 'model_reasoning_effort=low']);
  assert.deepEqual(tierArgs({ agent: 'codex', model: 'gpt-6-luna', effort: 'medium' }), ['-m', 'gpt-6-luna', '-c', 'model_reasoning_effort=medium']);
});

test('caps: the total is checked before the running count', () => {
  assert.equal(spawnRefusal(0, 0, DEFAULT_CAPS), null);
  assert.match(spawnRefusal(3, 3, DEFAULT_CAPS)!, /3 workers are running/);
  assert.match(spawnRefusal(1, 6, DEFAULT_CAPS)!, /all 6 workers/);
});

test('the brief names the task, where to read, what to change, the check and how to report', () => {
  const b = workerBrief(spawn({ brief: 'Keep the API.', contextFiles: ['src/a.ts'], files: ['src/b.ts'], doneWhen: 'npm test' }), 'rate limits');
  assert.match(b, /lead session "rate limits"/);
  assert.match(b, /^Add a limiter$/m);
  assert.match(b, /^Keep the API\.$/m);
  assert.match(b, /Read these first: src\/a\.ts/);
  assert.match(b, /Expected to change: src\/b\.ts/);
  assert.match(b, /passes: npm test/);
  assert.match(b, /BLOCKED/);
  assert.doesNotMatch(workerBrief(spawn(), 'x'), /Read these first|Expected to change|passes:/);
});

test('the MCP config points at the pane URL with its token', () => {
  assert.deepEqual(JSON.parse(leadMcpConfig('http://127.0.0.1:1/mcp/k', 'x-paneherd-token', 't')), {
    mcpServers: { paneherd: { type: 'http', url: 'http://127.0.0.1:1/mcp/k', headers: { 'x-paneherd-token': 't' } } },
  });
  assert.equal(clipResult('x'.repeat(RESULT_TEXT_MAX + 5)).length, RESULT_TEXT_MAX);
});

test('MCP: initialize, tools/list and tools/call are answered; notifications get 202; the rest is an error', async () => {
  const calls: string[] = [];
  const tools: LeadTools = {
    call: async (name, args) => {
      calls.push(`${name} ${JSON.stringify(args)}`);
      if (name === 'list_workers') throw new Error('boom');
      return name === 'worker_result' ? { text: 'no such worker', isError: true } : { text: 'ok' };
    },
  };
  const ac = new AbortController();
  const rpc = async (m: object) => {
    const r = await handleMcp(JSON.stringify({ jsonrpc: '2.0', ...m }), tools, ac.signal);
    return { status: r.status, body: r.body && JSON.parse(r.body) };
  };
  const init = await rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(init.body.result.protocolVersion, '2025-11-25');
  assert.deepEqual(init.body.result.capabilities, { tools: {} });
  assert.deepEqual(await rpc({ method: 'notifications/initialized' }), { status: 202, body: null });
  assert.deepEqual((await rpc({ id: 2, method: 'tools/list' })).body.result.tools.map((t: { name: string }) => t.name), LEAD_TOOLS.map((t) => t.name));
  assert.deepEqual((await rpc({ id: 3, method: 'tools/call', params: { name: 'spawn_worker', arguments: { task: 'x' } } })).body.result, { content: [{ type: 'text', text: 'ok' }] });
  assert.deepEqual((await rpc({ id: 4, method: 'tools/call', params: { name: 'worker_result', arguments: { id: 'w9' } } })).body.result, { content: [{ type: 'text', text: 'no such worker' }], isError: true });
  assert.deepEqual((await rpc({ id: 5, method: 'tools/call', params: { name: 'list_workers' } })).body.result, { content: [{ type: 'text', text: 'boom' }], isError: true });
  assert.equal((await rpc({ id: 6, method: 'tools/call', params: { name: 'rm_rf' } })).body.error.code, -32602);
  assert.equal((await rpc({ id: 7, method: 'resources/list' })).body.error.code, -32601);
  assert.equal((await handleMcp('{', tools, ac.signal)).status, 400);
  assert.deepEqual(calls, ['spawn_worker {"task":"x"}', 'worker_result {"id":"w9"}', 'list_workers {}']);
});

test('MCP 2026-07-28: server/discover, stateless calls with _meta, version and header errors', async () => {
  const tools: LeadTools = { call: async (name) => ({ text: `did ${name}` }) };
  const ac = new AbortController();
  const meta = (v = '2026-07-28') => ({ 'io.modelcontextprotocol/protocolVersion': v, 'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.325' } });
  const rpc = async (m: { id: unknown; method: string; params?: Record<string, unknown> }, headers: Record<string, string> = {}) => {
    const body = { jsonrpc: '2.0', ...m, params: { ...m.params, _meta: m.params?._meta ?? meta() } };
    const r = await handleMcp(JSON.stringify(body), tools, ac.signal, headers);
    return { status: r.status, body: r.body && JSON.parse(r.body) };
  };
  // Claude Code 2.1.325's probe, as recorded.
  const d = await rpc({ id: 'server-discover-probe-1', method: 'server/discover' }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' });
  assert.equal(d.status, 200);
  assert.equal(d.body.result.resultType, 'complete');
  assert.deepEqual(d.body.result.supportedVersions, ['2026-07-28', '2025-11-25']);
  assert.deepEqual(d.body.result.capabilities, { tools: {} });
  assert.equal(d.body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'paneherd');
  const list = await rpc({ id: 1, method: 'tools/list' });
  assert.equal(list.body.result.resultType, 'complete');
  assert.equal(list.body.result.cacheScope, 'private');
  assert.ok(list.body.result.ttlMs > 0);
  assert.deepEqual(list.body.result.tools.map((t: { name: string }) => t.name), LEAD_TOOLS.map((t) => t.name));
  const call = await rpc({ id: 2, method: 'tools/call', params: { name: 'list_workers', arguments: {} } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'list_workers' });
  assert.equal(call.body.result.resultType, 'complete');
  assert.deepEqual(call.body.result.content, [{ type: 'text', text: 'did list_workers' }]);
  // Mcp-Name may come base64-encoded.
  const b64 = `=?base64?${Buffer.from('list_workers').toString('base64')}?=`;
  assert.equal((await rpc({ id: 3, method: 'tools/call', params: { name: 'list_workers' } }, { 'mcp-name': b64 })).status, 200);
  const old = await rpc({ id: 4, method: 'tools/list', params: { _meta: meta('1900-01-01') } });
  assert.equal(old.status, 400);
  assert.equal(old.body.error.code, -32022);
  assert.deepEqual(old.body.error.data, { supported: ['2026-07-28', '2025-11-25'], requested: '1900-01-01' });
  const bad = await rpc({ id: 5, method: 'tools/call', params: { name: 'list_workers' } }, { 'mcp-name': 'spawn_worker' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, -32020);
  assert.equal((await rpc({ id: 6, method: 'tools/list' }, { 'mcp-method': 'tools/call' })).body.error.code, -32020);
  // The handshake and ping are gone in the modern era; unknown methods get 404 there.
  for (const method of ['initialize', 'ping', 'resources/list']) {
    const r = await rpc({ id: 7, method });
    assert.equal(r.status, 404, method);
    assert.equal(r.body.error.code, -32601, method);
  }
});

test('MCP legacy initialize: a modern version asked through the handshake gets 2025-11-25', async () => {
  const tools: LeadTools = { call: async () => ({ text: '' }) };
  const init = async (protocolVersion: string) => JSON.parse((await handleMcp(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion } }), tools, new AbortController().signal)).body!).result;
  assert.equal((await init('2025-06-18')).protocolVersion, '2025-06-18');
  assert.equal((await init('2026-07-28')).protocolVersion, '2025-11-25');
  assert.equal((await init('2026-07-28')).resultType, undefined);
});

test('groupUnderLeads: workers follow their lead in their own order; orphans keep their place', () => {
  const p = (key: string, leadOf: string | null = null) => ({ key, leadOf });
  const order = (list: { key: string; leadOf: string | null }[]) => groupUnderLeads(list).map((x) => x.key);
  assert.deepEqual(order([p('a'), p('w1', 'L'), p('L'), p('b'), p('w2', 'L')]), ['a', 'L', 'w1', 'w2', 'b']);
  // The lead closed: its worker stays where it was.
  assert.deepEqual(order([p('a'), p('w1', 'gone'), p('b')]), ['a', 'w1', 'b']);
  assert.deepEqual(order([p('L1'), p('L2'), p('x', 'L2'), p('y', 'L1')]), ['L1', 'y', 'L2', 'x']);
  assert.deepEqual(order([]), []);
});

test('planWorkers: the tiers on the plan\'s workers line, in order; none is empty; no line is null', () => {
  assert.deepEqual(planWorkers('# Plan\n1. Model\n\nPaneherd workers: light, standard, standard'), ['light', 'standard', 'standard']);
  assert.deepEqual(planWorkers('- **Paneherd workers:** heavy (w1), light'), ['heavy', 'light']);
  assert.deepEqual(planWorkers('Paneherd workers: none'), []);
  assert.equal(planWorkers('# Plan\nUse two workers.'), null);
  // The last such line wins: a plan may quote the format before giving its own.
  assert.deepEqual(planWorkers('paneherd workers: heavy\n...\nPaneherd workers: light'), ['light']);
});

test('planCost: tier priors plus the lead, scaled by the tier model, in points; Codex workers are counted apart', () => {
  // 1 point per $1 of API-equivalent spend.
  const perWeight = 1e-6;
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
  const base = planCost(['light', 'standard'], DEFAULT_TIERS, perWeight);
  near(base.low, 0.5 + 0.05 + 1);
  near(base.high, 1.5 + 0.2 + 3);
  assert.equal(base.codex, 0);
  // Standard set to Opus costs twice as much as on Sonnet; a Codex tier is left out of the range.
  const tiers = { ...DEFAULT_TIERS, standard: { agent: 'claude' as const, model: 'opus', effort: 'medium' as const }, light: { agent: 'codex' as const, model: '', effort: 'low' as const } };
  const moved = planCost(['light', 'standard'], tiers, perWeight);
  near(moved.low, 0.5 + 2);
  near(moved.high, 1.5 + 6);
  assert.equal(moved.codex, 1);
  // No workers: the lead alone.
  near(planCost([], DEFAULT_TIERS, 2e-6).high, 3);
});

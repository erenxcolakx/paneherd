// A stand-in editor window for trying the phone page by hand:
//   node packages/vscode/test/remote-demo.mts [relay] [page]
// It prints a pairing link, allows the first phone that asks, then serves a few
// fake panes and logs what the phone sends. Writes the link to remote-demo.url.
// Two panes have a conversation to read (a long Claude one to page through, a
// short Codex one); a prompt sent to them gets a made-up reply a moment later.
// A phone that turns notifications on gets a real test notification 5 s later.
// One pane asks a question with options, and New session opens a fake pane (a lead one with a goal).
import { writeFileSync } from 'node:fs';
import { RemoteLink, startPairing } from '../src/remoteLink.ts';
import { sendPush, vapidKeys } from '../src/webPush.ts';
import type { CompanionWindow } from '../../core/src/companion.ts';
import type { HistoryItem, HistoryReply } from '../../core/src/remote.ts';

const relay = process.argv[2] ?? 'ws://127.0.0.1:8787';
const page = process.argv[3] ?? 'http://localhost:8790/remote';

let win: CompanionWindow = {
  id: 'demo-window',
  name: 'my-app',
  app: 'Visual Studio Code',
  scheme: 'vscode',
  focused: false,
  plan: 'pro',
  notifications: true,
  inbox: true,
  panes: [
    { key: 'p-web', title: 'add rate limiting to the login route', project: 'web · Claude Code', state: 'working', attention: false, alarm: null },
    { key: 'p-api', title: 'run the new signup migration', project: 'api · Claude Code', state: 'permission', attention: true, alarm: null },
    { key: 'p-schema', title: 'validate the signup schema', project: 'schema · Codex', state: 'finished', attention: true, alarm: null },
    { key: 'p-tests', title: 'fix the flaky checkout test', project: 'tests · Copilot', state: 'working', attention: false, alarm: 'Same call 4 times in a row' },
    { key: 'p-ui', title: 'inline errors on the signup form', project: 'ui · Cursor', state: 'ready', attention: false, alarm: null },
  ],
  permissions: [
    { id: 'perm-1', paneKey: 'p-api', title: 'api', project: 'my-app', tool: 'Bash', detail: 'npm run db:migrate', conflict: null, canAlways: true, since: Date.now() },
    {
      id: 'ask-1',
      paneKey: 'p-web',
      title: 'add rate limiting to the login route',
      project: 'web',
      tool: 'AskUserQuestion',
      detail: '',
      conflict: null,
      canAlways: false,
      since: Date.now(),
      questions: [
        {
          question: 'Where should the limit be kept?',
          header: 'Store',
          multiSelect: false,
          options: [
            { label: 'Redis (Recommended)', description: 'Shared by every instance; needs the Redis add-on.' },
            { label: 'In memory', description: 'Per instance, gone on restart.' },
          ],
        },
        { question: 'Which routes besides login?', header: 'Routes', multiSelect: true, options: [{ label: 'Signup', description: '' }, { label: 'Password reset', description: '' }] },
      ],
    },
    {
      id: 'plan-1',
      paneKey: 'p-ui',
      title: 'inline errors on the signup form',
      project: 'ui',
      tool: 'ExitPlanMode',
      detail: 'Plan: inline errors on the signup form',
      conflict: null,
      canAlways: true,
      since: Date.now(),
      plan: `# Plan: inline errors on the signup form

## Context
Errors show in a toast today, so a user with three bad fields sees one message at a time.

## Steps
1. Return every failing field from \`validateSignup\` as \`{ field, message }\`.
2. Render each message under its input in \`SignupForm.tsx\`, with \`aria-describedby\`.
3. Keep the toast only for server errors.
4. Update \`signup.test.tsx\`: one test per field, one for the server error.

## Verification
- \`npm test -- signup\`
- Open /signup, submit empty: three messages, focus on the first field.

Paneherd workers: standard, light, light`,
      // As a lead's plan: more than is left, so the card warns.
      planCost: { low: 4.2, high: 11.8, left: 9, codex: 1 },
    },
  ],
  launch: {
    agents: [
      { id: 'claude', label: 'Claude Code' },
      { id: 'codex', label: 'Codex' },
    ],
    agent: 'claude',
    folders: [
      { id: 'f-app', name: 'my-app', parent: 'work' },
      { id: 'f-api', name: 'api', parent: 'work' },
      { id: 'f-api2', name: 'api', parent: 'old' },
    ],
    lead: true,
  },
};

// ------------------------------------------------------------------ fake conversations

const started = Date.now() - 3 * 3600_000;
let offset = 0;
const conv = new Map<string, HistoryItem[]>();
const say = (key: string, kind: HistoryItem['kind'], text: string, time = Date.now()) => {
  const list = conv.get(key) ?? [];
  list.push({ kind, text, time, at: (offset += 100 + text.length) });
  conv.set(key, list);
};
const tools = ['Read: src/routes/login.ts', 'Grep: rateLimit', 'Edit: src/middleware/rateLimit.ts', 'Bash: npm test -- --runInBand src/routes/login.test.ts', 'Edit: src/routes/login.ts', 'Bash: git diff --stat'];
for (let turn = 0; turn < 24; turn++) {
  const t = started + turn * 7 * 60_000;
  say('p-web', 'user', turn === 0 ? 'Add rate limiting to the login route: 5 attempts per minute per IP, then 429 with a Retry-After header.' : `Step ${turn}: also cover the edge case where the IP header is missing, and keep the tests green.`, t);
  for (let k = 0; k < 3; k++) say('p-web', 'tool', tools[(turn + k) % tools.length]!, t + (k + 1) * 20_000);
  say(
    'p-web',
    'assistant',
    turn % 4 === 3
      ? `Done with step ${turn}.

- The limiter keys on \`req.ip\`, falling back to \`x-forwarded-for\`.
- A blocked request gets 429 and Retry-After: 60.
- Tests: 14 passed.

A very long path to check wrapping: /Users/someone/projects/my-app/packages/server/src/middleware/rate-limiting/slidingWindowCounterWithRedisFallback.ts`
      : `Step ${turn} is in. The middleware now runs before the body parser, so a flood of large bodies is turned away early.`,
    t + 90_000,
  );
}
say('p-schema', 'user', 'Validate the signup schema: email must be lowercase, password at least 12 characters.', Date.now() - 600_000);
say('p-schema', 'tool', 'Shell: rg -n "signupSchema" src', Date.now() - 590_000);
say('p-schema', 'tool', 'Edit: src/schemas/signup.ts', Date.now() - 560_000);
say('p-schema', 'tool', 'Shell: npm test', Date.now() - 540_000);
say('p-schema', 'assistant', 'The schema lowercases the email before validating it and rejects passwords under 12 characters. All 9 tests pass.', Date.now() - 520_000);

const AGENT: Record<string, string> = { 'p-web': 'Claude Code', 'p-api': 'Claude Code', 'p-schema': 'Codex', 'p-tests': 'Copilot', 'p-ui': 'Cursor' };
const PAGE = 40;
const history = async (key: string, before: number | undefined): Promise<HistoryReply> => {
  const agent = AGENT[key] ?? null;
  if (!agent) return { agent: null, items: [], cursor: 0, more: false, reason: 'gone' };
  if (agent !== 'Claude Code' && agent !== 'Codex') return { agent, items: [], cursor: 0, more: false, reason: 'agent' };
  const list = conv.get(key);
  if (!list) return { agent, items: [], cursor: 0, more: false, reason: 'none' };
  const end = before === undefined ? list.length : list.findIndex((i) => i.at >= before);
  const stop = end === -1 ? list.length : end;
  const items = list.slice(Math.max(0, stop - PAGE), stop);
  const first = items[0];
  const cursor = first && stop - PAGE > 0 ? first.at : 0;
  return { agent, items, cursor, more: cursor > 0, reason: null };
};

const pairing = await startPairing(relay, page, async (name) => {
  console.log(`phone asks to pair: ${name} -> allowed`);
  return true;
});
writeFileSync(new URL('./remote-demo.url', import.meta.url), pairing.url);
console.log(`PAIRING URL ${pairing.url}`);
const device = await pairing.done;
if (!device) {
  console.log('pairing ended without a phone');
  process.exit(1);
}
console.log(`paired: ${device.name}`);
const link = new RemoteLink(relay, device.secret, win.id, {
  snapshot: () => win,
  decide: (id, decision, answers, note) => {
    console.log(`DECIDE ${id} ${decision}${answers ? ` ${JSON.stringify(answers)}` : ''}${note ? ` note=${JSON.stringify(note)}` : ''}`);
    const p = win.permissions.find((x) => x.id === id);
    if (!p) return false;
    win = { ...win, permissions: win.permissions.filter((x) => x.id !== id), panes: win.panes.map((x) => (x.key === p.paneKey ? { ...x, state: decision === 'deny' ? 'finished' : 'working', attention: false } : x)) };
    setTimeout(() => link.push(win), 50);
    return true;
  },
  answer: (key, choice) => {
    console.log(`ANSWER ${key} ${choice}`);
    const p = win.panes.find((x) => x.key === key && x.state === 'question');
    if (!p) return false;
    win = { ...win, panes: win.panes.map((x) => (x.key === key ? { ...x, state: 'working', attention: false } : x)) };
    setTimeout(() => link.push(win), 50);
    return true;
  },
  send: (keys, sent, images) => {
    const text = [sent, ...images.map((im, i) => `(Image from phone: .paneherd/phone/demo-${i + 1}.${im.type.split('/')[1]})`)].filter(Boolean).join('\n');
    console.log(`SEND ${keys.join(',')} :: ${text}${images.length ? ` [${images.map((im) => `${im.type} ${im.bytes.length} B`).join(', ')}]` : ''}`);
    win = { ...win, panes: win.panes.map((x) => (keys.includes(x.key) ? { ...x, state: 'working', attention: false } : x)) };
    for (const k of keys) if (conv.has(k)) say(k, 'user', text);
    setTimeout(() => link.push(win), 50);
    setTimeout(() => {
      for (const k of keys) {
        if (!conv.has(k)) continue;
        say(k, 'tool', AGENT[k] === 'Codex' ? 'Shell: npm test' : 'Bash: npm test');
        say(k, 'assistant', `On it: “${text.slice(0, 60)}”. The tests still pass.`);
      }
      win = { ...win, panes: win.panes.map((x) => (keys.includes(x.key) ? { ...x, state: 'finished', attention: true } : x)) };
      link.push(win);
    }, 2500);
    return keys.length;
  },
  history: async (key, before) => {
    console.log(`HISTORY ${key} ${before ?? 'newest'}`);
    return history(key, before);
  },
  open: async (agent, folder, goal) => {
    console.log(`OPEN ${agent} ${folder}${goal ? ` GOAL ${JSON.stringify(goal)}` : ''}`);
    const f = win.launch?.folders.find((x) => x.id === folder);
    if (!f) return { pane: null, error: 'folder' };
    const key = `p-new-${win.panes.length}`;
    const label = win.launch!.agents.find((a) => a.id === agent)?.label ?? agent;
    win = { ...win, panes: [...win.panes, { key, title: goal ? goal.split('\n', 1)[0]!.slice(0, 60) : `New ${label} session`, project: `${f.name} · ${label}`, state: 'starting', attention: false, alarm: null }] };
    setTimeout(() => link.push(win), 300);
    return { pane: key, error: null };
  },
  onPhones: () => console.log(`phones: ${link.phones}`),
  // A real push through the browser's push service, a few seconds after the phone subscribes.
  onPush: (sub) => {
    console.log(sub ? `push: subscribed at ${new URL(sub.endpoint).host}` : 'push: unsubscribed');
    if (!sub) return;
    setTimeout(async () => {
      const r = await sendPush(sub, { title: 'run the new signup migration · Needs permission', body: 'my-app: Bash — npm run db:migrate', tag: 'p-api', windowId: win.id }, vapidKeys(device.secret));
      console.log(`push: ${r}`);
    }, 5000);
  },
});
await link.start();
console.log('serving the device room; Ctrl+C to stop');

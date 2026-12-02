// OpenCode panes (OpenCode 1.x). OpenCode has no hooks that run commands; it
// loads JavaScript plugins in its own process. Every OpenCode pane points
// OPENCODE_CONFIG_DIR at one folder of Paneherd's, which holds the plugin
// below. OpenCode merges that folder after the user's own config, so their
// settings, providers and plugins stay as they are. One folder for all panes,
// not one per pane: OpenCode installs packages into it the first time.
//
// The plugin reads the pane, port and token from the pane's environment
// (CODEX_HOOK_ENV's names), so the file is the same for every pane and window,
// and it does nothing in an OpenCode started anywhere else. It posts to the hook
// server with fetch, under Claude Code's event names and field names:
//   plugin loaded              -> SessionStart (no session yet: the pane is ready)
//   session.created            -> SessionStart, for a top-level session only
//   chat.message               -> UserPromptSubmit
//   tool.execute.before/after  -> PreToolUse / PostToolUse; a tool part in error -> PostToolUseFailure
//   permission.asked           -> Notification permission_prompt
//   question.asked             -> Notification elicitation_dialog
//   permission/question answered -> PreToolUse without a tool (Working again)
//   session.idle               -> Stop
// Subagents run in child sessions, whose events are left out. Checked against
// OpenCode 1.19.5 (opencode run): docs/research/2026-10-29-more-agent-cli-hooks.md.

import { CODEX_HOOK_ENV } from './codex.ts';
import { HOOK_TOKEN_HEADER } from './hookSettings.ts';
import type { StatusHookEvent } from './status.ts';

/** Points OpenCode at Paneherd's config folder. */
export const OPENCODE_CONFIG_ENV = 'OPENCODE_CONFIG_DIR';
export const OPENCODE_PLUGIN_FILE = 'paneherd.js';

/** What the plugin posts. */
export const OPENCODE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop'] as const satisfies readonly StatusHookEvent[];

/** The plugin's source, an ES module that OpenCode loads from `<config dir>/plugins/`. */
export function opencodePlugin(): string {
  const { pane, port, token } = CODEX_HOOK_ENV;
  return `// Written by Paneherd. It reports this OpenCode session's status to the Paneherd pane it runs in,
// and does nothing in an OpenCode started outside Paneherd.
const pane = process.env.${pane};
const port = process.env.${port};
const token = process.env.${token};
// The commands OpenCode runs need not see the hook token.
delete process.env.${token};

export const Paneherd = async ({ directory }) => {
  if (!pane || !port || !token) return {};
  const children = new Set();
  const mine = (id) => typeof id === 'string' && !children.has(id);
  const post = (event, body) => {
    fetch(\`http://127.0.0.1:\${port}/hook/\${encodeURIComponent(pane)}/\${event}\`, {
      method: 'POST',
      headers: { '${HOOK_TOKEN_HEADER}': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: directory, ...body }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  };
  post('SessionStart', { source: 'startup' });
  return {
    event: async ({ event }) => {
      const p = event.properties ?? {};
      switch (event.type) {
        case 'session.created':
          if (p.info?.parentID) children.add(p.info.id);
          else if (p.info?.id) post('SessionStart', { session_id: p.info.id, source: 'startup' });
          return;
        case 'session.idle':
          if (mine(p.sessionID)) post('Stop', { session_id: p.sessionID });
          return;
        case 'permission.asked':
        case 'permission.v2.asked':
          if (mine(p.sessionID)) post('Notification', { session_id: p.sessionID, notification_type: 'permission_prompt', message: [p.permission, ...(p.patterns ?? [])].filter(Boolean).join(': ') });
          return;
        case 'question.asked':
          if (mine(p.sessionID)) post('Notification', { session_id: p.sessionID, notification_type: 'elicitation_dialog', message: p.questions?.[0]?.question ?? '' });
          return;
        case 'permission.replied':
        case 'permission.v2.replied':
        case 'question.replied':
        case 'question.rejected':
          if (mine(p.sessionID)) post('PreToolUse', { session_id: p.sessionID });
          return;
        case 'message.part.updated':
          if (p.part?.type === 'tool' && p.part.state?.status === 'error' && mine(p.part.sessionID)) post('PostToolUseFailure', { session_id: p.part.sessionID, tool_name: p.part.tool });
          return;
      }
    },
    'chat.message': async (input, output) => {
      if (!mine(input.sessionID)) return;
      const prompt = (output.parts ?? []).filter((x) => x.type === 'text' && !x.synthetic).map((x) => x.text).join('\\n');
      post('UserPromptSubmit', { session_id: input.sessionID, prompt });
    },
    'tool.execute.before': async (input, output) => {
      if (mine(input.sessionID)) post('PreToolUse', { session_id: input.sessionID, tool_name: input.tool, tool_input: output.args ?? {} });
    },
    'tool.execute.after': async (input) => {
      if (mine(input.sessionID)) post('PostToolUse', { session_id: input.sessionID, tool_name: input.tool, tool_input: input.args ?? {} });
    },
  };
};
`;
}

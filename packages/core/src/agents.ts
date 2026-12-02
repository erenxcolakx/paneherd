// The command line agents a pane can run, and what Paneherd knows about each:
// where to find it, how to start or resume a session, and how its hooks read.
//
// Every agent reports through the same endpoint, /hook/<pane>/<event>, where
// <event> is Claude Code's name for the event (STATUS_HOOK_EVENTS). An agent
// whose events have other names gets hooks that post each one under the
// matching name (`events`), and an agent whose hook input has other field names
// is read by its own `read`, so the rest of Paneherd sees Claude Code's shape.

import path from 'node:path';
import { envValue, findOnPath, isRunnable, type ResolveOptions, type Resolution } from './claudeBinary.ts';
import { CODEX_HOOK_EVENTS } from './codex.ts';
import { OPENCODE_HOOK_EVENTS } from './opencode.ts';
import { isStatusHookEvent, parseHookEvent, reduceStatus, STATUS_HOOK_EVENTS, type HookEvent, type PaneStatus, type StatusHookEvent } from './status.ts';

export const AGENT_IDS = ['claude', 'codex', 'copilot', 'gemini', 'antigravity', 'cursor', 'opencode', 'qwen', 'droid', 'custom1', 'custom2', 'custom3'] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export function isAgentId(v: unknown): v is AgentId {
  return typeof v === 'string' && (AGENT_IDS as readonly string[]).includes(v);
}

export interface AgentLaunch {
  /** The session to resume, or the id Paneherd picked for a new one; null when the agent picks it. */
  sessionId: string | null;
  resume: boolean;
  hookArgs: readonly string[];
  extraArgs: readonly string[];
}

export interface AgentDefinition {
  /** Product name; not translated. */
  label: string;
  /** Arguments that start a session which runs tools without asking; empty when the agent has none. */
  skipPermissions: readonly string[];
  /** Codicon of a pane's terminal tab until the user picks another. */
  icon: string;
  /** Executable names looked for on PATH, in order. */
  commands: readonly string[];
  /** Where the agent's installers put it, for an editor started without it on PATH. */
  knownLocations(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string[];
  /**
   * Claude Code only: the transcripts Paneherd reads (session list, titles,
   * usage), the permission inbox and the conflict guard. Other agents' hooks
   * report status alone.
   */
  full: boolean;
  /** A new session takes an id Paneherd picks; otherwise the agent picks one and its hooks report it. */
  idAtStart: boolean;
  /** SessionStart comes with the first prompt, side by side with UserPromptSubmit, not when the agent starts. */
  startsWithPrompt: boolean;
  /**
   * False when the agent's hooks cannot resolve a turn (no reliable prompt-submitted or
   * turn-finished event): its panes never show Working/Ready/Finished. Their hooks, if any,
   * still carry the session id so Restart and reload-reattach keep working.
   */
  reportsStatus: boolean;
  /** The command line after the executable. The folder is the terminal's working directory. */
  args(l: AgentLaunch): string[];
  /** The agent's own name for each event its hooks report, mapped to the name Paneherd uses. */
  events: Readonly<Record<string, StatusHookEvent>>;
  /**
   * The hook input in Claude Code's field names. It may set `paneherd_event` when the payload
   * shows the event is a different one of Paneherd's than the hook it came through.
   */
  read(event: StatusHookEvent, body: Record<string, unknown>): Record<string, unknown>;
}

const same = (_event: StatusHookEvent, body: Record<string, unknown>) => body;

const customAgent = (number: number): AgentDefinition => ({
  label: `Custom agent ${number}`,
  skipPermissions: [],
  icon: 'terminal',
  commands: [],
  knownLocations: () => [],
  full: false,
  idAtStart: true,
  startsWithPrompt: false,
  reportsStatus: false,
  args: (l) => [...l.extraArgs],
  events: {},
  read: same,
});

function identity<E extends StatusHookEvent>(events: readonly E[]): Record<string, StatusHookEvent> {
  return Object.fromEntries(events.map((e) => [e, e]));
}

const winAppData = (env: NodeJS.ProcessEnv, name: 'APPDATA' | 'LOCALAPPDATA') => envValue(env, name, 'win32');

/** Where npm puts a global package's command, on Windows and elsewhere. */
function npmLocations(name: string, platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    const appData = winAppData(env, 'APPDATA');
    return appData ? [path.win32.join(appData, 'npm', `${name}.cmd`)] : [];
  }
  return [path.posix.join(home, '.local', 'bin', name), `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, path.posix.join(home, '.npm-global', 'bin', name)];
}

export const AGENTS: Readonly<Record<AgentId, AgentDefinition>> = {
  claude: {
    label: 'Claude Code',
    skipPermissions: ['--dangerously-skip-permissions'],
    icon: 'hubot',
    commands: ['claude'],
    knownLocations(platform, home, env) {
      if (platform === 'win32') {
        const appData = winAppData(env, 'APPDATA');
        return [path.win32.join(home, '.local', 'bin', 'claude.exe'), ...(appData ? [path.win32.join(appData, 'npm', 'claude.cmd')] : [])];
      }
      return [
        path.posix.join(home, '.local', 'bin', 'claude'),
        path.posix.join(home, '.claude', 'local', 'claude'),
        '/opt/homebrew/bin/claude',
        '/usr/local/bin/claude',
        path.posix.join(home, '.npm-global', 'bin', 'claude'),
      ];
    },
    full: true,
    idAtStart: true,
    startsWithPrompt: false,
    reportsStatus: true,
    args: (l) => [...(l.resume ? ['--resume', l.sessionId!] : ['--session-id', l.sessionId!]), ...l.hookArgs, ...l.extraArgs],
    events: identity(STATUS_HOOK_EVENTS),
    read: same,
  },
  codex: {
    label: 'Codex',
    // Never asks, but keeps Codex's sandbox: commands write only inside the folder, and what needs more fails back to the model.
    skipPermissions: ['--ask-for-approval', 'never', '--sandbox', 'workspace-write'],
    icon: 'sparkle',
    commands: ['codex'],
    knownLocations: (platform, home, env) => npmLocations('codex', platform, home, env),
    full: false,
    idAtStart: false,
    startsWithPrompt: false,
    reportsStatus: true,
    args: (l) => [...(l.resume && l.sessionId ? ['resume', l.sessionId] : []), ...l.hookArgs, ...l.extraArgs],
    events: identity(CODEX_HOOK_EVENTS),
    read: same,
  },
  copilot: {
    label: 'Copilot',
    // Tools only: paths outside the folder and URLs still ask.
    skipPermissions: ['--allow-all-tools'],
    icon: 'copilot',
    commands: ['copilot'],
    knownLocations(platform, home, env) {
      if (platform !== 'win32') return npmLocations('copilot', platform, home, env);
      const local = winAppData(env, 'LOCALAPPDATA');
      return [...npmLocations('copilot', platform, home, env), ...(local ? [path.win32.join(local, 'Microsoft', 'WinGet', 'Links', 'copilot.exe')] : [])];
    },
    full: false,
    idAtStart: true,
    // Its hooks run side by side, so SessionStart may land after UserPromptSubmit (Copilot 1.0.98).
    startsWithPrompt: true,
    reportsStatus: true,
    // --session-id starts a session under this id, or resumes the one that has it.
    args: (l) => [...(l.sessionId ? ['--session-id', l.sessionId] : []), ...l.hookArgs, ...l.extraArgs],
    // Claude Code's event names give Claude Code's payloads (Copilot 1.0.98). Not PreToolUse or
    // PermissionRequest: a hook that fails (the editor reloading) denies the tool. Not SessionEnd:
    // /clear and --resume send one while the process goes on. SessionStart comes with the first prompt.
    events: identity(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop']),
    // Notification keeps Copilot's own field names.
    read: (_event, body) => (body.session_id === undefined && body.sessionId !== undefined ? { ...body, session_id: body.sessionId } : body),
  },
  gemini: {
    label: 'Gemini',
    skipPermissions: ['--approval-mode', 'yolo'],
    icon: 'star-full',
    commands: ['gemini'],
    knownLocations: (platform, home, env) => npmLocations('gemini', platform, home, env),
    full: false,
    idAtStart: true,
    startsWithPrompt: false,
    // No hooks are installed at all (see paneHookSetup), so this never matters in practice.
    reportsStatus: false,
    args: (l) => [...(l.sessionId ? (l.resume ? ['--resume', l.sessionId] : ['--session-id', l.sessionId]) : []), ...l.hookArgs, ...l.extraArgs],
    // What the hooks would report. Paneherd installs none yet: Gemini reads extra settings only
    // from a file an administrator owns (docs/research/2026-10-19-agent-cli-hooks.md).
    events: {
      SessionStart: 'SessionStart',
      BeforeAgent: 'UserPromptSubmit',
      BeforeTool: 'PreToolUse',
      AfterTool: 'PostToolUse',
      Notification: 'Notification',
      AfterAgent: 'Stop',
      SessionEnd: 'SessionEnd',
    },
    read(event, body) {
      // Gemini's only notification is a tool waiting for the user's confirmation.
      if (event === 'Notification' && body.notification_type === 'ToolPermission') return { ...body, notification_type: 'permission_prompt' };
      return body;
    },
  },
  // Google's successor to Gemini CLI for Free/Pro/Ultra (agy).
  antigravity: {
    label: 'Antigravity',
    skipPermissions: ['--dangerously-skip-permissions'],
    icon: 'flame',
    commands: ['agy'],
    knownLocations(platform, home, env) {
      if (platform === 'win32') {
        const local = winAppData(env, 'LOCALAPPDATA');
        return local ? [path.win32.join(local, 'agy', 'bin', 'agy.exe')] : [];
      }
      return [path.posix.join(home, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
    },
    full: false,
    idAtStart: false,
    startsWithPrompt: false,
    reportsStatus: true,
    args: (l) => [...(l.resume && l.sessionId ? ['--conversation', l.sessionId] : []), ...l.hookArgs, ...l.extraArgs],
    events: {
      SessionStart: 'SessionStart',
      PreInvocation: 'UserPromptSubmit',
      PreToolUse: 'PreToolUse',
      PostToolUse: 'PostToolUse',
      Stop: 'Stop',
    },
    read(event, body) {
      const id = body.conversationId ?? body.session_id;
      const roots = Array.isArray(body.workspacePaths) ? body.workspacePaths : [];
      const tool = body.toolCall && typeof body.toolCall === 'object' && !Array.isArray(body.toolCall) ? body.toolCall as Record<string, unknown> : null;
      // PreInvocation comes before every model call of a turn; only the first (0) is the user's prompt.
      // A later one says the turn is still going, like a tool finishing does.
      const later = event === 'UserPromptSubmit' && typeof body.invocationNum === 'number' && body.invocationNum > 0;
      const failed = event === 'PostToolUse' && typeof body.error === 'string' && body.error !== '';
      return {
        ...body,
        ...(later ? { paneherd_event: 'PostToolUse' } : failed ? { paneherd_event: 'PostToolUseFailure' } : {}),
        session_id: id,
        cwd: body.cwd ?? roots[0],
        prompt: body.prompt ?? body.lastUserInput,
        tool_name: body.tool_name ?? tool?.name,
        tool_input: body.tool_input ?? tool?.args,
      };
    },
  },
  cursor: {
    label: 'Cursor',
    skipPermissions: ['--force'],
    icon: 'robot',
    commands: ['cursor-agent'],
    knownLocations(platform, home, env) {
      if (platform === 'win32') {
        const local = winAppData(env, 'LOCALAPPDATA');
        return local ? [path.win32.join(local, 'cursor-agent', 'cursor-agent.cmd')] : [];
      }
      return [path.posix.join(home, '.local', 'bin', 'cursor-agent')];
    },
    full: false,
    idAtStart: false,
    startsWithPrompt: false,
    // Confirmed live (2026-10-20, docs/research/2026-10-19-agent-cli-hooks.md): beforeSubmitPrompt
    // and stop never fire, headless or in a real VS Code terminal. Without a turn-finished signal a
    // pane would show Working forever, so its hooks only carry the session id (for resume/reattach);
    // paneManager keeps it untracked and never surfaces a state from them.
    reportsStatus: false,
    args: (l) => [...(l.resume && l.sessionId ? ['--resume', l.sessionId] : []), ...l.hookArgs, ...l.extraArgs],
    // No preToolUse: it is a permission step, which output Cursor cannot read blocks, and every
    // hook costs about a second of PowerShell start-up on Windows. Cursor has no event for a
    // prompt waiting on the user. On --resume it skips sessionStart.
    events: {
      sessionStart: 'SessionStart',
      beforeSubmitPrompt: 'UserPromptSubmit',
      postToolUse: 'PostToolUse',
      postToolUseFailure: 'PostToolUseFailure',
      stop: 'Stop',
      sessionEnd: 'SessionEnd',
    },
    read(_event, body) {
      // A Cursor chat is a conversation; its id is what --resume takes.
      const id = body.conversation_id ?? body.session_id;
      const roots = Array.isArray(body.workspace_roots) ? body.workspace_roots : [];
      return { ...body, session_id: id, cwd: body.cwd ?? roots[0] };
    },
  },
  opencode: {
    label: 'OpenCode',
    skipPermissions: ['--auto'],
    icon: 'code',
    commands: ['opencode'],
    knownLocations(platform, home, env) {
      // npm, or the install script's own folder.
      const own = platform === 'win32' ? path.win32.join(home, '.opencode', 'bin', 'opencode.exe') : path.posix.join(home, '.opencode', 'bin', 'opencode');
      return [...npmLocations('opencode', platform, home, env), own];
    },
    full: false,
    // A session gets its id (ses_…) when it starts; the plugin reports it.
    idAtStart: false,
    startsWithPrompt: false,
    reportsStatus: true,
    args: (l) => [...(l.resume && l.sessionId ? ['--session', l.sessionId] : []), ...l.hookArgs, ...l.extraArgs],
    // The plugin posts these under Claude Code's names, in Claude Code's fields (opencode.ts).
    events: identity(OPENCODE_HOOK_EVENTS),
    read: same,
  },
  qwen: {
    label: 'Qwen Code',
    skipPermissions: ['--approval-mode', 'yolo'],
    icon: 'beaker',
    commands: ['qwen'],
    knownLocations: (platform, home, env) => npmLocations('qwen', platform, home, env),
    full: false,
    idAtStart: true,
    startsWithPrompt: false,
    reportsStatus: true,
    args: (l) => [...(l.resume ? ['--resume', l.sessionId!] : ['--session-id', l.sessionId!]), ...l.hookArgs, ...l.extraArgs],
    // Claude Code's event names, fields and notification types (Qwen Code 0.26.3). A permission
    // prompt sends both PermissionRequest and a permission_prompt Notification.
    events: identity(STATUS_HOOK_EVENTS),
    // Qwen also sends idle_prompt when a tool starts, mid-turn; its Stop never goes missing, so idle_prompt is left out.
    read: (event, body) => (event === 'Notification' && body.notification_type === 'idle_prompt' ? { ...body, notification_type: undefined } : body),
  },
  droid: {
    label: 'Droid',
    skipPermissions: ['--auto', 'high'],
    icon: 'rocket',
    commands: ['droid'],
    knownLocations: (platform, home, env) => npmLocations('droid', platform, home, env),
    full: false,
    // A session gets its id when it starts; SessionStart reports it.
    idAtStart: false,
    startsWithPrompt: false,
    reportsStatus: true,
    args: (l) => [...(l.resume && l.sessionId ? ['--resume', l.sessionId] : []), ...l.hookArgs, ...l.extraArgs],
    // Claude Code's names and fields (Droid 0.251). No PermissionRequest: a permission prompt is a
    // permission_prompt Notification. No PostToolUseFailure: a tool that fails sends no post event.
    events: identity(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd']),
    read: same,
  },
  custom1: customAgent(1),
  custom2: customAgent(2),
  custom3: customAgent(3),
};

/** Product names, for lists that only need the name. */
export const AGENT_LABELS: Readonly<Record<AgentId, string>> = Object.fromEntries(AGENT_IDS.map((id) => [id, AGENTS[id].label])) as Record<AgentId, string>;

/** Codicon of a pane's terminal tab until the user picks another. */
export const AGENT_DEFAULT_ICONS: Readonly<Record<AgentId, string>> = Object.fromEntries(AGENT_IDS.map((id) => [id, AGENTS[id].icon])) as Record<AgentId, string>;

/** Find an agent's executable: the user's setting, PATH, the installers' locations, then `fallbacks`. */
export function resolveAgent(agent: AgentId, o: ResolveOptions): Resolution {
  const def = AGENTS[agent];
  const configured = o.configured?.trim();
  if (configured && isRunnable(configured, o.platform)) return { ok: true, path: configured, source: 'setting' };
  for (const name of def.commands) {
    const onPath = findOnPath(name, o.env, o.platform);
    if (onPath) return { ok: true, path: onPath, source: 'path' };
  }
  for (const p of def.knownLocations(o.platform, o.home, o.env)) {
    if (isRunnable(p, o.platform)) return { ok: true, path: p, source: 'known-location' };
  }
  for (const p of o.fallbacks ?? []) {
    if (isRunnable(p, o.platform)) return { ok: true, path: p, source: 'fallback' };
  }
  return { ok: false, configuredMissing: configured || null };
}

/** The agent's hook events, by the name Paneherd uses, with the agent's own name for each. */
export function agentHookEvents(agent: AgentId): { native: string; event: StatusHookEvent }[] {
  return Object.entries(AGENTS[agent].events).map(([native, event]) => ({ native, event }));
}

/** reduceStatus for a pane running `agent`. */
export function reduceAgentStatus(agent: AgentId, prev: PaneStatus, ev: HookEvent, now: number): PaneStatus {
  // A SessionStart that lands after its own prompt does not take the pane back to Ready.
  if (ev.name === 'SessionStart' && AGENTS[agent].startsWithPrompt && prev.state === 'working') {
    return { ...prev, sessionId: ev.sessionId ?? prev.sessionId, cwd: ev.cwd ?? prev.cwd };
  }
  return reduceStatus(prev, ev, now);
}

/** A hook request from a pane running `agent`; see parseHookEvent. */
export function parseAgentHookEvent(agent: AgentId, nameFromUrl: string, body: unknown): HookEvent {
  const o = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!o) return parseHookEvent(nameFromUrl, body);
  const read = AGENTS[agent].read(nameFromUrl as StatusHookEvent, o);
  // Set by read() only: a payload that carries the field itself renames nothing.
  const renamed = read.paneherd_event !== o.paneherd_event ? read.paneherd_event : undefined;
  return parseHookEvent(typeof renamed === 'string' && isStatusHookEvent(renamed) ? renamed : nameFromUrl, read);
}

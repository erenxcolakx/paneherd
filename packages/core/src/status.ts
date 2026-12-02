// Pane status driven by Claude Code hook events.
//
// Claude Code POSTs each hook's JSON input to the pane's URL. This module owns
// the interpretation of those payloads; consumers only see PaneStatus.

export type PaneState =
  | 'starting' // process launched, SessionStart not seen yet
  | 'ready' // session started, nothing asked yet
  | 'working' // prompt submitted or tools running
  | 'permission' // a tool call is waiting for the user's permission
  | 'question' // Claude asked the user something (elicitation / agent needs input)
  | 'finished' // Claude ended its turn; the next prompt is the user's
  | 'exited'; // the CLI process ended

export const PANE_STATES: readonly PaneState[] = ['starting', 'ready', 'working', 'permission', 'question', 'finished', 'exited'];

export interface PaneStatus {
  state: PaneState;
  /** Set when the pane needs the user and they have not looked at it since. */
  attention: boolean;
  /** Session id Claude reports; changes on /clear, so it can differ from the launch id. */
  sessionId: string | null;
  cwd: string | null;
  /** Notification text from Claude, when it sent one. */
  message: string | null;
  /** When `state` last changed (ms). */
  since: number;
}

export interface HookEvent {
  name: string;
  sessionId: string | null;
  cwd: string | null;
  notificationType: string | null;
  message: string | null;
  source: string | null;
  reason: string | null;
  /** Tool events and PermissionRequest: the tool and its input as Claude sent them. */
  toolName: string | null;
  toolInput: Record<string, unknown> | null;
  /** PermissionRequest: the "don't ask again" rules the dialog would offer, passed back verbatim. */
  permissionSuggestions: unknown[] | null;
  /** UserPromptSubmit: the prompt the user sent. */
  prompt: string | null;
  /** Stop: the agent's closing message of the turn. */
  lastMessage: string | null;
  /** The event comes from a subagent rather than the pane's own session. */
  subagent: boolean;
}

export function initialStatus(now: number, sessionId: string | null = null): PaneStatus {
  return { state: 'starting', attention: false, sessionId, cwd: null, message: null, since: now };
}

/** Events the per-pane settings subscribe to; the URL carries the name so a body we cannot parse still counts. */
export const STATUS_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'SessionEnd',
] as const;

export type StatusHookEvent = (typeof STATUS_HOOK_EVENTS)[number];

export function isStatusHookEvent(name: string): name is StatusHookEvent {
  return (STATUS_HOOK_EVENTS as readonly string[]).includes(name);
}

/** Events whose hook waits for the server's answer and passes it to Claude as hook output. */
export const DECISION_HOOK_EVENTS: readonly StatusHookEvent[] = ['PreToolUse', 'PermissionRequest'];

function optString(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

function optObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Parse a hook request. `nameFromUrl` is authoritative for the event name; the
 * body adds details when it is a JSON object. An unparseable body still yields
 * the event, with unknown details left null.
 */
export function parseHookEvent(nameFromUrl: string, body: unknown): HookEvent {
  const o = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  return {
    name: nameFromUrl,
    sessionId: optString(o.session_id),
    cwd: optString(o.cwd),
    notificationType: optString(o.notification_type),
    message: optString(o.message),
    source: optString(o.source),
    reason: optString(o.reason),
    toolName: optString(o.tool_name),
    toolInput: optObject(o.tool_input),
    permissionSuggestions: Array.isArray(o.permission_suggestions) ? o.permission_suggestions : null,
    prompt: optString(o.prompt),
    lastMessage: optString(o.last_assistant_message),
    subagent: optString(o.agent_id) !== null,
  };
}

const NEEDS_YOU: ReadonlySet<PaneState> = new Set(['permission', 'question', 'finished']);

function to(prev: PaneStatus, state: PaneState, now: number, patch: Partial<PaneStatus> = {}): PaneStatus {
  const changed = state !== prev.state;
  return {
    ...prev,
    ...patch,
    state,
    since: changed ? now : prev.since,
    // Entering a state that needs the user raises attention; staying in it keeps
    // whatever the user already acknowledged.
    attention: NEEDS_YOU.has(state) ? (changed ? true : prev.attention) : false,
  };
}

// Whether the process is gone is the terminal's call (markExited). SessionEnd
// only says a session ended: /clear and in-CLI /resume end one session and start
// another in the same process, so a later SessionStart revives the pane.
export function reduceStatus(prev: PaneStatus, ev: HookEvent, now: number): PaneStatus {
  if (ev.subagent) {
    // A subagent or an in-process agent-team teammate (agent_id set) works inside the
    // pane's session: it neither starts, finishes nor ends it, and its session id and
    // folder are not the pane's. Its tool calls and prompts for the user still count.
    switch (ev.name) {
      case 'SessionStart':
      case 'Stop':
      case 'SessionEnd':
        return prev;
    }
  }
  const ids: Partial<PaneStatus> = ev.subagent
    ? {}
    : {
        sessionId: ev.sessionId ?? prev.sessionId,
        cwd: ev.cwd ?? prev.cwd,
      };
  switch (ev.name) {
    case 'SessionStart':
      // startup, resume, clear, compact, fork: a fresh prompt is waiting either way.
      return to(prev, 'ready', now, { ...ids, message: null });
    case 'UserPromptSubmit':
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return to(prev, 'working', now, { ...ids, message: null });
    case 'PermissionRequest':
      return to(prev, 'permission', now, { ...ids, message: ev.message ?? prev.message });
    case 'Notification':
      switch (ev.notificationType) {
        case 'permission_prompt':
          return to(prev, 'permission', now, { ...ids, message: ev.message });
        case 'elicitation_dialog':
        case 'elicitation_url_dialog':
        case 'agent_needs_input':
          return to(prev, 'question', now, { ...ids, message: ev.message });
        case 'idle_prompt':
          // Sent ~60 s after a finished turn. If a Stop was missed, treat it as one;
          // otherwise do not re-raise attention the user already acknowledged.
          return prev.state === 'working' ? to(prev, 'finished', now, { ...ids, message: ev.message }) : { ...prev, ...ids };
        default:
          return { ...prev, ...ids };
      }
    case 'Stop':
      return to(prev, 'finished', now, { ...ids, message: null });
    case 'SessionEnd':
      return ev.reason === 'clear' ? { ...prev, ...ids } : to(prev, 'exited', now, ids);
    default:
      return { ...prev, ...ids };
  }
}

/**
 * A permission prompt was answered outside Claude (from the sidebar). Claude goes
 * on with the tool, and no hook event arrives until it finishes.
 */
export function permissionAnswered(prev: PaneStatus, now: number): PaneStatus {
  return prev.state === 'permission' ? to(prev, 'working', now, { message: null }) : prev;
}

/** The user looked at the pane. */
export function acknowledge(prev: PaneStatus): PaneStatus {
  return prev.attention ? { ...prev, attention: false } : prev;
}

export function markExited(prev: PaneStatus, now: number): PaneStatus {
  return prev.state === 'exited' ? prev : { ...prev, state: 'exited', attention: false, since: now };
}

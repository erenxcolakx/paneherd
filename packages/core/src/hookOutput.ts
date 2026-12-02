// What the server answers to a decision hook (PermissionRequest, PreToolUse).
//
// The pane's curl prints the response body, and Claude Code reads that stdout as
// the hook's JSON output. An empty answer (HTTP 204) means "no decision": the
// permission dialog Claude already shows in the terminal stays in charge.
//
// Shapes verified against the hook output schema in Claude Code 2.1.296.

export type PermissionDecision =
  | {
      behavior: 'allow';
      /** The dialog's "don't ask again" rules, applied as Claude Code would. */
      updatedPermissions?: unknown[];
      /** The call runs with this input instead: how a question gets its answers (2.1.312). */
      updatedInput?: Record<string, unknown>;
    }
  | { behavior: 'deny'; message?: string };

export function permissionRequestOutput(d: PermissionDecision): object {
  const decision =
    d.behavior === 'allow'
      ? {
          behavior: 'allow',
          ...(d.updatedInput ? { updatedInput: d.updatedInput } : {}),
          ...(d.updatedPermissions?.length ? { updatedPermissions: d.updatedPermissions } : {}),
        }
      : { behavior: 'deny', ...(d.message ? { message: d.message } : {}) };
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

/**
 * Make Claude Code ask the user before this tool call, even in a mode or with a rule that would allow it.
 * In print mode (-p), with nobody to ask, Claude Code 2.1.296 refuses the call and the model sees the
 * reason, so the reason has to make sense to the model too.
 */
export function preToolUseAskOutput(reason: string): object {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } };
}

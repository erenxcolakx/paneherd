// What a permission prompt's hook answers once the user decides in Paneherd: the extension's
// sidebar or the CLI's inbox. Pure, so both shells give Claude the same answers.

import { permissionRequestOutput } from './hookOutput.ts';
import { proposedPlan, type ToolCall } from './toolCalls.ts';

/** "terminal" leaves the prompt to Claude's own dialog: no answer. */
export type InboxDecision = 'allow' | 'always' | 'deny' | 'terminal';

/** Told to Claude when the user skips its question from Paneherd. */
const SKIP_MESSAGE = 'The user skipped this question from Paneherd. Ask in the conversation if you still need the answer.';
/** Told to Claude when the user sends a plan back from Paneherd, with or without a note. */
const KEEP_PLANNING_MESSAGE = 'The user did not approve this plan from Paneherd. Stay in plan mode and ask what they want changed.';
const REVISE_MESSAGE = 'The user wants changes to this plan before approving it. Revise the plan and present it again. Their note: ';

export interface InboxReplyOptions {
  /** A deny's note on what to change; only plans use it. */
  note?: string;
  /** Where the user denied, for Claude: "the Paneherd sidebar" when unset. */
  from?: string;
}

/**
 * The hook output for a decision, or null for none ("terminal"). A question (AskUserQuestion)
 * takes only a deny here, which skips it; its answers go through `questionReply`.
 */
export function inboxReply(call: ToolCall, suggestions: readonly unknown[] | null, decision: InboxDecision, o: InboxReplyOptions = {}): object | null {
  if (proposedPlan(call)) return planReply(call, decision, o.note);
  const question = call.name === 'AskUserQuestion';
  return decision === 'allow'
    ? permissionRequestOutput({ behavior: 'allow' })
    : decision === 'always'
      ? permissionRequestOutput({ behavior: 'allow', updatedPermissions: [...(suggestions ?? [])] })
      : decision === 'deny'
        ? permissionRequestOutput({ behavior: 'deny', message: question ? SKIP_MESSAGE : `The user denied this tool call from ${o.from ?? 'the Paneherd sidebar'}.` })
        : null;
}

/** A question's answers (its text -> the chosen label(s) or typed text) as hook output. */
export function questionReply(call: ToolCall, answers: Record<string, string>): object {
  return permissionRequestOutput({ behavior: 'allow', updatedInput: { ...call.input, answers } });
}

/**
 * A plan is approved by allowing it with its own input (a plain allow is ignored, Claude Code
 * 2.1.312); "always" also switches the session to auto-accepting edits, as Claude's own dialog offers.
 */
function planReply(call: ToolCall, decision: InboxDecision, note: string | undefined): object | null {
  switch (decision) {
    case 'allow':
      return permissionRequestOutput({ behavior: 'allow', updatedInput: { ...call.input } });
    case 'always':
      return permissionRequestOutput({
        behavior: 'allow',
        updatedInput: { ...call.input },
        updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      });
    case 'deny':
      return permissionRequestOutput({ behavior: 'deny', message: note?.trim() ? REVISE_MESSAGE + note.trim() : KEEP_PLANNING_MESSAGE });
    default:
      return null;
  }
}

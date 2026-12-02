// Claude Code tool calls as hooks report them: `tool_name` plus its `tool_input`.
//
// The input shapes are owned by Claude Code. This module is the one place that
// reads them, so the permission inbox, the conflict guard and the loop alarm agree
// on what a call does and which file it writes.

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AskedQuestion } from './companion.ts';

export interface ToolCall {
  name: string;
  input: Record<string, unknown> | null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

/** JSON with object keys sorted, so equal inputs give equal text whatever their key order. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Identity of a call: the same tool with the same input. Used to spot repeats. */
export function toolSignature(c: ToolCall): string {
  return createHash('sha1').update(c.name).update('\0').update(stableJson(c.input)).digest('base64url');
}

/** Tools that write one file, and the input field holding its absolute path. */
const FILE_WRITERS: Record<string, string> = {
  Edit: 'file_path',
  MultiEdit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
};

/** The file a call writes, as Claude passed it, or null when the tool writes no single file. */
export function writtenFile(c: ToolCall): string | null {
  const field = FILE_WRITERS[c.name];
  return field ? str(c.input?.[field]) : null;
}

/**
 * Key for comparing files across panes: absolute, normalized, and case-folded
 * where the file system usually ignores case. Relative paths resolve against the
 * pane's folder; without one they cannot be compared and yield null.
 */
export function fileKey(file: string, cwd: string | null, platform: NodeJS.Platform): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!p.isAbsolute(file) && !cwd) return null;
  const abs = p.resolve(cwd ?? '', file);
  return platform === 'win32' || platform === 'darwin' ? abs.toLowerCase() : abs;
}

const DETAIL_MAX = 400;

function clip(s: string): string {
  return s.length > DETAIL_MAX ? `${s.slice(0, DETAIL_MAX - 1)}…` : s;
}

/** What a call is about in one line, for people deciding on it: the command, file, URL or query. */
export function describeToolCall(c: ToolCall): string | null {
  const i = c.input ?? {};
  const file = writtenFile(c);
  if (file) return file;
  switch (c.name) {
    case 'Bash':
    case 'PowerShell':
      return str(i.command) && clip(String(i.command));
    case 'Read':
      return str(i.file_path);
    case 'WebFetch':
      return str(i.url);
    case 'WebSearch':
      return str(i.query) && clip(String(i.query));
    case 'Glob':
    case 'Grep':
      return str(i.pattern) && clip(String(i.pattern));
    case 'ExitPlanMode': {
      // The plan's first line, usually its "# Plan: …" heading.
      const first = str(i.plan) && String(i.plan).split('\n').find((l) => l.trim());
      return first ? clip(first.replace(/^#+\s*/, '').trim()) : null;
    }
    default: {
      if (!c.input || !Object.keys(c.input).length) return null;
      return clip(stableJson(c.input));
    }
  }
}

/**
 * The plan of an ExitPlanMode call, or null for any other call. Its permission prompt
 * is answered by allowing it with its own input as updatedInput: a plain allow is
 * ignored, since the prompt is itself the interaction (Claude Code 2.1.312).
 */
export function proposedPlan(c: ToolCall): string | null {
  const plan = c.name === 'ExitPlanMode' ? c.input?.plan : undefined;
  return typeof plan === 'string' && plan.trim() ? plan : null;
}

/** The pane event a prompt is checked against: a hook event's name, tool and origin. */
export interface PromptEvent {
  name: string;
  toolName: string | null;
  toolInput: Record<string, unknown> | null;
  subagent: boolean;
}

/**
 * Whether a later hook event from the same pane shows that the pending permission prompt for
 * `call` was settled in the terminal. The tool that ran with the same input says so. A plan
 * (ExitPlanMode) or a question (AskUserQuestion) is also settled by the tool's own event with
 * a changed input (the answers, an edited plan) and by the agent going on to any other tool:
 * both wait for the user alone, so nothing else runs while they are open.
 */
export function promptSettledBy(call: ToolCall, ev: PromptEvent): boolean {
  if (ev.subagent || !ev.toolName) return false;
  const post = ev.name === 'PostToolUse' || ev.name === 'PostToolUseFailure';
  if (!post && ev.name !== 'PreToolUse') return false;
  if (post && toolSignature({ name: ev.toolName, input: ev.toolInput }) === toolSignature(call)) return true;
  const alone = call.name === 'ExitPlanMode' || call.name === 'AskUserQuestion';
  if (!alone) return false;
  // The prompt's own PreToolUse came before it; only what follows counts.
  return post || ev.toolName !== call.name;
}

/** Questions and options a call carries at most (Claude Code allows 4 questions of 2–4 options). */
const QUESTIONS_MAX = 4;
const OPTIONS_MAX = 10;

/**
 * The questions of an AskUserQuestion call, or null for any other call. Its
 * permission prompt is answered by allowing it with { ...input, answers }, where
 * answers maps each question's text to the chosen label, labels joined by ", ",
 * or the text the user typed (Claude Code 2.1.312).
 */
export function askedQuestions(c: ToolCall): AskedQuestion[] | null {
  if (c.name !== 'AskUserQuestion' || !Array.isArray(c.input?.questions)) return null;
  const out: AskedQuestion[] = [];
  for (const q of (c.input.questions as unknown[]).slice(0, QUESTIONS_MAX)) {
    const o = q as { question?: unknown; header?: unknown; multiSelect?: unknown; options?: unknown } | null;
    if (typeof o?.question !== 'string' || !o.question.trim()) return null;
    const options = Array.isArray(o.options)
      ? (o.options as unknown[]).slice(0, OPTIONS_MAX).flatMap((x) => {
          const opt = x as { label?: unknown; description?: unknown } | null;
          return typeof opt?.label === 'string' && opt.label ? [{ label: opt.label, description: typeof opt.description === 'string' ? opt.description : '' }] : [];
        })
      : [];
    out.push({ question: o.question, header: typeof o.header === 'string' ? o.header : '', multiSelect: o.multiSelect === true, options });
  }
  return out.length ? out : null;
}

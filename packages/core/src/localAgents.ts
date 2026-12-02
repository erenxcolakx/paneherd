// Local agents: command line agents Paneherd has no built-in support for, run in
// a pane as plain terminals through the custom1..3 slots in agents.ts. The editor
// adds one from a preset or any executable, and stores it as three settings per
// slot (path, label, extra arguments).

import type { AgentId } from './agents.ts';

export const CUSTOM_AGENT_IDS = ['custom1', 'custom2', 'custom3'] as const satisfies readonly AgentId[];
export type CustomAgentId = (typeof CUSTOM_AGENT_IDS)[number];

export function isCustomAgentId(v: unknown): v is CustomAgentId {
  return typeof v === 'string' && (CUSTOM_AGENT_IDS as readonly string[]).includes(v);
}

export interface LocalAgentPreset {
  /** Product name; not translated. */
  label: string;
  /** Executable name looked for on PATH. */
  command: string;
  /** Arguments a new session starts with, which the user can change. */
  args: readonly string[];
  /** Where to install it. */
  url: string;
}

export const LOCAL_AGENT_PRESETS: readonly LocalAgentPreset[] = [
  { label: 'Aider', command: 'aider', args: [], url: 'https://aider.chat' },
  { label: 'Goose', command: 'goose', args: ['session'], url: 'https://block.github.io/goose' },
  { label: 'Crush', command: 'crush', args: [], url: 'https://github.com/charmbracelet/crush' },
  { label: 'Amp', command: 'amp', args: [], url: 'https://ampcode.com' },
  { label: 'Ollama', command: 'ollama', args: ['run', 'qwen2.5-coder'], url: 'https://ollama.com' },
  { label: 'LM Studio', command: 'lms', args: ['chat'], url: 'https://lmstudio.ai' },
];

/** The first slot with no executable set, or null when all three are taken. */
export function freeCustomSlot(pathOf: (id: CustomAgentId) => string | undefined): CustomAgentId | null {
  return CUSTOM_AGENT_IDS.find((id) => !pathOf(id)?.trim()) ?? null;
}

/** Arguments typed on one line: split on spaces, except inside "double" or 'single' quotes. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** The inverse of splitArgs, for showing stored arguments in an input box. */
export function joinArgs(args: readonly string[]): string {
  return args.map((a) => (a === '' || /[\s"']/.test(a) ? (a.includes('"') ? `'${a}'` : `"${a}"`) : a)).join(' ');
}

/** A label for an executable the user picked: its file name without the extension Windows adds. */
export function labelFromPath(file: string): string {
  const name = file.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? file;
  return name.replace(/\.(exe|cmd|bat|ps1|sh)$/i, '');
}

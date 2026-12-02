// A lesson from a review, kept where every agent reads it: one line in the
// repository's AGENTS.md (Codex, Antigravity, Copilot, OpenCode and others) and/or
// CLAUDE.md (Claude Code), under a "## Lessons" heading. The next session in any
// worktree of the branch starts with it, so the same mistake is not reviewed twice.

export const RULE_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;
export type RuleFile = (typeof RULE_FILES)[number];

export const LESSONS_HEADING = '## Lessons';
export const RULE_MAX = 300;

/** One line, no list marker, at most RULE_MAX characters; null when nothing is left. */
export function cleanRule(text: string): string | null {
  const flat = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-*•]\s+/, '')
    .trim();
  if (!flat) return null;
  return flat.length > RULE_MAX ? `${flat.slice(0, RULE_MAX - 1).trimEnd()}…` : flat;
}

/**
 * `content` (null for a file that does not exist yet) with `- rule` added at the end of
 * its Lessons section, which is made at the end of the file when there is none. The
 * file's line endings are kept. Unchanged when the rule is there already.
 */
export function addRule(content: string | null, rule: string): string {
  const nl = content?.includes('\r\n') ? '\r\n' : '\n';
  const line = `- ${rule}`;
  if (!content?.trim()) return [LESSONS_HEADING, '', line, ''].join(nl);
  const lines = content.split(/\r?\n/);
  if (lines.some((l) => l.trim() === line)) return content;
  const head = lines.findIndex((l) => l.trim() === LESSONS_HEADING);
  if (head < 0) {
    while (lines.length && lines.at(-1)!.trim() === '') lines.pop();
    return [...lines, '', LESSONS_HEADING, '', line, ''].join(nl);
  }
  // The section runs to the next heading of the same or a higher level.
  let end = lines.findIndex((l, i) => i > head && /^#{1,2}\s/.test(l));
  if (end < 0) end = lines.length;
  let at = end;
  while (at > head + 1 && lines[at - 1]!.trim() === '') at--;
  const body = at === head + 1 ? ['', line] : [line];
  // One blank line after the section, before the next heading or the end of the file.
  return [...lines.slice(0, at), ...body, '', ...lines.slice(end)].join(nl);
}

/** Whether a CLAUDE.md already pulls AGENTS.md in with an @-import, so a rule there would reach Claude twice. */
export function importsAgentsMd(claudeMd: string | null): boolean {
  return !!claudeMd && /^\s*@(\.\/)?AGENTS\.md\s*$/m.test(claudeMd);
}

/**
 * The files a new rule goes to unless the user picks otherwise: the ones the repository
 * has, but not CLAUDE.md when it imports AGENTS.md; both when it has neither.
 */
export function defaultRuleFiles(existing: Partial<Record<RuleFile, string | null>>): RuleFile[] {
  const has = RULE_FILES.filter((f) => typeof existing[f] === 'string');
  if (!has.length) return [...RULE_FILES];
  if (has.includes('AGENTS.md') && importsAgentsMd(existing['CLAUDE.md'] ?? null)) return ['AGENTS.md'];
  return has;
}

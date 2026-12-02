// A one-screen check of what makes every request bigger before any work starts, from local files only.
//
// Each rule cites Anthropic's or OpenAI's own documentation; none promises a saving, because no source
// measures one. Nothing here is sent anywhere.

export interface InstructionFile {
  path: string;
  kind: 'claude' | 'agents';
  lines: number;
  bytes: number;
}

export interface DietInput {
  instructionFiles: readonly InstructionFile[];
  /** MCP servers configured per file (`.mcp.json` and the like). */
  mcpServers: readonly { path: string; count: number }[];
  /** `ENABLE_TOOL_SEARCH=false` is set for Claude Code. */
  toolSearchOff: boolean;
}

export interface DietFinding {
  level: 'warn' | 'info';
  text: string;
  docs: string;
}

/** Claude Code's guidance for a CLAUDE.md. */
export const CLAUDE_MD_LINES = 200;
/** What Codex embeds of an AGENTS.md by default (`project_doc_max_bytes`). */
export const CODEX_AGENTS_BYTES = 32 * 1024;
/** More servers than this is worth a look even with tool search on. */
export const MCP_SERVERS_NOTE = 5;

const COSTS = 'https://code.claude.com/docs/en/costs';
const CODEX_AGENTS = 'https://developers.openai.com/codex/guides/agents-md';
const MCP = 'https://code.claude.com/docs/en/mcp';

export function auditTokenDiet(input: DietInput): DietFinding[] {
  const out: DietFinding[] = [];
  for (const f of input.instructionFiles) {
    if (f.kind === 'claude' && f.lines > CLAUDE_MD_LINES) {
      out.push({
        level: 'warn',
        text: `${f.path} is ${f.lines} lines. Claude Code reads it with every request; Anthropic suggests keeping it under ${CLAUDE_MD_LINES} lines and moving workflow-specific instructions into skills, which load on demand.`,
        docs: COSTS,
      });
    }
    if (f.kind === 'agents' && f.bytes > CODEX_AGENTS_BYTES) {
      out.push({
        level: 'warn',
        text: `${f.path} is ${Math.round(f.bytes / 1024)} KiB. Codex embeds at most ${CODEX_AGENTS_BYTES / 1024} KiB of project instructions by default, so the rest is not read.`,
        docs: CODEX_AGENTS,
      });
    }
  }
  const servers = input.mcpServers.reduce((n, s) => n + s.count, 0);
  if (input.toolSearchOff) {
    out.push({
      level: 'warn',
      text: `Tool search is turned off (ENABLE_TOOL_SEARCH=false), so the definition of every tool of ${servers} configured MCP server${servers === 1 ? '' : 's'} is sent with every request, and connecting or disconnecting a server changes the prompt cache.`,
      docs: MCP,
    });
  } else if (servers > MCP_SERVERS_NOTE) {
    out.push({
      level: 'info',
      text: `${servers} MCP servers are configured. Tool search keeps their tool definitions out of the prompt until used, but Anthropic still notes that command-line tools (gh, aws, gcloud) use less context than an MCP server.`,
      docs: COSTS,
    });
  }
  return out;
}

/** The findings as a short Markdown page. */
export function renderTokenDiet(findings: readonly DietFinding[], checked: readonly string[]): string {
  const lines = ['# Token diet', '', 'What makes each request larger before any work starts, from local files only. Nothing leaves this machine.', ''];
  if (!findings.length) lines.push('Nothing stands out: no instruction file over its documented size, and tool search is on.', '');
  for (const f of findings) lines.push(`- **${f.level === 'warn' ? 'Check' : 'Note'}**: ${f.text} ([docs](${f.docs}))`);
  if (findings.length) lines.push('');
  lines.push('## Looked at', '', ...(checked.length ? checked.map((c) => `- ${c}`) : ['- No instruction files or MCP configuration found in the open folders.']), '');
  return lines.join('\n');
}

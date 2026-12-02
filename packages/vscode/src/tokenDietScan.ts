// Reads the files the token diet check looks at: instruction files, MCP configuration and the one setting
// that turns tool search off. Everything is read locally and failures are skipped.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DietInput, InstructionFile } from '@paneherd/core';

const CLAUDE_FILES = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'];
const SETTINGS_FILES = [path.join('.claude', 'settings.json'), path.join('.claude', 'settings.local.json')];

async function text(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

function json(source: string | null): Record<string, unknown> | null {
  if (source === null) return null;
  try {
    const v: unknown = JSON.parse(source.replace(/^﻿/, ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The audit's input for the open folders and the user's own Claude Code folder, plus a line per file looked at. */
export async function scanTokenDiet(folders: readonly string[], claudeHome: string, env: NodeJS.ProcessEnv = process.env): Promise<{ input: DietInput; checked: string[] }> {
  const instructionFiles: InstructionFile[] = [];
  const mcpServers: { path: string; count: number }[] = [];
  const checked: string[] = [];
  let toolSearchOff = env.ENABLE_TOOL_SEARCH === 'false';

  const instruction = async (file: string, kind: InstructionFile['kind']) => {
    const body = await text(file);
    if (body === null) return;
    const lines = body === '' ? 0 : body.split(/\r\n|\n/).length - (/\n$/.test(body) ? 1 : 0);
    instructionFiles.push({ path: file, kind, lines, bytes: Buffer.byteLength(body, 'utf8') });
    checked.push(kind === 'claude' ? `${file} (${lines} lines)` : `${file} (${Math.round(Buffer.byteLength(body, 'utf8') / 1024) || '<1'} KiB)`);
  };
  const settings = async (file: string) => {
    const s = json(await text(file));
    if (!s) return;
    const e = s.env && typeof s.env === 'object' ? (s.env as Record<string, unknown>) : null;
    if (e && String(e.ENABLE_TOOL_SEARCH) === 'false') toolSearchOff = true;
  };

  await instruction(path.join(claudeHome, 'CLAUDE.md'), 'claude');
  await settings(path.join(claudeHome, 'settings.json'));
  for (const dir of folders) {
    for (const f of CLAUDE_FILES) await instruction(path.join(dir, f), 'claude');
    await instruction(path.join(dir, 'AGENTS.md'), 'agents');
    for (const f of SETTINGS_FILES) await settings(path.join(dir, f));
    const file = path.join(dir, '.mcp.json');
    const servers = json(await text(file))?.mcpServers;
    if (servers && typeof servers === 'object') {
      const count = Object.keys(servers).length;
      mcpServers.push({ path: file, count });
      checked.push(`${file} (${count} MCP server${count === 1 ? '' : 's'})`);
    }
  }
  if (toolSearchOff) checked.push('Tool search is off (ENABLE_TOOL_SEARCH=false)');
  return { input: { instructionFiles, mcpServers, toolSearchOff }, checked };
}

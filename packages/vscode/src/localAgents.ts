// Adding, changing and removing local agents (the custom1..3 slots) without
// editing settings by hand: a preset found on PATH or any executable, a name,
// and the arguments every new session starts with.

import * as vscode from 'vscode';
import {
  AGENT_LABELS,
  CUSTOM_AGENT_IDS,
  LOCAL_AGENT_PRESETS,
  findOnPath,
  freeCustomSlot,
  joinArgs,
  labelFromPath,
  splitArgs,
  type CustomAgentId,
  type LocalAgentPreset,
} from '@paneherd/core';

const t = vscode.l10n.t;

function config() {
  return vscode.workspace.getConfiguration('paneherd');
}

export interface LocalAgent {
  id: CustomAgentId;
  label: string;
  path: string;
  args: string[];
}

export function localAgent(id: CustomAgentId): LocalAgent | null {
  const path = config().get<string>(`${id}Path`)?.trim();
  if (!path) return null;
  const args = (config().get<unknown[]>(`${id}ExtraArgs`) ?? []).filter((a): a is string => typeof a === 'string');
  return { id, label: config().get<string>(`${id}Label`)?.trim() || AGENT_LABELS[id], path, args };
}

export function localAgents(): LocalAgent[] {
  return CUSTOM_AGENT_IDS.map(localAgent).filter((a): a is LocalAgent => a !== null);
}

const write = (id: CustomAgentId, key: 'Path' | 'Label' | 'ExtraArgs', value: unknown) =>
  config().update(`${id}${key}`, value, vscode.ConfigurationTarget.Global);

async function browseExecutable(): Promise<string | undefined> {
  const uris = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    openLabel: t('Use this agent'),
    filters: process.platform === 'win32' ? { [t('Programs')]: ['exe', 'cmd', 'bat'], [t('All files')]: ['*'] } : undefined,
  });
  return uris?.[0]?.fsPath;
}

function askLabel(value: string): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    title: t('Add local agent'),
    prompt: t('Name shown in the agent picker and on its panes'),
    value,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? null : t('Enter a name')),
  });
}

function askArgs(value: readonly string[], title: string): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    title,
    prompt: t('Arguments every new session starts with (optional). Use quotes for an argument with spaces.'),
    placeHolder: '--model ollama_chat/qwen2.5-coder',
    value: joinArgs(value),
    ignoreFocusOut: true,
  });
}

type PresetPick = vscode.QuickPickItem & { preset?: LocalAgentPreset; found?: string | null };

/** Walks the user through adding a local agent; the slot it was stored in, or undefined when cancelled. */
export async function addLocalAgent(): Promise<CustomAgentId | undefined> {
  const slot = freeCustomSlot((id) => config().get<string>(`${id}Path`));
  if (!slot) {
    const manage = t('Manage local agents');
    const pick = await vscode.window.showWarningMessage(t('All {0} local agent slots are in use. Remove one to add another.', CUSTOM_AGENT_IDS.length), manage);
    if (pick === manage) await vscode.commands.executeCommand('paneherd.manageLocalAgents');
    return undefined;
  }
  const taken = new Set(localAgents().map((a) => a.path.toLowerCase()));
  const presets: PresetPick[] = LOCAL_AGENT_PRESETS.map((preset) => {
    const found = findOnPath(preset.command, process.env, process.platform);
    return { preset, found, label: `${found ? '$(check)' : '$(circle-large-outline)'} ${preset.label}`, description: found ?? t('not installed'), detail: [preset.command, ...preset.args].join(' ') };
  }).filter((p) => !(p.found && taken.has(p.found.toLowerCase())));
  // Installed ones first, in the preset order.
  presets.sort((a, b) => Number(!a.found) - Number(!b.found));
  const browse: PresetPick = { label: `$(folder-opened) ${t('Browse for an executable…')}`, description: t('any command line agent') };
  const pick = await vscode.window.showQuickPick<PresetPick>([...presets, { label: '', kind: vscode.QuickPickItemKind.Separator }, browse], {
    title: t('Add local agent'),
    placeHolder: t('Pick an agent installed on this computer, or browse for its executable'),
    matchOnDescription: true,
  });
  if (!pick) return undefined;

  const preset = pick.preset;
  let file = pick.found ?? undefined;
  if (preset && !file) {
    const install = t('Open install page');
    const other = t('Browse…');
    const next = await vscode.window.showInformationMessage(t('{0} was not found on PATH. Install it, or point Paneherd at its executable.', preset.label), install, other);
    if (next === install) void vscode.env.openExternal(vscode.Uri.parse(preset.url));
    if (next !== other) return undefined;
  }
  file ??= await browseExecutable();
  if (!file) return undefined;

  const label = await askLabel(preset?.label ?? labelFromPath(file));
  if (label === undefined) return undefined;
  const args = await askArgs(preset?.args ?? [], t('Add local agent'));
  if (args === undefined) return undefined;

  await write(slot, 'Path', file);
  await write(slot, 'Label', label.trim());
  await write(slot, 'ExtraArgs', splitArgs(args));
  return slot;
}

/** Lists the local agents to start, change or remove one; returns the slot of an agent added from here. */
export async function manageLocalAgents(): Promise<CustomAgentId | undefined> {
  type AgentPick = vscode.QuickPickItem & { agent?: LocalAgent };
  const items: AgentPick[] = localAgents().map((agent) => ({
    agent,
    label: `$(terminal) ${agent.label}`,
    description: agent.path,
    detail: agent.args.length ? joinArgs(agent.args) : undefined,
  }));
  const canAdd = freeCustomSlot((id) => config().get<string>(`${id}Path`)) !== null;
  if (canAdd) items.push({ label: `$(add) ${t('Add local agent…')}` });
  const pick = items.length === 1 && !items[0]!.agent ? items[0] : await vscode.window.showQuickPick(items, { title: t('Local agents'), placeHolder: t('Pick an agent to change or remove') });
  if (!pick) return undefined;
  if (!pick.agent) return addLocalAgent();

  const agent = pick.agent;
  const actions = {
    open: `$(play) ${t('New session')}`,
    rename: `$(edit) ${t('Rename')}`,
    args: `$(symbol-parameter) ${t('Change arguments')}`,
    path: `$(file) ${t('Change executable')}`,
    remove: `$(trash) ${t('Remove')}`,
  };
  const action = await vscode.window.showQuickPick(Object.values(actions), { title: agent.label, placeHolder: agent.path });
  switch (action) {
    case actions.open:
      await vscode.commands.executeCommand('paneherd.newSession', { agent: agent.id });
      return undefined;
    case actions.rename: {
      const label = await askLabel(agent.label);
      if (label !== undefined) await write(agent.id, 'Label', label.trim());
      return undefined;
    }
    case actions.args: {
      const args = await askArgs(agent.args, agent.label);
      if (args !== undefined) await write(agent.id, 'ExtraArgs', splitArgs(args));
      return undefined;
    }
    case actions.path: {
      const file = await browseExecutable();
      if (file) await write(agent.id, 'Path', file);
      return undefined;
    }
    case actions.remove: {
      const remove = t('Remove');
      const sure = await vscode.window.showWarningMessage(t('Remove {0} from Paneherd? Its open panes keep running.', agent.label), { modal: true }, remove);
      if (sure !== remove) return undefined;
      await write(agent.id, 'Path', undefined);
      await write(agent.id, 'Label', undefined);
      await write(agent.id, 'ExtraArgs', undefined);
      return undefined;
    }
  }
  return undefined;
}

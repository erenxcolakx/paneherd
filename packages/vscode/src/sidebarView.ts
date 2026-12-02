// Sidebar webview: usage limits, permission requests, open panes with their
// status and alarms, saved sessions, broadcast box and task queue.

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { AgentId, AlarmKind, PlanEstimate, CodexLimits, ContentHit, CopilotQuota, PaneColorId, PaneIconId, PaneState, SidebarAppearance, UsageLimits } from '@paneherd/core';
import type { InboxDecision } from './permissionInbox.ts';

export interface SidebarPane {
  key: string;
  agent: AgentId;
  title: string;
  /** What the user chose for the pane; the title above already shows a chosen name. */
  style: { name: string | null; color: PaneColorId | null; icon: PaneIconId | null };
  /** The terminal tab differs from `style` until the pane restarts. */
  styleWaitsForRestart: boolean;
  project: string;
  cwd: string;
  state: PaneState;
  attention: boolean;
  message: string | null;
  tracked: boolean;
  alarm: { kind: AlarmKind; text: string } | null;
  /** What it did while the user was not looking (core describeAway); `seen` once they looked again. */
  away: { line: string; detail: string[]; seen: boolean } | null;
  /** The Claude Code profile it runs under; null for the default one. */
  profile: string | null;
  /** Queued prompts this pane may take. */
  queued: number;
  /** Estimated percentage points of the 5-hour session limit this pane's session used, or null when unknown. */
  usageShare: number | null;
  /** When this session's prompt cache runs out (ms) and what a request after that costs in points of the 5-hour limit; null when unknown. */
  cache: { expiresAt: number; coldPercent: number | null; hitRatio: number | null; missCause: string | null } | null;
  /** How full the context window is once it is large (50% and up), and whether compacting is worth suggesting now. */
  context: { usedPercent: number; advise: boolean } | null;
  /** A pane waiting in its own worktree that has something to merge: ahead by `commits`, with `changes` files not committed. */
  merge: { kind: 'ready' | 'uncommitted' | 'testsFailed'; commits: number; changes: number; testsPassed: boolean | null; testsChanged: number } | null;
  /** This pane leads a session: the panes whose `leadOf` is its key work for it. */
  isLead: boolean;
  /** The lead this pane is a worker for, or null; the list puts workers right after their lead. */
  leadOf: string | null;
}

export interface SidebarTask {
  id: string;
  text: string;
  /** Titles of the panes that may take it; empty once they all closed. */
  targets: string[];
  state: 'waiting' | 'sending' | 'failed';
  /** While sending, or after it failed: the pane it was typed into. */
  pane: string | null;
  /** A prompt left for later that has not reached its time: when it starts (ms). */
  startsAt: number | null;
}

export interface SidebarPermission {
  id: string;
  paneKey: string;
  title: string;
  project: string;
  tool: string;
  detail: string | null;
  conflict: string | null;
  /** Claude offered "don't ask again" rules for this call; for a plan, it can be approved with edits auto-accepted. */
  canAlways: boolean;
  since: number;
  /** A plan to approve (ExitPlanMode), in Markdown, cut at PLAN_TEXT_MAX. */
  plan?: string;
  /** A lead's plan: what it may cost, from the workers it lists (core planCost). */
  planCost?: PlanEstimate;
}

export interface SidebarSession {
  id: string;
  agent: AgentId;
  title: string | null;
  lastPrompt: string | null;
  project: string;
  cwd: string;
  mtime: number;
  cwdExists: boolean;
  openPaneKey: string | null;
  maybeActiveElsewhere: boolean;
}

export interface SidebarState {
  appearance: SidebarAppearance;
  /** What a pane's style editor offers. */
  styleOptions: { colors: { id: PaneColorId; css: string }[]; icons: PaneIconId[] };
  /** The agents a new session can run, and the one the picker starts on. */
  /** `local`: one the user added (custom1..3), which the picker offers to manage. */
  agents: { id: AgentId; label: string; local: boolean }[];
  /** Claude Code profiles (paneherd.claudeProfiles), offered next to Claude Code. */
  profiles: string[];
  defaultAgent: AgentId;
  plan: 'free' | 'pro';
  licensee: string | null;
  /** When a running Pro trial ends (epoch ms); null otherwise. */
  trialEndsAt: number | null;
  /** The one-time trial is still on offer. */
  canStartTrial: boolean;
  panes: SidebarPane[];
  /** Where new panes open (paneherd.terminal). */
  terminal: 'native' | 'paneherd';
  sessions: SidebarSession[];
  folders: string[];
  restorable: number;
  problem: string | null;
  permissions: SidebarPermission[];
  /** Free plan and a supported pane waits for permission: show what Pro would do here. */
  permissionLocked: boolean;
  /** Null when the usage display is turned off. */
  usage: {
    limits: UsageLimits | null;
    /** Claude session (5 h) at the recent pace; from transcripts, or from % samples when there is no local spend. */
    forecast: { usedPercent: number; perHour: number; limitAt: number | null; atReset: number | null } | null;
    /** Claude week, from how fast the reported % has risen. */
    weekForecast: { usedPercent: number; perHour: number; limitAt: number | null; atReset: number | null } | null;
    /** One entry per Codex window, same order as `codex.windows`. */
    codexForecasts: ({ usedPercent: number; perHour: number; limitAt: number | null; atReset: number | null } | null)[];
    /** Copilot premium requests, from successive quota readings. */
    copilotForecast: { usedPercent: number; perHour: number; limitAt: number | null; atReset: number | null } | null;
    /** Free plan and a forecast exists: show what Pro would add here. */
    forecastLocked: boolean;
    note: string | null;
    /** Codex's limits, from its session logs; null when none are recent. */
    codex: CodexLimits | null;
    /** Copilot's allowance; null while no Copilot pane is open and GitHub is not connected. */
    copilot: { connected: boolean; quota: CopilotQuota | null; none: boolean } | null;
  } | null;
  /** `enabled` is false on the free plan, where queueing offers Pro instead. */
  /** Ask before a broadcast reaches panes whose prompt cache has run out (`paneherd.warnColdCacheOnSend`). */
  warnColdSend: boolean;
  /** `holdUntil`: Claude's 5-hour limit is used up and the queue waits for it to reset (ms); null otherwise. */
  queue: { enabled: boolean; paused: boolean; holdUntil: number | null; tasks: SidebarTask[] };
  /** Show the tour of what the sidebar does: once after install, and when asked for. */
  tour: boolean;
}

export interface SidebarContentMatch {
  session: SidebarSession;
  hitCount: number;
  hits: ContentHit[];
}

/** Replies to a content search, tagged with the `seq` the webview sent so stale ones are dropped. */
export type ContentSearchReply =
  | { t: 'contentProgress'; seq: number; done: number; total: number }
  | { t: 'contentResults'; seq: number; matches: SidebarContentMatch[]; truncated: boolean }
  | { t: 'contentError'; seq: number; message: string };

/** Messages to the webview other than its state. */
export type SidebarReply = ContentSearchReply | { t: 'pickAgent'; agent: AgentId };

export type SidebarMessage =
  | { t: 'ready' }
  | { t: 'leadSpill'; key: string; on: boolean }
  | { t: 'searchContent'; q: string; seq: number }
  | { t: 'new'; cwd?: string; agent?: AgentId; worktree?: boolean; profile?: string }
  | { t: 'style'; key: string; name: string | null; color: string | null; icon: string | null }
  | { t: 'open'; sessionId: string; cwd: string; title: string | null; agent?: AgentId }
  | { t: 'focus'; key: string }
  | { t: 'close'; key: string }
  | { t: 'restart'; key: string }
  | { t: 'handoff'; key: string }
  | { t: 'broadcast'; keys: string[]; text: string }
  | { t: 'queue'; keys: string[]; text: string }
  | { t: 'unqueue'; id: string }
  | { t: 'pauseQueue'; paused: boolean }
  | { t: 'arrange' }
  /** Where new panes open: a VS Code terminal or Paneherd's own. */
  | { t: 'terminal'; kind: 'native' | 'paneherd' }
  | { t: 'nextWaiting' }
  | { t: 'refresh' }
  | { t: 'restore' }
  | { t: 'license' }
  | { t: 'upgrade'; from?: string }
  | { t: 'startTrial' }
  | { t: 'connectCopilot' }
  | { t: 'settings' }
  | { t: 'addAgent' }
  | { t: 'manageAgents' }
  | { t: 'permission'; id: string; decision: InboxDecision }
  /** Send a plan back with a note on what to change, asked for in an input box. */
  | { t: 'revisePlan'; id: string }
  | { t: 'pairPhone' }
  /** The tour was finished or skipped. */
  | { t: 'tourDone' };

function isMessage(m: unknown): m is SidebarMessage {
  return Boolean(m && typeof m === 'object' && typeof (m as { t?: unknown }).t === 'string');
}

export class SidebarView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly id = 'paneherd.sidebar';
  #view: vscode.WebviewView | null = null;
  #state: SidebarState | null = null;
  #badge = 0;
  #badgeTooltip = '';
  readonly #disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly strings: () => Record<string, string>,
    private readonly onMessage: (m: SidebarMessage) => void,
  ) {}

  dispose(): void {
    for (const d of this.#disposables) d.dispose();
  }

  get visible(): boolean {
    return Boolean(this.#view?.visible);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.#view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.#html(view.webview, media);
    this.#disposables.push(
      view.webview.onDidReceiveMessage((m: unknown) => {
        if (isMessage(m)) this.onMessage(m);
      }),
      view.onDidChangeVisibility(() => {
        if (view.visible) this.onMessage({ t: 'refresh' });
      }),
      view.onDidDispose(() => {
        this.#view = null;
      }),
    );
    this.#applyBadge();
  }

  update(state: SidebarState): void {
    this.#state = state;
    void this.#view?.webview.postMessage({ t: 'state', state, strings: this.strings() });
  }

  reply(m: SidebarReply): void {
    void this.#view?.webview.postMessage(m);
  }

  /** Re-send the last state (the webview asks after it loads). */
  resend(): void {
    if (this.#state) this.update(this.#state);
  }

  setBadge(count: number, tooltip: string): void {
    this.#badge = count;
    this.#badgeTooltip = tooltip;
    this.#applyBadge();
  }

  #applyBadge(): void {
    if (this.#view) this.#view.badge = this.#badge ? { value: this.#badge, tooltip: this.#badgeTooltip } : undefined;
  }

  #html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'sidebar.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'sidebar.js'));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource}`,
    ].join('; ');
    return `<!doctype html>
<html lang="${vscode.env.language}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

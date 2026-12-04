import * as vscode from 'vscode';
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import {
  AGENTS,
  AGENT_IDS,
  AGENT_LABELS,
  COMPANION_PORTS,
  ACTIVATE_URI_PATH,
  FOCUS_URI_PATH,
  FileWrites,
  LICENSE_PUBLIC_KEY_PEM,
  PANE_COLORS,
  PANE_ICONS,
  PANE_STATES,
  SessionIndex,
  askedQuestions,
  clipPlan,
  proposedPlan,
  bundledCodex,
  clipText,
  isAgentId,
  isCustomAgentId,
  CUSTOM_AGENT_IDS,
  parseAppearance,
  parseHookEndpoint,
  parsePaneRecords,
  parsePaneStyle,
  resolveAgent,
  sameStyle,
  claudeConfigDir,
  claudeProjectsDir,
  describeAway,
  describeFinding,
  describeToolCall,
  fileKey,
  findCurl,
  findOwnStatusLine,
  readMeterReport,
  writeMeterReport,
  formatPairingCode,
  REMOTE_PAGE_URL,
  REMOTE_RELAY_URL,
  forecastSession,
  groupUnderLeads,
  planCost,
  awayFor,
  awaySummary,
  nextClockTime,
  type AwaySummary,
  spillable,
  CODEX_ROOM_BELOW,
  CODEX_PERMISSION_WAIT_S,
  type QuotaView,
  planWorkers,
  type PlanEstimate,
  CodexLimitsReader,
  HistoryReader,
  codexSessionsDir,
  findCodexRollout,
  readCodexContext,
  readCodexReviewer,
  fetchCopilotQuota,
  fetchClaudeUsage,
  readClaudeOAuthToken,
  SESSION_WINDOW_MS,
  QUEUE_HOLD_PERCENT,
  limitHoldUntil,
  TRIAL_DAYS,
  TranscriptSpend,
  coldCostPercent,
  readCacheClock,
  parsePromptCache,
  auditTokenDiet,
  renderTokenDiet,
  parseContextFill,
  shouldAdviseCompact,
  CONTEXT_SHOW_PERCENT,
  type ContextFill,
  mergeReadiness,
  testsTouched,
  withReportedCache,
  type ReportedCache,
  UsagePace,
  addTrialCount,
  parseTrialStats,
  trialHighlights,
  verifyLicenseKey,
  parseUsageLimits,
  PaneBudget,
  preToolUseAskOutput,
  QUESTION_TEXT_MAX,
  writtenFile,
  type AgentId,
  type Alarm,
  type CodexLimits,
  type CopilotQuota,
  type CompanionLaunch,
  type CompanionPermission,
  type CompanionWindow,
  type HistoryReply,
  type PaneStyle,
  type HookEvent,
  type LicenseError,
  type PaneState,
  type SessionForecast,
  type SessionSummary,
  type ToolCall,
  type TrialCount,
  type TrialStats,
  type UsageLimits,
  type WindowForecast,
  renderPaneStatusLine,
} from '@paneherd/core';
import { HookServer, type HookReply } from './hookServer.ts';
import { CompanionServer } from './companionServer.ts';
import { CompanionAuthStore } from './companionAuth.ts';
import { RemoteDevices } from './remoteDevices.ts';
import { RemoteHub } from './remoteHub.ts';
import { PhoneNotifier } from './phoneNotify.ts';
import { alertsOn, playSound, soundWanted, SoundGate, SOUND_SETTINGS, toggleAlerts, type Alerts, type SoundSetting } from './sound.ts';
import { promptWithImages, savePhoneImages } from './phoneImages.ts';
import type { RemoteImage } from './remoteLink.ts';
import { PermissionInbox, type InboxDecision } from './permissionInbox.ts';
import { LicenseStore } from './licenseStore.ts';
import { branchFiles, cleanupWorktree, copyIncluded, createWorktree, git, gitRoot, listWorktrees, worktreePort, worktreeState } from './worktreeGit.ts';
import { buildFreshStartBrief, buildHandoffBrief, shouldOfferHandoff } from './handoff.ts';
import { scanTokenDiet } from './tokenDietScan.ts';
import { pickWorktreeBase, registerWorktreeUi } from './worktreeUi.ts';
import { registerLandQueue } from './landQueue.ts';
import { CrossReviews, reviewNote } from './crossReview.ts';
import { Orchestrator, capsFrom, tiersFrom, type StoredLead } from './orchestrator.ts';
import { isPaneherdWorktree, worktreeRepoRoot } from './worktreePaths.ts';
import { PaneManager, type OpenRequest, type Pane } from './paneManager.ts';
import type { SurfaceBadge } from './paneSurface.ts';
import { WebSurfaceHost } from './webSurface.ts';
import { addLocalAgent, localAgent, manageLocalAgents } from './localAgents.ts';
import { PaneHookFiles } from './paneHooks.ts';
import { SidebarView, type SidebarMessage, type SidebarPane, type SidebarSession, type SidebarState } from './sidebarView.ts';
import { TaskQueue } from './taskQueue.ts';
import { parseStoredTasks } from './queueStore.ts';
import {
  CLAUDE_CODE_EXTENSION_ID,
  CLAUDE_CODE_INSTALL_URL,
  CODEX_EXTENSION_ID,
  CODEX_INSTALL_URL,
  COMPANION_URL,
  COPILOT_INSTALL_URL,
  CURSOR_INSTALL_URL,
  OPENCODE_INSTALL_URL,
  QWEN_INSTALL_URL,
  DROID_INSTALL_URL,
  GEMINI_INSTALL_URL,
  ANTIGRAVITY_INSTALL_URL,
  PURCHASE_URL,
  purchaseUrl,
  reviewUrl,
  type PurchaseSource,
} from './product.ts';
import { noteAnswer, noteAsked, noteTurn, parseReviewState, shouldAsk, type ReviewAnswer, type ReviewState } from './reviewPrompt.ts';
import { notePermissionPrompt, parseTrialOffer } from './trialOffer.ts';
import type { ColumnsSetting } from './layout.ts';

const t = vscode.l10n.t;
/** Panes open last time, offered for reopening with --resume. */
const SAVED_PANES_KEY = 'paneherd.savedPanes';
/** The live panes, picked up again when the extension restarts while their processes run on (paneRecord.ts). */
const LIVE_PANES_KEY = 'paneherd.livePanes';
const QUEUE_KEY = 'paneherd.queue';
/** Lead sessions and their workers (orchestrator.ts). */
const LEADS_KEY = 'paneherd.leads';
/** The hook server's port and token, which those panes' hooks post to. */
const HOOK_ENDPOINT_KEY = 'paneherd.hookEndpoint';
/** How long after activation a terminal VS Code reconnects can still claim its pane. */
const ADOPT_WAIT_MS = 30_000;
const SIDEBAR_SHOWN_KEY = 'paneherd.sidebarShown';
/** 'show' while the sidebar tour is to be shown, 'done' once it was finished or skipped. */
const TOUR_KEY = 'paneherd.tour';
/** Last usage report, as Claude sent it: { rateLimits, observedAt }. The limits are the account's, so global. */
const USAGE_KEY = 'paneherd.usageLimits';
/** Successive used-% readings for pace forecasts on windows without local token spend (week, Codex, Copilot). */
const USAGE_PACE_KEY = 'paneherd.usagePace';
/** True once the user connected GitHub for Copilot's allowance; nothing is asked of GitHub before. */
const COPILOT_CONNECTED_KEY = 'paneherd.copilotQuotaConnected';
/** The scope the Copilot editor extensions sign in with. */
const GITHUB_SCOPES = ['user:email'];
const COPILOT_REFRESH_MS = 5 * 60_000;
/** How often Anthropic is asked for Claude's usage once paneherd.liveClaudeUsage is on, and how long a failed ask waits. */
const LIVE_USAGE_REFRESH_MS = 60_000;
const LIVE_USAGE_RETRY_MS = 5 * 60_000;
const ACTIVE_ELSEWHERE_MS = 2 * 60 * 1000;
/** What Pro did while the trial ran (trialStats.ts). This computer's own: not synced, never sent. */
const TRIAL_STATS_KEY = 'paneherd.trialStats';
const SESSION_REFRESH_MS = 15_000;
/** How much real use there has been, for the one-time review prompt (reviewPrompt.ts). This computer's own: not synced, never sent. */
const REVIEW_KEY = 'paneherd.reviewPrompt';
/** Whether the free Pro trial was offered at a permission prompt (trialOffer.ts). This computer's own: not synced, never sent. */
const TRIAL_OFFER_KEY = 'paneherd.trialOffer';

interface SavedPane {
  sessionId: string;
  cwd: string;
  title: string | null;
  /** Absent in lists saved before Codex support: Claude Code. */
  agent?: AgentId;
  style?: PaneStyle;
}

/** Returned from activate() for integration tests. */
export interface PaneherdApi {
  panes: PaneManager;
  license: LicenseStore;
  inbox: PermissionInbox;
  queue: TaskQueue;
  companion: CompanionServer;
  usage(): UsageLimits | null;
  forecast(): SessionForecast | null;
  /** What the sidebar shows now. */
  state(): SidebarState;
  hookPort: number;
  storageDir: string;
  stateLabel(state: PaneState): string;
  statusBarText(): string;
  /** Puts the sidebar tour away, as Skip does (the screenshot runs start on a fresh profile). */
  endTour(): Promise<void>;
  /** Lists only the sessions of this folder (the screenshot runs, which use the real Claude history). */
  onlySessionsIn(folder: string): void;
  /** Reads Codex's limits from its session logs now. */
  refreshCodexLimits(): Promise<void>;
  /** As if the user came back to the window after `awayMs`: the summary shown, or null. */
  cameBack(awayMs: number): string | null;
}

function config() {
  return vscode.workspace.getConfiguration('paneherd');
}

const sameFolder = (a: string, b: string) =>
  process.platform === 'linux' ? path.normalize(a) === path.normalize(b) : path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

/**
 * Claude Code account profiles from `paneherd.claudeProfiles`: a name and the folder a pane
 * of that profile runs Claude Code with, as CLAUDE_CONFIG_DIR. Each folder keeps its own
 * sign-in, settings and conversations; Claude Code signs in there the first time.
 */
function claudeProfiles(): Map<string, string> {
  const raw = config().get<Record<string, unknown>>('claudeProfiles') ?? {};
  const out = new Map<string, string>();
  for (const [name, dir] of Object.entries(raw)) {
    if (!name.trim() || typeof dir !== 'string' || !dir.trim()) continue;
    const full = path.resolve(dir.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
    // The default folder is no profile of its own.
    if (!sameFolder(full, claudeConfigDir())) out.set(name.trim(), full);
  }
  return out;
}

/** The profile a Claude Code pane runs under, or null for the default one. */
function profileOf(p: Pane): string | null {
  const dir = p.agent === 'claude' ? p.extra?.env.CLAUDE_CONFIG_DIR : undefined;
  if (!dir) return null;
  for (const [name, d] of claudeProfiles()) if (sameFolder(d, dir)) return name;
  return path.basename(dir);
}

/** Every folder Claude Code keeps conversations in: the default one's, then each profile's. */
const projectsDirs = (): string[] => [claudeProjectsDir(), ...[...claudeProfiles().values()].map((d) => path.join(d, 'projects'))];

/** The request with `args` after the pane's own arguments. */
function withArgs(req: OpenRequest, args: readonly string[]): OpenRequest {
  const extra = req.extra;
  return {
    ...req,
    extra: async (key) => {
      const own = extra ? await extra(key) : { args: [], env: {} };
      return { ...own, args: [...own.args, ...args] };
    },
  };
}

/** The request with `env` added to the pane's own environment; what the request set itself wins. */
function withEnv(req: OpenRequest, env: Record<string, string>): OpenRequest {
  const extra = req.extra;
  return {
    ...req,
    extra: async (key) => {
      const own = extra ? await extra(key) : { args: [], env: {} };
      return { ...own, env: { ...env, ...own.env } };
    },
  };
}

/** Per agent: its settings, where to get it, and an editor extension that may ship its binary. */
const AGENT_SETTINGS: Readonly<Record<AgentId, { path: string; args: string; installUrl: string; bundled?: { extension: string; files(extensionPath: string): string[] } }>> = {
  claude: {
    path: 'claudePath',
    args: 'extraArgs',
    installUrl: CLAUDE_CODE_INSTALL_URL,
    bundled: { extension: CLAUDE_CODE_EXTENSION_ID, files: (p) => [path.join(p, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude')] },
  },
  codex: {
    path: 'codexPath',
    args: 'codexExtraArgs',
    installUrl: CODEX_INSTALL_URL,
    bundled: { extension: CODEX_EXTENSION_ID, files: (p) => bundledCodex(p, process.platform, process.arch) },
  },
  copilot: { path: 'copilotPath', args: 'copilotExtraArgs', installUrl: COPILOT_INSTALL_URL },
  gemini: { path: 'geminiPath', args: 'geminiExtraArgs', installUrl: GEMINI_INSTALL_URL },
  antigravity: { path: 'antigravityPath', args: 'antigravityExtraArgs', installUrl: ANTIGRAVITY_INSTALL_URL },
  cursor: { path: 'cursorPath', args: 'cursorExtraArgs', installUrl: CURSOR_INSTALL_URL },
  opencode: { path: 'opencodePath', args: 'opencodeExtraArgs', installUrl: OPENCODE_INSTALL_URL },
  qwen: { path: 'qwenPath', args: 'qwenExtraArgs', installUrl: QWEN_INSTALL_URL },
  droid: { path: 'droidPath', args: 'droidExtraArgs', installUrl: DROID_INSTALL_URL },
  custom1: { path: 'custom1Path', args: 'custom1ExtraArgs', installUrl: '' },
  custom2: { path: 'custom2Path', args: 'custom2ExtraArgs', installUrl: '' },
  custom3: { path: 'custom3Path', args: 'custom3ExtraArgs', installUrl: '' },
};

/** The agent's name, or for a local agent the one the user gave it. */
function agentLabel(id: AgentId): string {
  return (isCustomAgentId(id) && localAgent(id)?.label) || AGENT_LABELS[id];
}

/** The command that opens a new pane running this agent ('claude' uses paneherd.newSession). */
function newSessionCommand(agent: Exclude<AgentId, 'claude'>): string {
  return `paneherd.new${agent[0]!.toUpperCase()}${agent.slice(1)}Session`;
}

/** Each folder once, the first spelling kept: on Windows and macOS other letter case is the same folder. */
function uniqueFolders(list: readonly string[]): string[] {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  const seen = new Set<string>();
  return list.filter((f) => {
    const k = fold ? path.normalize(f).toLowerCase() : path.normalize(f);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function baseName(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
}

function stateLabel(state: PaneState): string {
  switch (state) {
    case 'starting':
      return t('Starting');
    case 'ready':
      return t('Ready');
    case 'working':
      return t('Working');
    case 'permission':
      return t('Needs permission');
    case 'question':
      return t('Has a question');
    case 'finished':
      return t('Your turn');
    case 'exited':
      return t('Ended');
  }
}

/** The status chip in the header of a pane in Paneherd's own terminal; none for an agent Paneherd cannot follow. */
function paneBadge(p: Pane): SurfaceBadge | null {
  if (p.status.state === 'exited') return { label: stateLabel('exited'), tone: 'muted' };
  if (!p.tracked || !AGENTS[p.agent].reportsStatus) return null;
  const alarm = p.activity.alarm;
  if (alarm) {
    const label = alarm.kind === 'loop' ? t('Loop') : alarm.kind === 'failing' ? t('Failing') : t('Stalled');
    return { label, tone: alarm.kind === 'stalled' ? 'warn' : 'err' };
  }
  const label = stateLabel(p.status.state);
  switch (p.status.state) {
    case 'working':
      return { label, tone: 'busy' };
    case 'permission':
    case 'question':
      return { label, tone: 'warn' };
    case 'ready':
    case 'finished':
      return { label, tone: 'ok' };
    default:
      return { label, tone: 'muted' };
  }
}

function minutesAgo(ms: number, now: number): string {
  const min = Math.floor((now - ms) / 60_000);
  return min < 1 ? t('just now') : t('{0} min ago', min);
}

function awayOf(p: Pane): SidebarPane['away'] {
  const text = describeAway(p.away, t, (kind) => describeFinding({ kind }, t));
  return text ? { ...text, seen: p.away?.seenAt != null } : null;
}

function alarmText(a: Alarm): string {
  switch (a.kind) {
    case 'loop':
      return t('Repeating the same {0} call ({1}×)', a.tool ?? '?', a.count);
    case 'failing':
      return t('{0} tool calls failed in a row', a.count);
    case 'stalled':
      return t('No activity since {0}', new Date(a.since).toLocaleTimeString(vscode.env.language, { hour: '2-digit', minute: '2-digit' }));
  }
}

function colorName(id: (typeof PANE_COLORS)[number]['id']): string {
  switch (id) {
    case 'blue':
      return t('Blue');
    case 'cyan':
      return t('Cyan');
    case 'green':
      return t('Green');
    case 'yellow':
      return t('Yellow');
    case 'red':
      return t('Red');
    case 'magenta':
      return t('Purple');
    case 'pink':
      return t('Pink');
    case 'lime':
      return t('Lime');
  }
}

function uiStrings(): Record<string, string> {
  return {
    ...Object.fromEntries(PANE_STATES.map((s) => [`state.${s}`, stateLabel(s)])),
    newSession: t('New session'),
    newSessionIn: t('New session in…'),
    browse: t('Browse…'),
    panes: t('Open panes'),
    waitingCount: t('{0} waiting'),
    nextWaitingTip: t('Go to the next pane that needs you'),
    noPanes: t('No panes yet. Start a new session or resume one below.'),
    noPrompts: t('No prompts waiting'),
    sessions: t('Sessions'),
    sessionsAgent: t('Agent'),
    sessionsProject: t('Filter by project'),
    allProjects: t('All projects'),
    projectsCount: t('{0} projects'),
    clearProjects: t('Clear'),
    allAgents: t('All agents'),
    search: t('Search titles and conversations'),
    contentSearching: t('Searching conversations… {0}/{1}'),
    contentFound: t('Found in {0} conversations'),
    contentNone: t('Not found in any conversation'),
    contentTruncated: t('Showing the {0} most recent conversations'),
    contentMore: t('+{0} more'),
    contentFailed: t('Conversation search failed: {0}'),
    you: t('You'),
    claude: t('Claude'),
    untitled: t('(untitled)'),
    refresh: t('Refresh'),
    arrange: t('Arrange grid'),
    terminal: t('Terminal'),
    terminalTip: t("Where panes open: a VS Code terminal, or Paneherd's own terminal with the pane's status in its border"),
    'terminal.native': t('VS Code'),
    'terminal.paneherd': 'Paneherd',
    focus: t('Show'),
    close: t('Close'),
    confirmClose: t('Close?'),
    restart: t('Restart'),
    handoff: t('Hand over'),
    handoffTip: t("Continue this pane's work in another agent"),
    worktree: t('Own git worktree'),
    worktreeTip: t('Start the session in a new git worktree on its own branch, so agents in the same repository cannot overwrite each other'),
    profileTip: t('Runs Claude Code under the profile {0}: its own sign-in, settings and conversations. Its usage is not in the limits above.'),
    inGrid: t('in grid'),
    activeElsewhere: t('may be open elsewhere'),
    activeElsewhereWarning: t('Updated in the last 2 minutes; it may be open in another window. Running one session in two places mixes up the conversation.'),
    openAnyway: t('Open anyway'),
    folderMissing: t('folder missing'),
    broadcastPlaceholder: t('Send to selected panes (Enter sends, Ctrl+Enter queues, Shift+Enter new line)'),
    send: t('Send'),
    selectAll: t('All'),
    selectPanes: t('Select panes first'),
    sentTo: t('Sent to {0} panes'),
    queue: t('Queue'),
    queueTitle: t('The first selected pane to end its turn takes it (Ctrl+Enter)'),
    queuedOne: t('Queued'),
    queuedFor: t('Queued for the first free of {0} panes'),
    queueHead: t('Queued prompts'),
    queueAnyOf: t('first free of {0} panes'),
    queueNoPane: t('its panes are closed'),
    queueSending: t('typing into {0}…'),
    queueFailed: t('{0} did not take it'),
    queuePaused: t('paused'),
    queueHeld: t('waiting for the 5-hour limit, resumes {0}'),
    queueStartsAt: t('starts at {0}'),
    queuedCount: t('{0} queued'),
    pause: t('Pause'),
    resume: t('Resume'),
    remove: t('Remove'),
    proOnly: t('Pro'),
    upgrade: t('Upgrade'),
    startTrial: t('Try Pro free for {0} days', TRIAL_DAYS),
    startTrialShort: t('Try Pro free'),
    trialDaysLeft: t('trial: {0} days left'),
    trialDayLeft: t('trial: last day'),
    enterLicense: t('Enter license key'),
    planFree: t('Free plan'),
    planPro: t('Pro'),
    restore: t('Reopen {0} sessions from last time'),
    statusUnavailable: t('Status unavailable: curl was not found'),
    openSettings: t('Open settings'),
    justNow: t('just now'),
    minutesAgo: t('{0} min ago'),
    hoursAgo: t('{0} h ago'),
    usageSession: t('Session (5 h)'),
    usageWeek: t('Week'),
    usagePremium: t('Premium requests'),
    usageCount: t('{0} of {1}'),
    copilotConnectNote: t("See Copilot's premium requests, using your VS Code GitHub sign-in."),
    copilotConnect: t('Connect GitHub'),
    copilotPending: t('Asking GitHub…'),
    copilotNone: t('GitHub reports no premium request allowance for this account.'),
    copilotUnlimited: t('Unlimited premium requests'),
    usageMonth: t('Month'),
    usageHours: t('{0} h window'),
    usageDays: t('{0}-day window'),
    usageResetsIn: t('resets in {0}'),
    usageResetsAt: t('resets {0}'),
    usageReset: t('has reset since'),
    usageUpdated: t('Updated {0}'),
    usageAgedTip: t('From the last reply; usage may have changed since.'),
    forecastLimit: t('At this pace, the limit is reached in {0} ({1})'),
    forecastReached: t('At this pace, the limit has been reached ({0})'),
    forecastReset: t('At this pace, about {0}% at reset'),
    forecastTip: t("Estimated from the tokens in this computer's Claude Code transcripts, weighted by API prices; the pace is the last 30 minutes. Usage elsewhere (claude.ai, other computers) is counted against these sessions."),
    forecastPaceTip: t('Estimated from how fast the reported percentage has risen: over the last 30 minutes for short windows, over the last day (or the window so far) for weekly and monthly ones, so nights and breaks count.'),
    paneShare: t('≈{0}%'),
    runShare: t('run ≈{0}%'),
    contextChip: t('context {0}%'),
    contextTip: t('{0}% of this session’s context window is in use. Every reply reads all of it again.'),
    mergeReady: t('ready to merge'),
    mergeUncommitted: t('{0} uncommitted'),
    mergeTestsFailed: t('tests failed'),
    mergeTip: t('{0} commits on this worktree’s branch are not in the main folder’s branch yet. Open Review Worktrees in the sidebar menu to see the diff, commit or merge them.'),
    mergeUncommittedTip: t('{0} files in this worktree are not committed yet, so a merge would leave them behind. {1} commits are already on its branch.'),
    mergeTestsFailedTip: t('The last test run in this pane failed. {0} commits are on this worktree’s branch.'),
    mergeTestsChanged: t('tests changed'),
    mergeTestsChangedTip: t('This branch changed {0} test files or test settings. A passing test run may then prove less: look at what changed in them before you merge.'),
    contextAdvice: t('This pane is idle and its prompt cache is warm, so compacting now costs little; once the cache runs out it is a full-price request. Type /compact in the pane, or /clear if the task is done.'),
    runShareTip: t('This lead and its {0} workers use about {1}% of the 5-hour session limit together: the lead ≈{2}%, the workers ≈{3}%. An estimate from token counts.'),
    forecastLocked: t('With Pro, see when you will hit the limit at this pace.'),
    paneShareTip: t('About {0}% of the 5-hour session limit'),
    lead: t('Lead'),
    leadTip: t('Lead session: the panes under it are its workers.'),
    cacheLeft: t('cache {0} min'),
    cacheCold: t('cache cold'),
    cacheColdCost: t('cache cold · next reply ≈{0}%'),
    cacheHit: t('{0}% of the conversation was read from the cache so far.'),
    cacheMiss: t('Last cache miss: {0}.'),
    coldSendAsk: t('{0} of {1} selected panes have a cold cache: sending writes their conversations again. Press Enter again to send anyway.'),
    coldSendAskCost: t('{0} of {1} selected panes have a cold cache: sending writes their conversations again, about {2}% of your 5-hour limit. Press Enter again to send anyway.'),
    cacheTip: t('Claude keeps the conversation cached for a while after a reply. When it runs out, the next reply writes the whole conversation again, which costs more of your limit.'),
    durationHM: t('{0} h {1} min'),
    durationM: t('{0} min'),
    inbox: t('Permission requests'),
    allow: t('Allow'),
    allowAlways: t('Always'),
    allowAlwaysTitle: t('Allow, and do not ask again for calls like this (the dialog\'s "don\'t ask again")'),
    deny: t('Deny'),
    answerInTerminal: t('Terminal'),
    answerInTerminalTitle: t('Answer in the pane\'s own dialog'),
    planReady: t('Plan ready'),
    approve: t('Approve'),
    approveAcceptEdits: t('Approve, accept edits'),
    approveAcceptEditsTitle: t('Approve the plan, and let Claude make its file edits without asking'),
    revisePlan: t('Revise…'),
    revisePlanTitle: t('Send the plan back with a note on what to change'),
    showWholePlan: t('Show the whole plan'),
    planCost: t('≈{0}% of the 5-hour window'),
    planCostLeft: t('{0}% left'),
    planCostOver: t('May not fit in what is left of this window.'),
    planCostCodex: t('{0} on Codex, not counted'),
    planSpill: t('Run its {0} light and standard workers on Codex ({1}% of Codex’s window used)'),
    planSpillOn: t('Its {0} light and standard workers run on Codex.'),
    planSpillUndo: t('Keep them on Claude'),
    planSpillTip: t('Claude’s window may run out before this plan is done. Codex has room, so its cheaper workers can run there; heavy workers stay on Claude.'),
    planCostTip: t('A rough estimate from what workers of each tier and the lead typically cost, at the rate this window is being used. It is not a limit.'),
    inboxLocked: t('With Pro, answer every pane\'s permission prompts from here.'),
    agent: t('Agent'),
    addLocalAgent: t('Add local agent…'),
    manageLocalAgents: t('Manage local agents…'),
    customize: t('Customize this pane'),
    paneName: t('Name'),
    paneNameHint: t('Default name'),
    paneColor: t('Color'),
    paneIcon: t('Icon'),
    colorNone: t('No color'),
    iconDefault: t('Default icon'),
    styleReset: t('Reset'),
    styleDone: t('Done'),
    styleRestart: t('The terminal tab changes when the pane restarts (⟳).'),
    tourLabel: t('Paneherd tour'),
    tourStep: t('{0} of {1}'),
    tourSkip: t('Skip'),
    tourBack: t('Back'),
    tourNext: t('Next'),
    tourStart: t('Get started'),
    tourAgain: t('Open this tour again from the ⋯ menu at the top of this view.'),
    'tour.welcome.title': t('Welcome to Paneherd'),
    'tour.welcome.body': t('Run Claude Code, Codex, Copilot and other agents side by side, each in its own terminal pane. This sidebar is where you watch them and step in.'),
    'tour.welcome.where': t('The Paneherd icon in the Activity Bar opens it.'),
    'tour.start.title': t('Start a session'),
    'tour.start.body': t('Pick the agent next to New session, then press New session. Choose a folder, or a new git worktree so panes do not edit the same files.'),
    'tour.start.where': t('Below this card, or + at the top of this view.'),
    'tour.status.title': t('See who needs you'),
    'tour.status.body': t('Every pane has a row here with its status. Click a row to jump to its terminal.'),
    'tour.status.where': t('The Paneherd icon shows a count while panes wait for you.'),
    'tour.inbox.title': t('Answer from here'),
    'tour.inbox.body': t('Permission requests and plans from every pane come to the top of this sidebar. Allow, Always or Deny without looking for the terminal.'),
    'tour.inbox.where': t('You can also answer in the pane itself.'),
    'tour.broadcast.title': t('One prompt, many panes'),
    'tour.broadcast.body': t('Tick panes, type once and send to all of them. Or queue a prompt, and it goes to the next pane that becomes free.'),
    'tour.broadcast.where': t('The Broadcast box under the panes.'),
    'tour.usage.title': t('Watch your limits'),
    'tour.usage.body': t('The bars at the top show how much of your 5-hour and weekly limits Claude Code, Codex and Copilot have used, and when they reset.'),
    'tour.usage.where': t('They also say when you will hit the limit at this pace.'),
    'tour.phone.title': t('Your panes on your phone'),
    'tour.phone.body': t("Scan a QR code and your phone shows every pane's status and sends prompts to them. Nothing to install."),
    'tour.phone.where': t('The phone icon at the top of this view.'),
    'tour.phone.action': t('Pair a phone'),
    'tour.state.working': stateLabel('working'),
    'tour.state.permission': stateLabel('permission'),
    'tour.state.finished': stateLabel('finished'),
    ...Object.fromEntries(AGENT_IDS.map((a) => [`untracked.${a}`, untrackedHint(a)])),
    ...Object.fromEntries(PANE_COLORS.map((c) => [`color.${c.id}`, colorName(c.id)])),
  };
}

/** Why a pane shows no status yet, for each agent whose hooks may not run at first. */
function untrackedHint(agent: AgentId): string {
  switch (agent) {
    case 'claude':
      return '';
    case 'codex':
      return t('No status yet. Codex reports it from the first prompt on, and only once you have trusted Paneherd\'s hooks (choose "Trust all and continue" when Codex asks).');
    case 'copilot':
      return t('No status yet. Copilot reports it from the first prompt on, once you have answered whether you trust this folder.');
    case 'gemini':
      return t("Paneherd cannot show Gemini's status yet: Gemini takes hooks only from a settings file that an administrator installs.");
    case 'antigravity':
      return t("Antigravity reports its status through Paneherd's entry in its global hooks file.");
    case 'cursor':
      return t("Paneherd cannot show Cursor's status: its hooks never report a submitted prompt or a finished turn. Reopening a pane still picks up its last conversation.");
    case 'opencode':
      return t("No status yet. OpenCode 1.x reports it once it has loaded Paneherd's plugin; OpenCode 2 is not supported yet.");
    case 'qwen':
      return t('No status yet. Qwen Code reports it as soon as it has started.');
    case 'droid':
      return t('No status yet. Droid reports it once you have answered whether you trust this folder.');
    case 'custom1':
    case 'custom2':
    case 'custom3':
      return t('Custom agents run as local terminals; status and usage are unavailable unless the agent provides a Paneherd-compatible hook.');
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<PaneherdApi> {
  // First, before any await: the panes in Paneherd's own terminal that the window had before a
  // reload come back through its panel serializer, which must be registered during activation.
  const webSurfaces = new WebSurfaceHost(context.extensionUri, context.globalStorageUri.fsPath, (line) => console.log(`[paneherd] ${line}`));
  context.subscriptions.push(webSurfaces);
  const index = new SessionIndex(projectsDirs);
  const license = new LicenseStore(context.secrets, context.globalState);
  await license.load();

  let panes!: PaneManager;
  const inbox = new PermissionInbox();
  const fileWrites = new FileWrites();
  /** Per pane: the conflict its last PreToolUse asked about, shown on the PermissionRequest that follows. */
  const conflictNotes = new Map<string, { file: string | null; text: string }>();
  /** Counts what Pro does while the trial runs, for the notice when it ends. */
  const countTrial = (update: (s: TrialStats) => TrialStats) => {
    if (license.entitlements.trialEndsAt === null) return;
    const before = parseTrialStats(context.globalState.get<unknown>(TRIAL_STATS_KEY));
    const after = update(before);
    if (after !== before) void context.globalState.update(TRIAL_STATS_KEY, after);
  };
  const countTrialOnce = (what: TrialCount) => countTrial((s) => addTrialCount(s, what));
  let usage = restoreUsage(context.globalState.get<unknown>(USAGE_KEY));
  /** Session-limit forecast for the current usage report; see refreshForecast. */
  let forecast: SessionForecast | null = null;
  /** Per session id: when the prompt cache of a pane's session runs out, from its transcript. */
  let paneCaches = new Map<string, { expiresAt: number; coldPercent: number | null; hitRatio: number | null; missCause: string | null }>();
  /** Per pane key: the `prompt_cache` Claude Code last reported on its status line (Claude Code 2.1.251+). */
  const reportedCaches = new Map<string, ReportedCache>();
  /** Per pane key: how full the context window was on the last status line report. */
  const contextFills = new Map<string, ContextFill>();
  /** Per pane key (panes in a worktree of ours): commits its branch is ahead by and files not committed, last read from git. */
  const worktreeStates = new Map<string, { commits: number; changes: number; testsChanged: number }>();
  /** Per Codex session id: its rollout file, once found. */
  const codexRollouts = new Map<string, string>();
  /** Codex's approvals reviewer for a session ("auto_review" for "Approve for me"), from its rollout log. */
  const codexReviewer = async (sessionId: string | null): Promise<string | null> => {
    if (!sessionId) return null;
    let file = codexRollouts.get(sessionId);
    if (!file) {
      file = (await findCodexRollout(codexSessionsDir(), sessionId).catch(() => null)) ?? undefined;
      if (file) codexRollouts.set(sessionId, file);
    }
    return file ? readCodexReviewer(file).catch(() => null) : null;
  };
  /** Pace from successive % readings for the week, Codex and Copilot windows. */
  const pace = new UsagePace(context.globalState.get<unknown>(USAGE_PACE_KEY));
  let weekForecast: WindowForecast | null = null;
  let codexForecasts: (WindowForecast | null)[] = [];
  let copilotForecast: WindowForecast | null = null;
  /** A settings file that sets the user's own status line, which keeps the grid from installing one. */
  let ownStatusLine: string | null = null;
  /** Codex's limits, from its session logs; see refreshCodexLimits. */
  let codexLimits: CodexLimits | null = null;
  /** Copilot's allowance from GitHub; see refreshCopilotQuota. */
  let copilot: { quota: CopilotQuota | null; problem: 'auth' | 'none' | null } = { quota: null, problem: null };

  const onHookEvent = (key: string, ev: HookEvent, signal: AbortSignal): HookReply | Promise<HookReply> => {
    // Panes still running from before an extension restart post as soon as the server is up.
    if (!panes) return null;
    panes.handleHook(key, ev);
    const pane = panes.get(key);
    // Codex logs its limits with each reply; the turn is over by Stop.
    if (pane?.agent === 'codex' && ev.name === 'Stop') scheduleCodexLimits(1000);
    if (pane?.agent === 'copilot' && ev.name === 'Stop') scheduleCopilotQuota(3000);
    if (pane?.agent === 'codex') {
      inbox.observe(key, ev);
      if (ev.name === 'PermissionRequest' && ev.toolName) {
        if (!license.entitlements.permissionInbox || !config().get<boolean>('permissionInbox', true)) return null;
        // Codex shows its own dialog only after this hook returns: someone looking at the pane gets it at once.
        if (panes.isLookingAt(pane)) return null;
        const call = { name: ev.toolName, input: ev.toolInput };
        // Codex's own reviewer ("Approve for me") runs only after this hook: holding the prompt would stall it.
        return codexReviewer(ev.sessionId ?? panes.currentSessionId(pane)).then((reviewer) =>
          reviewer === 'auto_review' || signal.aborted ? null : inbox.wait(key, call, ev, signal, null, CODEX_PERMISSION_WAIT_S),
        );
      }
      return null;
    }
    // Antigravity's PreToolUse waits for an answer, so the budget and shared-file guards apply,
    // even though its transcripts and usage data are not Claude Code's.
    if (pane && !AGENTS[pane.agent].full && pane.agent !== 'antigravity') return null;
    inbox.observe(key, ev);
    // Titles and transcripts appear once a turn completes.
    if (ev.name === 'Stop' || ev.name === 'SessionStart') scheduleSessionRefresh(1500);
    if (!pane || !ev.toolName) return null;
    const call: ToolCall = { name: ev.toolName, input: ev.toolInput };
    switch (ev.name) {
      case 'PostToolUse':
        recordWrite(pane, call);
        return null;
      case 'PreToolUse':
        return guardBudget(pane) ?? guardWrite(pane, call);
      case 'PermissionRequest':
        return askInbox(pane, call, ev, signal);
      default:
        return null;
    }
  };

  const persistPace = () => void context.globalState.update(USAGE_PACE_KEY, pace.dump());
  const noteClaudePace = (u: UsageLimits) => {
    if (u.sevenDay) pace.note('claude:week', u.sevenDay.usedPercent, u.sevenDay.resetsAt, u.observedAt);
    // Transcripts give a richer session forecast; samples cover the week and the session when there is no local spend.
    if (u.fiveHour) pace.note('claude:session', u.fiveHour.usedPercent, u.fiveHour.resetsAt, u.observedAt);
    persistPace();
  };
  const HANDOFF_OFFERED_KEY = 'paneherd.limitHandoffOfferedFor';
  /** Once per 5-hour window, when it is nearly used up: offer to continue a pane in another agent. */
  const offerLimitHandoff = (u: UsageLimits) => {
    const w = u.fiveHour;
    if (!w || !config().get<boolean>('usageLimits', true)) return;
    const live = panes.panes.filter((p) => p.agent === 'claude' && p.status.state !== 'exited').length;
    if (!shouldOfferHandoff(w, context.globalState.get<number | null>(HANDOFF_OFFERED_KEY, null), live)) return;
    void context.globalState.update(HANDOFF_OFFERED_KEY, w.resetsAt);
    const hand = t('Hand over…');
    const resets = new Date(w.resetsAt!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    void vscode.window
      .showInformationMessage(t("Claude's 5-hour limit is {0}% used and resets at {1}. Hand a pane over to another agent?", Math.floor(w.usedPercent), resets), hand)
      .then((pick) => {
        if (pick === hand) void vscode.commands.executeCommand('paneherd.handoff');
      });
  };
  const acceptUsage = (next: UsageLimits, rateLimits: unknown, shareWithMeter = false) => {
    const changed = !usage || JSON.stringify([usage.fiveHour, usage.sevenDay]) !== JSON.stringify([next.fiveHour, next.sevenDay]);
    usage = next;
    offerLimitHandoff(next);
    noteClaudePace(next);
    void refreshForecast();
    if (!changed) return;
    void context.globalState.update(USAGE_KEY, { rateLimits, observedAt: next.observedAt });
    pushState();
    // Pane reports never reach ~/.paneherd-meter on their own; keep the Usage Meter's file in step.
    if (shareWithMeter) void writeMeterReport(os.homedir(), rateLimits);
  };
  const onStatusLine = (key: string, body: unknown): string | null => {
    const p = panes.get(key);
    const now = Date.now();
    const own = parseUsageLimits(body, now);
    const reportedCache = parsePromptCache(body);
    if (reportedCache) reportedCaches.set(key, reportedCache);
    const fill = parseContextFill(body);
    // `used_percentage` is null right after /clear or /compact: forget the old fill then.
    if (fill) contextFills.set(key, fill);
    else if (body && typeof body === 'object' && 'context_window' in body) contextFills.delete(key);
    // A profile's pane reports another account's limits; the meter shows the default account's.
    const profile = p ? profileOf(p) : null;
    if (own && !profile) acceptUsage(own, (body as { rate_limits?: unknown }).rate_limits, true);
    if (!p) return null;
    return renderPaneStatusLine({
      name: p.surface.name,
      // The tab took its color at launch; match the tab, not a color picked since.
      color: p.launchedStyle.color,
      body,
      limits: own ?? (profile ? null : usage),
      waiting: panes.panes.filter((o) => o.key !== key && o.status.attention).map((o) => paneTitle(o)),
      now,
      strings: { waiting: t('{0} waiting'), session: t('5h'), week: t('week'), context: t('context') },
    });
  };

  // Panes an earlier run of the extension left running post their hooks to the
  // server it had: come back on that port with that token, when it is free.
  const records = parsePaneRecords(context.workspaceState.get<unknown>(LIVE_PANES_KEY));
  const endpoint = records.length ? parseHookEndpoint(context.workspaceState.get<unknown>(HOOK_ENDPOINT_KEY)) : null;
  // Set once the panes and the queue exist; a lead's MCP request before then finds no lead.
  let orchestrator: Orchestrator | undefined;
  const hookServer = new HookServer(
    { agentOf: (key) => panes?.get(key)?.agent, onEvent: onHookEvent, onStatusLine, onMcp: (key, body, signal, headers) => orchestrator?.onMcp(key, body, signal, headers) ?? null },
    endpoint?.token,
  );
  const hookPort = await hookServer.start(endpoint?.port);
  void context.workspaceState.update(HOOK_ENDPOINT_KEY, { port: hookPort, token: hookServer.token });
  const companionAuth = new CompanionAuthStore(context.secrets);
  await companionAuth.load();
  const remoteDevices = new RemoteDevices(context.secrets);
  await remoteDevices.load();
  const curlPath = findCurl(process.env, process.platform);

  const agentPath = (agent: AgentId): { ok: true; path: string } | { ok: false; error: string } => {
    const s = AGENT_SETTINGS[agent];
    const ext = s.bundled && vscode.extensions.getExtension(s.bundled.extension);
    const r = resolveAgent(agent, {
      configured: config().get<string>(s.path),
      env: process.env,
      platform: process.platform,
      home: os.homedir(),
      fallbacks: ext ? s.bundled!.files(ext.extensionPath) : [],
    });
    if (r.ok) return { ok: true, path: r.path };
    return {
      ok: false,
      error: r.configuredMissing
        ? t('The {0} CLI was not found at {1} (paneherd.{2}).', agentLabel(agent), r.configuredMissing, s.path)
        : t('The {0} CLI was not found. Install it ({1}) or set paneherd.{2}.', agentLabel(agent), s.installUrl, s.path),
    };
  };

  const hooks = new PaneHookFiles({
    storageDir: context.globalStorageUri.fsPath,
    curlPath,
    endpoint: () => ({ port: hookServer.port, token: hookServer.token }),
    statusLine: async (cwd) => {
      if (!config().get<boolean>('usageLimits', true)) return false;
      const own = await findOwnStatusLine(claudeConfigDir(), cwd);
      if (own.kind === 'none') return true;
      ownStatusLine = own.file;
      pushState();
      return false;
    },
  });

  let surfaceWarned = false;
  panes = new PaneManager({
    agentPath,
    extraArgs: (agent) => (config().get<unknown[]>(AGENT_SETTINGS[agent].args) ?? []).filter((a): a is string => typeof a === 'string'),
    installHooks: (agent, key, cwd) => hooks.install(agent, key, cwd),
    removeHooks: (key) => hooks.remove(key),
    autoColor: () => config().get<boolean>('autoColor', true),
    columns: () => (config().get<string>('gridColumns') ?? 'auto') as ColumnsSetting,
    hasTranscript: (id) => index.hasTranscript(id),
    stallMs: () => Math.max(0, config().get<number>('stallMinutes', 10) ?? 10) * 60_000,
    waitingOnWorkers: (key) => orchestrator?.isWaiting(key) ?? false,
    surfaceKind: () => (config().get<string>('terminal') === 'paneherd' ? 'paneherd' : 'native'),
    header: (p) => {
      const name = paneTitle(p);
      const project = baseName(p.cwd);
      return { name, agent: agentLabel(p.agent), project: project !== name ? project : null, badge: paneBadge(p) };
    },
    surfaceFailed: (err) => {
      console.warn('[paneherd] own terminal failed', err);
      if (surfaceWarned) return;
      surfaceWarned = true;
      void vscode.window.showWarningMessage(t("Paneherd's own terminal could not start, so the pane opened in a VS Code terminal: {0}", err instanceof Error ? err.message.split('\n')[0]! : String(err)));
    },
  }, webSurfaces);
  const queueHoldPercent = () => config().get<number>('queueHoldAtPercent') ?? QUEUE_HOLD_PERCENT;
  const queue = new TaskQueue(panes, {
    enabled: () => license.entitlements.taskQueue,
    claudeHoldUntil: () => (config().get<boolean>('usageLimits', true) ? limitHoldUntil(usage?.fiveHour, queueHoldPercent(), Date.now()) : null),
  });
  let queueRestored = false;
  const persistQueue = () => {
    if (queueRestored) void context.workspaceState.update(QUEUE_KEY, queue.dump());
  };

  // ------------------------------------------------------------------ state

  let sessions: SessionSummary[] = [];
  /** Set by the screenshot runs only: the one folder whose sessions are listed. */
  let sessionsFolder: string | null = null;
  /**
   * The panes open last time, offered for reopening until the user does or opens
   * another pane. Those picked up again (adopt) are open already and not offered.
   */
  let offered: SavedPane[] = context.workspaceState.get<SavedPane[]>(SAVED_PANES_KEY, []);
  const stillOffered = (): SavedPane[] => offered.filter((s) => !panes.findBySession(s.sessionId));

  const sidebar = new SidebarView(context.extensionUri, uiStrings, (m) => void onSidebarMessage(m));
  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.command = 'paneherd.focusNextWaiting';

  const paneTitle = (p: Pane): string => {
    if (p.style.name) return p.style.name;
    if (!AGENTS[p.agent].full) return p.title || t('New {0} session', agentLabel(p.agent));
    const s = sessions.find((x) => x.id === panes.currentSessionId(p));
    return s?.title || s?.lastPrompt || p.title || t('New session');
  };

  const defaultAgent = (): AgentId => {
    const v = config().get<string>('defaultAgent');
    return isAgentId(v) ? v : 'claude';
  };

  const titleOf = (key: string): string => {
    const p = panes.get(key);
    return p ? paneTitle(p) : '?';
  };

  const paneFile = (pane: Pane, call: ToolCall): string | null => {
    const file = writtenFile(call);
    return file ? fileKey(file, pane.status.cwd ?? pane.cwd, process.platform) : null;
  };

  const recordWrite = (pane: Pane, call: ToolCall) => {
    const file = paneFile(pane, call);
    if (file) fileWrites.record(file, pane.key, Date.now());
  };

  const paneBudgets = new PaneBudget();
  /** Percentage points of the limit, with the decimals a small pane share needs to not round to 0. */
  const points = (n: number) => (n < 1 ? n.toFixed(2) : n < 10 ? n.toFixed(1) : String(Math.round(n)));

  /** PreToolUse: have Claude ask first when this pane has used more than its budget of the 5-hour limit. */
  const guardBudget = (pane: Pane): HookReply => {
    if (!license.entitlements.paneBudget) return null;
    const hit = paneBudgets.check(
      pane.key,
      forecast?.bySession.get(panes.currentSessionId(pane)) ?? null,
      config().get<number>('paneBudget', 0),
      config().get<number>('paneBudgetStep', 10),
      usage?.fiveHour?.resetsAt ?? null,
    );
    if (!hit) return null;
    const text = t('this pane has used about {0}% of your 5-hour limit (budget {1}%)', points(hit.share), points(hit.limit));
    conflictNotes.set(pane.key, { file: null, text });
    return preToolUseAskOutput(`Paneherd: ${text}`);
  };

  /** PreToolUse of a file write: have Claude ask first when another live pane changed the file recently. */
  const guardWrite = (pane: Pane, call: ToolCall): HookReply => {
    if (!license.entitlements.conflictGuard || !config().get<boolean>('conflictGuard', true)) return null;
    const file = paneFile(pane, call);
    if (!file) return null;
    const now = Date.now();
    fileWrites.prune(now);
    const c = fileWrites.conflict(file, pane.key, now, (k) => {
      const other = panes.get(k);
      return Boolean(other && other.status.state !== 'exited');
    });
    if (!c) return null;
    const other = panes.get(c.paneKey);
    const text = t('{0} was changed {1} in another pane: {2}', baseName(writtenFile(call)!), minutesAgo(c.at, now), other ? paneTitle(other) : '?');
    conflictNotes.set(pane.key, { file, text });
    countTrialOnce('conflicts');
    return preToolUseAskOutput(`Paneherd: ${text}`);
  };

  const askInbox = (pane: Pane, call: ToolCall, ev: HookEvent, signal: AbortSignal): HookReply | Promise<HookReply> => {
    const note = conflictNotes.get(pane.key);
    conflictNotes.delete(pane.key);
    if (!license.entitlements.permissionInbox || !config().get<boolean>('permissionInbox', true)) return null;
    return inbox.wait(pane.key, call, ev, signal, note && (note.file === null || note.file === paneFile(pane, call)) ? note.text : null);
  };

  /** "Paneherd: 4 panes · 2 working · 1 waiting · 1 alarm", leaving out the counts that are zero. */
  const statusBarText = (): string => {
    const list = panes.panes;
    const waiting = list.filter((p) => p.status.attention).length;
    const working = list.filter((p) => p.status.state === 'working').length;
    const alarms = list.filter((p) => p.activity.alarm).length;
    const live = panes.liveCount;
    const parts = [
      live === 1 ? t('1 pane') : t('{0} panes', live),
      working && t('{0} working', working),
      waiting && t('{0} waiting', waiting),
      alarms && (alarms === 1 ? t('1 alarm') : t('{0} alarms', alarms)),
    ].filter(Boolean);
    return `${waiting ? '$(bell-dot)' : alarms ? '$(warning)' : '$(hubot)'} ${parts.join(' · ')}`;
  };

  const toSidebarSession = (s: SessionSummary, now: number): SidebarSession => {
    const open = panes.findBySession(s.id);
    const openKey = open && open.status.state !== 'exited' ? open.key : null;
    return {
      id: s.id,
      // The index currently contains Claude transcripts; an open pane is authoritative.
      agent: open?.agent ?? 'claude',
      title: s.title,
      lastPrompt: s.lastPrompt,
      project: baseName(s.cwd),
      cwd: s.cwd,
      mtime: s.mtime,
      cwdExists: s.cwdExists,
      openPaneKey: openKey,
      maybeActiveElsewhere: !openKey && now - s.mtime < ACTIVE_ELSEWHERE_MS,
    };
  };

  /** Saved non-Claude panes have a resumable id, but no transcript index to list them from. */
  const savedAgentSessions = (now: number): SidebarSession[] =>
    stillOffered()
      .filter((s) => s.agent && s.agent !== 'claude')
      .map((s) => ({
        id: s.sessionId,
        agent: s.agent!,
        title: s.title,
        lastPrompt: null,
        project: baseName(s.cwd),
        cwd: s.cwd,
        mtime: 0,
        cwdExists: existsSync(s.cwd),
        openPaneKey: null,
        maybeActiveElsewhere: now - 0 < ACTIVE_ELSEWHERE_MS,
      }));

  /** A lead's plan that lists its workers: its cost in points of the 5-hour window, when the window's pace is known. */
  /** The context fill shown on a pane's row once it is large, with whether compacting is worth suggesting. */
  const contextOf = (p: Pane): { usedPercent: number; advise: boolean } | null => {
    const fill = contextFills.get(p.key);
    if (!fill || fill.usedPercent < CONTEXT_SHOW_PERCENT || p.status.state === 'exited') return null;
    const cache = paneCaches.get(panes.currentSessionId(p));
    const idle = p.status.state === 'ready' || p.status.state === 'finished';
    return { usedPercent: fill.usedPercent, advise: shouldAdviseCompact(fill, idle, !!cache && cache.expiresAt > Date.now()) };
  };
  /** Whether a pane that waits for you in its own worktree has something to merge, and what is still missing. */
  const mergeOf = (p: Pane) => {
    const s = worktreeStates.get(p.key);
    if (!s || (p.status.state !== 'ready' && p.status.state !== 'finished')) return null;
    return mergeReadiness(s, p.away?.tests.lastPassed ?? null);
  };
  /** How much of Claude's and Codex's 5-hour windows is used now; null for one not seen (or reset since). */
  const quotaView = (): QuotaView => {
    const now = Date.now();
    const live = (w: { usedPercent: number; resetsAt: number | null } | null | undefined) => (w ? (w.resetsAt !== null && w.resetsAt <= now ? 0 : w.usedPercent) : null);
    const codex = codexLimits?.windows.length ? Math.max(...codexLimits.windows.map((w) => live(w) ?? 0)) : null;
    return { claude: live(usage?.fiveHour), codex };
  };
  const estimatePlan = (paneKey: string, plan: string): { planCost?: PlanEstimate } => {
    const tiers = orchestrator?.isLead(paneKey) ? planWorkers(plan) : null;
    if (!tiers?.length || !forecast?.percentPerWeight) return {};
    const specs = tiersFrom(config().get('orchestration.tiers'));
    const c = planCost(tiers, specs, forecast.percentPerWeight);
    const left = Math.max(0, 100 - forecast.usedPercent);
    // Offered when the plan may not fit and Codex has room: its light and standard workers can run there.
    const q = quotaView();
    const workers = spillable(tiers, specs);
    const chosen = orchestrator?.isSpill(paneKey) ?? false;
    const offer = workers > 0 && q.codex !== null && q.codex < CODEX_ROOM_BELOW && (chosen || c.high > left);
    return { planCost: { ...c, left, ...(offer ? { spill: { workers, codexUsed: Math.round(q.codex!), chosen } } : {}) } };
  };

  const buildState = (): SidebarState => {
    const ent = license.entitlements;
    const now = Date.now();
    const folders = [
      ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      ...sessions.filter((s) => s.cwdExists).map((s) => s.cwd),
    ];
    return {
      appearance: parseAppearance({
        density: config().get('density'),
        fontScale: config().get('fontScale'),
        paneDetails: config().get('paneDetails'),
        sessionPrompt: config().get('sessionPrompt'),
        statusPalette: config().get('statusPalette'),
        statusColors: config().get('statusColors'),
      }),
      styleOptions: { colors: PANE_COLORS.map((c) => ({ id: c.id, css: c.css })), icons: [...PANE_ICONS] },
      agents: AGENT_IDS.filter((id) => !isCustomAgentId(id) || localAgent(id)).map((id) => ({ id, label: agentLabel(id), local: isCustomAgentId(id) })),
      profiles: [...claudeProfiles().keys()],
      defaultAgent: defaultAgent(),
      plan: ent.plan,
      licensee: ent.licensee,
      trialEndsAt: ent.trialEndsAt,
      canStartTrial: license.canStartTrial,
      terminal: config().get<string>('terminal') === 'paneherd' ? 'paneherd' : 'native',
      panes: groupUnderLeads(panes.panes.map((p) => ({
        key: p.key,
        agent: p.agent,
        style: p.style,
        styleWaitsForRestart: !sameStyle(p.style, p.launchedStyle),
        title: paneTitle(p),
        project: baseName(p.cwd),
        cwd: p.cwd,
        state: p.status.state,
        attention: p.status.attention,
        message: p.status.message,
        tracked: p.tracked,
        alarm: p.activity.alarm ? { kind: p.activity.alarm.kind, text: alarmText(p.activity.alarm) } : null,
        away: awayOf(p),
        profile: profileOf(p),
        queued: queue.countFor(p.key),
        usageShare: forecast?.bySession.get(panes.currentSessionId(p)) ?? null,
        cache: paneCaches.get(panes.currentSessionId(p)) ?? null,
        context: contextOf(p),
        merge: mergeOf(p),
        isLead: orchestrator?.isLead(p.key) ?? false,
        leadOf: orchestrator?.workerOf(p.key)?.lead ?? null,
      }))),
      permissions: ent.permissionInbox
        ? inbox.items.flatMap((i) => {
            const p = panes.get(i.paneKey);
            // A question takes answers, not Allow: only the phone and the terminal answer it.
            if (!p || askedQuestions(i.call)) return [];
            const plan = proposedPlan(i.call);
            return [
              {
                id: i.id,
                paneKey: i.paneKey,
                title: paneTitle(p),
                project: baseName(p.cwd),
                tool: i.call.name,
                detail: describeToolCall(i.call),
                conflict: i.conflict,
                canAlways: plan !== null || Boolean(i.suggestions?.length),
                since: i.since,
                ...(plan ? { plan: clipPlan(plan) } : {}),
                ...(plan ? estimatePlan(i.paneKey, plan) : {}),
              },
            ];
          })
        : [],
      // Only agents whose prompts Pro can hold: the inbox would never show another agent's.
      permissionLocked: !ent.permissionInbox && panes.panes.some((p) => p.status.state === 'permission' && (AGENTS[p.agent].full || p.agent === 'codex' || p.agent === 'antigravity')),
      usage: config().get<boolean>('usageLimits', true)
        ? {
            limits: usage,
            forecast: ent.usageForecast && forecast ? { usedPercent: forecast.usedPercent, perHour: forecast.perHour, limitAt: forecast.limitAt, atReset: forecast.atReset } : null,
            weekForecast: ent.usageForecast ? weekForecast : null,
            codexForecasts: ent.usageForecast ? codexForecasts : [],
            copilotForecast: ent.usageForecast ? copilotForecast : null,
            forecastLocked:
              !ent.usageForecast && (forecast !== null || weekForecast !== null || codexForecasts.some(Boolean) || copilotForecast !== null),
            note: usage
              ? null
              : ownStatusLine
                ? t("Usage limits come from Claude Code's status line, and your own status line is in use ({0}).", ownStatusLine)
                : t('Limits appear after the first reply in a pane (Claude Pro and Max plans).'),
            // Shown while it still says something about now, or while a Codex pane is open.
            codex:
              codexLimits && (panes.panes.some((p) => p.agent === 'codex') || codexLimits.windows.some((w) => w.resetsAt === null || w.resetsAt > now))
                ? codexLimits
                : null,
            copilot:
              copilotConnected() || panes.panes.some((p) => p.agent === 'copilot')
                ? { connected: copilotConnected() && copilot.problem !== 'auth', quota: copilot.quota, none: copilot.problem === 'none' }
                : null,
          }
        : null,
      warnColdSend: config().get<boolean>('warnColdCacheOnSend') ?? true,
      queue: {
        enabled: ent.taskQueue,
        paused: queue.paused,
        holdUntil: queue.holdUntil,
        tasks: queue.items.map((task) => ({
          id: task.id,
          text: task.text,
          targets: task.paneKeys.map(titleOf),
          state: task.state,
          pane: task.sentTo ? titleOf(task.sentTo.paneKey) : null,
          startsAt: task.state === 'waiting' && task.notBefore !== null && task.notBefore > now ? task.notBefore : null,
        })),
      },
      tour: context.globalState.get<string>(TOUR_KEY) === 'show',
      sessions: [...sessions.map((s) => toSidebarSession(s, now)), ...savedAgentSessions(now)].filter((s) => !sessionsFolder || sameFolder(s.cwd, sessionsFolder)),
      folders: uniqueFolders(folders).slice(0, 20),
      restorable: stillOffered().length,
      problem: curlPath ? null : t('Status unavailable: curl was not found'),
    };
  };

  // ------------------------------------------------------------------ Chrome companion

  const windowId = randomUUID();
  /** What a paired browser sees of this window: the sidebar's panes and prompts. */
  const companionWindow = (state: SidebarState): CompanionWindow => {
    const ent = license.entitlements;
    const folder = vscode.workspace.workspaceFolders?.[0];
    return {
      id: windowId,
      name: vscode.workspace.name ?? (folder ? baseName(folder.uri.fsPath) : vscode.env.appName),
      app: vscode.env.appName,
      scheme: vscode.env.uriScheme,
      focused: vscode.window.state.focused,
      plan: state.plan,
      notifications: config().get<boolean>('notifications', true),
      inbox: ent.permissionInbox && config().get<boolean>('permissionInbox', true),
      panes: state.panes.map((p) => ({
        key: p.key,
        title: clipText(p.title),
        project: clipText(p.project),
        state: p.state,
        attention: p.attention,
        alarm: p.alarm ? clipText(p.alarm.text) : null,
        ...(p.away ? { away: { line: clipText(p.away.line), detail: p.away.detail.map(clipText) } } : {}),
        ...(p.state === 'question' && p.message ? { question: p.message.slice(0, QUESTION_TEXT_MAX) } : {}),
      })),
      permissions: state.permissions.map((p) => ({
        id: p.id,
        paneKey: p.paneKey,
        title: clipText(p.title),
        project: clipText(p.project),
        tool: clipText(p.tool),
        detail: clipText(p.detail ?? ''),
        conflict: p.conflict === null ? null : clipText(p.conflict),
        // The browser's "Always" would read as "always allow": a plan is approved there with Allow only.
        canAlways: p.canAlways && !p.plan,
        since: p.since,
      })),
    };
  };
  const companion = new CompanionServer(companionAuth, {
    snapshot: () => companionWindow(buildState()),
    // Prompts reach the inbox only on Pro with the inbox on; anything else is gone already.
    decide: (id, decision) => void inbox.decide(id, decision),
    focus: (key) => panes.focus(key),
  });
  /** Listen while any browser is paired; false when every port is taken. */
  const startCompanion = async (): Promise<boolean> => (await companion.start()) !== null;

  // ------------------------------------------------------------------ phone remote

  const historyReader = new HistoryReader(projectsDirs, codexSessionsDir());
  /** A pane's conversation for the phone, from its agent's session file. Free, like the rest of the remote's reading. */
  const paneHistory = async (key: string, before: number | undefined): Promise<HistoryReply> => {
    const p = panes.get(key);
    if (!p) return { agent: null, items: [], cursor: 0, more: false, reason: 'gone' };
    const agent = agentLabel(p.agent);
    const empty = { agent, items: [], cursor: 0, more: false };
    // Only Claude Code's and Codex's session files are read; the other agents keep theirs in their own ways.
    if (p.agent !== 'claude' && p.agent !== 'codex') return { ...empty, reason: 'agent' };
    // Codex picks its session id itself and its hooks report it; a Claude pane has its id from the start.
    const sessionId = p.agent === 'claude' ? panes.currentSessionId(p) : p.status.sessionId;
    const page = sessionId ? await historyReader.page(p.agent, sessionId, before === undefined ? { cwd: p.cwd } : { cwd: p.cwd, before }) : null;
    return page ? { agent, ...page, reason: null } : { ...empty, reason: 'none' };
  };

  /** A prompt from the phone; images are saved per pane, next to its project, and named in its prompt. */
  const phoneSend = async (keys: string[], text: string, images: RemoteImage[]): Promise<number> => {
    const live = keys.filter((k) => panes.get(k));
    if (!images.length) return panes.broadcast(live, text);
    const fallback = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.tmpdir();
    let sent = 0;
    for (const key of live) {
      const p = panes.get(key);
      if (!p) continue;
      sent += panes.broadcast([key], promptWithImages(text, await savePhoneImages(p.cwd || fallback, os.tmpdir(), images)));
    }
    return sent;
  };

  /** A folder's id for the phone: it names folders by this, never by path. */
  const folderId = (dir: string) => createHash('sha256').update(dir).digest('base64url').slice(0, 22);
  /** What the phone can start a session with: the sidebar's agents and folders. */
  const launchOffer = (state: SidebarState): CompanionLaunch => ({
    agents: state.agents.map((a) => ({ id: a.id, label: clipText(a.label) })),
    agent: state.defaultAgent,
    folders: state.folders.map((f) => ({ id: folderId(f), name: clipText(baseName(f)), parent: clipText(baseName(path.dirname(f))) })),
    ...(license.entitlements.orchestration ? { lead: true } : {}),
  });
  /** Question prompts the phone can answer: those whose texts it can show whole, since the answers name them exactly. */
  const phoneQuestions = (): CompanionPermission[] => {
    if (!license.entitlements.permissionInbox || !config().get<boolean>('permissionInbox', true)) return [];
    const whole = (s: string) => s.length <= QUESTION_TEXT_MAX;
    return inbox.items.flatMap((i) => {
      const p = panes.get(i.paneKey);
      const questions = askedQuestions(i.call);
      if (!p || !questions || !questions.every((q) => whole(q.question) && q.options.every((o) => whole(o.label)))) return [];
      return [{ id: i.id, paneKey: i.paneKey, title: clipText(paneTitle(p)), project: clipText(baseName(p.cwd)), tool: i.call.name, detail: '', conflict: null, canAlways: false, since: i.since, questions }];
    });
  };
  /** The phone sees what the browser does, and can answer questions, read and approve plans, and start sessions too. */
  const phoneWindow = (state: SidebarState): CompanionWindow => {
    const w = companionWindow(state);
    const plans = new Map(state.permissions.flatMap((p) => (p.plan ? [[p.id, p] as const] : [])));
    const permissions = w.permissions.map((p) => {
      const plan = plans.get(p.id);
      return plan?.plan ? { ...p, plan: plan.plan, ...(plan.planCost ? { planCost: plan.planCost } : {}), canAlways: true } : p;
    });
    // The phone notifies by its own switch, whatever the bell says here (notifyPhones), so its page shows no "off in VS Code".
    return { ...w, notifications: true, permissions: [...permissions, ...phoneQuestions()], launch: launchOffer(state) };
  };

  /** A session from the phone: only with an agent and a folder this window offers it now; with a goal, a lead session. */
  const phoneOpen = async (agent: string, folder: string, goal: string | undefined) => {
    const state = buildState();
    const dir = state.folders.find((f) => folderId(f) === folder);
    if (goal !== undefined && !license.entitlements.orchestration) return { pane: null, error: 'lead' as const };
    if (!isAgentId(agent) || !state.agents.some((a) => a.id === agent)) return { pane: null, error: 'agent' as const };
    if (!dir || !existsSync(dir)) return { pane: null, error: 'folder' as const };
    await panes.reconcile();
    const p = goal !== undefined ? await orchestrator?.startLead(dir, goal) : await openPane({ cwd: dir, agent });
    return p ? { pane: p.key, error: null } : { pane: null, error: 'failed' as const };
  };

  const remote = new RemoteHub(remoteDevices, {
    windowId,
    relay: () => config().get<string>('remoteRelay', '').trim() || REMOTE_RELAY_URL,
    page: () => REMOTE_PAGE_URL,
    handlers: {
      snapshot: () => phoneWindow(buildState()),
      // Prompts reach the inbox only on Pro with the inbox on, as for the Chrome companion.
      decide: (id, decision, answers, note) => (answers ? inbox.answer(id, answers) : inbox.decide(id, decision, note)),
      send: phoneSend,
      // Answering from the phone is the inbox's feature too: Pro, and the setting.
      answer: (key, choice) => license.entitlements.permissionInbox && config().get<boolean>('permissionInbox', true) && panes.answerQuestion(key, choice),
      history: paneHistory,
      open: phoneOpen,
    },
  });

  /**
   * A pane that still needs the user a little later is told to every phone that
   * asked to be notified. The phone's own switch decides, not `paneherd.notifications`:
   * the sidebar's bell silences this computer, and the phone is for when you are away from it.
   */
  const phoneNotifier = new PhoneNotifier((n) => remote.notify(n));
  const notifyPhones = (key: string, watched: boolean) => {
    if (!remoteDevices.devices.some((d) => d.push)) return;
    phoneNotifier.schedule(key, () => {
      const p = panes.get(key);
      // The state, not the attention flag: looking at a pane clears the flag, and the user may have walked off.
      if (!p || !(['permission', 'question', 'finished'] as readonly string[]).includes(p.status.state)) return null;
      // The turn ended and the queue is already typing the next prompt in.
      if (queue.sendingTo(p.key)) return null;
      const asked = inbox.items.find((i) => i.paneKey === key);
      const what = asked && describeToolCall(asked.call);
      const question = asked && askedQuestions(asked.call)?.[0]?.question;
      const detail = question ? clipText(question) : asked ? `${asked.call.name}${what ? ` — ${what}` : ''}` : p.status.state === 'question' && p.status.message ? clipText(p.status.message) : '';
      return { title: `${paneTitle(p)} · ${stateLabel(p.status.state)}`, body: [baseName(p.cwd), detail].filter(Boolean).join(': '), tag: p.key, windowId };
    }, watched);
  };

  // ------------------------------------------------------------------ work left for later
  /** What happened in the panes while nobody looked, summed up (core nightShift.ts). */
  const summarizeAway = (): AwaySummary | null =>
    awaySummary(
      panes.panes.map((p) => {
        const away = p.away && p.away.seenAt === null ? p.away : null;
        const merge = mergeOf(p);
        return {
          turns: away?.turns ?? 0,
          testRuns: away?.tests.runs ?? 0,
          testsLastPassed: away?.tests.lastPassed ?? null,
          waiting: p.status.state === 'permission' || p.status.state === 'question',
          readyToMerge: merge?.kind === 'ready',
          testsChanged: (merge?.testsChanged ?? 0) > 0,
        };
      }),
    );
  const awayText = (s: AwaySummary): string =>
    [
      s.turns === 1 ? t('1 turn ended') : t('{0} turns ended', s.turns),
      s.passed ? t('tests passed in {0}', s.passed) : null,
      s.failed ? t('tests failed in {0}', s.failed) : null,
      s.ready ? t('{0} ready to merge', s.ready) : null,
      s.testsChanged ? t('{0} of them changed tests', s.testsChanged) : null,
      s.waiting ? t('{0} waiting for you', s.waiting) : null,
    ]
      .filter(Boolean)
      .join(' · ');
  /** When the editor window lost focus; null while it has it. */
  let leftAt: number | null = vscode.window.state.focused ? null : Date.now();
  const onWindowFocus = (focused: boolean) => {
    if (!focused) {
      leftAt ??= Date.now();
      return;
    }
    const since = leftAt;
    leftAt = null;
    if (since !== null) cameBack(since);
  };
  /** Back at the window after being away since `since`: one summary, when it was long enough and something happened. The text shown, or null. */
  const cameBack = (since: number): string | null => {
    const minutes = config().get<number>('awaySummaryMinutes') ?? 60;
    if (!(minutes > 0) || Date.now() - since < minutes * 60_000) return null;
    const s = summarizeAway();
    if (!s) return null;
    const merge = t('Merge queue');
    const next = t('Next waiting');
    const text = t('While you were away ({0}): {1}.', awayFor(Date.now() - since), awayText(s));
    void vscode.window.showInformationMessage(text, ...(s.ready ? [merge] : []), ...(s.waiting ? [next] : [])).then((pick) => {
      if (pick === merge) void vscode.commands.executeCommand('paneherd.mergeQueue');
      if (pick === next) void vscode.commands.executeCommand('paneherd.focusNextWaiting');
    });
    return text;
  };
  /** Panes that took a prompt left for later, until all of them are done: then one notification, on the phone too. */
  const laterPanes = new Set<string>();
  const laterDone = () => {
    if (!laterPanes.size || queue.items.some((x) => x.notBefore !== null && x.state !== 'failed')) return;
    const settled = [...laterPanes].every((k) => {
      const p = panes.get(k);
      return !p || (['finished', 'ready', 'permission', 'question', 'exited'] as readonly string[]).includes(p.status.state);
    });
    if (!settled || [...laterPanes].some((k) => queue.countFor(k) > 0)) return;
    laterPanes.clear();
    const s = summarizeAway();
    const body = s ? awayText(s) : t('Nothing is waiting for you.');
    if (remoteDevices.devices.some((d) => d.push)) {
      remote.notify({ title: t('The prompts left for later are done'), body, tag: 'later-done', windowId });
    }
    if (!vscode.window.state.focused) void vscode.window.showInformationMessage(t('The prompts left for later are done: {0}.', body));
  };
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((w) => onWindowFocus(w.focused)),
    queue.onDidDeliver((task) => {
      if (task.notBefore !== null && task.sentTo) laterPanes.add(task.sentTo.paneKey);
    }),
    panes.onDidChange(() => laterDone()),
  );

  let pushTimer: NodeJS.Timeout | undefined;
  const pushState = () => {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      const state = buildState();
      sidebar.update(state);
      panes.repaint();
      if (companion.clientCount) companion.push(companionWindow(state));
      remote.push(phoneWindow(state));
      const waiting = panes.panes.filter((p) => p.status.attention).length;
      sidebar.setBadge(waiting, t('{0} waiting', waiting));
      statusItem.text = statusBarText();
      statusItem.tooltip = waiting ? t('Go to the next pane that needs you') : t('Paneherd panes');
      // Stands out while a pane waits for you, like a warning, and goes back to plain after.
      statusItem.backgroundColor = waiting ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      if (panes.panes.length) statusItem.show();
      else statusItem.hide();
    }, 50);
  };

  let refreshing = false;
  const refreshSessions = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      sessions = await index.list();
    } finally {
      refreshing = false;
    }
    pushState();
    void refreshForecast();
    void refreshCodexLimits();
    void refreshCopilotQuota(COPILOT_REFRESH_MS);
  };

  const codexReader = new CodexLimitsReader(codexSessionsDir());
  let readingCodex = false;
  const refreshCodexLimits = async () => {
    if (readingCodex || !config().get<boolean>('usageLimits', true)) return;
    readingCodex = true;
    try {
      const next = await codexReader.read();
      if (next) {
        for (const w of next.windows) {
          const key = `codex:${w.windowMinutes ?? 'x'}`;
          pace.note(key, w.usedPercent, w.resetsAt, next.observedAt);
        }
        persistPace();
      }
      if (JSON.stringify(next) === JSON.stringify(codexLimits)) {
        void refreshForecast();
        return;
      }
      codexLimits = next;
      void refreshForecast();
      pushState();
    } catch {
      // Unreadable logs leave the last limits in place.
    } finally {
      readingCodex = false;
    }
  };
  const copilotConnected = () => context.globalState.get<boolean>(COPILOT_CONNECTED_KEY, false);
  let fetchingCopilot = false;
  let copilotFetchedAt = -Infinity;
  /**
   * Ask GitHub for Copilot's allowance when the last answer is older than `maxAge`.
   * Only once the user connected; `ask` is that connecting, which may show VS Code's sign-in.
   */
  const refreshCopilotQuota = async (maxAge: number, ask = false) => {
    if (fetchingCopilot || !config().get<boolean>('usageLimits', true)) return;
    if (!ask && (!copilotConnected() || Date.now() - copilotFetchedAt < maxAge)) return;
    fetchingCopilot = true;
    try {
      let session: vscode.AuthenticationSession | undefined;
      try {
        session = await vscode.authentication.getSession('github', GITHUB_SCOPES, ask ? { createIfNone: true } : { silent: true });
      } catch {
        // Sign-in declined.
        return;
      }
      let next: typeof copilot;
      if (!session) next = { quota: null, problem: 'auth' };
      else {
        if (ask) await context.globalState.update(COPILOT_CONNECTED_KEY, true);
        const r = await fetchCopilotQuota(session.accessToken);
        copilotFetchedAt = Date.now();
        if (r.ok) next = r.quota ? { quota: r.quota, problem: null } : { quota: null, problem: 'none' };
        // A failed request keeps what was shown.
        else if (r.reason === 'failed') return;
        else next = { quota: null, problem: r.reason };
      }
      const premium = next.quota?.premium;
      if (premium) {
        pace.note('copilot:premium', premium.usedPercent, premium.resetsAt, next.quota!.observedAt);
        persistPace();
      }
      copilot = next;
      void refreshForecast();
      pushState();
    } finally {
      fetchingCopilot = false;
    }
  };
  let copilotTimer: NodeJS.Timeout | undefined;
  const scheduleCopilotQuota = (ms: number) => {
    clearTimeout(copilotTimer);
    copilotTimer = setTimeout(() => void refreshCopilotQuota(60_000), ms);
  };
  let codexTimer: NodeJS.Timeout | undefined;
  const scheduleCodexLimits = (ms: number) => {
    clearTimeout(codexTimer);
    codexTimer = setTimeout(() => void refreshCodexLimits(), ms);
  };

  // Where limits go and when they run out: Claude's 5-hour window from transcripts, other windows from % pace.
  const spend = new TranscriptSpend(claudeProjectsDir());
  let forecasting = false;
  const refreshForecast = async () => {
    if (forecasting || !config().get<boolean>('usageLimits', true)) return;
    forecasting = true;
    try {
      const now = Date.now();
      const w = usage?.fiveHour;
      let nextSession: SessionForecast | null = null;
      if (w && w.resetsAt !== null && usage) {
        const live = panes.panes.filter((p) => p.status.state !== 'exited').map((p) => panes.currentSessionId(p));
        const bySession = await spend.read(w.resetsAt - SESSION_WINDOW_MS, now, live);
        nextSession = forecastSession(w, usage.observedAt, bySession, now);
        if (!nextSession) {
          const fromPace = pace.forecast('claude:session', w, now);
          if (fromPace) nextSession = { ...fromPace, bySession: new Map(), percentPerWeight: null };
        }
      }
      const nextWeek = usage?.sevenDay ? pace.forecast('claude:week', usage.sevenDay, now, 7 * 24 * 3600_000) : null;
      const nextCodex = (codexLimits?.windows ?? []).map((cw) => pace.forecast(`codex:${cw.windowMinutes ?? 'x'}`, cw, now, cw.windowMinutes ? cw.windowMinutes * 60_000 : undefined));
      const premium = copilot.quota?.premium;
      // Copilot's premium requests reset monthly; the exact month length only shifts the average slightly.
      const nextCopilot = premium ? pace.forecast('copilot:premium', premium, now, 30 * 24 * 3600_000) : null;
      const changed =
        forecastKey(nextSession) !== forecastKey(forecast) ||
        windowForecastKey(nextWeek) !== windowForecastKey(weekForecast) ||
        nextCodex.map(windowForecastKey).join('|') !== codexForecasts.map(windowForecastKey).join('|') ||
        windowForecastKey(nextCopilot) !== windowForecastKey(copilotForecast);
      const nextCaches = new Map<string, { expiresAt: number; coldPercent: number | null; hitRatio: number | null; missCause: string | null }>();
      for (const p of panes.panes) {
        if (p.status.state === 'exited' || p.agent !== 'claude') continue;
        const id = panes.currentSessionId(p);
        const file = spend.fileOf(id);
        const clock = withReportedCache(file ? await readCacheClock(file).catch(() => null) : null, reportedCaches.get(p.key) ?? null);
        const reported = reportedCaches.get(p.key);
        if (clock) nextCaches.set(id, { expiresAt: clock.expiresAt, coldPercent: coldCostPercent(clock, nextSession?.percentPerWeight ?? null), hitRatio: reported?.hitRatio ?? null, missCause: reported?.lastMissCause ?? null });
      }
      // Codex panes: the context fill from the session's rollout log (an estimate; Codex has no status line).
      for (const p of panes.panes) {
        if (p.status.state === 'exited' || p.agent !== 'codex') continue;
        const id = panes.currentSessionId(p);
        let file = codexRollouts.get(id);
        if (!file) {
          file = (await findCodexRollout(codexSessionsDir(), id).catch(() => null)) ?? undefined;
          if (file) codexRollouts.set(id, file);
        }
        const fill = file ? await readCodexContext(file).catch(() => null) : null;
        if (fill) contextFills.set(p.key, fill);
        else contextFills.delete(p.key);
      }
      const cachesChanged = JSON.stringify([...nextCaches]) !== JSON.stringify([...paneCaches]);
      paneCaches = nextCaches;
      forecast = nextSession;
      weekForecast = nextWeek;
      codexForecasts = nextCodex;
      copilotForecast = nextCopilot;
      if (changed || cachesChanged) pushState();
    } catch {
      forecast = null;
      weekForecast = null;
      codexForecasts = [];
      copilotForecast = null;
    } finally {
      forecasting = false;
    }
  };
  // Claude Code sessions outside a pane report only to the Usage Meter's file: take its report when it is newer.
  const pollMeterReport = async () => {
    if (!config().get<boolean>('usageLimits', true)) return;
    const r = await readMeterReport(os.homedir());
    if (r && r.limits.observedAt <= Date.now() + 60_000 && (!usage || r.limits.observedAt > usage.observedAt)) acceptUsage(r.limits, r.rateLimits);
  };
  // Opt-in (paneherd.liveClaudeUsage): ask Anthropic with Claude Code's own token, so the figures
  // do not wait for the next reply. Claude Code renews the token; an expired one is not sent.
  let fetchingLive = false;
  let liveNextAt = 0;
  const refreshLiveClaudeUsage = async () => {
    if (fetchingLive || Date.now() < liveNextAt) return;
    if (!config().get<boolean>('usageLimits', true) || !config().get<boolean>('liveClaudeUsage', false)) return;
    fetchingLive = true;
    try {
      const token = await readClaudeOAuthToken(claudeConfigDir());
      if (!token || (token.expiresAt !== null && token.expiresAt <= Date.now())) {
        liveNextAt = Date.now() + LIVE_USAGE_RETRY_MS;
        return;
      }
      const r = await fetchClaudeUsage(token.accessToken);
      if (!r.ok || !r.usage) {
        liveNextAt = Date.now() + LIVE_USAGE_RETRY_MS;
        return;
      }
      liveNextAt = Date.now() + LIVE_USAGE_REFRESH_MS;
      acceptUsage(r.usage.limits, r.usage.rateLimits, true);
    } finally {
      fetchingLive = false;
    }
  };
  const meterTimer = setInterval(() => void pollMeterReport(), 15_000);
  // Panes in their own worktree: how far ahead the branch is and what is uncommitted, for the row's merge chip.
  let readingWorktrees = false;
  let lastWorktreePaneStates = '';
  const refreshWorktreeStates = async () => {
    if (readingWorktrees) return;
    readingWorktrees = true;
    try {
      let changed = false;
      const seen = new Set<string>();
      for (const p of panes.panes) {
        const root = p.status.state !== 'exited' && isPaneherdWorktree(p.cwd) ? worktreeRepoRoot(p.cwd) : null;
        if (!root) continue;
        seen.add(p.key);
        const branch = await git(p.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
        const s = await worktreeState(root, { dir: p.cwd, branch: branch && branch !== 'HEAD' ? branch : null }).catch(() => null);
        const prev = worktreeStates.get(p.key);
        if (!s) {
          if (worktreeStates.delete(p.key)) changed = true;
        } else if (!prev || prev.commits !== s.commits || prev.changes !== s.changes) {
          // Test files or test settings the branch's commits changed: read again only when the branch moved.
          const files = s.target && s.commits ? await branchFiles(p.cwd, s.target).catch(() => [] as string[]) : [];
          worktreeStates.set(p.key, { commits: s.commits, changes: s.changes, testsChanged: testsTouched(files).length });
          changed = true;
        }
      }
      for (const k of [...worktreeStates.keys()]) if (!seen.has(k) && worktreeStates.delete(k)) changed = true;
      if (changed) pushState();
    } finally {
      readingWorktrees = false;
    }
  };
  const worktreeTimer = setInterval(() => { if (sidebar.visible) void refreshWorktreeStates(); }, 15_000);
  setTimeout(() => void refreshWorktreeStates(), 3_000);
  void pollMeterReport();
  void refreshLiveClaudeUsage();
  // Usage can change in an agent started outside Paneherd. Keep the meter sources fresh even when
  // the sidebar is hidden and no pane hook fires: Claude comes from the shared meter file, Codex
  // from its session logs, and Copilot from its quota endpoint.
  const externalUsageTimer = setInterval(() => {
    void pollMeterReport();
    void refreshLiveClaudeUsage();
    void refreshCodexLimits();
    void refreshCopilotQuota(60_000);
  }, 15_000);
  let refreshTimer: NodeJS.Timeout | undefined;
  const scheduleSessionRefresh = (ms: number) => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refreshSessions(), ms);
  };
  const interval = setInterval(() => {
    if (sidebar.visible) void refreshSessions();
  }, SESSION_REFRESH_MS);

  const persistPanes = () => {
    const live = panes.panes.flatMap((p) => {
      // A session that has not taken a prompt (or reported its id) yet cannot be resumed later.
      const sessionId = p.status.state === 'exited' ? null : panes.resumableId(p);
      return sessionId ? [{ sessionId, cwd: p.cwd, title: paneTitle(p), agent: p.agent, style: p.style }] : [];
    });
    void context.workspaceState.update(SAVED_PANES_KEY, [...live, ...stillOffered()]);
    void context.workspaceState.update(LIVE_PANES_KEY, panes.records());
  };

  // ------------------------------------------------------------------ actions

  const offerUpgrade = async (message: string, from: PurchaseSource) => {
    const trial = t('Try Pro free for {0} days', TRIAL_DAYS);
    const upgrade = t('Upgrade');
    const enter = t('Enter license key');
    const pick = await vscode.window.showInformationMessage(message, ...(license.canStartTrial ? [trial] : []), upgrade, enter);
    if (pick === trial) await vscode.commands.executeCommand('paneherd.startTrial');
    if (pick === upgrade) await openPurchasePage(from);
    if (pick === enter) await vscode.commands.executeCommand('paneherd.enterLicense');
  };

  /** "answered 37 permission prompts, stopped 3 conflicting edits and sent 2 queued prompts", or null when nothing was counted. */
  const trialSummary = (stats: TrialStats): string | null => {
    const parts = trialHighlights(stats).map(({ kind, count }) => {
      switch (kind) {
        case 'answered':
          return count === 1 ? t('answered 1 permission prompt') : t('answered {0} permission prompts', count);
        case 'conflicts':
          return count === 1 ? t('stopped 1 conflicting edit') : t('stopped {0} conflicting edits', count);
        case 'queued':
          return count === 1 ? t('sent 1 queued prompt') : t('sent {0} queued prompts', count);
      }
    });
    return parts.length ? new Intl.ListFormat(vscode.env.language, { type: 'conjunction' }).format(parts) : null;
  };

  const soundGate = new SoundGate();
  /** A short system sound when a pane needs the user (`paneherd.sound`), the pane they are looking at too. Silent over Remote-SSH, WSL and containers, where it would play on another machine. */
  const playAttentionSound = (state: string) => {
    const setting = config().get<string>('sound', 'off');
    if (!SOUND_SETTINGS.includes(setting as SoundSetting) || !soundWanted(setting as SoundSetting, state) || vscode.env.remoteName || !soundGate.allow(Date.now())) return;
    void playSound();
  };

  // ------------------------------------------------------------------ the bell in the sidebar's title bar
  /** The sound choice from before the bell was turned off, brought back when it is turned on. */
  const ALERTS_SOUND_KEY = 'paneherd.alertsLastSound';
  const readAlerts = (): Alerts => {
    const sound = config().get<string>('sound', 'off');
    return { notifications: config().get<boolean>('notifications', true), sound: SOUND_SETTINGS.includes(sound as SoundSetting) ? (sound as SoundSetting) : 'off' };
  };
  /** The bell and the slashed bell are two commands; this context key picks which one shows. */
  const showAlertsState = () => void vscode.commands.executeCommand('setContext', 'paneherd.bellOn', alertsOn(readAlerts()));
  /** Writes where the value is set now, so a workspace that set it does not go on overriding the click. */
  const writeSetting = (key: string, value: unknown) =>
    config().update(key, value, config().inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
  const setAlerts = async (on: boolean) => {
    const now = readAlerts();
    if (alertsOn(now) !== on) {
      const { next, keep } = toggleAlerts(now, context.globalState.get<SoundSetting>(ALERTS_SOUND_KEY));
      await context.globalState.update(ALERTS_SOUND_KEY, keep);
      await writeSetting('notifications', next.notifications);
      await writeSetting('sound', next.sound);
    }
    showAlertsState();
    // Turning it on plays the sound once, so you hear what a pane needing you sounds like.
    if (on && !vscode.env.remoteName) void playSound();
    void vscode.window.setStatusBarMessage(on ? t('Paneherd: sound and notifications on') : t('Paneherd: sound and notifications off'), 3000);
  };
  showAlertsState();

  let reviewState = parseReviewState(context.globalState.get<unknown>(REVIEW_KEY));
  let reviewShown = false;
  const saveReview = (next: ReviewState) => {
    reviewState = next;
    void context.globalState.update(REVIEW_KEY, next);
  };
  /**
   * A turn finished in a pane. After several days of use, and while the user is at that pane,
   * asks once for a review on the registry this editor installs from: the Marketplace for
   * VS Code, Open VSX for Cursor and the other forks.
   */
  const noteFinishedTurn = async (looking: boolean) => {
    const counted = noteTurn(reviewState, Date.now());
    if (counted !== reviewState) saveReview(counted);
    if (!looking || reviewShown || !shouldAsk(reviewState, Date.now())) return;
    reviewShown = true;
    saveReview(noteAsked(reviewState, Date.now()));
    const rate = t('Rate Paneherd');
    const later = t('Later');
    const never = t("Don't ask again");
    const pick = await vscode.window.showInformationMessage(
      t('Is Paneherd saving you time? A short review helps other people find it.'),
      rate,
      later,
      never,
    );
    const answer: ReviewAnswer | undefined = pick === rate ? 'rate' : pick === never ? 'never' : pick === later ? 'later' : undefined;
    saveReview(noteAnswer(reviewState, answer));
    if (answer === 'rate') await vscode.env.openExternal(vscode.Uri.parse(reviewUrl(vscode.env.uriScheme)));
  };

  let trialOfferState = parseTrialOffer(context.globalState.get<unknown>(TRIAL_OFFER_KEY));
  /**
   * A pane stopped for permission. Without Pro and without a used trial, offers the trial once, when
   * two panes wait at once or the third prompt has come up: the moment the permission inbox helps.
   */
  const noteFreePermissionPrompt = (p: { agent: string }) => {
    if (trialOfferState.offered || license.entitlements.permissionInbox || !license.canStartTrial) return;
    if (!(AGENTS[p.agent as keyof typeof AGENTS].full || p.agent === 'antigravity')) return;
    const waiting = panes.panes.filter((x) => x.status.state === 'permission').length;
    const { state, offer } = notePermissionPrompt(trialOfferState, waiting);
    trialOfferState = state;
    void context.globalState.update(TRIAL_OFFER_KEY, state);
    if (!offer) return;
    void offerUpgrade(
      waiting >= 2
        ? t('{0} panes are waiting for your permission. Pro answers them all from one inbox in the sidebar.', waiting)
        : t('Permission prompts keep stopping your panes. Pro answers them all from one inbox in the sidebar.'),
      'pro-feature',
    );
  };

  const TRIAL_END_NOTICED_KEY = 'paneherd.trialEndNoticed';
  /** Says once that the trial is over, and what Pro did during it; panes already open keep running. */
  const noticeTrialEnded = async () => {
    const ends = license.trialEndsAt;
    if (ends === null || ends > Date.now() || license.entitlements.plan === 'pro' || context.globalState.get(TRIAL_END_NOTICED_KEY)) return;
    await context.globalState.update(TRIAL_END_NOTICED_KEY, true);
    const upgrade = t('Upgrade');
    const enter = t('Enter license key');
    const summary = trialSummary(parseTrialStats(context.globalState.get<unknown>(TRIAL_STATS_KEY)));
    const pick = await vscode.window.showInformationMessage(
      summary
        ? t('Your Pro trial has ended. During it, Pro {0}. The permission inbox, the conflict guard and the task queue need Pro.', summary)
        : t('Your Pro trial has ended. The permission inbox, the conflict guard and the task queue need Pro.'),
      upgrade,
      enter,
    );
    if (pick === upgrade) await openPurchasePage('trial-end');
    if (pick === enter) await vscode.commands.executeCommand('paneherd.enterLicense');
  };

  const licenseErrorText = (error: LicenseError): string =>
    error === 'expired' ? t('This license key has expired.') : error === 'unsupported' ? t('This license key needs a newer version of Paneherd.') : t('This is not a valid Paneherd license key.');

  /** A key from the site's key page (ACTIVATE_URI_PATH): checked offline, stored only once the user confirms. */
  const activateFromUri = async (key: string) => {
    const r = verifyLicenseKey(key, LICENSE_PUBLIC_KEY_PEM);
    if (!r.ok) {
      void vscode.window.showErrorMessage(licenseErrorText(r.error));
      return;
    }
    if (license.result?.ok && license.result.license.lid === r.license.lid) {
      void vscode.window.showInformationMessage(t('Pro is already active.'));
      return;
    }
    const activate = t('Activate');
    const until = r.license.exp === null ? null : new Date(r.license.exp).toLocaleDateString(vscode.env.language, { day: 'numeric', month: 'long', year: 'numeric' });
    const pick = await vscode.window.showInformationMessage(
      t('Activate this Paneherd Pro key?'),
      { modal: true, detail: until ? t('Paneherd Pro for {0}, valid until {1}.', r.license.sub, until) : t('Paneherd Pro for {0}.', r.license.sub) },
      activate,
    );
    // Stored the same way as a key pasted into Enter License Key.
    if (pick === activate) await vscode.commands.executeCommand('paneherd.enterLicense', key);
  };

  /** Queue a prompt for these panes; on the free plan, offer Pro instead. */
  const queuePrompt = (keys: readonly string[], text: string): string | undefined => {
    if (!license.entitlements.taskQueue) {
      void offerUpgrade(t('With Pro, queue prompts for busy panes: the first selected pane to end its turn takes the next one.'), 'task-queue');
      return undefined;
    }
    return queue.add(text, keys)?.id;
  };

  /** `from` names the Upgrade that was clicked; it travels only in the link the user opens. */
  const openPurchasePage = async (from: PurchaseSource) => {
    if (PURCHASE_URL) {
      await vscode.env.openExternal(vscode.Uri.parse(purchaseUrl(PURCHASE_URL, from)));
      return;
    }
    const enter = t('Enter license key');
    const pick = await vscode.window.showInformationMessage(t('Pro licenses are not on sale yet. If you already have a key, enter it.'), enter);
    if (pick === enter) await vscode.commands.executeCommand('paneherd.enterLicense');
  };

  /**
   * The folder a new pane runs in when it gets its own git worktree: a fresh one under the
   * repository's .claude/worktrees, with the ignored files it is set to take (.env). A folder
   * outside a repository, or a failure, opens as it is. With `ask`, the user picks the branch
   * it starts from; undefined when they cancel.
   */
  const worktreeFor = async (cwd: string, ask = false): Promise<string | undefined> => {
    const root = await gitRoot(cwd);
    if (!root) {
      void vscode.window.showInformationMessage(t('{0} is not in a git repository, so the session opened there without a worktree.', cwd));
      return cwd;
    }
    const base = ask ? await pickWorktreeBase(root) : 'HEAD';
    if (!base) return undefined;
    let dir: string;
    try {
      dir = (await createWorktree(root, base)).dir;
    } catch (e) {
      void vscode.window.showWarningMessage(t('Could not create a git worktree ({0}); the session opened in the folder itself.', e instanceof Error ? e.message : String(e)));
      return cwd;
    }
    await copyIncluded(root, dir, config().get<string[]>('worktreeInclude') ?? []).catch((e: unknown) => {
      void vscode.window.showWarningMessage(t('Could not copy the ignored files into the new worktree: {0}', e instanceof Error ? e.message : String(e)));
    });
    return dir;
  };

  /** A pane in a worktree of ours gets the worktree's own PORT, when `paneherd.worktreePort` gives a first port. */
  const withWorktreePort = async (req: OpenRequest): Promise<OpenRequest> => {
    const first = config().get<number>('worktreePort') ?? 0;
    const root = worktreeRepoRoot(req.cwd);
    if (!first || !root) return req;
    const port = await worktreePort(root, req.cwd, first).catch(() => null);
    return port === null ? req : withEnv(req, { PORT: String(port) });
  };

  /**
   * A Claude Code pane of a profile runs with that profile's CLAUDE_CONFIG_DIR: the one
   * asked for, or, when it resumes a conversation, the profile the conversation is saved in.
   */
  const withProfile = async (req: OpenRequest, profile: string | undefined): Promise<OpenRequest> => {
    if ((req.agent ?? 'claude') !== 'claude') return req;
    let dir = profile ? claudeProfiles().get(profile) : undefined;
    if (!dir && req.resumeId) {
      const root = await index.rootOf(req.resumeId);
      const own = root ? path.dirname(root) : null;
      if (own && !sameFolder(own, claudeConfigDir())) dir = own;
    }
    return dir ? withEnv(req, { CLAUDE_CONFIG_DIR: dir }) : req;
  };

  /** Folders of the open panes that run in a worktree of ours, by pane, so one can be cleaned up after its pane is gone. */
  const worktreePanes = new Map<string, { dir: string; prompts: number }>();
  const noteWorktreePanes = () => {
    for (const p of panes.panes) if (isPaneherdWorktree(p.cwd)) worktreePanes.set(p.key, { dir: p.cwd, prompts: p.prompts });
  };
  const cleanupClosedWorktree = async (key: string) => {
    const note = worktreePanes.get(key);
    worktreePanes.delete(key);
    const dir = note?.dir;
    const root = dir ? worktreeRepoRoot(dir) : null;
    // A conversation is saved under the folder it ran in: once a prompt was sent, the folder
    // stays so the session can be resumed from the sidebar, even if no file changed.
    if (!dir || !root || !note || note.prompts > 0 || panes.panes.some((p) => p.cwd === dir)) return;
    const r = await cleanupWorktree(root, dir);
    if (r.removed) return;
    if (r.reason === 'changes' || r.reason === 'commits') {
      const review = t('Review');
      void vscode.window
        .showInformationMessage(t('Kept the worktree {0}: it has {1}.', dir, r.reason === 'changes' ? t('uncommitted changes') : t('commits of its own')), review)
        .then((pick) => {
          if (pick === review) void vscode.commands.executeCommand('paneherd.reviewWorktrees', { dir });
        });
    }
  };

  const openPane = async (req: OpenRequest, profile?: string): Promise<Pane | undefined> => {
    await panes.reconcile();
    const r = await panes.open(await withWorktreePort(await withProfile(req, profile)));
    if (!r.ok) {
      const settings = t('Open settings');
      // Not awaited: callers (commands, restore) must not hang until the toast is dismissed.
      void vscode.window.showErrorMessage(r.error, settings).then((pick) => {
        if (pick === settings) void vscode.commands.executeCommand('workbench.action.openSettings', `paneherd.${AGENT_SETTINGS[req.agent ?? 'claude'].path}`);
      });
      return undefined;
    }
    offered = [];
    return r.pane;
  };

  orchestrator = new Orchestrator(
    {
      panes,
      queue,
      openPane,
      worktreeFor: async (cwd) => (await worktreeFor(cwd)) ?? cwd,
      lastReply: async (key) => {
        const page = await paneHistory(key, undefined);
        return page.items.findLast((i) => i.kind === 'assistant')?.text ?? null;
      },
      endpoint: () => ({ port: hookServer.port, token: hookServer.token }),
      storageDir: context.globalStorageUri.fsPath,
      enabled: () => license.entitlements.orchestration,
      tiers: () => tiersFrom(config().get('orchestration.tiers')),
      caps: () => capsFrom(config().get('orchestration.maxWorkers'), config().get('orchestration.maxWorkersPerGoal')),
      save: (leads) => {
        void context.workspaceState.update(LEADS_KEY, leads);
        // A worker is known as one only after its pane opened: group it under its lead now.
        pushState();
      },
      title: paneTitle,
      checkMinutes: () => {
        const m = config().get<number>('mergeQueue.checkMinutes') ?? 15;
        return Number.isFinite(m) && m > 0 ? Math.min(m, 240) : 15;
      },
      quota: quotaView,
      spillAt: () => {
        const v = config().get<number>('orchestration.spillToCodexAt') ?? 90;
        return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 90;
      },
    },
    // Leads whose panes are gone are dropped once the panes are known (onDidClose does not fire for them).
    context.workspaceState.get<StoredLead[]>(LEADS_KEY, []).filter((l) => l && typeof l.key === 'string' && Array.isArray(l.workers)),
  );
  context.subscriptions.push(orchestrator);
  const crossReviews = new CrossReviews({
    panes,
    queue,
    openPane,
    lastReply: async (key) => {
      const page = await paneHistory(key, undefined);
      return page.items.findLast((i) => i.kind === 'assistant')?.text ?? null;
    },
    title: paneTitle,
    agentLabel,
    enabled: () => license.entitlements.orchestration,
    offerUpgrade: () => void offerUpgrade(t('A review by another agent, read-only in the worktree, is part of Pro.'), 'pro-feature'),
  });
  context.subscriptions.push(crossReviews);

  /** A local agent was just added: pick it in the sidebar and offer a first session. */
  const added = (agent: AgentId | undefined): AgentId | undefined => {
    if (!agent) return undefined;
    // The new list first, unthrottled, so the sidebar knows the agent it is told to pick.
    sidebar.update(buildState());
    sidebar.reply({ t: 'pickAgent', agent });
    const start = t('New session');
    void vscode.window
      .showInformationMessage(t('{0} added. It runs in a pane as a plain terminal: Paneherd shows no status or usage for it.', agentLabel(agent)), start)
      .then((pick) => {
        if (pick === start) void vscode.commands.executeCommand('paneherd.newSession', { agent });
      });
    return agent;
  };

  const pickFolder = async (agent: AgentId): Promise<string | undefined> => {
    const state = buildState();
    const browse = t('Browse…');
    const items: vscode.QuickPickItem[] = [
      ...state.folders.map((f) => ({ label: baseName(f), description: f })),
      { label: `$(folder-opened) ${browse}`, description: '' },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: t('Folder for the new {0} session', agentLabel(agent)) });
    if (!pick) return undefined;
    if (pick.description) return pick.description;
    const uris = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false });
    return uris?.[0]?.fsPath;
  };

  /**
   * The sidebar's Terminal switch: new panes open in the other kind. Open panes keep running where
   * they are; the idle ones can move over now (a restart, which carries on the same session).
   */
  const switchTerminal = async (kind: 'native' | 'paneherd') => {
    await config().update('terminal', kind, vscode.ConfigurationTarget.Global);
    pushState();
    const other = panes.panes.filter((p) => p.status.state !== 'exited' && panes.surfaceKindOf(p) !== kind);
    if (!other.length) return;
    // Only panes whose status Paneherd follows and that wait for the user: a pane whose agent
    // reports nothing may be mid-task, and most such agents start a new session on restart.
    const isIdle = (p: Pane) => p.tracked && AGENTS[p.agent].reportsStatus && (p.status.state === 'ready' || p.status.state === 'finished');
    const idle = other.filter(isIdle);
    const where = kind === 'paneherd' ? t("Paneherd's own terminal") : t('a VS Code terminal');
    const move = t('Move idle panes');
    const text = idle.length
      ? t('New panes open in {0}. Move the {1} idle panes there now? They restart and carry on with the same session.', where, idle.length)
      : t('New panes open in {0}. The open panes are busy, so they stay where they are.', where);
    const pick = await vscode.window.showInformationMessage(text, ...(idle.length ? [move] : []));
    if (pick !== move) return;
    for (const p of idle) {
      // Busy by now: leave it, the user can restart it later.
      if (!isIdle(p)) continue;
      await panes.restart(p.key);
    }
  };

  const restore = async () => {
    const list = stillOffered();
    offered = [];
    for (const s of list) {
      const agent = isAgentId(s.agent) ? s.agent : 'claude';
      // Only Claude Code sessions leave a transcript Paneherd can check; other agents say so themselves when they cannot resume.
      if (AGENTS[agent].full && !(await index.hasTranscript(s.sessionId))) continue;
      if (!(await openPane({ cwd: s.cwd, agent, resumeId: s.sessionId, title: s.title, style: parsePaneStyle(s.style) }))) break;
    }
    pushState();
  };

  // One content search at a time: a newer query from the search box aborts the older one.
  let contentSearch: AbortController | undefined;
  const searchContent = async (q: string, seq: number) => {
    contentSearch?.abort();
    const ac = new AbortController();
    contentSearch = ac;
    const started = Date.now();
    try {
      const r = await index.searchContent(q, {
        signal: ac.signal,
        // Only the first search reads every transcript; don't flash progress for quick ones.
        onProgress: (done, total) => {
          if (Date.now() - started > 300 && (done % 10 === 0 || done === total)) sidebar.reply({ t: 'contentProgress', seq, done, total });
        },
      });
      // null: aborted, or a query too short to search (the webview sends '' to cancel).
      if (!r || ac.signal.aborted) return;
      const now = Date.now();
      sidebar.reply({
        t: 'contentResults',
        seq,
        matches: r.matches.map((x) => ({ session: toSidebarSession(x.session, now), hitCount: x.hitCount, hits: x.hits })),
        truncated: r.truncated,
      });
    } catch (e) {
      if (!ac.signal.aborted) sidebar.reply({ t: 'contentError', seq, message: e instanceof Error ? e.message : String(e) });
    }
  };

  async function onSidebarMessage(m: SidebarMessage): Promise<void> {
    switch (m.t) {
      case 'ready':
        sidebar.resend();
        void refreshSessions();
        return;
      case 'searchContent':
        return searchContent(m.q, m.seq);
      case 'refresh':
        return refreshSessions();
      case 'new':
        await vscode.commands.executeCommand('paneherd.newSession', {
          ...(m.cwd ? { cwd: m.cwd } : {}),
          agent: isAgentId(m.agent) ? m.agent : undefined,
          worktree: m.worktree === true,
          ...(typeof m.profile === 'string' ? { profile: m.profile } : {}),
        });
        return;
      case 'style':
        return panes.setStyle(m.key, parsePaneStyle({ name: m.name, color: m.color, icon: m.icon }));
      case 'open':
        await openPane({ cwd: m.cwd, resumeId: m.sessionId, title: m.title, agent: m.agent ?? 'claude' });
        return;
      case 'focus':
        return panes.focus(m.key);
      case 'close':
        return panes.close(m.key);
      case 'restart': {
        const r = await panes.restart(m.key);
        if (!r.ok) void vscode.window.showErrorMessage(r.error);
        return;
      }
      case 'handoff':
        await vscode.commands.executeCommand('paneherd.handoff', m.key);
        return;
      case 'broadcast': {
        const sent = panes.broadcast(m.keys, m.text);
        if (sent) void vscode.window.setStatusBarMessage(t('Sent to {0} panes', sent), 3000);
        return;
      }
      case 'queue':
        if (Array.isArray(m.keys) && typeof m.text === 'string') queuePrompt(m.keys, m.text);
        return;
      case 'unqueue':
        queue.remove(m.id);
        return;
      case 'pauseQueue':
        queue.setPaused(m.paused === true);
        return;
      case 'arrange':
        return panes.arrange();
      case 'terminal':
        return switchTerminal(m.kind === 'paneherd' ? 'paneherd' : 'native');
      case 'nextWaiting':
        return void vscode.commands.executeCommand('paneherd.focusNextWaiting');
      case 'restore':
        return restore();
      case 'license':
        await vscode.commands.executeCommand('paneherd.enterLicense');
        return;
      case 'upgrade':
        return openPurchasePage(m.from === 'pro-feature' ? 'pro-feature' : 'sidebar');
      case 'startTrial':
        await vscode.commands.executeCommand('paneherd.startTrial');
        return;
      case 'connectCopilot':
        return refreshCopilotQuota(0, true);
      case 'settings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'paneherd');
        return;
      case 'pairPhone':
        await vscode.commands.executeCommand('paneherd.pairPhone');
        return;
      case 'tourDone':
        await context.globalState.update(TOUR_KEY, 'done');
        pushState();
        return;
      case 'addAgent':
        await vscode.commands.executeCommand('paneherd.addLocalAgent');
        return;
      case 'manageAgents':
        await vscode.commands.executeCommand('paneherd.manageLocalAgents');
        return;
      case 'leadSpill':
        if (typeof m.key === 'string') orchestrator?.setSpill(m.key, m.on === true);
        pushState();
        return;
      case 'permission': {
        const decisions: readonly InboxDecision[] = ['allow', 'always', 'deny', 'terminal'];
        if (!decisions.includes(m.decision)) return;
        const item = inbox.items.find((i) => i.id === m.id);
        inbox.decide(m.id, m.decision);
        if (item && m.decision === 'terminal') panes.focus(item.paneKey);
        return;
      }
      case 'revisePlan': {
        const note = await vscode.window.showInputBox({
          title: t('What should change in the plan?'),
          prompt: t('Claude revises the plan with your note and shows it again.'),
          ignoreFocusOut: true,
        });
        if (note?.trim()) inbox.decide(m.id, 'deny', note);
        return;
      }
    }
  }

  // ------------------------------------------------------------------ wiring

  /** Repositories worktrees can be in: the workspace's and the open panes'. */
  const repoRoots = async (): Promise<string[]> => {
    const dirs = [...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath), ...panes.panes.map((p) => p.cwd)];
    const roots = new Map<string, string>();
    for (const d of dirs) {
      const root = worktreeRepoRoot(d) ?? (await gitRoot(d));
      if (root) roots.set(process.platform === 'linux' ? root : root.toLowerCase(), root);
    }
    return [...roots.values()];
  };
  /** The open panes running in `dir`, the one that works there (not a reviewer) first. */
  const panesInDir = (dir: string): Pane[] => {
    const same = (a: string) => (process.platform === 'linux' ? path.normalize(a) === path.normalize(dir) : path.normalize(a).toLowerCase() === path.normalize(dir).toLowerCase());
    const here = panes.panes.filter((x) => x.status.state !== 'exited' && same(x.cwd));
    return [...here.filter((x) => !crossReviews.isReviewer(x.key)), ...here.filter((x) => crossReviews.isReviewer(x.key))];
  };
  const paneInDir = (dir: string): Pane | undefined => panesInDir(dir)[0];
  let mergeOutput: vscode.OutputChannel | undefined;
  context.subscriptions.push({ dispose: () => mergeOutput?.dispose() });

  context.subscriptions.push(
    { dispose: () => (clearInterval(meterTimer), clearInterval(worktreeTimer)) },
    { dispose: () => clearInterval(externalUsageTimer) },
    hookServer,
    inbox,
    phoneNotifier,
    queue,
    panes,
    license,
    sidebar,
    statusItem,
    { dispose: () => (clearInterval(interval), clearInterval(meterTimer), clearTimeout(pushTimer), clearTimeout(refreshTimer), clearTimeout(codexTimer), clearTimeout(copilotTimer), contentSearch?.abort()) },
    vscode.window.registerWebviewViewProvider(SidebarView.id, sidebar, { webviewOptions: { retainContextWhenHidden: false } }),
    panes.onDidChange(() => {
      persistPanes();
      pushState();
    }),
    inbox.onDidChange(() => pushState()),
    queue.onDidChange(() => {
      persistQueue();
      pushState();
    }),
    queue.onDidDeliver(() => countTrialOnce('queued')),
    inbox.onDidAnswer((item) => {
      countTrialOnce('answered');
      // Claude shows one prompt at a time; another one waiting keeps the pane waiting.
      if (!inbox.hasPending(item.paneKey)) panes.permissionAnswered(item.paneKey);
    }),
    inbox.onDidAdd((item) => {
      const p = panes.get(item.paneKey);
      notifyPhones(item.paneKey, !!p && panes.isLookingAt(p));
      if (!p || !config().get<boolean>('notifications', true)) return;
      // Looking at the pane: Claude's own dialog is right there.
      if (panes.isLookingAt(p)) return;
      const allow = t('Allow');
      const deny = t('Deny');
      const show = t('Show');
      // A question is answered in the terminal (or on the phone), with its options.
      if (askedQuestions(item.call)) {
        void vscode.window.showInformationMessage(`${paneTitle(p)} · ${baseName(p.cwd)}: ${stateLabel('question')}`, show).then((pick) => {
          if (pick === show) panes.focus(p.key);
        });
        return;
      }
      const what = describeToolCall(item.call);
      // A toast cannot be taken back once the prompt is answered elsewhere (the sidebar, the
      // phone, the terminal, or a revised plan); its buttons then say so and show the pane.
      const decide = (decision: InboxDecision) => {
        if (inbox.decide(item.id, decision)) return;
        void vscode.window.showInformationMessage(`${paneTitle(p)} · ${baseName(p.cwd)}: ${t('That prompt was already answered.')}`, show).then((pick) => {
          if (pick === show) panes.focus(p.key);
        });
      };
      // A plan is read before it is approved: the toast offers Approve for one already read in the sidebar.
      if (proposedPlan(item.call)) {
        const approve = t('Approve');
        void vscode.window.showInformationMessage(`${paneTitle(p)} · ${baseName(p.cwd)}: ${t('Plan ready')}${what ? ` — ${what}` : ''}`, approve, show).then((pick) => {
          if (pick === approve) decide('allow');
          else if (pick === show) panes.focus(p.key);
        });
        return;
      }
      const text = `${paneTitle(p)} · ${baseName(p.cwd)}: ${item.call.name}${what ? ` — ${what}` : ''}${item.conflict ? ` (${item.conflict})` : ''}`;
      void vscode.window.showInformationMessage(text, allow, deny, show).then((pick) => {
        if (pick === allow) decide('allow');
        else if (pick === deny) decide('deny');
        else if (pick === show) panes.focus(p.key);
      });
    }),
    panes.onDidChange(noteWorktreePanes),
    // A worktree pane that became idle (or whose turn ended) is the moment its merge chip changes.
    panes.onDidChange(() => {
      const key = panes.panes.filter((p) => isPaneherdWorktree(p.cwd)).map((p) => `${p.key}:${p.status.state}`).join('|');
      if (key === lastWorktreePaneStates) return;
      lastWorktreePaneStates = key;
      void refreshWorktreeStates();
    }),
    panes.onDidClose((key) => {
      void cleanupClosedWorktree(key);
      phoneNotifier.cancel(key);
      inbox.dropPane(key);
      conflictNotes.delete(key);
      fileWrites.prune(Date.now(), key);
    }),
    // A held Codex prompt hides Codex's own dialog; looking at the pane hands it back to the terminal.
    panes.onDidLook((p) => {
      if (p.agent === 'codex') inbox.dropPane(p.key);
    }),
    panes.onAlarm((p) => {
      const alarm = p.activity.alarm;
      if (!alarm || !config().get<boolean>('notifications', true)) return;
      const show = t('Show');
      // Only Claude panes can be cleared and briefed in place.
      const fresh = p.agent === 'claude' ? t('Start fresh') : null;
      void vscode.window.showWarningMessage(`${paneTitle(p)} · ${baseName(p.cwd)}: ${alarmText(alarm)}`, show, ...(fresh ? [fresh] : [])).then((pick) => {
        if (pick === show) panes.focus(p.key);
        else if (pick && pick === fresh) void vscode.commands.executeCommand('paneherd.startFresh', p.key);
      });
    }),
    panes.onNeedsYou(({ pane, looking }) => {
      notifyPhones(pane.key, looking);
      // The pane in front of you gets the sound too (no notification: you can see it), for when you are
      // looking away from the screen. Elsewhere, onAttention plays it with the notification.
      if (looking && !queue.sendingTo(pane.key)) playAttentionSound(pane.status.state);
      if (pane.status.state === 'finished') void noteFinishedTurn(looking);
    }),
    panes.onAttention((p) => {
      // The queue is already typing the next prompt in: the turn did not really end.
      if (!queue.sendingTo(p.key)) playAttentionSound(p.status.state);
      if (!config().get<boolean>('notifications', true)) return;
      if (p.status.state === 'permission') noteFreePermissionPrompt(p);
      // A prompt in the inbox has its own notification, with Allow and Deny.
      if (p.status.state === 'permission' && inbox.hasPending(p.key)) return;
      // The turn ended and the queue is already typing the next prompt in.
      if (queue.sendingTo(p.key)) return;
      const show = t('Show');
      void vscode.window.showInformationMessage(`${paneTitle(p)} · ${baseName(p.cwd)}: ${stateLabel(p.status.state)}`, show).then((pick) => {
        if (pick === show) panes.focus(p.key);
      });
    }),
    license.onDidChange(() => {
      queue.pump();
      pushState();
    }),
    license.onDidEndTrial(() => void noticeTrialEnded()),
    vscode.authentication.onDidChangeSessions((e) => {
      if (e.provider.id === 'github') void refreshCopilotQuota(0);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('paneherd.gridColumns')) void panes.arrange();
      if (e.affectsConfiguration('paneherd.liveClaudeUsage')) {
        liveNextAt = 0;
        void refreshLiveClaudeUsage();
      }
      if (
        ['notifications', 'permissionInbox', 'defaultAgent', 'density', 'fontScale', 'paneDetails', 'sessionPrompt', 'statusPalette', 'statusColors'].some((k) =>
          e.affectsConfiguration(`paneherd.${k}`),
        ) ||
        CUSTOM_AGENT_IDS.some((id) => e.affectsConfiguration(`paneherd.${id}Path`) || e.affectsConfiguration(`paneherd.${id}Label`))
      )
        pushState();
    }),

    companion,
    companionAuth,
    remoteDevices,
    remote,
    remoteDevices.onDidChange(() => remote.reconcile()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('paneherd.remoteRelay')) remote.reconcile();
    }),
    vscode.commands.registerCommand('paneherd.pairPhone', () => remote.pair()),
    vscode.commands.registerCommand('paneherd.alertsOn', () => setAlerts(true)),
    vscode.commands.registerCommand('paneherd.alertsOff', () => setAlerts(false)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('paneherd.notifications') || e.affectsConfiguration('paneherd.sound')) showAlertsState();
    }),
    vscode.commands.registerCommand('paneherd.showTour', async () => {
      await context.globalState.update(TOUR_KEY, 'show');
      pushState();
      await vscode.commands.executeCommand('workbench.view.extension.paneherd');
    }),
    vscode.commands.registerCommand('paneherd.unpairPhones', () => remote.unpair()),
    // The browser notifies only while the user looks away from this window.
    vscode.window.onDidChangeWindowState(() => pushState()),
    companionAuth.onDidChange(() => {
      if (companionAuth.paired) void startCompanion();
      else companion.stop();
    }),
    vscode.window.registerUriHandler({
      handleUri(uri) {
        // From the site's key page: activate the key it shows, once the user confirms.
        if (uri.path === ACTIVATE_URI_PATH) return void activateFromUri(new URLSearchParams(uri.query).get('key') ?? '');
        // From the browser: bring the editor to the front, at the pane.
        if (uri.path !== FOCUS_URI_PATH) return;
        const key = new URLSearchParams(uri.query).get('pane');
        if (key && panes.get(key)) panes.focus(key);
      },
    }),
    vscode.commands.registerCommand('paneherd.pairCompanion', async (arg?: { show?: boolean }) => {
      if (!(await startCompanion())) {
        void vscode.window.showErrorMessage(
          t('The Chrome companion cannot connect: ports {0}–{1} on 127.0.0.1 are all in use.', COMPANION_PORTS[0]!, COMPANION_PORTS[COMPANION_PORTS.length - 1]!),
        );
        return undefined;
      }
      const code = companion.pair();
      if (arg?.show === false) return code;
      const copy = t('Copy code');
      const get = t('Get the extension');
      void vscode.window
        .showInformationMessage(
          t('Chrome companion pairing code: {0}', formatPairingCode(code)),
          { modal: true, detail: t('Open the Paneherd Companion in Chrome and enter this code. It works once, for 5 minutes.') },
          ...(COMPANION_URL ? [copy, get] : [copy]),
        )
        .then((pick) => {
          if (pick === copy) void vscode.env.clipboard.writeText(code);
          if (pick === get && COMPANION_URL) void vscode.env.openExternal(vscode.Uri.parse(COMPANION_URL));
        });
      return code;
    }),
    vscode.commands.registerCommand('paneherd.unpairCompanion', async () => {
      await companionAuth.clear();
      companion.disconnectAll();
      companion.stop();
      void vscode.window.showInformationMessage(t('Chrome companions disconnected. Pair again to reconnect.'));
    }),

    vscode.commands.registerCommand('paneherd.newSession', async (arg?: { cwd?: string; agent?: AgentId; worktree?: boolean; pickBase?: boolean; profile?: string; skipPermissions?: boolean } | vscode.Uri) => {
      const agent = !(arg instanceof vscode.Uri) && isAgentId(arg?.agent) ? arg.agent : defaultAgent();
      const profile = !(arg instanceof vscode.Uri) && agent === 'claude' ? arg?.profile : undefined;
      if (profile && !claudeProfiles().has(profile)) {
        void vscode.window.showWarningMessage(t('There is no Claude profile named {0} in paneherd.claudeProfiles.', profile));
        return undefined;
      }
      const cwd = arg instanceof vscode.Uri ? arg.fsPath : arg?.cwd ?? (await pickFolder(agent));
      if (!cwd) return undefined;
      const worktree = !(arg instanceof vscode.Uri) && arg?.worktree === true;
      const ask = !(arg instanceof vscode.Uri) && (arg?.pickBase === true || config().get<string>('worktreeBase') === 'ask');
      const dir = worktree ? await worktreeFor(cwd, ask) : cwd;
      if (!dir) return undefined;
      // The zap marks the pane in its tab and the sidebar; the flags stay with it through Restart and Reload Window.
      const skip = !(arg instanceof vscode.Uri) && arg?.skipPermissions === true && AGENTS[agent].skipPermissions.length > 0;
      const req: OpenRequest = skip ? withArgs({ cwd: dir, agent, style: { name: null, color: null, icon: 'zap' } }, AGENTS[agent].skipPermissions) : { cwd: dir, agent };
      return (await openPane(req, profile))?.key;
    }),
    vscode.commands.registerCommand('paneherd.newSessionSkipPermissions', async (arg?: { cwd?: string; agent?: AgentId; worktree?: boolean }) => {
      const able = AGENT_IDS.filter((a) => AGENTS[a].skipPermissions.length > 0);
      const first = defaultAgent();
      const agent =
        arg?.agent && able.includes(arg.agent)
          ? arg.agent
          : (
              await vscode.window.showQuickPick(
                [...able.filter((a) => a === first), ...able.filter((a) => a !== first)].map((a) => ({ label: AGENTS[a].label, description: AGENTS[a].skipPermissions.join(' '), agent: a })),
                { title: t('New session without permission prompts') },
              )
            )?.agent;
      if (!agent) return undefined;
      const start = t('Start without prompts');
      const pick = await vscode.window.showWarningMessage(
        t('{0} will run commands and change files without asking first ({1}). Use it only where a mistake is cheap to undo, such as a worktree.', AGENTS[agent].label, AGENTS[agent].skipPermissions.join(' ')),
        { modal: true },
        start,
      );
      if (pick !== start) return undefined;
      return vscode.commands.executeCommand('paneherd.newSession', { ...arg, agent, skipPermissions: true });
    }),
    vscode.commands.registerCommand('paneherd.newSessionWithProfile', async (arg?: { cwd?: string; worktree?: boolean }) => {
      const profiles = claudeProfiles();
      if (!profiles.size) {
        const open = t('Open settings');
        const pick = await vscode.window.showInformationMessage(t('Add a profile to paneherd.claudeProfiles first: a name and the folder its Claude Code keeps its sign-in in.'), open);
        if (pick === open) void vscode.commands.executeCommand('workbench.action.openSettings', 'paneherd.claudeProfiles');
        return undefined;
      }
      const items = [
        { label: t('Default'), description: claudeConfigDir(), profile: undefined as string | undefined },
        ...[...profiles].map(([name, dir]) => ({ label: name, description: dir, profile: name as string | undefined })),
      ];
      const pick = await vscode.window.showQuickPick(items, { title: t('Claude Code profile') });
      if (!pick) return undefined;
      return vscode.commands.executeCommand('paneherd.newSession', { ...arg, agent: 'claude', profile: pick.profile });
    }),
    vscode.commands.registerCommand('paneherd.newLeadSession', async (arg?: { cwd?: string; goal?: string }) => {
      if (!license.entitlements.orchestration) {
        void offerUpgrade(t('Lead sessions, which hand parts of a goal to worker panes, are part of Pro.'), 'pro-feature');
        return undefined;
      }
      const cwd = arg?.cwd ?? (await pickFolder('claude'));
      if (!cwd) return undefined;
      const goal =
        arg?.goal ??
        (await vscode.window.showInputBox({
          title: t('New lead session'),
          prompt: t('The goal. The lead plans how to split it across worker panes, and you approve the plan first.'),
          ignoreFocusOut: true,
        }));
      if (!goal?.trim()) return undefined;
      return (await orchestrator?.startLead(cwd, goal.trim()))?.key;
    }),
    vscode.commands.registerCommand('paneherd.newSessionInWorktree', (arg?: { cwd?: string; agent?: AgentId } | vscode.Uri) =>
      vscode.commands.executeCommand('paneherd.newSession', arg instanceof vscode.Uri ? { cwd: arg.fsPath, worktree: true } : { ...arg, worktree: true }),
    ),
    vscode.commands.registerCommand('paneherd.newSessionInWorktreeFromBranch', (arg?: { cwd?: string; agent?: AgentId } | vscode.Uri) =>
      vscode.commands.executeCommand(
        'paneherd.newSession',
        arg instanceof vscode.Uri ? { cwd: arg.fsPath, worktree: true, pickBase: true } : { ...arg, worktree: true, pickBase: true },
      ),
    ),
    ...registerWorktreeUi({
      roots: repoRoots,
      paneIn: (dir) => {
        const p = paneInDir(dir);
        return p ? paneTitle(p) : null;
      },
      openSession: (dir) => vscode.commands.executeCommand('paneherd.newSession', { cwd: dir }),
    }),
    ...registerLandQueue({
      roots: repoRoots,
      paneIn: (dir) => {
        const here = panesInDir(dir);
        const p = here[0];
        // A reviewer still reading the worktree keeps it busy too.
        const busy = here.some((x) => x.status.state === 'working' || x.status.state === 'permission' || x.status.state === 'question' || x.status.state === 'starting');
        return p ? { key: p.key, title: paneTitle(p), busy } : null;
      },
      reviewNote: (value) => reviewNote(value, agentLabel),
      enabled: () => license.entitlements.orchestration,
      offerUpgrade: () => void offerUpgrade(t('The merge queue, which checks finished worktrees and merges them one at a time, is part of Pro.'), 'pro-feature'),
      sendToPane: (key, text) => !!queue.add(text, [key]),
      output: () => (mergeOutput ??= vscode.window.createOutputChannel(t('Paneherd: Merge queue'))),
    }),
    vscode.commands.registerCommand('paneherd.crossReview', async (arg?: { dir?: string; agent?: 'claude' | 'codex' } | string) => {
      let dir = typeof arg === 'string' ? panes.get(arg)?.cwd : arg?.dir;
      if (!dir) {
        // A worktree with something to review: the panes' first, then the rest.
        const items: (vscode.QuickPickItem & { dir: string })[] = [];
        for (const root of await repoRoots()) {
          for (const w of await listWorktrees(root).catch(() => [])) {
            const s = await worktreeState(root, w).catch(() => null);
            if (!s || (!s.commits && !s.changes)) continue;
            const p = paneInDir(w.dir);
            items.push({ label: `$(git-branch) ${p ? paneTitle(p) : w.branch ?? path.basename(w.dir)}`, description: path.basename(root), dir: w.dir });
          }
        }
        if (!items.length) {
          void vscode.window.showInformationMessage(t('No worktree made by Paneherd has changes to review.'));
          return undefined;
        }
        dir = (await vscode.window.showQuickPick(items, { title: t('Review which worktree?') }))?.dir;
      }
      if (!dir) return undefined;
      return crossReviews.start(dir, typeof arg === 'object' ? arg.agent : undefined);
    }),
    ...AGENT_IDS.flatMap((agent) =>
      agent === 'claude'
        ? []
        : [
            vscode.commands.registerCommand(newSessionCommand(agent), (arg?: { cwd?: string } | vscode.Uri) =>
              vscode.commands.executeCommand('paneherd.newSession', arg instanceof vscode.Uri ? { cwd: arg.fsPath, agent } : { ...arg, agent }),
            ),
          ],
    ),
    vscode.commands.registerCommand('paneherd.addLocalAgent', async () => added(await addLocalAgent())),
    vscode.commands.registerCommand('paneherd.manageLocalAgents', async () => added(await manageLocalAgents())),
    vscode.commands.registerCommand('paneherd.resumeSession', async (arg?: { sessionId: string; cwd: string; title?: string | null }) => {
      if (arg?.sessionId) return (await openPane({ cwd: arg.cwd, resumeId: arg.sessionId, title: arg.title ?? null }))?.key;
      await refreshSessions();
      const items = sessions
        .filter((s) => s.cwdExists)
        .map((s) => ({ label: s.title || s.lastPrompt || t('(untitled)'), description: baseName(s.cwd), detail: s.title ? s.lastPrompt ?? undefined : undefined, s }));
      const pick = await vscode.window.showQuickPick(items, { placeHolder: t('Resume a Claude Code session'), matchOnDescription: true, matchOnDetail: true });
      if (!pick) return undefined;
      return (await openPane({ cwd: pick.s.cwd, resumeId: pick.s.id, title: pick.s.title }))?.key;
    }),
    vscode.commands.registerCommand('paneherd.broadcast', async (arg?: { keys?: string[]; text?: string }) => {
      const keys = arg?.keys ?? panes.panes.filter((p) => p.status.state !== 'exited').map((p) => p.key);
      const text = arg?.text ?? (await vscode.window.showInputBox({ prompt: t('Send to all open panes'), placeHolder: t('Prompt') }));
      if (!text) return 0;
      return panes.broadcast(keys, text);
    }),
    vscode.commands.registerCommand('paneherd.queue', async (arg?: { keys?: string[]; text?: string }) => {
      if (!license.entitlements.taskQueue) return queuePrompt([], '');
      const text = arg?.text ?? (await vscode.window.showInputBox({ prompt: t('Prompt to queue'), placeHolder: t('Prompt') }));
      if (!text) return undefined;
      let keys = arg?.keys;
      if (!keys) {
        const items = panes.panes.filter((p) => p.status.state !== 'exited').map((p) => ({ label: paneTitle(p), description: baseName(p.cwd), key: p.key }));
        const picks = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: t('Panes that may take it; the first to end its turn does') });
        if (!picks?.length) return undefined;
        keys = picks.map((x) => x.key);
      }
      return queuePrompt(keys, text);
    }),
    vscode.commands.registerCommand('paneherd.queueLater', async (arg?: { keys?: string[]; text?: string; at?: number }) => {
      if (!license.entitlements.taskQueue) return queuePrompt([], '');
      const text = arg?.text ?? (await vscode.window.showInputBox({ prompt: t('Prompt to leave for later'), placeHolder: t('Prompt'), ignoreFocusOut: true }));
      if (!text?.trim()) return undefined;
      let keys = arg?.keys;
      if (!keys) {
        const items = panes.panes.filter((p) => p.status.state !== 'exited').map((p) => ({ label: paneTitle(p), description: baseName(p.cwd), key: p.key }));
        const picks = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: t('Panes that may take it; the first free one at that time does') });
        if (!picks?.length) return undefined;
        keys = picks.map((x) => x.key);
      }
      let at = arg?.at ?? null;
      if (at === null) {
        const now = Date.now();
        const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const reset = usage?.fiveHour?.resetsAt ?? null;
        type When = vscode.QuickPickItem & { at?: number; ask?: true };
        const whens: When[] = [
          ...(reset && reset > now ? [{ label: t('When Claude’s 5-hour window resets'), description: clock(reset), at: reset + 60_000 }] : []),
          { label: t('At a time…'), ask: true },
          { label: t('In 1 hour'), description: clock(now + 3_600_000), at: now + 3_600_000 },
          { label: t('In 3 hours'), description: clock(now + 3 * 3_600_000), at: now + 3 * 3_600_000 },
        ];
        const when = await vscode.window.showQuickPick(whens, { title: t('Start it'), placeHolder: t('VS Code has to stay open until then; the computer must not sleep.') });
        if (!when) return undefined;
        if (when.ask) {
          const typed = await vscode.window.showInputBox({
            prompt: t('Time to start, such as 02:30'),
            ignoreFocusOut: true,
            validateInput: (v) => (nextClockTime(v, Date.now()) === null ? t('Type a time as hours:minutes, such as 02:30') : null),
          });
          at = typed ? nextClockTime(typed, Date.now()) : null;
        } else at = when.at ?? null;
        if (at === null) return undefined;
      }
      const task = queue.add(text, keys, at);
      if (task) void vscode.window.setStatusBarMessage(t('Queued for {0}', new Date(at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })), 5000);
      return task?.id;
    }),
    vscode.commands.registerCommand('paneherd.focusNextWaiting', () => {
      const p = panes.nextWaiting();
      if (p) panes.focus(p.key);
      else void vscode.commands.executeCommand(`${SidebarView.id}.focus`);
    }),
    vscode.commands.registerCommand('paneherd.arrange', () => panes.arrange()),
    // Hand a session over to another agent: a new pane in the same folder gets a brief of what the old one did.
    vscode.commands.registerCommand('paneherd.tokenDiet', async () => {
      const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
      const { input, checked } = await scanTokenDiet(folders, process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'));
      const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: renderTokenDiet(auditTokenDiet(input), checked) });
      await vscode.window.showTextDocument(doc, { preview: true });
      return doc.getText();
    }),
    vscode.commands.registerCommand('paneherd.handoff', async (arg?: string, agent?: AgentId) => {
      let from = typeof arg === 'string' ? panes.get(arg) : undefined;
      if (!from) {
        const live = panes.panes.filter((p) => p.status.state !== 'exited');
        if (!live.length) {
          void vscode.window.showInformationMessage(t('No open panes to hand over.'));
          return undefined;
        }
        const pick = await vscode.window.showQuickPick(
          live.map((p) => ({ label: paneTitle(p), description: agentLabel(p.agent), detail: p.cwd, p })),
          { placeHolder: t('Hand over which pane?') },
        );
        from = pick?.p;
      }
      if (!from) return undefined;
      const source = from;
      const targets = AGENT_IDS.filter((id) => id !== source.agent);
      const to =
        agent && targets.includes(agent)
          ? { label: agentLabel(agent), id: agent }
          : await vscode.window.showQuickPick(
              targets.map((id) => ({ label: agentLabel(id), id })),
              { placeHolder: t('Continue {0} in which agent?', paneTitle(source)) },
            );
      if (!to) return undefined;
      const limitHit = source.agent === 'claude' && (usage?.fiveHour?.usedPercent ?? 0) >= 100;
      const [branch, status, reply] = await Promise.all([
        git(source.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
        git(source.cwd, ['status', '--porcelain']).catch(() => ''),
        paneHistory(source.key, undefined).then((h) => h.items.findLast((i) => i.kind === 'assistant')?.text ?? null).catch(() => null),
      ]);
      const blocked = source.status.state === 'permission' || source.status.state === 'question';
      const brief = buildHandoffBrief({
        fromAgent: agentLabel(source.agent),
        fromTitle: paneTitle(source),
        reason: limitHit ? 'limit' : null,
        cwd: source.cwd,
        branch: branch.trim() && branch.trim() !== 'HEAD' ? branch.trim() : null,
        changed: status.split('\n').filter(Boolean),
        lastReply: reply,
        blockedOn: blocked ? source.status.message : null,
      });
      const next = await openPane({ cwd: source.cwd, agent: to.id, title: `${paneTitle(source)} → ${to.label}` });
      if (!next) return undefined;
      panes.broadcast([next.key], brief);
      return next.key;
    }),
    // A stuck Claude pane starts over in place: /clear, then a brief of its task and what is in the files.
    vscode.commands.registerCommand('paneherd.startFresh', async (arg?: string) => {
      if (!license.entitlements.orchestration) {
        void offerUpgrade(t('Starting a stuck pane fresh, with its task and a clean context, is part of Pro.'), 'pro-feature');
        return false;
      }
      let target = typeof arg === 'string' ? panes.get(arg) : undefined;
      if (!target) {
        const live = panes.panes.filter((p) => p.agent === 'claude' && p.status.state !== 'exited');
        if (!live.length) {
          void vscode.window.showInformationMessage(t('No open Claude Code panes to start fresh.'));
          return false;
        }
        // Panes with an alarm first: they are the ones that got stuck.
        live.sort((a, b) => Number(!!b.activity.alarm) - Number(!!a.activity.alarm));
        const pick = await vscode.window.showQuickPick(
          live.map((p) => ({ label: paneTitle(p), description: p.activity.alarm ? alarmText(p.activity.alarm) : stateLabel(p.status.state), detail: p.cwd, p })),
          { placeHolder: t('Start which pane fresh?') },
        );
        target = pick?.p;
      }
      if (!target || target.agent !== 'claude') return false;
      const p = target;
      const alarm = p.activity.alarm;
      // Read what the session did before /clear starts a new one.
      const [branch, status, reply] = await Promise.all([
        git(p.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
        git(p.cwd, ['status', '--porcelain']).catch(() => ''),
        paneHistory(p.key, undefined).then((h) => h.items.findLast((i) => i.kind === 'assistant')?.text ?? null).catch(() => null),
      ]);
      const brief = buildFreshStartBrief({
        stuck: alarm ? { kind: alarm.kind, count: alarm.count, tool: alarm.tool } : null,
        task: p.firstPrompt,
        cwd: p.cwd,
        branch: branch.trim() && branch.trim() !== 'HEAD' ? branch.trim() : null,
        changed: status.split('\n').filter(Boolean),
        lastReply: reply,
      });
      const ok = await panes.startFresh(p.key, brief);
      if (!ok) void vscode.window.showWarningMessage(t('{0} did not start a new session after /clear. Look at the pane.', paneTitle(p)));
      return ok;
    }),
    vscode.commands.registerCommand('paneherd.enterLicense', async (arg?: string) => {
      const key = typeof arg === 'string' ? arg : await vscode.window.showInputBox({ prompt: t('Paste your Paneherd license key'), ignoreFocusOut: true, password: false });
      if (!key) return false;
      const r = await license.set(key);
      if (r.ok) {
        void vscode.window.showInformationMessage(t('Pro unlocked for {0}. Thank you!', r.license.sub));
        return true;
      }
      void vscode.window.showErrorMessage(licenseErrorText(r.error));
      return false;
    }),
    vscode.commands.registerCommand('paneherd.startTrial', async () => {
      if (!(await license.startTrial())) {
        if (license.entitlements.plan === 'pro') void vscode.window.showInformationMessage(t('Pro is already active.'));
        else void offerUpgrade(t('The Pro trial has already been used on this account.'), 'trial-used');
        return false;
      }
      const until = new Date(license.trialEndsAt ?? Date.now()).toLocaleDateString(vscode.env.language, { day: 'numeric', month: 'long' });
      void vscode.window.showInformationMessage(t('Pro trial started: every Pro feature until {0}. No card needed.', until));
      return true;
    }),
    vscode.commands.registerCommand('paneherd.removeLicense', async () => {
      await license.clear();
      void vscode.window.showInformationMessage(t('License key removed. Paneherd is on the free plan.'));
    }),
  );

  // Panes whose processes ran on while the extension restarted (a window reload, an update).
  // What no terminal claims is gone: its hook files go, and its session stays offered.
  void panes.adopt(records, hookPort === endpoint?.port, ADOPT_WAIT_MS).then((unclaimed) => {
    for (const r of unclaimed) hooks.remove(r.key);
    persistPanes();
    // Prompts queued before the reload, for the panes that came back. Saving starts only now,
    // or the empty queue of a fresh start would overwrite them.
    queue.restore(parseStoredTasks(context.workspaceState.get<unknown>(QUEUE_KEY)));
    queueRestored = true;
    persistQueue();
    orchestrator?.prune();
  });

  void refreshSessions();
  pushState();
  // A trial that ran out while the editor was closed; one that runs out while it is open fires onDidEndTrial.
  void noticeTrialEnded();
  if (companionAuth.paired) void startCompanion();
  remote.reconcile();

  // Show the sidebar once after install, so its Activity Bar icon is where the
  // user can see it (and drag or pin it) instead of hidden behind "…".
  // A new install also gets the tour; people who had Paneherd before it came find it in the view's menu.
  if (!context.globalState.get<boolean>(SIDEBAR_SHOWN_KEY)) {
    void context.globalState.update(SIDEBAR_SHOWN_KEY, true);
    if (context.globalState.get<string>(TOUR_KEY) === undefined) void context.globalState.update(TOUR_KEY, 'show').then(pushState);
    void vscode.commands.executeCommand('workbench.view.extension.paneherd');
  }

  return { panes, license, inbox, queue, companion, usage: () => usage, forecast: () => forecast, state: buildState, hookPort, storageDir: context.globalStorageUri.fsPath, stateLabel, statusBarText, endTour: async () => {
    await context.globalState.update(TOUR_KEY, 'done');
    pushState();
  }, onlySessionsIn: (folder) => {
    sessionsFolder = folder;
    pushState();
  }, refreshCodexLimits: async () => {
    await refreshCodexLimits();
    pushState();
  }, cameBack: (awayMs) => cameBack(Date.now() - awayMs) };
}

/** What the sidebar shows of a forecast: whole percents and minutes. */
function forecastKey(f: SessionForecast | null): string {
  if (!f) return '';
  return JSON.stringify([windowForecastKey(f), [...f.bySession].map(([id, p]) => [id, Math.round(p)])]);
}

function windowForecastKey(f: WindowForecast | null): string {
  if (!f) return '';
  const min = (ms: number | null) => (ms === null ? null : Math.round(ms / 60_000));
  return JSON.stringify([Math.round(f.usedPercent), min(f.limitAt), f.atReset === null ? null : Math.round(f.atReset)]);
}

/** The stored usage report, read through the same parser as a live one. */
function restoreUsage(stored: unknown): UsageLimits | null {
  if (!stored || typeof stored !== 'object') return null;
  const { rateLimits, observedAt } = stored as { rateLimits?: unknown; observedAt?: unknown };
  return typeof observedAt === 'number' ? parseUsageLimits({ rate_limits: rateLimits }, observedAt) : null;
}

export function deactivate(): void {
  // Disposables registered on the context clean up the server, panes and views.
}

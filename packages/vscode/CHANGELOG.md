# Changelog

## 0.19.6

- Codex with *Approve for me* on: Paneherd no longer holds its permission prompts. Codex's own reviewer runs only after Paneherd answers, so an unattended session waited up to 90 seconds on every command that needed approval.

## 0.19.5

- Codex permission prompts reach the permission inbox, the notification and the phone remote, with Allow and Deny (Codex's hook has no "don't ask again" answer). Codex shows its own dialog only after Paneherd answers, so a prompt from the pane you are looking at goes straight to Codex's dialog, looking at a waiting pane hands its prompt back to Codex, and a prompt nobody answers goes to Codex's dialog after 90 seconds. The permission inbox setting turns it off.
- Codex asks once to trust Paneherd's hooks again, because the permission hook changed: choose **Trust all and continue**.
- The listing names Grok Build, Cursor's new name.

## 0.19.4

- Arrange grid spreads every pane into its own group on the first click. Before, it could stop halfway and leave new tabs stacked in the top-left group until you clicked it again.

## 0.19.3

- The extension listing now leads with multi-agent support, the MIT license, and free unlimited panes.

## 0.19.2

- Paneherd's own terminal: a web link opens with a plain click (unless text is selected), and a URL an agent printed over several rows, such as Claude Code's sign-in address, opens whole instead of cut. File links still need Ctrl or Cmd and a click.

## 0.19.1

- Paneherd is open source under the MIT license: the source is at github.com/erenxcolakx/paneherd, and the license file in the extension is now MIT instead of the draft end-user terms.
- The privacy notes no longer mention a license check; there is none.

## 0.19.0

- Paneherd is free: every feature is on for everyone, with no key, trial or plan. That includes the permission inbox, conflict guard, pane budget, task queue, lead sessions, merge queue, review by another agent, limit forecast, and answering prompts from your phone and Chrome.
- Keys bought before are no longer needed. Nothing changes for their owners; thank you for supporting Paneherd early.
- The sidebar no longer shows a plan, a trial or a key button, and the *Enter License Key*, *Start 7-Day Pro Trial* and *Remove License Key* commands are gone.

## 0.18.9

- Codex limits: Codex's session log can also hold a limit for a single model (for example the Spark model), which can read 0% while your general limit does not. Paneherd could show that one as your usage. It now skips it and shows the newest report of your general limit among your recent sessions.

## 0.18.8

- Copying from Claude Code's fullscreen view works in Paneherd's own terminal. Claude said "copied N chars to clipboard" while the clipboard stayed as it was: a pane ignored the code Claude sends the terminal to copy (OSC 52), and its other way on Windows, a PowerShell command with a 2-second limit, can run out of time on a busy computer. Panes now take that code, as VS Code's terminal does, and so does any other program that copies with it. A program cannot read your clipboard this way.
- The store description no longer names the conflict guard.

## 0.18.7

- The store listing name now reads "Paneherd: Multiple Claude Code Sessions & Codex, Git Worktrees, Notifications". No code change.
- README: Antigravity panes do show status (one line said they did not), and a line asks anyone who stopped or skipped the Pro trial to say why.

## 0.18.6

- On the free plan, the first time two panes wait for permission at once, or the third permission prompt comes up, a notice offers the free 7-day Pro trial: Pro answers every pane's prompts from one inbox in the sidebar. It shows once, only if the trial has not been used, and the count stays on this computer. Nothing else changed.
- The store listing and the top of the README now say that the Pro trial is 7 days with no card.

## 0.18.5

- The store listing now says what Paneherd is for: multiple Claude Code and Codex sessions, git worktrees and notifications. Nothing else changed.

## 0.18.4

- A bell in the sidebar's title bar, next to the phone icon, turns notifications and sound on or off in one click. With it on, a pane that ends its turn, asks a question or needs permission plays a short system sound, and shows a notification at the bottom right while you are looking at another pane or app. Turning it on plays the sound once, so you know what to listen for; off and on again keeps your `paneherd.sound` choice. The defaults are unchanged (notifications on, sound off), so the bell starts slashed.
- The sound now plays for the pane you are looking at too, for when you are looking away from the screen. The notification still shows only when you are looking elsewhere.
- A paired phone's notifications follow the switch on its own page, and no longer stop when `paneherd.notifications` or the bell is off: the bell silences this computer, the phone is for when you are away from it.

## 0.18.3

- Paneherd's own terminal draws text in your terminal font again on VS Code 1.147. VS Code's new Chromium ignored the font the terminal's GPU renderer asked for, so letters fell back to a small proportional font with wide gaps between them. If your panes look like that, run Developer: Reload Webviews after updating; the sessions keep running.

## 0.18.2

- A plan or a question you answer in the terminal now leaves the permission list in the sidebar and on the phone. Claude reports such a prompt back with changed input (the answers, an edited plan), so the entry never matched and stayed.
- Resizing or collapsing a pane no longer squeezes its text. A pane that was caught at a few columns mid-animation told the agent that width, and the agent's redrawn lines kept their narrow breaks after the pane opened again. Widths under 24 columns are ignored and the size is sent once the pane stops moving.
- Phone page: a half-written prompt survives a reload (kept per conversation on the phone only), the "Sent" toast shows under the top bar instead of over the newest message, and the prompt box is wider.

## 0.18.1

- The Marketplace page leads with a short tour in pictures and GIFs; the full feature list follows.

## 0.18.0

- **Start a stuck pane fresh** (Pro: *Start fresh* on a loop, failing-calls or stall alarm, or *Start a Stuck Pane Fresh* in the command palette). Paneherd ends the Claude Code pane's turn, clears its context with `/clear`, and gives it back its first prompt, the files it changed, its last message and why it got stuck, with a word not to repeat what went round in circles. The pane keeps its terminal, folder and branch, and a lead's worker stays that lead's worker.
- Lead sessions speak MCP 2026-07-28. Claude Code 2.1.325 asks for the new revision first; Paneherd's lead server now answers it (`server/discover`, the version in each request, no handshake) and still serves clients that open with `initialize`.
- Agent teams and subagents: their hook events no longer take over the pane's session id, end its turn or end the pane, and their prompts no longer count as the pane taking a queued one. A teammate's permission prompt still shows in the pane.
- **A rule for every agent** (*Note a rule for every agent…* on a worktree in *Review Worktrees…*, or *Note a Rule for Every Agent* in the command palette). One line, such as what a review just caught, goes under `## Lessons` in the main folder's `AGENTS.md` and/or `CLAUDE.md`, so every agent's next session starts with it. The files there are picked by default, without `CLAUDE.md` when it imports `@AGENTS.md`; both when neither exists. A rule already there is not added twice, and one click commits just those files, because the merge queue waits for a clean main folder.

## 0.17.0

- **Merge queue** (Pro: *Merge Ready Worktrees in Order…* in the sidebar's ⋯ menu, or at the top of *Review Worktrees…*). It lands finished worktrees in the main folder one at a time, oldest first. Each one is rebased onto the main folder's branch, checked in its own worktree, and merged only when the check passes, as a fast-forward of the exact commit that was checked. The check is the worker's `done_when` when a lead gave it one, else `paneherd.mergeQueue.checkCommand`, else `npm test` (when `package.json` has a test script), `cargo test`, `go test ./...` or `python -m pytest`. With no check at all, the queue asks before it merges. A conflict is undone at once and the worktree left as it was. A failed check leaves the main branch alone; the worktree keeps the rebase, so it is up to date when you fix it. Afterwards one click sends each failure or conflict to the pane that made the branch, with the end of the output. The queue never starts on its own, leaves out panes that are working, and stops at a main folder with uncommitted changes. A check may run for `paneherd.mergeQueue.checkMinutes` (15 by default); the whole output goes to the *Paneherd: Merge queue* output channel.
- **Tests changed.** A worktree pane whose branch changed test files or test settings (such as `*.test.ts`, `tests/`, `vitest.config.*`, `conftest.py`) says *tests changed* next to its merge chip. In the merge queue, such a branch starts unpicked, because a passing run may prove less.
- **A review by another agent** (Pro: *Review a Worktree with Another Agent…* in the sidebar's ⋯ menu, or *Ask another agent to review…* on a worktree in *Review Worktrees…*). Paneherd opens a second pane in the worktree, by default the other vendor's agent: Codex reviews Claude Code's work, Claude Code reviews Codex's. The reviewer is read-only: Codex runs in its read-only sandbox, and Claude Code without its file tools (git's read commands run without asking). It gets the diff against the main folder's branch, the task when a lead gave one, and the test files that changed, and ends with a verdict. When its turn ends, Paneherd says what it decided, and one click sends the findings to the pane that made the branch, to weigh rather than obey. The verdict is kept with the branch, and the merge queue shows it (*approved by Codex*).
- **Queue a prompt for later** (Pro: *Queue a Prompt for Later…* in the sidebar's ⋯ menu). Leave prompts for a clock time (*At a time…*, such as 02:30), for when Claude's 5-hour window resets, or for 1 or 3 hours from now. At that time the first free pane of the ones you picked takes it, as with any queued prompt; until then the queue shows *starts at 02:30*. VS Code has to stay open, and the computer awake. When every prompt left for later has been taken and those panes are done, one notification says so, on the phone too, with what happened.
- **While you were away.** When you come back to the editor window after an hour or more (`paneherd.awaySummaryMinutes`, `0` turns it off), one notification sums up what the panes did: turns ended, where tests passed or failed, worktrees ready to merge (and how many of those changed tests), panes waiting for you. Its buttons open the merge queue or the next waiting pane. It is counted on this computer from the panes' own hooks; nothing is sent.
- **Lead sessions: Codex picks up when Claude's window runs short.** From 90% of Claude's 5-hour window used (`paneherd.orchestration.spillToCodexAt`, `0` turns it off), a new light or standard worker runs on Codex instead, at the tier's effort and Codex's default model, as long as Codex has room (under 90% of its own window, as Codex last reported it on this computer). Heavy workers, and workers the lead tied to an agent, stay on Claude. When a plan may not fit in what is left of Claude's window, its card offers *Run its N light and standard workers on Codex* before you approve, and *Keep them on Claude* takes it back. The lead is told which agent each worker runs on and why.
- Lead sessions on Windows: a worker set to run on Codex now opens. Its effort went to Codex in quotes, which cannot pass through the `codex.cmd` that npm installs, so the pane failed to start.
- **Lead sessions: Paneherd runs `done_when` itself.** Until now a worker was only told its check; whether it ran it was up to the worker. Now Paneherd runs the check in the worker's worktree when the worker's turn ends. A failure goes back to the worker to fix, with the end of the output, up to twice. Only then does the lead hear that the worker finished, with whether the check passed. `worker_result` gives the result and the test files the worker changed. The lead is now told to give a check to every worker whose part can be tested. The check is also kept with the worker's branch, so the merge queue runs the same one after the lead has closed.

## 0.16.11

- **Antigravity CLI** (`agy`), Google's successor to Gemini CLI for personal Google accounts. Pick it next to *New session*, or run *New Antigravity Session*. Its panes report status like the others: Paneherd adds a `paneherd` entry to agy's global `~/.gemini/config/hooks.json` whose script does nothing outside a Paneherd pane, so your other agy sessions run as before. Permission prompts stay in agy's own dialog. Settings: `paneherd.antigravityPath`, `paneherd.antigravityExtraArgs`. Gemini CLI panes remain for API-key use.
- **Hand a pane over anytime.** Each pane row has a ⇄ button (and the sidebar's ⋯ menu has the same command) so you can continue in another agent before Claude's 5-hour limit is nearly used up. The automatic offer at 95% still appears once per window.

## 0.16.10

- **The bottom panel no longer pops open when you send a prompt** in Paneherd's own terminal (experimental). Claude there connected to the Claude Code extension, which brings back the last VS Code terminal you used on every prompt. That link is now off by default; turn on `paneherd.claudeIdeIntegration` if you want diffs in the editor and the selection sent to Claude, and accept the panel opening.

## 0.16.9

- **Ready to merge?** A pane that waits for you in its own git worktree now says on its row whether there is something to merge: *ready to merge* (commits the main folder's branch lacks, nothing left uncommitted), *N uncommitted* (files a merge would leave behind) or *tests failed* (the last test run in the pane failed). Hover for the detail; *Review Worktrees…* shows the diff, commits or merges.

## 0.16.8

- **Context fill on Codex panes.** A Codex pane's row now shows how full its context window is, from 50%, like Claude Code panes do. Codex has no status line, so it is estimated from the session's own log and can differ a little from Codex's figure.
- **Shift+Enter is a new line** in Paneherd's own terminal (experimental), instead of sending the message.

## 0.16.7

- **Hand a pane over** (*Paneherd: Hand a Pane Over to Another Agent*, `paneherd.handoff`): continue a pane's work in a new pane of another agent, in the same folder. The new agent gets a brief: the folder and branch, the files changed so far, the old agent's last reply and what it was waiting on. The old pane is left as it was. When Claude's 5-hour limit is 95% used, Paneherd offers this once per window.
- **Prompt cache, as Claude Code reports it.** From Claude Code 2.1.251 the cache's real expiry, lifetime (5 minutes or 1 hour) and the size of a rewrite come from its status line, not from a guess; older versions keep the estimate. A pane's cache note now also tells, in its tooltip, how much of the conversation was read from the cache and why the cache last missed.
- **Cold-cache guard.** A broadcast to Claude Code panes whose prompt cache has run out says so first, with what rewriting their conversations costs of your 5-hour limit, and sends on a second Enter. Turn it off with `paneherd.warnColdCacheOnSend`.
- **The queue waits for the 5-hour limit.** From 98% used (`paneherd.queueHoldAtPercent`, `0` turns it off) until the window resets, queued prompts are not typed into Claude Code panes, where they would only earn a refusal and use up the task. The sidebar says when the queue resumes. Codex panes are not held.
- **A run's cost on its lead.** A lead session's row shows its own share of the 5-hour limit and its workers' together (`run ≈31%`), with the split in the tooltip. It is an estimate from token counts.
- **Context fill.** From 50% a pane's row shows how full its context window is. At 70% and more, while the pane waits for you and its cache is warm, the tooltip suggests `/compact` (cheap now, full price once the cache runs out) or `/clear`.
- **Token diet** (*Paneherd: Check What Makes Requests Big*): a local check of CLAUDE.md length (Anthropic suggests under 200 lines), AGENTS.md size (Codex reads 32 KiB), MCP servers and whether tool search is on, each with the documentation behind it. Nothing leaves your machine.

## 0.16.6

- **Paneherd's own terminal (experimental).** Panes can run in Paneherd's own terminal instead of VS Code's: a rounded card whose outline shows the pane's status (blue while it works, orange while it needs your permission, green when it is your turn), with the pane's name, agent and status on top. Switch with *Terminal: VS Code | Paneherd* under *Open panes*, or the `paneherd.terminal` setting. VS Code's terminal stays the default.
- Panes in Paneherd's terminal survive a window reload: the agents keep running in a small background process and the panes come back to them.
- While a pane has the keyboard, keys go to the agent (Ctrl+B, Ctrl+K and the like); VS Code keeps the command palette, Quick Open, the views and moving between editors. Ctrl+V pastes text, or lets Claude read an image from the clipboard. Ctrl+F finds in the pane, Ctrl+click opens files at their line and links, and files dropped on a pane type their paths. Claude Code connects to VS Code (`/ide`) as it does in VS Code's terminal, and screen reader mode follows VS Code's.
- The sessions list matches the new sidebar: the agent's color before the project, a session count, tinted badges, and search and filters of one height.
- Edit, Restart and Close on a pane row no longer cover the line under the pane's name.

## 0.16.5

- A new look for the sidebar. Each pane shows its status on the right of its title, in color, and its agent with a colored mark. The usage limits take one line each. Edit, Restart and Close show when you point at a pane, and the checkbox for sending a prompt sits where the status dot is.
- **2 waiting** next to *Open panes* takes you to the next pane that needs you.
- Status dots pulse while a pane works and glow while it waits for you. They stay still when your system asks for reduced motion, and high contrast themes get an outline instead of the glow.
- Claude Code panes get a status line from Paneherd: the pane's name in its tab color, the other panes waiting for you, how full the context is, the session and week limits, and the model. Your own `statusLine` still wins.
- The status bar counts panes, working panes, panes waiting for you and alarms, and turns to the warning color while a pane waits.
- New theme colors `paneherd.ready`, `paneherd.working`, `paneherd.waiting` and `paneherd.error`, to change in `workbench.colorCustomizations`.

## 0.16.4

- The Marketplace description and the top of the README now say what is free (unlimited sessions, notifications, usage limits, phone remote) and what Pro adds. Nothing else changed.

## 0.16.3

- The Marketplace name now says what Paneherd is: multi-agent panes for Claude Code and Codex sessions. Nothing else changed.

## 0.16.2

- Notifications are free: a notification when a pane needs you (a permission prompt, a question, a finished turn) while you look elsewhere, on the desktop, on a paired phone and in the Chrome companion. Answering prompts from a notification, the phone or Chrome stays Pro.
- **New Session Without Permission Prompts…**: starts a pane whose agent runs commands and changes files without asking (`--dangerously-skip-permissions` for Claude Code, `--approval-mode yolo` for Gemini and Qwen Code, and each agent's own flag). Codex keeps its sandbox: it never asks, and commands still write only inside the folder. It asks you to confirm, a ⚡ icon marks the pane, and the flags stay with the pane through Restart and Reload Window. The conflict guard still makes Claude ask before such a pane overwrites a file another pane just changed.
- The review request now shows in Cursor and the other editors that install from Open VSX too, and opens Open VSX's review page there. It still asks at most twice, after several days of use.

## 0.16.1

- The free plan no longer limits how many sessions run at once.

## 0.16.0

- **While you were away**: a pane that finished turns while you were not looking at it says what it did on its sidebar row: turns and time, files written, whether the last test and build runs passed. Hover for the gist of the agent's last message, the files, the runs and the permission prompts. A warning shows when the last message says the tests pass or the build is clean but the hooks saw otherwise. The phone shows the same on the pane and under its conversation. Built from the pane's own hooks, with no model call. It stays after you look until you prompt the pane from its terminal.
- **Claude profiles** (`paneherd.claudeProfiles`): run Claude Code panes under separate accounts, such as work and personal. Each profile is a name and a folder, and its pane runs Claude Code with that folder as `CLAUDE_CONFIG_DIR`, so sign-in, settings and conversations stay apart. Pick a profile next to Claude Code beside *New session*, or run *New Claude Code Session with a Profile…*. The pane's row shows the profile, its conversations are listed and reopen under it, and a lead's workers use the lead's profile. The usage limits shown stay the default account's.
- **Review Worktrees…** (the sidebar's ⋯ menu, or *Paneherd: Review Worktrees…*): every worktree Paneherd made in the open repositories, with the commits its branch has that the main folder's branch lacks and its uncommitted files. Pick one to see all its changes in one diff against where it branched off, commit them, merge its branch, open a session in it, or delete it with its branch. Deleting asks first when work would be lost. A merge that conflicts is undone at once and names the files, so the main folder is never left half merged. One item removes all worktrees with nothing new. The note that a closed pane's worktree was kept now has a **Review** button.
- New worktrees get the files git leaves out: ignored files matching `.env` and `.env.*` are copied in (`paneherd.worktreeInclude`), or what a `.worktreeinclude` file at the repository root names (the file Claude Code reads for its own worktrees). Files the worktree already has are left alone, and `node_modules` is not walked.
- `paneherd.worktreePort`: give each pane in its own worktree a `PORT` of its own, counting up from the number you set, so dev servers in parallel worktrees do not collide. A worktree keeps its port across reloads until it is removed. Lead sessions' workers get one too. Off by default.
- *New Session in Own Git Worktree From a Branch…* picks the branch a new worktree starts from, local or remote, most recent first. `paneherd.worktreeBase: ask` asks every time. The new branch does not track the branch it started from.

## 0.15.2

- Lead sessions: while a lead waits for its workers, its pane shows *Working* instead of *Your turn*, and no "Your turn" notification or stall alarm comes up. Claude Code moves a long wait to the background and ends its turn, but the lead is not done: it carries on by itself when a worker finishes.
- Lead sessions: workers' worktrees use the folder's name as you opened it. On Windows and macOS, a folder opened with different letter case than on disk made Claude Code ask to trust each worker's folder again, and the worker waited at that question.
- The folder list for a new session shows a folder once, even when it was opened with different letter case.
- A notification's Approve, Allow or Deny for a prompt already answered elsewhere (the sidebar, the phone, the terminal, or a revised plan) now says so and offers Show. Before, the click did nothing.
- A plan's cost estimate reads "≈1%" instead of "≈<1–1%".
- Phone pairing: if VS Code cannot show the Allow dialog, the phone hears at once that pairing was not allowed instead of waiting out the code. The phone page also sends its request again until VS Code answers, so a request lost on the way no longer leaves it at "Check VS Code".

## 0.15.1

- The Marketplace listing and README now name every agent Paneherd runs: Claude Code, Codex, Copilot CLI, Gemini CLI, Cursor CLI, OpenCode, Qwen Code and Droid. No change in behaviour.

## 0.15.0

- Sidebar tour: the first time the sidebar opens after install, a card at its top walks through what Paneherd does and where each part is: starting a session, pane status, the permission inbox, broadcast and the queue, usage limits and the phone remote, with a button to try the first and the last. Step with Next and Back, the dots or the arrow keys; Skip or Esc closes it. Open it again with *Show the Tour* in the sidebar's ⋯ menu (or *Paneherd: Show the Tour*).
- Lead sessions (Pro): *Paneherd: New Lead Session…* takes a goal and opens a Claude Code pane that plans how to split it. Once you approve the plan, it starts worker panes, each in its own git worktree and branch, waits for them and reads their reports. Each worker runs at the tier the lead picks: light (Haiku, low effort), standard (Sonnet) or heavy (Opus), set in `paneherd.orchestration.tiers`. A light task without a check runs at standard. At most 3 workers run at once and 6 per goal (`paneherd.orchestration.maxWorkers`, `maxWorkersPerGoal`). Workers' permission prompts reach the inbox and the phone as usual. In the sidebar, a lead's pane is marked **Lead** and its workers are listed right under it, indented. On the phone, **＋ New session** offers **Lead session** too: pick a folder and type the goal. A lead's plan card, in the sidebar and on the phone, gives a rough estimate of how much of the 5-hour window the plan may take, from the workers it lists, and says when that may be more than is left. The estimate comes from typical costs per tier and the window's current rate, so it needs the usage display.
- Plans: when Claude asks to leave plan mode, the plan shows in the sidebar's permission requests and on the phone, with **Approve**, **Approve, accept edits** (the session then makes file edits without asking) and **Revise…**, which sends the plan back with your note and Claude rewrites it. A VS Code notification offers Approve too. Before, a plan could only be answered in the terminal. Pro, with the permission inbox on.
- OpenCode panes: pick OpenCode beside *New session* (or run *New OpenCode Session*). A small plugin of Paneherd's reports *Working*, *Needs permission*, *Has a question* and *Your turn*, and ⟳ resumes the session. OpenCode 1.x only; OpenCode 2 panes run without status for now. OpenCode is no longer offered as a local agent.
- Qwen Code panes: pick Qwen Code beside *New session* (or run *New Qwen Code Session*). Its hooks report *Working*, *Needs permission* and *Your turn*, and ⟳ resumes the session. Your own Qwen settings and hooks stay. Qwen Code is no longer offered as a local agent.
- Factory Droid panes: pick Droid beside *New session* (or run *New Droid Session*). Its hooks report *Working*, *Needs permission* and *Your turn* once you have trusted the folder, and ⟳ resumes the session. Your own Droid settings and hooks stay.
- Phone remote: Markdown headings in Claude's replies show as headings instead of # marks.
- The sidebar no longer offers Pro's permission inbox when a Codex, Copilot, OpenCode, Qwen Code or Droid pane needs permission: the inbox holds Claude Code's prompts only, so those are still answered in the pane.

## 0.14.1

- Usage shares and the cache clock use the current model prices: Opus 5.5, Sonnet 5.5 and Haiku 5.5 cost 40 : 20 : 1, and a cache read on Opus and Sonnet 5.5 costs a twentieth of the input price instead of a tenth. Before, Haiku sessions showed about 20 times too large a share of your 5-hour limit, and the cost of a cold cache on Opus or Sonnet 5.5 was shown too low.

## 0.14.0

- Add local agents from the sidebar: the agent picker beside *New session* has **＋ Add local agent…**, which lists the agents found on your `PATH` (Aider, OpenCode, Goose, Qwen Code, Crush, Amp, Ollama, LM Studio), or lets you browse for any executable, then asks for a name and the arguments to start with. **⚙ Manage local agents…** starts, renames, changes or removes one. Both are also commands. Before, local agents could only be set up by hand in settings.
- Local agents' panes, error messages and the phone remote use the name you gave the agent instead of "Custom agent 1".
- The sidebar's agent picker updates as soon as a local agent's settings change.
- Phone remote: **＋ New session** under each window's panes starts a session from the phone. Pick an agent and one of the folders the sidebar offers (the workspace's and those of recent sessions); the new pane's conversation opens right away. The phone names folders by an id, never by path, and the free plan's pane limit applies as in VS Code.
- Phone remote: questions Claude asks with options (*AskUserQuestion*) can be answered from the phone (Pro, with the permission inbox on). Tap an option, several where the question allows it, or type your own answer, then **Answer**; **Skip** declines. Before, the pane showed only "Needs permission" and the question had to be answered in the terminal. The sidebar, Chrome and VS Code notifications no longer offer Allow for a question, which would have sent it with no answer.
- Phone remote: prompts you send while Claude is working now show up in the pane's conversation once Claude takes them in. Before, they were missing, because Claude records them differently from other prompts.

## 0.13.3

- Slash commands sent to a pane (from the phone, *Send to Open Panes…* or the task queue), such as `/clear` or `/model`, get a single Enter. Before, Paneherd pressed Enter again a few times because Claude reports no prompt for them, which could pick the first item of a menu like `/resume` or `/model`.

## 0.13.2

- Phone remote: long messages in a pane's conversation are shown whole. Before, Claude's replies were cut at 4,000 characters and your own messages at 2,000, so the end of a long answer was missing on the phone.

## 0.13.1

- Pane budget: the permission inbox now says why Claude is asking ("this pane has used about 12% of your 5-hour limit (budget 10%)"). Before, the question showed up as an ordinary permission request.
- Pane shares under 1 point are shown with two decimals instead of rounding to 0.

## 0.13.0

- Pane budget (Pro): set `paneherd.paneBudget` to the share of your 5-hour Claude limit a single pane may use (in percentage points; 0 is off, the default). Past it, Claude asks before the pane's next tool call, then again each time the pane uses another `paneherd.paneBudgetStep` points (10 by default). The share is estimated from local transcripts. Claude Code panes only.
- Prompt cache clock on each pane's row (Claude Code panes): "cache 3 min" in the last 5 minutes before the cache runs out, and for half an hour after it ran out, "cache cold · next reply ≈1.2%", roughly what the next reply will cost in points of your 5-hour limit because the whole conversation is written again.

## 0.12.3

- Removed the run summary: the *Summary* link on a pane's row and the commands *Save Last Run Summary Card…* and *Save Last Run Badge (README)…*. It was little used and took room on every row.
- Usage forecast for weekly and monthly windows (Claude's week, Codex's week, Copilot's premium requests) now uses the pace of the last day, or the window's average so far, instead of the last 30 minutes. A busy half hour is no longer stretched over the night, which made "limit in 17 h" appear when you were about to stop working. The 5-hour windows still use the last 30 minutes.

## 0.12.2

- Usage forecast: when the predicted time falls on another day, it names the day ("in 16 h 58 min (Tue 02:33 AM)"), so a time after midnight is not read as today.

## 0.12.1

- Usage meter: figures that are more than 10 minutes old are dimmed and say when they were last updated, instead of looking current. They come from the last reply, so after a quiet stretch they may have changed (for example when the week's window moved).
- New setting `paneherd.liveClaudeUsage` (off by default): keeps Claude's session and week figures current between replies by asking Anthropic once a minute with Claude Code's own sign-in token. The README says exactly what is sent.

## 0.12.0

- Own git worktree: tick *Own git worktree* next to *New session* in the sidebar, or run *New Session in Own Git Worktree*, and the pane runs in a fresh worktree on its own `paneherd/` branch, under `.claude/worktrees/` in the repository. Agents in the same repository no longer overwrite each other's files. Closing the pane removes the worktree and branch only when the pane never took a prompt and nothing in it changed; otherwise it is kept (so work is never lost and the saved conversation can still be resumed). Outside a git repository the session opens as before.

## 0.11.2

- Task queue: prompts you queued stay queued across a window reload, for the panes that come back. A prompt that was being typed in at that moment comes back as failed, so it is never typed twice.
- Run summary: the card shows roughly how much of your 5-hour limit the session had used (Claude Code panes).

## 0.11.1

- README: describes the run summary and the project filter for saved sessions, with an example card.

## 0.11.0

- Run summary: when an agent ends a turn, the pane keeps a summary of it: time, prompts, files changed, whether tests passed, and any loop or failure warning. It holds counts only, never file names, prompts or commands, and stays in memory.
- A **Summary** link on the pane's row in the sidebar saves its last run as a PNG or SVG card, or as a README badge (the badge's Markdown is copied to the clipboard). Free and Pro. Two commands do the same for the newest run: *Save Last Run Summary Card* and *Save Last Run Badge*.
- Files changed and test results come from Claude Code's tool hooks, so other agents' summaries show time and prompts only. Nothing is sent anywhere.
- Sessions: filter saved sessions by project. Tick one or more folders in the new dropdown; it works together with the agent filter and the search box, and your choice is remembered.

## 0.10.5

- Custom local agents: configure up to three local CLI agents with a path, label and extra arguments; configured agents appear in the New Session picker.

## 0.10.4

- Usage: refreshes Claude Code, Codex and Copilot usage even when agents are started outside Paneherd.
- Usage: the sidebar shows one selected agent at a time; choose it from the Usage dropdown.
- Sessions: filter saved sessions by agent.
- Forecasts: adds pace-based forecasts for reported usage windows.

## 0.10.3

- Usage limits: when a pane reports Claude Code's limits, Paneherd also writes them to the Usage Meter's file (`~/.paneherd-meter/status.json`). The status-bar meter was staying on an old figure (for example 5%) while the sidebar already showed the live one from the pane (71%), because only sessions outside a pane used to update that file.

## 0.10.2

- Phone remote: a pane that has a question (an MCP server asking for your input, an agent needing a choice) now shows on the phone with the question's text, and Accept and Cancel buttons. Accept asks twice (*Confirm*) and then presses Enter in the terminal, on the option the dialog highlights; Cancel presses Esc. Nothing is pressed in a pane that is not asking. Pro, like answering permission prompts; the phone page needs this version of the extension for the buttons. Phone notifications for a question now carry its text. The phone cannot see the terminal, so read the question on the card first; a long tool call above it is shortened to 200 characters.
- Sidebar: a pane's agent badge, project and status stay on one line when the sidebar is narrow (the project name is shortened), so a pane takes two lines instead of four.
- Sidebar: with the search box still focused, the list no longer jumps back to the top on every update (every few seconds while panes work).

## 0.10.1

- Usage limits: the sidebar now also takes Claude Code's latest report from the Usage Meter's file (`~/.paneherd-meter/status.json`) when it is newer than the last one a pane sent. Claude Code sessions outside a pane report only there, so the five-hour bar could sit hours behind (5% while the real figure was 71%) next to a pace forecast that already counted the newer spend. A report older than 30 minutes now says *Updated 3 h ago* under the session bar.

## 0.10.0

- Sound: set `paneherd.sound` to *finished* (a pane ended its turn and waits for your next prompt) or *needsYou* (also a question or a permission prompt) and the computer plays its own short notification sound when that happens while you are looking elsewhere. Several panes at once make one sound. Free, off by default, and it uses only the operating system's stock sounds (Windows' default beep, macOS's Glass, a freedesktop sound on Linux if a player such as `canberra-gtk-play`, `paplay` or `aplay` is installed). Silent over Remote-SSH, WSL and dev containers, where it would play on another machine.
- A one-time review request: after you have used Paneherd on at least 4 different days and 20 finished turns, and while you are looking at a pane whose turn just ended, VS Code asks whether Paneherd is saving you time, with *Rate Paneherd* (opens the Marketplace reviews), *Later* and *Don't ask again*. It asks at most twice, 3 weeks apart, and never again after *Rate Paneherd* or *Don't ask again*. Only in Visual Studio Code itself, not in Cursor or other forks. The counts are kept on this computer only; nothing is sent.
- When the Pro trial ends, Paneherd says what Pro did during it: how many permission prompts you answered from the inbox, how many conflicting edits the conflict guard stopped, how many queued prompts were sent, and the most panes you ran at once past the free plan's 4. The counts are kept on this computer only; nothing is sent. A trial that ran out while the editor was closed is now noticed when it starts again.
- One-click activation: the key page after checkout has *Activate in VS Code* and *Activate in Cursor*. They open the editor, which checks the key offline and asks you to confirm before turning Pro on. Copying the key into *Enter License Key…* still works.
- A phone button in the sidebar's title bar opens *Pair a Phone…*, so pairing no longer needs the Command Palette.
- Phone remote: tap a pane to read its conversation, with your prompts, the agent's replies and one line per tool call (`Bash: npm test`, `Edit: src/x.ts`), newest at the bottom and *Load earlier* for more. A prompt box there sends to that pane only, and the conversation follows along while it is open. It works for Claude Code and Codex panes, read from the session files they save on this computer; other agents' panes say it is not available yet. Free, like the rest of the remote. The conversation crosses the relay end-to-end encrypted, as everything else does, and only while the phone shows it. The phone page needs this version of the extension for it.
- Phone remote: attach images to a prompt (the paperclip next to the prompt box), up to 4, such as a screenshot of a bug. The phone scales photos down first; the editor saves each image in the pane's folder under `.paneherd/phone` (git ignores that folder, and images older than 7 days are deleted) and adds its path to the prompt, which is how Claude Code, Codex and the other agents read an image. Free, like the rest of the remote, and end-to-end encrypted on the way.
- Phone notifications (Pro): turn on *Notify me on this phone* on the phone page and it gets a notification when a pane has needed you for 20 seconds (a permission prompt, a question, a finished turn), with the command for a permission prompt. Answer at the computer within that time and the phone stays quiet. A pane that VS Code has in front of you waits 2 minutes instead, because an open window does not mean you are at the computer; typing in the pane or answering cancels it. VS Code sends it straight to the phone's push service (Google's, Apple's, Mozilla's or Microsoft's), encrypted for that phone, so neither the push service nor Paneherd's relay can read it. On an iPhone or iPad it works from the Home Screen: add paneherd.com/remote to the Home Screen and pair it there, with the new *Scan the QR code* button or a pasted pairing link (*Copy link* in VS Code), since a Home Screen web app keeps its own storage. Needs iOS 16.4 or later.
- *Upgrade* links now say which button opened them (for example `?from=trial-end`), so the site can tell which ones lead to purchases. It is part of the link you open; the extension still sends nothing.

## 0.9.0

- 7-day Pro trial: *Try Pro free* in the sidebar, in every Pro prompt, or **Paneherd: Start 7-Day Pro Trial** unlocks every Pro feature for 7 days, with no card or account. It can be started once; Settings Sync carries it to your other machines. The sidebar shows the days left. When it ends, open panes keep running and Paneherd says once what now needs Pro.
- Pro now costs $2.99, once.
- Codex and Copilot usage limits: the sidebar's usage block shows Codex's limits (5-hour and weekly, or your plan's windows) under Claude Code's, read from the session logs Codex writes on this computer (`~/.codex/sessions`, or `$CODEX_HOME`). They update after each Codex reply and show while a Codex pane is open or a window has not reset yet. Copilot's monthly premium requests show there too once you click *Connect GitHub* and allow it: Paneherd then asks GitHub (`api.github.com/copilot_internal/user`) with your VS Code GitHub sign-in every few minutes while the sidebar is open. Gemini and Cursor keep no usage Paneherd can read. `paneherd.usageLimits` turns all of them off.
- New Marketplace name: Paneherd: Multi-Agent Console for Claude Code & Codex.

## 0.8.0

- Phone remote: *Pair a Phone…* shows a QR code; scan it and allow the phone in VS Code. On paneherd.com/remote the phone then shows every window's panes and their status, sends prompts to the panes you pick and, with Pro, answers permission prompts, from anywhere. Messages go through Paneherd's relay (relay.paneherd.com) encrypted end to end; the relay cannot read them and keeps nothing. The QR code works once, for 5 minutes, and each phone can be disconnected on its own (*Disconnect Phones…*). A phone icon in the status bar shows while a phone is connected. Setting: `paneherd.remoteRelay`.
- Terminal tabs are named after the pane: a new pane's tab showed only the folder name until it restarted; it now takes the first prompt (or the name set with the pencil) as soon as it is the active terminal. A tab you renamed yourself in VS Code keeps your name.

## 0.7.0

- GitHub Copilot CLI, Cursor CLI and Gemini CLI panes: choose them next to *New session*, or run *New Copilot Session*, *New Cursor Session* or *New Gemini Session*. Copilot panes show their status through hooks Paneherd passes in a plugin folder; Cursor and Gemini panes run without status for now (their CLIs do not report the end of a turn). Broadcast, arrange and restart (resuming the session) work for all three. Settings: `paneherd.copilotPath`, `paneherd.geminiPath`, `paneherd.cursorPath` and their `…ExtraArgs`; `paneherd.defaultAgent` takes the new agents.
- Panes survive *Reload Window* and extension updates: the running panes are picked up again in place, with their status, name and color, instead of being offered for reopening. After you quit the editor, terminals VS Code starts again on its own are closed and their sessions offered for reopening as before.

## 0.6.0

- Pro is on sale: *Upgrade* opens https://paneherd.com/#pricing ($4.99 one-time, perpetual key, 14-day refund).
- Fixed: a pane whose terminal had ended without VS Code saying so (seen when a CLI exits by itself) stayed in the sidebar, counted against the free plan's 4 sessions, and did nothing when you clicked it. Paneherd now notices that the process is gone, when you click a pane or session, when you open a session and every 30 seconds, and removes the pane.
- Codex panes: choose *Codex* next to *New session* (or run *New Codex Session*) to run the Codex CLI in the same grid. Broadcast, arrange, restart and reopening after a reload work. Status appears from the first prompt on, once you choose *Trust all and continue* when Codex asks about Paneherd's hooks (asked once); until then the pane shows `—`. Settings: `paneherd.codexPath`, `paneherd.codexExtraArgs`, `paneherd.defaultAgent`.
- Pane colors and icons: new panes get the next free color on their terminal tab and sidebar row (`paneherd.autoColor`). The pencil on a pane sets its name, color and icon; the terminal tab takes them when the pane restarts.
- Sidebar personalization: `paneherd.density`, `paneherd.fontScale`, `paneherd.paneDetails`, `paneherd.sessionPrompt`, `paneherd.statusPalette` (with a color-blind-safe palette) and `paneherd.statusColors`.

## 0.5.0

- Chrome companion: pair the new Paneherd Companion browser extension with *Connect the Chrome Companion…* and it shows on its toolbar badge how many panes need you, lists every window's panes, and opens the editor at a pane. With Pro it also notifies you when a pane needs you and answers permission prompts (Allow, Always, Deny). It talks only to 127.0.0.1; *Disconnect Chrome Companions* forgets every paired browser.

## 0.4.1

- Sidebar: the per-pane usage share (≈N%) now sits in its own column next to the refresh button instead of crowding the status line, and the locked forecast hint flows with the layout.

## 0.4.0

- Per-pane usage: each pane shows roughly how much of the 5-hour session limit it has used, subagents included.
- Limit forecast (Pro): under the session meter, when you hit the limit at the pace of the last 30 minutes, or where you will be when it resets.
- Both are estimated from your local Claude Code transcripts, with tokens weighted by API prices.

## 0.3.2

- Link to the new website, [paneherd.com](https://paneherd.com).

## 0.3.1

- Screenshots on the Marketplace page.

## 0.3.0

- Task queue (Pro): queue a prompt instead of sending it (*Queue*, or Ctrl+Enter). The first selected pane to end its turn takes it, one prompt at a time. The queue can be paused, and a prompt that has not started can be removed. Command: *Queue a Prompt for Open Panes…*.
- *Arrange Panes in a Grid* no longer breaks after you close a pane in the middle of the grid.
- New Marketplace name: Paneherd: Multi-Agent Console for Claude Code.
- *Upgrade* says Pro licenses are not on sale yet and offers to enter a key you already have.

## 0.2.0

- New name: Paneherd (was Agent Grid). Settings and commands moved from `agentGrid.*` to `paneherd.*`, and license keys now start with `PH1`.
- Usage limits at the top of the sidebar: how much of the current session (5 hours) and the week you have used, and when each resets. Read from Claude Code's status line input; a pane gets Paneherd's status line only when you and the project have none.
- Permission inbox (Pro): every pane's permission prompts in the sidebar, with Allow, Always, Deny and Terminal, and in notifications. Claude's own dialog stays up in the pane; the first answer wins, and a prompt answered in the pane leaves the inbox. A pane answered from the sidebar shows *Working* right away, not *Needs permission* until the tool finishes.
- Conflict guard (Pro): Claude asks before a pane edits a file another open pane changed in the last 10 minutes.
- Loop and stall alarms: repeated identical tool calls, failing tool calls in a row, and working panes silent for `paneherd.stallMinutes`.
- Broadcast is part of the free plan.
- Broadcast waits for a pane that is still starting, and presses Enter again if Claude did not take the prompt. Claude Code reports a session as started before its prompt accepts typing.
- New settings: `paneherd.usageLimits`, `paneherd.permissionInbox`, `paneherd.conflictGuard`, `paneherd.stallMinutes`.

## 0.1.2

- A new Activity Bar icon (a split terminal window) that no longer looks like the Extensions icon.
- The Paneherd sidebar opens once after install so its icon shows up in the Activity Bar.

## 0.1.1

- Search finds text inside conversations, not only titles: each matching session shows the matching messages, who wrote them, and how many more there are. Turkish letters match with or without diacritics (izgara finds ızgara).

## 0.1.0

First preview.

- Open new and saved Claude Code sessions as editor-area terminals in a grid.
- Status for each pane comes from Claude Code hook events.
- Sidebar with open panes, a session browser, and a broadcast box.
- Offline license keys; a free plan with up to 4 concurrent sessions.
- English and Turkish.

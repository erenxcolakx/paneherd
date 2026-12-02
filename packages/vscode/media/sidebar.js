// @ts-check
// Paneherd sidebar. Renders the state the extension posts; all text goes in via textContent.
(function () {
  'use strict';
  // @ts-ignore acquireVsCodeApi is injected by VS Code
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));

  /** @type {any} */ let state = null;
  /** @type {Record<string, string>} */ let S = {};
  const ui = Object.assign(
    { search: '', draft: '', selected: /** @type {string[]} */ ([]), folder: '', agent: '', worktree: false, sessionAgent: '', sessionProjects: /** @type {string[]} */ ([]), projectsOpen: false, newOpen: false, usageAgent: 'claude', warnFor: null, closeArmed: null, editing: null, nameDraft: null, tourStep: 0 },
    vscode.getState() || {},
  );
  const save = () => vscode.setState({ search: ui.search, draft: ui.draft, selected: ui.selected, folder: ui.folder, agent: ui.agent, worktree: ui.worktree, sessionAgent: ui.sessionAgent, sessionProjects: ui.sessionProjects, newOpen: ui.newOpen, usageAgent: ui.usageAgent, tourStep: ui.tourStep });
  const post = (/** @type {any} */ m) => vscode.postMessage(m);

  // Conversation search runs in the extension; replies carry the seq of the query they answer.
  const MIN_QUERY_CHARS = 2;
  const content = {
    seq: 0,
    q: '',
    phase: /** @type {'idle'|'searching'|'done'|'error'} */ ('idle'),
    done: 0,
    total: 0,
    /** @type {any[]} */ matches: [],
    truncated: false,
    error: '',
  };
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let contentTimer;

  /**
   * @param {string} tag
   * @param {Record<string, any>} [props]
   * @param {(Node|string|null|false|undefined)[]} [children]
   */
  function h(tag, props = {}, children = []) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k in el) /** @type {any} */ (el)[k] = v;
      else el.setAttribute(k, String(v));
    }
    for (const c of children) if (c) el.append(c);
    return el;
  }

  const fmt = (/** @type {string} */ s, /** @type {any[]} */ ...args) => s.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));

  /** Density, font size and status colors from the settings. CSSOM, not style attributes: the CSP blocks those. */
  function applyAppearance(/** @type {any} */ a) {
    const root = document.documentElement;
    root.style.setProperty('--scale', String(a.fontScale));
    document.body.classList.toggle('compact', a.density === 'compact');
    const props = /** @type {[string, string][]} */ ([['--ok', 'ready'], ['--busy', 'working'], ['--warn', 'attention'], ['--err', 'error']]);
    for (const [prop, key] of props) {
      if (a.colors[key]) root.style.setProperty(prop, a.colors[key]);
      else root.style.removeProperty(prop);
    }
  }

  const showsPaneDetail = (/** @type {string} */ d) => state.appearance.paneDetails.includes(d);

  function ago(/** @type {number} */ ms) {
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return S.justNow;
    if (s < 3600) return fmt(S.minutesAgo, Math.floor(s / 60));
    if (s < 86400) return fmt(S.hoursAgo, Math.floor(s / 3600));
    return new Date(ms).toLocaleDateString(document.documentElement.lang || undefined);
  }

  /** Where a Pro-only spot sends people: the trial while it is on offer, else the store. */
  function proLink() {
    return state.canStartTrial
      ? h('button', { class: 'link', text: S.startTrial, onclick: () => post({ t: 'startTrial' }) })
      : h('button', { class: 'link', text: S.upgrade, onclick: () => post({ t: 'upgrade', from: 'pro-feature' }) });
  }

  function trialLeft(/** @type {number} */ endsAt) {
    const days = Math.ceil((endsAt - Date.now()) / 86400000);
    return days <= 1 ? S.trialDayLeft : fmt(S.trialDaysLeft, days);
  }

  function header() {
    // Everything is free since 0.19.0: no plan chip, key or trial buttons.
    return h('header', { class: 'head' }, [h('span', { class: 'spacer' }), waitingPill()]);
  }

  /** "2 waiting" at the top: goes to the next pane that needs you. */
  function waitingPill() {
    const waiting = state.panes.filter((/** @type {any} */ p) => p.attention).length;
    return waiting > 0 && h('button', { class: 'waiting-pill', text: fmt(S.waitingCount, waiting), title: S.nextWaitingTip, onclick: () => post({ t: 'nextWaiting' }) });
  }

  function duration(/** @type {number} */ ms) {
    const min = Math.max(1, Math.ceil(ms / 60000));
    return min >= 60 ? fmt(S.durationHM, Math.floor(min / 60), min % 60) : fmt(S.durationM, min);
  }

  /**
   * One usage window: name, percent, a meter, and when it resets. `agent` names the meter when
   * several agents show limits; `extra` follows the reset time.
   */
  function limitRow(/** @type {string} */ name, /** @type {any} */ w, /** @type {string} */ agent = '', /** @type {string} */ extra = '') {
    if (!w) return null;
    const now = Date.now();
    const over = w.resetsAt !== null && w.resetsAt <= now;
    const pct = Math.round(w.usedPercent);
    const level = over ? 'stale' : pct >= 90 ? 'high' : pct >= 70 ? 'mid' : 'low';
    const fill = h('div', { class: 'fill' });
    // CSSOM, not a style attribute: the webview's CSP blocks inline styles.
    fill.style.width = `${over ? 0 : pct}%`;
    const lang = document.documentElement.lang || undefined;
    const reset = over
      ? S.usageReset
      : w.resetsAt === null
        ? ''
        : w.resetsAt - now < 24 * 3600 * 1000
          ? fmt(S.usageResetsIn, duration(w.resetsAt - now))
          : w.resetsAt - now < 6 * 24 * 3600 * 1000
            ? fmt(S.usageResetsAt, new Date(w.resetsAt).toLocaleString(lang, { weekday: 'short', hour: '2-digit', minute: '2-digit' }))
            : fmt(S.usageResetsAt, new Date(w.resetsAt).toLocaleDateString(lang, { month: 'short', day: 'numeric' }));
    // One line like the terminal's: "Session   38% · resets in 2 h 3 min", the meter under it.
    const after = [reset, extra].filter(Boolean).join(' · ');
    return h('div', { class: `limit ${level}` }, [
      h('span', { class: 'name', text: name }),
      h('span', { class: 'figures' }, [h('span', { class: 'pct', text: over ? '—' : `${pct}%` }), after && h('span', { class: 'reset muted', text: ` · ${after}` })]),
      h('div', { class: 'meter', role: 'meter', 'aria-valuenow': over ? undefined : pct, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': agent ? `${agent}: ${name}` : name }, [fill]),
    ]);
  }

  /** When a usage window runs out at the recent pace, or where it ends at reset. */
  function forecastRow(/** @type {any} */ f, /** @type {string} */ tip = S.forecastTip) {
    if (!f) return null;
    const now = Date.now();
    let text;
    if (f.limitAt !== null) {
      const when = new Date(Math.max(now, f.limitAt));
      // Past midnight the time alone reads as today, so name the day.
      const otherDay = when.toDateString() !== new Date(now).toDateString();
      const at = when.toLocaleString(document.documentElement.lang || undefined, otherDay ? { weekday: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
      text = f.limitAt <= now ? fmt(S.forecastReached, at) : fmt(S.forecastLimit, duration(f.limitAt - now), at);
    } else if (f.atReset !== null) text = fmt(S.forecastReset, Math.round(f.atReset));
    else return null;
    return h('p', { class: `forecast muted${f.limitAt !== null ? ' warn' : ''}`, text, title: tip });
  }

  /** A Codex window's name, from its length. */
  function windowName(/** @type {number|null} */ min) {
    if (min === null) return '';
    if (Math.abs(min - 300) <= 1) return S.usageSession;
    if (min === 10080) return S.usageWeek;
    if (min >= 40320 && min <= 44640) return S.usageMonth;
    return min < 1440 ? fmt(S.usageHours, Math.round(min / 60)) : fmt(S.usageDays, Math.round(min / 1440));
  }

  const agentLabel = (/** @type {string} */ id) => state.agents.find((/** @type {any} */ a) => a.id === id)?.label ?? id;

  function usageSection() {
    const u = state.usage;
    if (!u) return null;
    const selected = ['claude', 'codex', 'copilot'].includes(ui.usageAgent) ? ui.usageAgent : 'claude';
    const named = selected !== 'claude';
    const claude = named ? agentLabel('claude') : '';
    const locked = u.forecastLocked
      ? h('p', { class: 'forecast locked muted' }, [
          h('span', { class: 'plan pro', text: S.proOnly }),
          ' ',
          h('span', { text: S.forecastLocked }),
          ' ',
          proLink(),
        ])
      : null;
    const claudeRows = !u.limits
      ? [h('p', { class: 'muted note', text: u.note || '' })]
      : [
          limitRow(S.usageSession, u.limits.fiveHour, claude),
          locked || forecastRow(u.forecast),
          limitRow(S.usageWeek, u.limits.sevenDay, claude),
          !locked && forecastRow(u.weekForecast, S.forecastPaceTip),
        ];
    // Figures older than this may have moved since: say so, and dim them, instead of passing them off as current.
    const AGED_MS = 10 * 60 * 1000;
    const group = (/** @type {string} */ label, /** @type {number|undefined} */ observedAt, /** @type {any[]} */ rows) => {
      const aged = observedAt !== undefined && Date.now() - observedAt > AGED_MS;
      return h('div', { class: `usage-agent${aged ? ' aged' : ''}`, title: observedAt === undefined ? undefined : aged ? S.usageAgedTip : fmt(S.usageUpdated, ago(observedAt)) }, [
        label && h('span', { class: 'agent-name', text: label }),
        ...rows,
        aged && h('p', { class: 'muted note aged-note', text: fmt(S.usageUpdated, ago(observedAt)) }),
      ]);
    };
    const codex = agentLabel('codex');
    const codexRows = u.codex
      ? u.codex.windows.flatMap((/** @type {any} */ w, /** @type {number} */ i) => [
          limitRow(windowName(w.windowMinutes), w, codex),
          !locked && forecastRow(u.codexForecasts?.[i], S.forecastPaceTip),
        ])
      : null;
    const rows = selected === 'claude'
      ? group('', u.limits?.observedAt, claudeRows)
      : selected === 'codex'
        ? (codexRows ? group('', u.codex.observedAt, codexRows) : h('p', { class: 'muted note', text: u.note || '' }))
        : (u.copilot ? group('', u.copilot.quota?.observedAt, copilotRows(u.copilot, locked)) : h('p', { class: 'muted note', text: u.note || '' }));
    const usageAgents = [
      { id: 'claude', label: agentLabel('claude') },
      { id: 'codex', label: agentLabel('codex') },
      { id: 'copilot', label: agentLabel('copilot') },
    ];
    const picker = h('select', {
      class: 'usage-agent-filter', title: S.sessionsAgent, 'aria-label': S.sessionsAgent,
      onchange: (/** @type {Event} */ e) => { ui.usageAgent = /** @type {HTMLSelectElement} */ (e.target).value; save(); refreshUsage(); },
    }, usageAgents.map((a) => h('option', { value: a.id, text: a.label, selected: a.id === selected })));
    return h('section', { class: 'usage' }, [h('div', { class: 'section-head usage-head' }, [h('span', { text: 'Usage' }), h('span', { class: 'spacer' }), picker]), rows]);
  }

  function copilotRows(/** @type {any} */ c, /** @type {any} */ locked) {
    const note = (/** @type {string} */ text) => h('p', { class: 'muted note', text });
    if (!c.connected)
      return [h('p', { class: 'muted note' }, [S.copilotConnectNote, ' ', h('button', { class: 'link', text: S.copilotConnect, onclick: () => post({ t: 'connectCopilot' }) })])];
    if (c.none) return [note(S.copilotNone)];
    if (!c.quota) return [note(S.copilotPending)];
    const p = c.quota.premium;
    if (!p) return [note(S.copilotUnlimited)];
    const count = p.used !== null && p.entitlement !== null ? fmt(S.usageCount, Math.round(p.used), p.entitlement) : '';
    const u = state.usage;
    return [limitRow(S.usagePremium, p, agentLabel('copilot'), count), !locked && forecastRow(u?.copilotForecast, S.forecastPaceTip)];
  }

  /** Reset times count down; redraw just the usage block so typing elsewhere is not disturbed. */
  /** The cache note on a pane's row: only in its last 5 minutes and for half an hour after it ran out. */
  function cacheText(/** @type {number} */ expiresAt, /** @type {number | null} */ cold) {
    const left = expiresAt - Date.now();
    if (left > 0) return left <= 5 * 60_000 ? fmt(S.cacheLeft, Math.max(1, Math.ceil(left / 60_000))) : '';
    if (-left > 30 * 60_000) return '';
    return cold !== null && cold >= 0.1 ? fmt(S.cacheColdCost, cold < 10 ? cold.toFixed(1) : Math.round(cold)) : S.cacheCold;
  }
  /** The chip on a worktree pane's row: ready to merge, files still uncommitted, or a failed test run. */
  function mergeChip(/** @type {{ kind: 'ready' | 'uncommitted' | 'testsFailed', commits: number, changes: number, testsChanged?: number }} */ m) {
    const text = m.kind === 'uncommitted' ? fmt(S.mergeUncommitted, m.changes) : m.kind === 'testsFailed' ? S.mergeTestsFailed : S.mergeReady;
    const title = m.kind === 'uncommitted' ? fmt(S.mergeUncommittedTip, m.changes, m.commits) : m.kind === 'testsFailed' ? fmt(S.mergeTestsFailedTip, m.commits) : fmt(S.mergeTip, m.commits);
    const chip = h('span', { class: `merge ${m.kind}`, text, title });
    // A branch that changed its own tests: a pass may prove less, so it is said next to the state.
    if (!m.testsChanged) return chip;
    return [chip, h('span', { class: 'merge testsChanged', text: S.mergeTestsChanged, title: fmt(S.mergeTestsChangedTip, m.testsChanged) })];
  }

  function cacheLabel(/** @type {{ expiresAt: number, coldPercent: number | null, hitRatio?: number | null, missCause?: string | null }} */ c) {
    const text = cacheText(c.expiresAt, c.coldPercent);
    const extra = [c.hitRatio !== null && c.hitRatio !== undefined ? fmt(S.cacheHit, Math.round(c.hitRatio * 100)) : '', c.missCause ? fmt(S.cacheMiss, String(c.missCause).replace(/_/g, ' ')) : ''].filter(Boolean);
    return h('span', { class: 'cache muted', text, title: [S.cacheTip, ...extra].join(' '), hidden: !text, 'data-expires': String(c.expiresAt), 'data-cold': c.coldPercent === null ? '' : String(c.coldPercent) });
  }
  function tickCache() {
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (app.querySelectorAll('.pane .cache'))) {
      const text = cacheText(Number(el.dataset.expires), el.dataset.cold ? Number(el.dataset.cold) : null);
      el.textContent = text;
      el.hidden = !text;
    }
  }

  function refreshUsage() {
    const old = app.querySelector('.usage');
    const next = state && usageSection();
    if (old && next) old.replaceWith(next);
  }

  /** Plans shown whole, by prompt id: a re-render keeps them open. */
  const openPlans = new Set();

  /** A lead's plan: about how much of the 5-hour window it may take, and whether that fits. */
  function planCostLine(/** @type {any} */ c, /** @type {string} */ key) {
    const pct = (/** @type {number} */ x) => (x < 1 ? '<1' : String(Math.round(x)));
    const [lo, hi] = [pct(c.low), pct(c.high)];
    // Not "<1–1": a range that rounds to one point reads as that point.
    const range = lo === hi || (lo === '<1' && hi === '1') ? hi : `${lo}–${hi}`;
    const over = c.left !== null && c.high > c.left;
    const parts = [fmt(S.planCost, range), c.left !== null ? fmt(S.planCostLeft, Math.round(c.left)) : null, c.codex ? fmt(S.planCostCodex, c.codex) : null];
    return h('div', { class: `plan-cost${over ? ' over' : ''}`, title: S.planCostTip }, [
      h('span', { text: parts.filter(Boolean).join(' · ') }),
      over && !c.spill?.chosen && h('div', { text: S.planCostOver }),
      c.spill && spillLine(c.spill, key),
    ]);
  }

  /** The plan card's offer to run a lead's light and standard workers on Codex while Claude's window is short. */
  function spillLine(/** @type {{ workers: number, codexUsed: number, chosen: boolean }} */ s, /** @type {string} */ key) {
    if (s.chosen) {
      return h('div', { class: 'plan-spill', title: S.planSpillTip }, [
        h('span', { text: fmt(S.planSpillOn, s.workers) }),
        h('button', { class: 'link', text: S.planSpillUndo, onclick: () => post({ t: 'leadSpill', key, on: false }) }),
      ]);
    }
    return h('div', { class: 'plan-spill', title: S.planSpillTip }, [
      h('button', { class: 'small', text: fmt(S.planSpill, s.workers, s.codexUsed), onclick: () => post({ t: 'leadSpill', key, on: true }) }),
    ]);
  }

  function planItem(/** @type {any} */ r) {
    const decide = (/** @type {string} */ decision) => post({ t: 'permission', id: r.id, decision });
    const open = openPlans.has(r.id);
    return h('li', { class: 'perm plan-perm', title: `${r.title}\n${r.project}` }, [
      h('div', { class: 'perm-head', onclick: () => post({ t: 'focus', key: r.paneKey }) }, [
        h('span', { class: 'title', text: r.title }),
        h('span', { class: 'proj muted', text: r.project }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'muted when', text: ago(r.since) }),
      ]),
      h('div', { class: 'perm-call' }, [h('span', { class: 'tool', text: S.planReady })]),
      r.planCost && planCostLine(r.planCost, r.paneKey),
      h('pre', { class: `plan-text${open ? ' open' : ''}`, text: r.plan }),
      !open &&
        h('button', {
          class: 'link',
          text: S.showWholePlan,
          onclick: () => {
            openPlans.add(r.id);
            render();
          },
        }),
      h('div', { class: 'row wrap' }, [
        h('button', { class: 'primary small', text: S.approve, onclick: () => decide('allow') }),
        h('button', { class: 'small', text: S.approveAcceptEdits, title: S.approveAcceptEditsTitle, onclick: () => decide('always') }),
        h('button', { class: 'small', text: S.revisePlan, title: S.revisePlanTitle, onclick: () => post({ t: 'revisePlan', id: r.id }) }),
        h('span', { class: 'spacer' }),
        h('button', { class: 'link', text: S.answerInTerminal, title: S.answerInTerminalTitle, onclick: () => decide('terminal') }),
      ]),
    ]);
  }

  function permissionItem(/** @type {any} */ r) {
    if (r.plan) return planItem(r);
    const decide = (/** @type {string} */ decision) => post({ t: 'permission', id: r.id, decision });
    return h('li', { class: 'perm', title: `${r.title}\n${r.project}` }, [
      h('div', { class: 'perm-head', onclick: () => post({ t: 'focus', key: r.paneKey }) }, [
        h('span', { class: 'perm-dot' }),
        h('span', { class: 'title', text: `${r.title} · ${r.tool}` }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'muted when', text: ago(r.since) }),
      ]),
      r.detail && h('code', { class: 'perm-detail', text: r.detail, title: r.detail }),
      r.conflict && h('div', { class: 'perm-conflict', text: `⚠ ${r.conflict}` }),
      h('div', { class: 'row' }, [
        h('button', { class: 'small allow', text: S.allow, onclick: () => decide('allow') }),
        r.canAlways && h('button', { class: 'small', text: S.allowAlways, title: S.allowAlwaysTitle, onclick: () => decide('always') }),
        h('button', { class: 'small deny', text: S.deny, onclick: () => decide('deny') }),
        h('span', { class: 'spacer' }),
        h('button', { class: 'link', text: S.answerInTerminal, title: S.answerInTerminalTitle, onclick: () => decide('terminal') }),
      ]),
    ]);
  }

  function inboxSection() {
    if (state.permissions.length) {
      return h('section', { class: 'inbox' }, [
        h('div', { class: 'section-head' }, [h('span', { text: S.inbox }), h('span', { class: 'count', text: String(state.permissions.length) })]),
        h('ul', { class: 'perms' }, state.permissions.map(permissionItem)),
      ]);
    }
    if (!state.permissionLocked) return state.panes.length ? h('section', { class: 'inbox' }, [h('div', { class: 'inbox-empty', text: S.noPrompts })]) : null;
    return h('section', { class: 'inbox locked' }, [
      h('span', { class: 'plan pro', text: S.proOnly }),
      h('span', { class: 'muted', text: S.inboxLocked }),
      proLink(),
    ]);
  }

  const base = (/** @type {string} */ p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

  /** Folder name, plus its parent when another folder has the same name. */
  function folderLabel(/** @type {string} */ f, /** @type {string[]} */ all) {
    const name = base(f);
    const clash = all.some((o) => o !== f && base(o) === name);
    return clash ? `${name} — ${base(f.replace(/[\\/]+[^\\/]+[\\/]*$/, ''))}` : name;
  }

  function newSession() {
    const folders = state.folders;
    if (!ui.folder || !folders.includes(ui.folder)) ui.folder = folders[0] || '';
    // A Claude Code profile is picked as `claude@<name>`; the message carries the agent and the profile apart.
    const profileOf = (/** @type {string} */ v) => (v.startsWith('claude@') ? v.slice('claude@'.length) : null);
    const known = state.agents.some((/** @type {any} */ a) => a.id === ui.agent) || (state.profiles || []).includes(profileOf(ui.agent));
    if (!known) ui.agent = state.defaultAgent;
    const chosen = () => {
      const profile = profileOf(ui.agent);
      return profile ? { agent: 'claude', profile } : { agent: ui.agent };
    };
    const select = h(
      'select',
      { title: ui.folder, onchange: (/** @type {Event} */ e) => { ui.folder = /** @type {HTMLSelectElement} */ (e.target).value; save(); } },
      folders.map((/** @type {string} */ f) => h('option', { value: f, text: folderLabel(f, folders), title: f, selected: f === ui.folder })),
    );
    // The last entries are actions, not agents: they open the editor's own steps and leave the choice as it was.
    const actions = { '+add': 'addAgent', '+manage': 'manageAgents' };
    const agent = h(
      'select',
      {
        class: 'agent',
        title: S.agent,
        'aria-label': S.agent,
        onchange: (/** @type {Event} */ e) => {
          const el = /** @type {HTMLSelectElement} */ (e.target);
          const action = actions[/** @type {keyof typeof actions} */ (el.value)];
          if (action) {
            el.value = ui.agent;
            post({ t: action });
            return;
          }
          ui.agent = el.value;
          save();
        },
      },
      [
        ...state.agents.flatMap((/** @type {any} */ a) => [
          h('option', { value: a.id, text: a.label, selected: a.id === ui.agent }),
          ...(a.id === 'claude'
            ? (state.profiles || []).map((/** @type {string} */ n) => h('option', { value: `claude@${n}`, text: `${a.label} · ${n}`, selected: `claude@${n}` === ui.agent }))
            : []),
        ]),
        h('option', { disabled: true, text: '──────────' }),
        h('option', { value: '+add', text: `＋ ${S.addLocalAgent}` }),
        state.agents.some((/** @type {any} */ a) => a.local) && h('option', { value: '+manage', text: `⚙ ${S.manageLocalAgents}` }),
      ],
    );
    const box = h('details', { class: 'new', open: ui.newOpen || !state.panes.length }, [
      h('summary', { class: 'section-head' }, [h('span', { text: S.newSession })]),
      h('div', { class: 'row' }, [
        folders.length ? select : null,
        h('button', { class: 'icon', text: '…', title: S.browse, onclick: () => post({ t: 'new', ...chosen(), worktree: ui.worktree }) }),
      ]),
      h('div', { class: 'row' }, [
        agent,
        h('button', { class: 'primary', text: S.newSession, title: S.newSessionIn, onclick: () => post({ t: 'new', cwd: ui.folder || undefined, ...chosen(), worktree: ui.worktree }) }),
      ]),
      h('label', { class: 'worktree-option', title: S.worktreeTip }, [
        h('input', { type: 'checkbox', checked: ui.worktree, onchange: (/** @type {Event} */ e) => { ui.worktree = /** @type {HTMLInputElement} */ (e.target).checked; save(); } }),
        h('span', { text: S.worktree }),
      ]),
    ]);
    // Only a click on the heading changes what is remembered; the open-while-empty default is not a choice.
    box.querySelector('summary')?.addEventListener('click', () => { ui.newOpen = !/** @type {HTMLDetailsElement} */ (box).open; save(); });
    return box;
  }

  /** The pane's own color as a CSS value, or null. */
  function paneColorCss(/** @type {any} */ p) {
    const c = p.style.color && state.styleOptions.colors.find((/** @type {any} */ x) => x.id === p.style.color);
    return c ? `var(${c.css})` : null;
  }

  /** Name, color and icon of one pane. The sidebar shows them at once; the terminal tab takes them on restart. */
  function styleEditor(/** @type {any} */ p) {
    const send = (/** @type {Record<string, any>} */ patch) =>
      post({ t: 'style', key: p.key, name: name.value.trim() || null, color: p.style.color, icon: p.style.icon, ...patch });
    const name = /** @type {HTMLInputElement} */ (
      h('input', { type: 'text', class: 'style-name', maxLength: 60, placeholder: S.paneNameHint, 'aria-label': S.paneName, value: ui.nameDraft !== null ? ui.nameDraft : p.style.name || '' })
    );
    name.addEventListener('input', () => { ui.nameDraft = name.value; });
    name.addEventListener('change', () => send({}));
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') send({}); });
    const swatch = (/** @type {string|null} */ id, /** @type {string} */ css, /** @type {string} */ label) => {
      const b = h('button', {
        class: `swatch${p.style.color === id ? ' on' : ''}${id === null ? ' none' : ''}`,
        title: label,
        'aria-label': label,
        'aria-pressed': String(p.style.color === id),
        onclick: () => send({ color: id }),
      });
      if (css) b.style.setProperty('--swatch', css);
      return b;
    };
    const icons = h(
      'select',
      { class: 'icon-pick', 'aria-label': S.paneIcon, title: S.paneIcon, onchange: (/** @type {Event} */ e) => send({ icon: /** @type {HTMLSelectElement} */ (e.target).value || null }) },
      [h('option', { value: '', text: S.iconDefault, selected: !p.style.icon }), ...state.styleOptions.icons.map((/** @type {string} */ i) => h('option', { value: i, text: i, selected: p.style.icon === i }))],
    );
    const done = () => {
      send({});
      ui.editing = null;
      ui.nameDraft = null;
      render();
    };
    return h('li', { class: 'editor' }, [
      h('label', { class: 'field' }, [h('span', { class: 'muted', text: S.paneName }), name]),
      h('div', { class: 'field' }, [
        h('span', { class: 'muted', text: S.paneColor }),
        h('div', { class: 'swatches' }, [swatch(null, '', S.colorNone), ...state.styleOptions.colors.map((/** @type {any} */ c) => swatch(c.id, `var(${c.css})`, S[`color.${c.id}`]))]),
      ]),
      h('label', { class: 'field' }, [h('span', { class: 'muted', text: S.paneIcon }), icons]),
      p.styleWaitsForRestart && h('p', { class: 'muted hint', text: S.styleRestart }),
      h('div', { class: 'row' }, [
        h('button', { class: 'link', text: S.styleReset, onclick: () => { ui.nameDraft = null; post({ t: 'style', key: p.key, name: null, color: null, icon: null }); } }),
        h('span', { class: 'spacer' }),
        h('button', { class: 'primary small', text: S.styleDone, onclick: done }),
      ]),
    ]);
  }

  /** Whether the open panes are in more than one folder (or worktree); only then does the folder tell them apart. */
  const manyProjects = () => new Set(state.panes.map((/** @type {any} */ p) => p.project)).size > 1;

  /** The pane's second line, only when it has something to say: one line per pane otherwise, as in the videos. */
  function metaLine(/** @type {any[]} */ items) {
    // A chip may come as two (the merge state and its tests-changed note).
    const shown = items.flat().filter(Boolean);
    return shown.length ? h('div', { class: 'meta' }, shown) : null;
  }

  function paneRow(/** @type {any} */ p) {
    const checked = ui.selected.includes(p.key);
    const label = p.tracked ? S[`state.${p.state}`] : '—';
    const color = paneColorCss(p);
    const stripe = h('span', { class: `stripe${color ? ' on' : ''}` });
    if (color) stripe.style.setProperty('--pane-color', color);
    const armed = ui.closeArmed === p.key;
    // The list already puts a worker right after its lead; indent it when the lead is there.
    const worker = p.leadOf && state.panes.some((/** @type {any} */ x) => x.key === p.leadOf);
    return h(
      'li',
      {
        class: `pane state-${p.state}${p.attention ? ' attention' : ''}${p.alarm ? ' alarm' : ''}${worker ? ' worker' : ''}`,
        title: `${p.title}\n${p.cwd}${p.message ? `\n${p.message}` : ''}${p.alarm ? `\n⚠ ${p.alarm.text}` : ''}${p.away ? `\n${p.away.line}${p.away.detail.map((/** @type {string} */ l) => `\n  ${l}`).join('')}` : ''}${!p.tracked && S[`untracked.${p.agent}`] ? `\n${S[`untracked.${p.agent}`]}` : ''}`,
        onclick: (/** @type {MouseEvent} */ e) => {
          if (/** @type {HTMLElement} */ (e.target).closest('button,input')) return;
          post({ t: 'focus', key: p.key });
        },
      },
      [
        stripe,
        // The status dot, and in its place on hover (or once any pane is picked) the checkbox that picks the pane for sending.
        h('span', { class: `pick${ui.selected.length ? ' picking' : ''}` }, [
          h('span', { class: 'dot' }),
          h('input', {
            type: 'checkbox',
            checked,
            title: S.send,
            'aria-label': `${S.send}: ${p.title}`,
            onchange: (/** @type {Event} */ e) => {
              const on = /** @type {HTMLInputElement} */ (e.target).checked;
              ui.selected = on ? [...new Set([...ui.selected, p.key])] : ui.selected.filter((/** @type {string} */ k) => k !== p.key);
              save();
              render();
            },
          }),
        ]),
        h('div', { class: 'main' }, [
          h('div', { class: 'head-line' }, [
            h('span', { class: 'title', text: p.title }),
            p.isLead && h('span', { class: 'badge lead', text: S.lead, title: S.leadTip }),
            p.alarm
              ? h('span', { class: `alarm-tag ${p.alarm.kind}`, text: `⚠ ${p.alarm.text}` })
              : h('span', { class: `agent-tag agent-${p.agent}`, text: agentLabel(p.agent) }),
            h('span', { class: 'spacer' }),
            showsPaneDetail('status') && h('span', { class: 'state', text: label }),
          ]),
          metaLine([
            p.profile && h('span', { class: 'badge agent', text: p.profile, title: fmt(S.profileTip, p.profile) }),
            showsPaneDetail('project') && manyProjects() && h('span', { class: 'proj', text: p.project }),
            p.queued > 0 && h('span', { class: 'badge', text: fmt(S.queuedCount, p.queued) }),
            showsPaneDetail('usage') && shareChip(p),
            showsPaneDetail('usage') && p.context && h('span', { class: `context muted${p.context.advise ? ' advise' : ''}`, text: fmt(S.contextChip, Math.round(p.context.usedPercent)), title: [fmt(S.contextTip, Math.round(p.context.usedPercent)), p.context.advise ? S.contextAdvice : ''].filter(Boolean).join(' ') }),
            p.merge && mergeChip(p.merge),
            showsPaneDetail('usage') && p.cache && cacheLabel(p.cache),
          ]),
          p.away && h('div', { class: `away-text${p.away.seen ? ' seen' : ''}`, text: p.away.line }),
        ]),
        h('div', { class: `actions${ui.editing === p.key || armed ? ' shown' : ''}` }, [
        h('button', {
          class: `icon${ui.editing === p.key ? ' on' : ''}`,
          text: '✎',
          title: S.customize,
          'aria-expanded': String(ui.editing === p.key),
          onclick: () => {
            ui.editing = ui.editing === p.key ? null : p.key;
            ui.nameDraft = null;
            render();
          },
        }),
        h('button', { class: 'icon', text: '⟳', title: S.restart, onclick: () => post({ t: 'restart', key: p.key }) }),
        h('button', { class: 'icon', text: '⇄', title: S.handoffTip || S.handoff, onclick: () => post({ t: 'handoff', key: p.key }) }),
        h('button', {
          class: `icon${armed ? ' armed' : ''}`,
          text: armed ? S.confirmClose : '✕',
          title: S.close,
          onclick: () => {
            if (armed) {
              ui.closeArmed = null;
              post({ t: 'close', key: p.key });
              return;
            }
            ui.closeArmed = p.key;
            render();
            setTimeout(() => {
              if (ui.closeArmed === p.key) { ui.closeArmed = null; render(); }
            }, 3000);
          },
        }),
        ]),
      ],
    );
  }

  /** VS Code terminal or Paneherd's own: where panes open. */
  function terminalSwitch() {
    const opt = (/** @type {'native' | 'paneherd'} */ kind) =>
      h('button', {
        class: state.terminal === kind ? 'on' : '',
        text: S[`terminal.${kind}`],
        'aria-pressed': String(state.terminal === kind),
        onclick: () => {
          if (state.terminal !== kind) post({ t: 'terminal', kind });
        },
      });
    return h('div', { class: 'term-switch', title: S.terminalTip, role: 'group', 'aria-label': S.terminal }, [
      h('span', { class: 'muted', text: S.terminal }),
      h('span', { class: 'seg' }, [opt('native'), opt('paneherd')]),
    ]);
  }

  function panesSection() {
    const live = state.panes.map((/** @type {any} */ p) => p.key);
    ui.selected = ui.selected.filter((/** @type {string} */ k) => live.includes(k));
    if (ui.editing && !live.includes(ui.editing)) ui.editing = null;
    return h('section', {}, [
      h('div', { class: 'section-head' }, [
        h('span', { text: S.panes }),
        h('span', { class: 'spacer' }),
        state.panes.length > 1 && h('button', { class: 'link', text: S.arrange, onclick: () => post({ t: 'arrange' }) }),
      ]),
      terminalSwitch(),
      state.panes.length
        ? h('ul', { class: 'panes' }, state.panes.flatMap((/** @type {any} */ p) => (ui.editing === p.key ? [paneRow(p), styleEditor(p)] : [paneRow(p)])))
        : h('p', { class: 'muted empty', text: S.noPanes }),
    ]);
  }

  function broadcastSection() {
    if (!state.panes.length) return null;
    const status = h('span', { class: 'muted status' });
    const area = /** @type {HTMLTextAreaElement} */ (h('textarea', { rows: 2, placeholder: S.broadcastPlaceholder, value: ui.draft }));
    /** Send now, or queue for the first selected pane that ends its turn. */
    const submit = (/** @type {boolean} */ queued) => {
      const text = area.value;
      if (!text.trim()) return;
      if (!ui.selected.length) { status.textContent = S.selectPanes; return; }
      if (!queued && state.warnColdSend) {
        // A cold cache makes the reply write the whole conversation again: say so once, keep the draft, send on the second Enter.
        const now = Date.now();
        const cold = ui.selected.map((/** @type {string} */ k) => state.panes.find((/** @type {any} */ p) => p.key === k)).filter((/** @type {any} */ p) => p && p.cache && p.cache.expiresAt <= now);
        const ask = ui.selected.join(',') + '|' + text;
        if (cold.length && ui.coldAsk !== ask) {
          ui.coldAsk = ask;
          const pct = cold.reduce((/** @type {number} */ sum, /** @type {any} */ p) => sum + (p.cache.coldPercent ?? 0), 0);
          status.textContent = pct >= 0.1 ? fmt(S.coldSendAskCost, cold.length, ui.selected.length, pct < 10 ? pct.toFixed(1) : Math.round(pct)) : fmt(S.coldSendAsk, cold.length, ui.selected.length);
          return;
        }
        ui.coldAsk = '';
      }
      post({ t: queued ? 'queue' : 'broadcast', keys: ui.selected, text });
      // On the free plan the extension offers Pro instead, and the draft stays.
      if (queued && !state.queue.enabled) return;
      status.textContent = queued ? (ui.selected.length > 1 ? fmt(S.queuedFor, ui.selected.length) : S.queuedOne) : fmt(S.sentTo, ui.selected.length);
      area.value = '';
      ui.draft = '';
      save();
    };
    area.addEventListener('input', () => { ui.draft = area.value; save(); });
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(e.ctrlKey || e.metaKey); }
    });
    const allLive = state.panes.filter((/** @type {any} */ p) => p.state !== 'exited').map((/** @type {any} */ p) => p.key);
    area.rows = 1;
    return h('section', { class: `broadcast${ui.draft || ui.selected.length ? ' active' : ''}` }, [
      area,
      h('div', { class: 'row' }, [
        h('label', { class: 'muted' }, [
          h('input', {
            type: 'checkbox',
            checked: allLive.length > 0 && allLive.every((/** @type {string} */ k) => ui.selected.includes(k)),
            onchange: (/** @type {Event} */ e) => {
              ui.selected = /** @type {HTMLInputElement} */ (e.target).checked ? allLive : [];
              save();
              render();
            },
          }),
          ` ${S.selectAll}`,
        ]),
        status,
        h('span', { class: 'spacer' }),
        h('button', { title: S.queueTitle, onclick: () => submit(true) }, [S.queue, !state.queue.enabled && h('span', { class: 'plan pro tag', text: S.proOnly })]),
        h('button', { class: 'primary', text: S.send, onclick: () => submit(false) }),
      ]),
    ]);
  }

  /** A pane's share of the 5-hour limit; a lead's chip is the whole run: its own share plus its workers'. */
  function shareChip(/** @type {any} */ p) {
    const workers = p.isLead ? state.panes.filter((/** @type {any} */ x) => x.leadOf === p.key) : [];
    if (workers.length) {
      const own = p.usageShare ?? 0;
      const rest = workers.reduce((/** @type {number} */ sum, /** @type {any} */ x) => sum + (x.usageShare ?? 0), 0);
      if (own + rest < 0.5) return null;
      const r = Math.round;
      return h('span', { class: 'share', text: fmt(S.runShare, r(own + rest)), title: fmt(S.runShareTip, workers.length, r(own + rest), r(own), r(rest)) });
    }
    if (p.usageShare === null || p.usageShare < 0.5) return null;
    return h('span', { class: 'share', text: fmt(S.paneShare, Math.round(p.usageShare)), title: fmt(S.paneShareTip, Math.round(p.usageShare)) });
  }

  function taskItem(/** @type {any} */ task) {
    const first = task.text.split('\n')[0];
    const target = !task.targets.length ? S.queueNoPane : task.targets.length === 1 ? task.targets[0] : fmt(S.queueAnyOf, task.targets.length);
    const where =
      task.state === 'sending' ? fmt(S.queueSending, task.pane) : task.state === 'failed' ? fmt(S.queueFailed, task.pane) : state.queue.paused ? S.queuePaused : task.startsAt ? fmt(S.queueStartsAt, new Date(task.startsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) : state.queue.holdUntil ? fmt(S.queueHeld, new Date(state.queue.holdUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) : null;
    return h('li', { class: `task ${task.state}${task.targets.length ? '' : ' orphan'}`, title: `${task.text}\n→ ${task.targets.join(', ')}` }, [
      h('div', { class: 'main' }, [
        h('div', { class: 'title', text: first }),
        h('div', { class: 'meta' }, [h('span', { class: 'target', text: `→ ${target}` }), where && h('span', { class: 'where', text: where })]),
      ]),
      task.state !== 'sending' && h('button', { class: 'icon', text: '✕', title: S.remove, onclick: () => post({ t: 'unqueue', id: task.id }) }),
    ]);
  }

  function queueSection() {
    const q = state.queue;
    if (!q.tasks.length) return null;
    return h('section', { class: 'queue' }, [
      h('div', { class: 'section-head' }, [
        h('span', { text: S.queueHead }),
        h('span', { class: 'count', text: String(q.tasks.length) }),
        h('span', { class: 'spacer' }),
        h('button', { class: 'link', text: q.paused ? S.resume : S.pause, onclick: () => post({ t: 'pauseQueue', paused: !q.paused }) }),
      ]),
      h('ul', { class: 'tasks' }, q.tasks.map(taskItem)),
    ]);
  }

  /** Matched messages under a session row; clicks fall through to the row. */
  function hitList(/** @type {any} */ m) {
    const lang = document.documentElement.lang || undefined;
    return h('ul', { class: 'hits' }, [
      ...m.hits.map((/** @type {any} */ x) =>
        h('li', { class: 'hit', title: x.time ? new Date(x.time).toLocaleString(lang) : undefined }, [
          h('span', { class: `who ${x.role}`, text: x.role === 'user' ? S.you : S.claude }),
          ' ',
          x.before,
          h('mark', { text: x.match }),
          x.after,
        ]),
      ),
      m.hitCount > m.hits.length && h('li', { class: 'hit more', text: fmt(S.contentMore, m.hitCount - m.hits.length) }),
    ]);
  }

  function sessionRow(/** @type {any} */ s, /** @type {any} */ m) {
    const children = [
      h('div', { class: 'title', text: s.title || s.lastPrompt || S.untitled }),
      h('div', { class: 'meta' }, [
        h('span', { class: `agent-mark agent-${s.agent}`, title: agentLabel(s.agent) }),
        h('span', { class: 'proj', text: s.project }),
        h('span', { class: 'ago', text: ago(s.mtime) }),
        s.openPaneKey && h('span', { class: 'badge open', text: S.inGrid }),
        !s.openPaneKey && s.maybeActiveElsewhere && h('span', { class: 'badge warn', text: S.activeElsewhere }),
        !s.cwdExists && h('span', { class: 'badge warn', text: S.folderMissing }),
      ]),
      m ? hitList(m) : state.appearance.sessionPrompt && s.title && s.lastPrompt && h('div', { class: 'prompt', text: s.lastPrompt }),
    ];
    if (ui.warnFor === s.id) {
      children.push(
        h('div', { class: 'warn-box' }, [
          h('span', { text: S.activeElsewhereWarning }),
          h('button', { class: 'small', text: S.openAnyway, onclick: () => { ui.warnFor = null; post({ t: 'open', sessionId: s.id, cwd: s.cwd, title: s.title, agent: s.agent }); } }),
        ]),
      );
    }
    return h(
      'li',
      {
        class: `session${s.openPaneKey ? ' open' : ''}${s.cwdExists ? '' : ' disabled'}`,
        title: `${s.cwd}\n${s.id}`,
        onclick: (/** @type {MouseEvent} */ e) => {
          if (/** @type {HTMLElement} */ (e.target).closest('.warn-box')) return;
          if (s.openPaneKey) return post({ t: 'focus', key: s.openPaneKey });
          if (!s.cwdExists) return;
          if (s.maybeActiveElsewhere) { ui.warnFor = ui.warnFor === s.id ? null : s.id; render(); return; }
          post({ t: 'open', sessionId: s.id, cwd: s.cwd, title: s.title, agent: s.agent });
        },
      },
      children,
    );
  }

  function contentStatus() {
    switch (content.phase) {
      case 'searching':
        // Nothing until progress arrives: searches over already-read transcripts finish in milliseconds.
        return content.total ? fmt(S.contentSearching, content.done, content.total) : null;
      case 'done':
        if (!content.matches.length) return S.contentNone;
        return content.truncated ? fmt(S.contentTruncated, content.matches.length) : fmt(S.contentFound, content.matches.length);
      case 'error':
        return fmt(S.contentFailed, content.error);
      default:
        return null;
    }
  }

  /** Sessions whose title, last prompt or folder match, plus those whose conversation does, newest first. */
  function sessionsList() {
    const q = ui.search.trim();
    const ql = q.toLocaleLowerCase();
    const agentFilter = ui.sessionAgent;
    const projects = ui.sessionProjects;
    const inProjects = (/** @type {any} */ s) => !projects.length || projects.includes(s.cwd);
    /** @type {Map<string, {s: any, m: any}>} */
    const rows = new Map();
    for (const s of state.sessions) {
      if ((!agentFilter || s.agent === agentFilter) && inProjects(s) && (!ql || [s.title, s.lastPrompt, s.cwd].some((v) => v && v.toLocaleLowerCase().includes(ql)))) rows.set(s.id, { s, m: null });
    }
    if (q && content.q === q) {
      for (const m of content.matches) {
        const row = rows.get(m.session.id);
        if (row) row.m = m;
        else if ((!agentFilter || m.session.agent === agentFilter) && inProjects(m.session)) rows.set(m.session.id, { s: m.session, m });
      }
    }
    const list = [...rows.values()].sort((a, b) => b.s.mtime - a.s.mtime);
    const status = q ? contentStatus() : null;
    return h('div', { class: 'sessions-wrap' }, [
      status && h('p', { class: `muted search-status${content.phase === 'error' ? ' error' : ''}`, text: status }),
      h('ul', { class: 'sessions' }, list.map((r) => sessionRow(r.s, r.m))),
    ]);
  }

  /** Re-render only the list so typing keeps focus and caret. */
  function refreshList() {
    const wrap = app.querySelector('.sessions-wrap');
    if (wrap && state) wrap.replaceWith(sessionsList());
  }

  function scheduleContentSearch() {
    clearTimeout(contentTimer);
    const q = ui.search.trim();
    if ([...q].length < MIN_QUERY_CHARS) {
      // Abort a search still running in the extension.
      if (content.phase === 'searching') post({ t: 'searchContent', q: '', seq: ++content.seq });
      Object.assign(content, { q: '', phase: 'idle', matches: [], truncated: false, error: '' });
      return;
    }
    if (q === content.q && (content.phase === 'searching' || content.phase === 'done')) return;
    contentTimer = setTimeout(() => {
      Object.assign(content, { seq: content.seq + 1, q, phase: 'searching', done: 0, total: 0, matches: [], truncated: false, error: '' });
      post({ t: 'searchContent', q, seq: content.seq });
      refreshList();
    }, 250);
  }

  /** Folders of the saved sessions, one entry each; a folder name shared by two folders shows its path. */
  function projectChoices() {
    /** @type {Map<string, {cwd: string, label: string, n: number}>} */
    const byCwd = new Map();
    for (const s of state.sessions) {
      const e = byCwd.get(s.cwd);
      if (e) e.n++;
      else byCwd.set(s.cwd, { cwd: s.cwd, label: s.project, n: 1 });
    }
    const all = [...byCwd.values()];
    for (const e of all) if (all.some((o) => o !== e && o.label === e.label)) e.label = `${e.label} (${e.cwd})`;
    return all.sort((a, b) => a.label.localeCompare(b.label));
  }

  /** A multi-select dropdown of project folders; nothing ticked means all. */
  function projectFilter() {
    const choices = projectChoices();
    // Forget folders that no longer have a session.
    ui.sessionProjects = ui.sessionProjects.filter((/** @type {string} */ c) => choices.some((e) => e.cwd === c));
    if (choices.length < 2 && !ui.sessionProjects.length) return null;
    const picked = ui.sessionProjects;
    const summary = !picked.length ? S.allProjects : picked.length === 1 ? choices.find((e) => e.cwd === picked[0])?.label || '' : fmt(S.projectsCount, picked.length);
    const toggle = (/** @type {string} */ cwd, /** @type {boolean} */ on) => {
      ui.sessionProjects = on ? [...picked, cwd] : picked.filter((/** @type {string} */ c) => c !== cwd);
      save();
      refreshList();
      const label = app.querySelector('.project-filter summary span');
      if (label) label.textContent = ui.sessionProjects.length ? (ui.sessionProjects.length === 1 ? choices.find((e) => e.cwd === ui.sessionProjects[0])?.label || '' : fmt(S.projectsCount, ui.sessionProjects.length)) : S.allProjects;
    };
    const d = h('details', { class: 'project-filter' }, [
      h('summary', { title: S.sessionsProject }, [h('span', { text: summary })]),
      h('div', { class: 'project-menu' }, [
        picked.length > 0 && h('button', { class: 'link', text: S.clearProjects, onclick: () => { ui.sessionProjects = []; save(); render(); } }),
        ...choices.map((e) =>
          h('label', { class: 'project-option', title: e.cwd }, [
            h('input', { type: 'checkbox', checked: picked.includes(e.cwd), onchange: (/** @type {Event} */ ev) => toggle(e.cwd, /** @type {HTMLInputElement} */ (ev.target).checked) }),
            h('span', { class: 'project-name', text: e.label }),
            h('span', { class: 'muted', text: String(e.n) }),
          ]),
        ),
      ]),
    ]);
    d.open = ui.projectsOpen;
    d.addEventListener('toggle', () => { ui.projectsOpen = d.open; });
    return d;
  }

  function sessionsSection() {
    const search = /** @type {HTMLInputElement} */ (h('input', { type: 'search', placeholder: S.search, value: ui.search }));
    search.addEventListener('input', () => {
      ui.search = search.value;
      save();
      refreshList();
      scheduleContentSearch();
    });
    const sessionAgents = [{ id: '', label: S.allAgents }, ...state.agents];
    const filter = h('select', {
      class: 'session-agent-filter', title: S.sessionsAgent, 'aria-label': S.sessionsAgent,
      onchange: (/** @type {Event} */ e) => { ui.sessionAgent = /** @type {HTMLSelectElement} */ (e.target).value; save(); refreshList(); },
    }, sessionAgents.map((a) => h('option', { value: a.id, text: a.label, selected: a.id === ui.sessionAgent })));
    return h('section', {}, [
      h('div', { class: 'section-head' }, [
        h('span', { text: S.sessions }),
        state.sessions.length > 0 && h('span', { class: 'count', text: String(state.sessions.length) }),
        h('span', { class: 'spacer' }),
        h('button', { class: 'icon', text: '↻', title: S.refresh, 'aria-label': S.refresh, onclick: () => post({ t: 'refresh' }) }),
      ]),
      h('div', { class: 'session-tools' }, [search, filter]),
      projectFilter(),
      sessionsList(),
    ]);
  }

  // The tour: one card per thing the sidebar does, with where to find it. Each picture is a
  // small mock-up of that part of the sidebar, for show only (aria-hidden).
  const TOUR = [
    { id: 'welcome', art: () => tourGrid() },
    {
      id: 'start',
      art: () => h('div', { class: 'tour-mock' }, [h('div', { class: 'tour-bar' }, [h('span', { class: 'tour-select', text: 'Claude Code ▾' }), h('span', { class: 'tour-button', text: S.newSession })])]),
      action: () => post({ t: 'new' }),
      actionText: () => S.newSession,
    },
    { id: 'status', art: () => h('div', { class: 'tour-mock' }, [tourRow('working', 'api'), tourRow('permission', 'web'), tourRow('finished', 'docs')]) },
    {
      id: 'inbox',
      art: () =>
        h('div', { class: 'tour-mock' }, [
          h('div', { class: 'tour-line' }, [h('span', { class: 'tour-dot permission' }), h('span', { text: 'Bash · npm test' })]),
          h('div', { class: 'tour-bar' }, [h('span', { class: 'tour-button', text: S.allow }), h('span', { class: 'tour-button secondary', text: S.allowAlways }), h('span', { class: 'tour-button secondary', text: S.deny })]),
        ]),
    },
    {
      id: 'broadcast',
      art: () => h('div', { class: 'tour-mock' }, [h('div', { class: 'tour-checks' }, ['api', 'web', 'docs'].map((n) => h('span', { text: `☑ ${n}` }))), h('div', { class: 'tour-input', text: 'Run the tests and fix what fails' })]),
    },
    { id: 'usage', art: () => h('div', { class: 'tour-mock' }, [tourMeter(S.usageSession, 42), tourMeter(S.usageWeek, 71)]) },
    {
      id: 'phone',
      art: () => h('div', { class: 'tour-mock tour-phone' }, [h('div', { class: 'tour-handset' }, [tourRow('working', 'api'), tourRow('finished', 'docs')])]),
      action: () => post({ t: 'pairPhone' }),
      actionText: () => S['tour.phone.action'],
    },
  ];

  function tourRow(/** @type {string} */ st, /** @type {string} */ name) {
    return h('div', { class: 'tour-line' }, [h('span', { class: `tour-dot ${st}` }), h('span', { class: 'tour-name', text: name }), h('span', { class: `tour-state ${st}`, text: S[`tour.state.${st}`] })]);
  }

  function tourMeter(/** @type {string} */ name, /** @type {number} */ pct) {
    const fill = h('span', { class: `tour-fill ${pct >= 70 ? 'mid' : 'low'}` });
    // CSSOM, not a style attribute: the webview's CSP blocks inline styles.
    fill.style.width = `${pct}%`;
    return h('div', { class: 'tour-meter' }, [h('span', { text: `${name} · ${pct}%` }), h('span', { class: 'tour-track' }, [fill])]);
  }

  function tourGrid() {
    const pane = (/** @type {string} */ st) => h('span', { class: 'tour-pane' }, [h('span', { class: `tour-dot ${st}` }), h('span', { class: 'tour-prompt' })]);
    return h('div', { class: 'tour-mock tour-grid' }, [pane('working'), pane('permission'), pane('finished'), pane('working')]);
  }

  const tourGo = (/** @type {number} */ step) => {
    ui.tourStep = Math.max(0, Math.min(TOUR.length - 1, step));
    save();
    render();
  };
  const tourDone = () => {
    ui.tourStep = 0;
    save();
    post({ t: 'tourDone' });
  };

  function tourCard() {
    const i = Math.max(0, Math.min(TOUR.length - 1, ui.tourStep || 0));
    const slide = TOUR[i];
    const last = i === TOUR.length - 1;
    const dots = h(
      'div',
      { class: 'tour-dots' },
      TOUR.map((s, n) => h('button', { class: `tour-pip${n === i ? ' on' : ''}`, 'aria-label': S[`tour.${s.id}.title`], 'aria-current': n === i ? 'step' : null, 'data-focus': `pip${n}`, onclick: () => tourGo(n) })),
    );
    const art = slide.art();
    art.setAttribute('aria-hidden', 'true');
    return h('section', { class: 'tour', role: 'region', 'aria-label': S.tourLabel }, [
      h('div', { class: 'tour-top' }, [
        h('span', { class: 'muted', text: fmt(S.tourStep, i + 1, TOUR.length), 'aria-live': 'polite' }),
        h('span', { class: 'spacer' }),
        !last && h('button', { class: 'link tour-skip', text: S.tourSkip, 'data-focus': 'skip', onclick: tourDone }),
      ]),
      art,
      h('h2', { class: 'tour-title', text: S[`tour.${slide.id}.title`] }),
      h('p', { class: 'tour-body', text: S[`tour.${slide.id}.body`] }),
      h('p', { class: 'tour-where muted', text: S[`tour.${slide.id}.where`] }),
      slide.action && h('button', { class: 'tour-action', text: slide.actionText(), 'data-focus': 'action', onclick: slide.action }),
      last && h('p', { class: 'tour-where muted', text: S.tourAgain }),
      h('div', { class: 'tour-nav' }, [
        i > 0 ? h('button', { class: 'tour-back', text: S.tourBack, 'data-focus': 'back', onclick: () => tourGo(i - 1) }) : h('span', { class: 'tour-back' }),
        dots,
        last
          ? h('button', { class: 'primary tour-next', text: S.tourStart, 'data-focus': 'next', onclick: tourDone })
          : h('button', { class: 'primary tour-next', text: S.tourNext, 'data-focus': 'next', onclick: () => tourGo(i + 1) }),
      ]),
    ]);
  }

  // Arrow keys step through the tour and Esc closes it, while focus is in the tour.
  document.addEventListener('keydown', (e) => {
    const target = /** @type {HTMLElement|null} */ (e.target);
    if (!state || !state.tour || !target || !target.closest || !target.closest('.tour')) return;
    if (e.key === 'ArrowRight') tourGo((ui.tourStep || 0) + 1);
    else if (e.key === 'ArrowLeft') tourGo((ui.tourStep || 0) - 1);
    else if (e.key === 'Escape') tourDone();
    else return;
    e.preventDefault();
  });

  function render() {
    if (!state) return;
    const focused = /** @type {HTMLElement|null} */ (document.activeElement);
    const refocus =
      focused && focused.dataset && focused.dataset.focus
        ? `[data-focus="${focused.dataset.focus}"]`
        : focused && focused.tagName === 'TEXTAREA'
        ? 'textarea'
        : focused && focused.getAttribute('type') === 'search'
          ? 'input[type=search]'
          : focused && focused.classList.contains('style-name')
            ? 'input.style-name'
            : null;
    const scroll = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
    const parts = [
      header(),
      state.tour ? tourCard() : null,
      usageSection(),
      state.problem ? h('div', { class: 'problem' }, [h('span', { text: state.problem }), h('button', { class: 'link', text: S.openSettings, onclick: () => post({ t: 'settings' }) })]) : null,
      inboxSection(),
      state.restorable ? h('button', { class: 'restore', text: fmt(S.restore, state.restorable), onclick: () => post({ t: 'restore' }) }) : null,
      newSession(),
      panesSection(),
      broadcastSection(),
      queueSection(),
      sessionsSection(),
    ];
    // replaceChildren() would render null as the text "null".
    app.replaceChildren(.../** @type {Node[]} */ (parts.filter(Boolean)));
    if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
    if (refocus) {
      const el = /** @type {HTMLInputElement|null} */ (app.querySelector(refocus));
      // preventScroll: focusing would scroll the box into view and undo the restored position, jumping to the top on every update.
      // A tour button the next step does not have (an action): keep focus in the tour, on Next.
      const target = el || (refocus.startsWith('[data-focus') ? /** @type {HTMLInputElement|null} */ (app.querySelector('[data-focus="next"]')) : null);
      if (target) { target.focus({ preventScroll: true }); if (target.tagName !== 'BUTTON') target.setSelectionRange(target.value.length, target.value.length); }
    }
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m) return;
    if (m.t === 'state') {
      const first = !state;
      state = m.state;
      S = m.strings;
      applyAppearance(state.appearance);
      render();
      // The view is rebuilt whenever it is hidden; rerun a search the user left in the box.
      if (first) scheduleContentSearch();
      return;
    }
    if (m.t === 'pickAgent') {
      ui.agent = m.agent;
      save();
      render();
      return;
    }
    if (m.seq !== content.seq) return;
    if (m.t === 'contentProgress') Object.assign(content, { done: m.done, total: m.total });
    else if (m.t === 'contentResults') Object.assign(content, { phase: 'done', matches: m.matches, truncated: m.truncated });
    else if (m.t === 'contentError') Object.assign(content, { phase: 'error', error: m.message });
    else return;
    refreshList();
  });
  setInterval(refreshUsage, 30000);
  setInterval(tickCache, 15000);
  post({ t: 'ready' });
})();

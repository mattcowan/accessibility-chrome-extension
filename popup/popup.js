// Popup: emulation controls (via the service worker / CDP), checker runner
// (injection under activeTab, made by the SW's `exec` route — never from this
// page, see inject()), findings store with run-over-run diff, and CSV export.
// The same page also serves as the Chrome side panel (?context=panel), where
// it additionally tracks the active tab.

import { downloadCsv, downloadTable } from './csv.js';

const LIBS = ['checkers/lib/selector.js', 'checkers/lib/findings.js'];
const OVERLAY = 'checkers/lib/overlay.js';
// The popup's own page-side helpers (reveal, highlight, markers).
const OPS = 'checkers/lib/ops.js';
const REVEAL_FILES = ['checkers/lib/resolve.js', OVERLAY, OPS];
// Mechanism finder for auto-playing and auto-updating content (TT 2.A, 2.B,
// 2.C); needs accname.
const MECHANISM = ['checkers/lib/accname.js', 'checkers/lib/mechanism.js'];
// Focus-indicator style diff shared by the Focus visibility walker and the
// focus locator.
const FOCUS_STYLE = 'checkers/lib/focus-style.js';
const LOCATOR_FILES = [...LIBS, 'checkers/lib/accname.js', FOCUS_STYLE, 'checkers/focus-locator.js'];
// After Reload and record, wait this long for page scripts to start audio
// (and for Chrome's tab "audible" flag, which lags a moment) before checking.
const RECORD_SETTLE_MS = 4000;
let recordingAudio = false; // Reload and record in progress (side panel guards)
let autoUpdateRunning = false; // an Auto-update watch is counting down (side panel guard)
let tabSwitchedWhileRecording = false; // side panel: re-sync once recording ends
// Live-region detection, shared by the monitor, Error capture and the Input
// watcher.
const LIVE = 'checkers/lib/live.js';
const LIVE_FILES = [...LIBS, LIVE, 'checkers/live-regions.js'];
// Table model (HTML header algorithm), shared by Tables and the form tools.
const TABLE_LIB = 'checkers/lib/table.js';
const TABLE_FILES = ['checkers/lib/resolve.js', TABLE_LIB, 'checkers/tables.js'];
const CSS_POSITION_FILES = ['checkers/css-position.js'];
// Color contrast: the math (WCAG ratio, APCA) and the page walk.
const CONTRAST_FILES = [OVERLAY, 'checkers/lib/contrast.js', 'checkers/contrast.js'];
// Form-field helpers (group labels, table headers, nearby text) for the three
// Trusted Tester section 5 tools.
const FORMS = ['checkers/lib/accname.js', TABLE_LIB, 'checkers/lib/forms.js'];
const ERROR_FILES = [...LIBS, ...FORMS, FOCUS_STYLE, LIVE, 'checkers/error-capture.js'];
const WATCH_FILES = [...LIBS, ...FORMS, LIVE, 'checkers/input-watcher.js'];
const LIVE_LOG_COLUMNS = ['selector', 'politeness', 'role', 'message', 'timestamp', 'url'];
// Auto-update (TT 2.C / 2.D) watch time, in whole seconds. Kept in
// chrome.storage.local under 'autoUpdateSeconds'.
const AUTO_UPDATE_DEFAULT_S = 10;
const AUTO_UPDATE_MAX_S = 300;

const $ = (id) => document.getElementById(id);
const fingerprint = (f) => `${f.tool}|${f.wcag}|${f.selector}`;

// Same page serves as action popup and as the Chrome side panel; the SW
// registers the panel path with ?context=panel so we know which we are.
const IS_PANEL = new URLSearchParams(location.search).get('context') === 'panel';

let tab = null;
let restricted = false;
let lastState = null; // latest emulation state from the SW (renderState keeps it fresh)

// ---------------------------------------------------------------- utilities

function normUrl(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname + u.search;
  } catch {
    return url;
  }
}

function isRestricted(url) {
  if (!url) return true;
  if (/^(chrome|chrome-extension|edge|about|devtools|view-source):/.test(url)) return true;
  try {
    const host = new URL(url).hostname;
    return host === 'chromewebstore.google.com' || host === 'chrome.google.com';
  } catch {
    return true;
  }
}

function banner(text) {
  const el = $('banner');
  el.textContent = text;
  el.hidden = !text;
}

// The same text again is no change, so NVDA stays silent on a second reveal
// (PR #35 review; clearing it and setting it again 100 ms later was silent
// too). A trailing no-break space, which is not spoken, is added or dropped,
// so the text always differs.
function announce(text) {
  const el = $('status');
  el.textContent = el.textContent === text ? `${text} ` : text;
}

// A running action marks its button busy instead of disabling it. A focused
// button that becomes disabled loses focus to <body> (Chrome moves it), so
// keyboard and screen reader users lost their place after every Run (#6). A
// busy button looks disabled and keeps focus; its handler ignores clicks.
function setBusy(button, on) {
  if (on) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
}

const isBusy = (button) => button.getAttribute('aria-disabled') === 'true';

// The tab a run works on, {id, url}, taken ONCE at the run's start. The side
// panel replaces `tab` on a tab switch (refreshForActiveTab); a run passes
// its target to every step (injection, SW message, store) and draws only
// while showsTarget(target), so it finishes on, and stores under, its own tab.
const takeTarget = () => ({ id: tab.id, url: tab.url });

// msg.tabId, when given, wins: a run that must stay on the tab it started on
// passes it (the side panel can switch `tab` while a request is pending).
function send(msg) {
  return chrome.runtime.sendMessage({ ...msg, tabId: msg.tabId ?? tab.id });
}

// Every injection goes through the SW (#15). A chrome.scripting call from
// this page carries the click's user gesture into the page, which gives the
// page user activation (it can then start audio the autoplay policy blocked,
// open pop-ups, and so on). The SW's `exec` route injects without it. Do not
// call chrome.scripting from this file.
async function exec(msg) {
  const res = await send({ type: 'exec', ...msg });
  if (!res || !res.ok) throw new Error((res && res.error) || 'The service worker did not run the script.');
  return res.results;
}

// tabId: optional; the current `tab` when left out.
async function inject(files, allFrames = false, tabId) {
  await exec({ files, allFrames, tabId });
}

// globalThis[global][method](...args) in the page -> [{frameId, result}].
function pageCall(global, method, args = [], allFrames = false, tabId) {
  return exec({ global, method, args, allFrames, tabId });
}

function callChecker(name, arg = null, allFrames = false, tabId) {
  return pageCall('__a11yCheckers', name, [arg], allFrames, tabId);
}

async function hoverCall(method, index, tabId) {
  const [res] = await pageCall('__a11yHover', method, [index], false, tabId);
  return res.result;
}

// The stateful tools' page markers (which ones are running).
async function pageMarkers(tabId) {
  await inject([OPS], false, tabId);
  const [res] = await pageCall('__a11yOps', 'markers', [], false, tabId);
  return res.result;
}

// Sets a toggle's label only while this page still shows the run's tab: after
// a side panel tab switch, the label belongs to the new tab (the refresh set it).
function setLabel(target, el, text) {
  if (showsTarget(target)) el.textContent = text;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function checkerError(e) {
  const msg = e && e.message ? e.message : String(e);
  if (/cannot access|activeTab|permission/i.test(msg)) {
    banner(
      IS_PANEL
        ? 'Cannot access this page from the side panel. Click the extension toolbar icon on this tab to re-grant access, then re-run. (Emulation toggles keep working regardless.)'
        : 'Cannot access this page. If you navigated after opening the popup, close and reopen it to re-grant access.'
    );
  } else {
    banner(`Checker failed: ${msg}`);
  }
}

// ------------------------------------------------------- emulation controls

function renderState(state, caps) {
  lastState = state;
  $('toggle-reduced-motion').checked = state.media['prefers-reduced-motion'] === 'reduce';
  const scheme = state.media['prefers-color-scheme'] || '';
  document.querySelector(`input[name="color-scheme"][value="${scheme}"]`).checked = true;
  $('toggle-forced-colors').checked = state.media['forced-colors'] === 'active';
  const contrast = state.media['prefers-contrast'] || '';
  document.querySelector(`input[name="contrast"][value="${contrast}"]`).checked = true;
  $('toggle-reduced-transparency').checked =
    state.media['prefers-reduced-transparency'] === 'reduce';
  $('toggle-inverted-colors').checked = state.media['inverted-colors'] === 'inverted';
  const reflow = state.reflow === true ? '320' : state.reflow || '';
  const reflowInput = document.querySelector(`input[name="reflow"][value="${reflow}"]`);
  if (reflowInput) reflowInput.checked = true;
  $('run-reflow-scan').disabled = !state.reflow;
  const reflowBatchBox = document.querySelector('.batch-select[data-batch-id="reflow"]');
  if (reflowBatchBox) reflowBatchBox.disabled = !state.reflow;
  $('toggle-reduced-motion-inline').checked = state.media['prefers-reduced-motion'] === 'reduce';
  const vision = state.visionDeficiency || 'none';
  const visionInput = document.querySelector(`input[name="vision"][value="${vision}"]`);
  if (visionInput) visionInput.checked = true;

  if (caps) {
    $('row-reduced-transparency').hidden = !caps['prefers-reduced-transparency'];
    $('row-inverted-colors').hidden = !caps['inverted-colors'];
    $('vision-reducedContrast').closest('label').hidden = !caps.reducedContrast;
  }
}

async function applySetting(msg, revert) {
  banner('');
  const target = takeTarget();
  const res = await send({ ...msg, tabId: target.id });
  // The side panel switched tabs (or the tab navigated) during the call: the
  // refresh redrew the controls from the shown tab's real state, so neither
  // revert nor redraw. A failure on the old tab then shows no banner on this
  // one; that tab's controls show its real state when the tester returns.
  if (!showsTarget(target)) return;
  if (!res || !res.ok) {
    banner(res && res.error ? res.error : 'Something went wrong applying the setting.');
    revert();
    if (res && res.state) renderState(res.state, res.caps);
    return;
  }
  renderState(res.state, res.caps);
}

function wireEmulation() {
  $('toggle-reduced-motion').addEventListener('change', (e) =>
    applySetting(
      { type: 'setMediaFeature', feature: 'prefers-reduced-motion', value: e.target.checked ? 'reduce' : null },
      () => (e.target.checked = !e.target.checked)
    )
  );
  // Inline twin of the toggle above, living in the Motion checker row.
  // renderState keeps both in sync from the same SW state.
  $('toggle-reduced-motion-inline').addEventListener('change', (e) =>
    applySetting(
      { type: 'setMediaFeature', feature: 'prefers-reduced-motion', value: e.target.checked ? 'reduce' : null },
      () => (e.target.checked = !e.target.checked)
    )
  );
  for (const input of document.querySelectorAll('input[name="color-scheme"]')) {
    input.addEventListener('change', () =>
      applySetting(
        { type: 'setMediaFeature', feature: 'prefers-color-scheme', value: input.value || null },
        () => {}
      )
    );
  }
  $('toggle-forced-colors').addEventListener('change', (e) =>
    applySetting(
      { type: 'setMediaFeature', feature: 'forced-colors', value: e.target.checked ? 'active' : null },
      () => (e.target.checked = !e.target.checked)
    )
  );
  for (const input of document.querySelectorAll('input[name="contrast"]')) {
    input.addEventListener('change', () =>
      applySetting(
        { type: 'setMediaFeature', feature: 'prefers-contrast', value: input.value || null },
        () => {}
      )
    );
  }
  $('toggle-reduced-transparency').addEventListener('change', (e) =>
    applySetting(
      { type: 'setMediaFeature', feature: 'prefers-reduced-transparency', value: e.target.checked ? 'reduce' : null },
      () => (e.target.checked = !e.target.checked)
    )
  );
  $('toggle-inverted-colors').addEventListener('change', (e) =>
    applySetting(
      { type: 'setMediaFeature', feature: 'inverted-colors', value: e.target.checked ? 'inverted' : null },
      () => (e.target.checked = !e.target.checked)
    )
  );
  for (const input of document.querySelectorAll('input[name="reflow"]')) {
    input.addEventListener('change', () =>
      applySetting({ type: 'setReflow', value: input.value || false }, () => {})
    );
  }
  for (const input of document.querySelectorAll('input[name="vision"]')) {
    input.addEventListener('change', () =>
      applySetting({ type: 'setVisionDeficiency', value: input.value }, () => {})
    );
  }
}

// ------------------------------------------------------------ findings store

const findingsKey = (t = tab) => `findings:${t.id}`;

// Is this page still showing the target tab ({id, url}) on the same page?
const showsTarget = (t) => !!tab && tab.id === t.id && normUrl(tab.url) === normUrl(t.url);

// target: {id, url} of the tab, taken by the caller before any await (the
// side panel can switch `tab` during one).
async function getStore(target = tab) {
  const t = { id: target.id, url: target.url };
  const key = `findings:${t.id}`;
  const stored = await chrome.storage.session.get(key);
  const store = stored[key] ?? { url: t.url, tools: {} };
  // One report per page: if this tab has navigated to a different URL since
  // findings were stored, start fresh rather than stacking sites in one report.
  if (normUrl(store.url) !== normUrl(t.url)) {
    return { url: t.url, tools: {} };
  }
  return store;
}

// ---------------------------------------------------------------- run history
//
// chrome.storage.local `history:${normUrl}:${tool}` = {at, findings}: the last
// finished run per URL and checker, for the run-over-run diff. `at` is the
// write time (Date.now()); entries written before it existed have none and
// count as the oldest. The quota is 10 MB (QUOTA_BYTES; no unlimitedStorage
// permission), and a full store made the history write throw before the
// findings were stored or drawn (audit 2026-12-10, finding 6).

const HISTORY_PREFIX = 'history:';
const isQuotaError = (e) => /quota/i.test(e && e.message ? e.message : String(e));
const byteSize = (s) => new TextEncoder().encode(s).length;
// Stored size as getBytesInUse counts it: key plus JSON value.
const entryBytes = (key, value) => byteSize(key) + byteSize(JSON.stringify(value ?? null));
// Prune the history only when a write would take the store past this.
const historyBudget = () => Math.floor((chrome.storage.local.QUOTA_BYTES || 10485760) * 0.8);

// The URL part of a history key. normUrl's output can hold colons
// ("https://host:8080/"); tool names never do, so cut at the LAST colon.
const historyUrlOf = (key) => key.slice(HISTORY_PREFIX.length, key.lastIndexOf(':'));

// Every history key, without reading other values (getKeys is Chrome 130+).
async function historyKeys() {
  const keys = chrome.storage.local.getKeys
    ? await chrome.storage.local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));
  return keys.filter((k) => k.startsWith(HISTORY_PREFIX));
}

// A history entry keeps only what the diff (fingerprint: tool|wcag|selector)
// and a resolved row (report count, CSV columns) need. tool is in the key,
// timestamp and status are set again on read, and url is kept only when the
// finding names another page than the run (Input watcher).
function slimHistoryFinding(f, runUrl) {
  const e = { wcag: f.wcag, severity: f.severity, selector: f.selector };
  if (f.snippet) e.snippet = f.snippet;
  if (f.details) e.details = f.details;
  if (f.url && f.url !== runUrl) e.url = f.url;
  return e;
}

// Reads slim entries and the older full ones alike.
function fullHistoryFinding(e, tool, runUrl) {
  return {
    tool: e.tool || tool,
    wcag: e.wcag,
    severity: e.severity,
    selector: e.selector,
    snippet: e.snippet || '',
    details: e.details || '',
    url: e.url || runUrl,
  };
}

// When the store plus `needed` bytes would pass the budget, remove the
// history of the least recently written URLs (all their tool keys) until it
// does not. keepUrl (the run's own URL) is never removed. Reads the history
// only when over budget, so a normal run costs one getBytesInUse call.
// Returns the number of keys removed.
async function pruneHistory(needed, keepUrl, budget = historyBudget()) {
  let used = await chrome.storage.local.getBytesInUse(null);
  if (used + needed <= budget) return 0;
  const keys = await historyKeys();
  const values = keys.length ? await chrome.storage.local.get(keys) : {};
  const groups = new Map();
  for (const k of keys) {
    const u = historyUrlOf(k);
    if (u === keepUrl) continue;
    const g = groups.get(u) || { keys: [], at: 0, bytes: 0 };
    g.keys.push(k);
    g.at = Math.max(g.at, Number(values[k] && values[k].at) || 0);
    g.bytes += entryBytes(k, values[k]);
    groups.set(u, g);
  }
  const remove = [];
  for (const g of [...groups.values()].sort((a, b) => a.at - b.at)) {
    if (used + needed <= budget) break;
    remove.push(...g.keys);
    used -= g.bytes;
  }
  if (remove.length) await chrome.storage.local.remove(remove);
  return remove.length;
}

// Writes one history entry: {saved, removed}. A quota error is retried once
// after a harder prune (to half the quota: the first prune can remove nothing
// when getBytesInUse reads under the budget but the write still does not
// fit). If it fails again, the run's history is skipped. A failed prune is
// not fatal either: the findings matter more than the history, so the write
// is tried anyway. Any other error from the write propagates.
async function writeHistory(key, value, keepUrl, oldBytes) {
  const needed = entryBytes(key, value) - oldBytes;
  const quota = chrome.storage.local.QUOTA_BYTES || 10485760;
  const budgets = [historyBudget(), Math.floor(quota * 0.5)];
  let removed = 0;
  for (const budget of budgets) {
    try {
      removed += await pruneHistory(needed, keepUrl, budget);
    } catch {
      // Try the write as it is.
    }
    try {
      await chrome.storage.local.set({ [key]: value });
      return { saved: true, removed };
    } catch (e) {
      if (!isQuotaError(e)) throw e;
    }
  }
  return { saved: false, removed };
}

// The run's own result message replaces the status line right after the
// store, so the note also goes in the banner. The banner stays until the
// next action that clears it (a run, a click on a finding, a setting).
function historyNotSaved(tool, removed) {
  const freed = removed
    ? `Removing the history of other URLs (${removed} stored run${removed === 1 ? '' : 's'}) did not make enough space.`
    : 'There was no history of other URLs left to remove.';
  const text =
    `${tool}: the findings are complete, but the history of this run was not saved. The extension storage is full. ${freed} ` +
    'The next run cannot mark findings new, existing or resolved against this run.';
  banner(text);
  announce(text);
}

// final: false for an incremental update of a running tool (Error capture,
// Input watcher). Status and "resolved" are still computed against the last
// finished run, but the history is not overwritten, so a finding found seconds
// earlier in the same session stays "new". The tool's Stop writes it (final).
// target: the tab the findings belong to. It is taken once, here (or from the
// caller, who took it before the run): the side panel can switch `tab` while
// this function awaits, and findings must never be stored under another tab.
async function storeToolFindings(tool, rawFindings, { final = true, target = tab } = {}) {
  const t = { id: target.id, url: target.url };
  const url = t.url;
  const now = new Date().toISOString();
  // A finding may carry its own url: the Input watcher logs a field on the
  // page the tab has since navigated away from.
  const stamped = rawFindings.map((f) => ({ ...f, url: f.url || url, timestamp: now }));

  // Diff against the previous run for this URL+tool (survives restarts).
  const histUrl = normUrl(url);
  const histKey = `${HISTORY_PREFIX}${histUrl}:${tool}`;
  const prev = (await chrome.storage.local.get(histKey))[histKey];
  const prevFindings = (prev?.findings || []).map((e) => fullHistoryFinding(e, tool, url));
  const prevMap = new Map(prevFindings.map((f) => [fingerprint(f), f]));
  const currentSet = new Set(stamped.map(fingerprint));
  for (const f of stamped) f.status = prevMap.has(fingerprint(f)) ? 'existing' : 'new';
  const resolved = [...prevMap.values()]
    .filter((f) => !currentSet.has(fingerprint(f)))
    .map((f) => ({ ...f, status: 'resolved', timestamp: now }));
  // A full store must not cost the run its findings: a history write that
  // fails on the quota is skipped, and the findings are still stored below.
  if (final) {
    const entry = { at: Date.now(), findings: stamped.map((f) => slimHistoryFinding(f, url)) };
    const { saved, removed } = await writeHistory(histKey, entry, histUrl, prev ? entryBytes(histKey, prev) : 0);
    if (!saved) historyNotSaved(tool, removed);
  }

  const store = await getStore(t);
  store.url = url;
  store.tools[tool] = { findings: stamped, resolved };
  await chrome.storage.session.set({ [`findings:${t.id}`]: store });
  // Draw only when this page still shows that tab's report, on the same page
  // (a navigation in the same tab during the store starts a new report).
  if (showsTarget(t)) renderReport(store);
  return { findings: stamped, resolved };
}

const BADGE_BY_TOOL = {
  motion: 'badge-motion',
  audio: 'badge-audio',
  'auto-update': 'badge-auto-update',
  'text-spacing': 'badge-text-spacing',
  'focus-visibility': 'badge-focus',
  'keyboard-access': 'badge-keyboard-access',
  'form-labels': 'badge-form-labels',
  tables: 'badge-tables',
  'css-position': 'badge-css-position',
  contrast: 'badge-contrast',
  'error-capture': 'badge-error-capture',
  'input-watcher': 'badge-input-watcher',
  'target-size': 'badge-target-size',
  'hover-content': 'badge-hover',
  reflow: 'badge-reflow',
  accname: 'badge-accname',
  'live-regions': 'badge-live-regions',
};

function renderBadge(tool, findings) {
  const el = $(BADGE_BY_TOOL[tool]);
  if (!el) return;
  const fails = findings.filter((f) => f.severity === 'fail').length;
  const warns = findings.filter((f) => f.severity === 'warn').length;
  el.hidden = false;
  // The severity is in the text, not only the color (WCAG 1.4.1, #6), so
  // there is no title: it would only repeat the text.
  if (fails) {
    el.className = 'badge fail';
    el.textContent = `${fails} fail`;
  } else if (warns) {
    el.className = 'badge warn';
    el.textContent = `${warns} warn`;
  } else if (findings.length) {
    el.className = 'badge review';
    el.textContent = `${findings.length} review`;
  } else {
    el.className = 'badge clean';
    el.textContent = '0 found';
  }
}

// target: the tab whose findings to clear (Clear all takes it at its start).
async function clearFindingsStore(target = takeTarget()) {
  await chrome.storage.session.remove([findingsKey(target), tablesKey(target), batchKey(target), contrastKey(target)]);
  // The side panel moved to another tab meanwhile: its view is not this one.
  if (!showsTarget(target)) return;
  for (const id of Object.values(BADGE_BY_TOOL)) $(id).hidden = true;
  renderReport({ url: target.url, tools: {} });
  renderTables(null);
  renderContrast(null);
}

function allFindings(store) {
  const current = [];
  const resolved = [];
  for (const data of Object.values(store.tools)) {
    current.push(...data.findings);
    resolved.push(...(data.resolved || []));
  }
  return { current, resolved };
}

let lastStore = null;
const expandedTools = new Set(); // tools whose group shows all rows (past the cap)
const GROUP_ROW_CAP = 30;

const isRevealable = (sel) => sel && sel !== '(page)' && sel !== '(unknown)';

// The head line is the reveal button; the details stay outside it, so the
// button's name is "fail 1.4.3 #selector", not the whole finding (#6).
function findingRow(f) {
  const li = document.createElement('li');
  li.className = 'finding';
  const clickable = isRevealable(f.selector);
  const head = document.createElement(clickable ? 'button' : 'div');
  head.className = 'finding-head';
  if (clickable) {
    head.type = 'button';
    head.classList.add('finding-reveal');
    head.dataset.selector = f.selector;
    head.dataset.severity = f.severity;
    head.title = 'Scroll to and highlight this element on the page';
  }

  const sev = document.createElement('span');
  sev.className = `sev sev-${f.severity}`;
  sev.textContent = f.severity;
  const wcag = document.createElement('span');
  wcag.className = 'wcag';
  wcag.textContent = f.wcag;
  const sel = document.createElement('code');
  sel.className = 'sel';
  sel.textContent = f.selector;
  head.append(sev, wcag, sel);
  if (f.status === 'new') {
    const chip = document.createElement('span');
    chip.className = 'chip-new';
    chip.textContent = 'new';
    head.appendChild(chip);
  }

  const det = document.createElement('div');
  det.className = 'finding-details';
  det.textContent = f.details || '';

  li.append(head, det);
  return li;
}

// Where focus is inside the report, so a rebuild can put it back: removing
// the focused element sends focus to <body> (#6).
function reportFocus(groups) {
  const a = document.activeElement;
  if (!a || !groups.contains(a)) return null;
  const group = a.closest('details.tool-group');
  const key = { tool: group && group.dataset.tool, kind: 'summary' };
  const row = a.closest('li.finding');
  if (a.classList.contains('highlight-all')) key.kind = 'highlight';
  else if (a.classList.contains('show-all')) key.kind = 'show-all';
  else if (row) {
    // A row without a reveal button has focus itself (after Show all).
    key.kind = 'row';
    key.selector = rowSelector(row);
    key.index = [...group.querySelectorAll('.tool-findings > li')].indexOf(row);
  }
  return key;
}

const rowSelector = (li) => li.querySelector('.finding-reveal')?.dataset.selector ?? null;

// The row's reveal button, or the row itself when it has none (focusable
// from script only).
function focusableRow(li) {
  if (!li) return null;
  const button = li.querySelector('.finding-reveal');
  if (button) return button;
  li.tabIndex = -1;
  return li;
}

function restoreReportFocus(groups, key) {
  if (!key) return;
  const group = [...groups.querySelectorAll('details.tool-group')].find((g) => g.dataset.tool === key.tool);
  let target = null;
  if (group) {
    const rows = [...group.querySelectorAll('.tool-findings > li')];
    if (key.kind === 'highlight') target = group.querySelector('.highlight-all');
    if (key.kind === 'row') {
      // The same place if it holds the same finding; else that finding
      // elsewhere (the list changed); else the row now at that place.
      const same = (li) => li && rowSelector(li) === key.selector;
      target = focusableRow(same(rows[key.index]) ? rows[key.index] : rows.find(same) || rows[key.index]);
    }
    if (key.kind === 'show-all') {
      // Still capped (focus only rested on the button): the button. Once
      // every row shows, the button is gone: the first row it added.
      target = group.querySelector('.show-all') || focusableRow(rows[GROUP_ROW_CAP]);
    }
    // A row in a closed group cannot take focus (a refresh redraws every
    // group closed).
    if (target) group.open = true;
    target = target || group.querySelector('summary');
  } else {
    // The group is gone (its findings were cleared).
    target = $('report-summary');
    target.tabIndex = -1;
  }
  target.focus();
}

// keep: where to put focus back (default: where it is now in the report).
function renderReport(store, keep = reportFocus($('findings-groups'))) {
  lastStore = store;
  for (const [tool, data] of Object.entries(store.tools)) {
    renderBadge(tool, data.findings);
  }
  const { current, resolved } = allFindings(store);
  const groups = $('findings-groups');
  if (!current.length && !resolved.length) {
    $('report-summary').textContent = 'No findings yet.';
    groups.replaceChildren();
    restoreReportFocus(groups, keep);
    return;
  }
  const count = (sev) => current.filter((f) => f.severity === sev).length;
  const fresh = current.filter((f) => f.status === 'new').length;
  $('report-summary').textContent =
    `${current.length} findings — ${count('fail')} fail, ${count('warn')} warn, ` +
    `${count('review')} review. Vs last run: ${fresh} new, ${current.length - fresh} existing, ` +
    `${resolved.length} resolved.`;

  // Keep groups the user opened open across re-renders.
  const openTools = new Set(
    [...groups.querySelectorAll('details.tool-group[open]')].map((d) => d.dataset.tool)
  );
  groups.replaceChildren();
  for (const [tool, data] of Object.entries(store.tools)) {
    const findings = data.findings;
    if (!findings.length) continue;
    const group = document.createElement('details');
    group.className = 'tool-group';
    group.dataset.tool = tool;
    if (openTools.has(tool)) group.open = true;
    const c = (sev) => findings.filter((f) => f.severity === sev).length;
    const summary = document.createElement('summary');
    summary.textContent = `${tool} — ${c('fail')} fail, ${c('warn')} warn, ${c('review')} review`;
    group.appendChild(summary);

    if (findings.some((f) => isRevealable(f.selector))) {
      const actions = document.createElement('div');
      actions.className = 'group-actions';
      const hl = document.createElement('button');
      hl.type = 'button';
      hl.className = 'highlight-all secondary';
      hl.dataset.tool = tool;
      hl.textContent = 'Highlight all';
      hl.title = 'Outline every finding of this checker on the page (no scrolling)';
      actions.appendChild(hl);
      group.appendChild(actions);
    }

    const ul = document.createElement('ul');
    ul.className = 'tool-findings';
    const cap = expandedTools.has(tool) ? findings.length : GROUP_ROW_CAP;
    for (const f of findings.slice(0, cap)) ul.appendChild(findingRow(f));
    group.appendChild(ul);
    if (findings.length > cap) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'show-all secondary';
      more.dataset.tool = tool;
      more.textContent = `Show all ${findings.length}`;
      group.appendChild(more);
    }
    groups.appendChild(group);
  }
  restoreReportFocus(groups, keep);
}

// -------------------------------------------------- reveal findings on page

async function revealFinding({ selector, severity }) {
  banner('');
  try {
    const target = takeTarget();
    await inject(REVEAL_FILES, true, target.id);
    // All frames: findings are collected allFrames, so the selector may live in
    // an iframe — the highlight lands wherever it matches (a generic selector
    // can match in more than one frame; scrolling inside an iframe scrolls
    // that iframe's viewport, not the top page).
    const results = await pageCall('__a11yOps', 'reveal', [selector, severity], true, target.id);
    if (!results.some((r) => r.result === true)) {
      banner('Element not found on the page — it may have been removed or re-rendered. Re-run the checker to refresh findings.');
    } else {
      announce('Highlighted on the page.');
    }
  } catch (e) {
    checkerError(e);
  }
}

async function highlightAllForTool(tool) {
  banner('');
  try {
    const t = { id: tab.id, url: tab.url };
    const store = await getStore(t);
    // The side panel switched tabs, or the tab went to another page, during
    // the read: these findings are not for the page shown, so highlight nothing.
    if (!showsTarget(t)) return;
    const items = ((store.tools[tool] && store.tools[tool].findings) || [])
      .filter((f) => isRevealable(f.selector))
      .map((f) => ({ selector: f.selector, severity: f.severity }));
    if (!items.length) return;
    await inject(REVEAL_FILES, true, t.id);
    const results = await pageCall('__a11yOps', 'highlight', [items], true, t.id);
    const hit = results.reduce((n, r) => n + (r.result || 0), 0);
    announce(`${tool}: highlighted ${Math.min(hit, items.length)} of ${items.length}`);
  } catch (e) {
    checkerError(e);
  }
}

// ------------------------------------------------------------- input watcher

// The watcher's log lives in chrome.storage.session (`watch:${tabId}`, kept
// by the SW across navigations). Each field gets one finding per criterion:
// 3.2.2 (TT 5.D) for a navigation, new tab, submit or script focus move;
// 4.1.2 (TT 5.E) for content shown elsewhere. Every finding is `review`.
const WATCH_WCAG = { navigation: '3.2.2', 'new-tab': '3.2.2', submit: '3.2.2', focus: '3.2.2', content: '4.1.2' };

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

function watchSentence(ev) {
  const via = ev.cause ? ` (after ${ev.cause})` : '';
  const named = (t) => `${t.selector}${t.name ? ` ("${clip(t.name, 60)}")` : ''}`;
  switch (ev.kind) {
    case 'navigation':
      // The SW cannot tell a field-caused navigation from the user's own
      // reload, address-bar entry or Back/Forward in the same 5 s.
      return `The page navigated or reloaded${ev.to ? ` to ${ev.to}` : ''}${via}, or the user reloaded or navigated within 5 seconds of the change. Check which.`;
    case 'new-tab':
      return `A new tab or window opened${ev.to ? ` (${ev.to})` : ''}${via}.`;
    case 'submit':
      return `A form was submitted with no Enter key or submit-button click before it${via}.`;
    case 'focus':
      return `A script moved focus to ${named(ev.target)}; no Tab key or click came before it${via}.`;
    case 'content': {
      const text = ev.target.text ? ` ("${clip(ev.target.text, 80)}")` : '';
      const how = ev.focusMoved
        ? 'Focus moved to it.'
        : ev.announced && ev.announced.length
          ? `Focus did not move to it. A live region changed to ${ev.announced.map((a) => `"${clip(a, 80)}"`).join(', ')}.`
          : 'Focus did not move to it, and no live region changed.';
      return `Content was shown or added at ${ev.target.selector}${text}${via}. ${how}`;
    }
    default:
      return '';
  }
}

const WATCH_ADVICE = {
  '3.2.2':
    'WCAG 3.2.2 (TT 5.D): changing a field must not change the context unless the user was told before using it. Check for that advance warning.',
  '4.1.2':
    'TT 5.E (WCAG 4.1.2) passes when the field says what it changes, focus moves to the new content, a dialog tells the user, or the new content is in a live region. Check how the user is told.',
};

function watchFindings(events) {
  const groups = new Map();
  for (const ev of events) {
    const wcag = WATCH_WCAG[ev.kind];
    if (!wcag || !ev.field) continue;
    const key = `${ev.field.selector}|${wcag}`;
    if (!groups.has(key)) groups.set(key, { ev, wcag, events: [] });
    groups.get(key).events.push(ev);
  }
  // One finding per field and criterion (the diff fingerprint is
  // tool|wcag|selector). When the same selector logged changes on more than
  // one page, each sentence names its page; the url column has the first.
  return [...groups.values()].map(({ ev, wcag, events: evs }) => {
    const pages = new Set(evs.map((x) => x.field.url));
    const sentences = new Map();
    for (const x of evs) {
      const s = watchSentence(x) + (pages.size > 1 ? ` (On ${x.field.url}.)` : '');
      sentences.set(s, (sentences.get(s) || 0) + 1);
    }
    const lines = [...sentences].map(([s, n]) => (n > 1 ? `${s} (${n} times)` : s));
    const name = ev.field.name ? ` ("${clip(ev.field.name, 60)}")` : '';
    return {
      tool: 'input-watcher',
      wcag,
      severity: 'review',
      selector: ev.field.selector,
      snippet: ev.field.snippet || '',
      url: ev.field.url,
      details: `After a change on this field${name}: ${lines.join(' ')} ${WATCH_ADVICE[wcag]}`,
    };
  });
}

// Merge the log into this report. Findings already in the report stay (a
// restarted watcher starts a new log), and a field's finding from the log
// replaces its older one.
// state: the log to use (Stop passes the final one); else read from storage.
// final: true only from Stop, which writes the run history.
// target: the tab of the Start/Stop run that calls it (taken at its start);
// else the shown tab.
async function syncWatchFindings(state, { final = false, target = null } = {}) {
  if (!target && (!tab || restricted)) return;
  // One tab for the whole sync: the side panel can switch `tab` during an await.
  const t = target ? { id: target.id, url: target.url } : takeTarget();
  if (state === undefined) {
    const key = `watch:${t.id}`;
    state = (await chrome.storage.session.get(key))[key];
  }
  if (!state || !state.events || !state.events.length) return;
  const derived = watchFindings(state.events);
  const store = await getStore(t);
  const existing = (store.tools['input-watcher'] && store.tools['input-watcher'].findings) || [];
  const fresh = new Set(derived.map(fingerprint));
  const kept = existing.filter((f) => !fresh.has(fingerprint(f)));
  await storeToolFindings('input-watcher', [...kept, ...derived], { final, target: t });
}

// ------------------------------------------------------------ checker wiring

// Declarative checker registry: drives both the per-row Run buttons and the
// batch "Run selected" loop. Registry order IS the batch order — auto-update
// watches first, before any checker focuses, styles or hovers the page (those
// can change content, or stop a carousel that pauses on focus or hover);
// text-spacing runs after target-size/reflow (its analyze pass applies the
// override stylesheet, which would skew their measurements) and the slow
// hover probe runs last. The stateful toggles (text-spacing apply/remove, accname
// inspector, live-regions monitor, focus locator, error capture, input
// watcher) are deliberately not batchable and stay outside the registry, as
// does audio's Reload and record (it reloads the page, which would reset
// what the other checkers measure). wcag: the criterion of the '(page)' review
// that says a checker failed in a frame, or failed outright in a headless run
// (tools/headless-run).
const CHECKERS = [
  // Off by default in the batch: it adds the whole watch time to the run.
  { id: 'auto-update', tool: 'auto-update', wcag: '2.2.2', buttonId: 'run-auto-update', kind: 'auto-update',
    files: [...MECHANISM, LIVE, 'checkers/auto-update.js'],
    batchDefault: false },
  { id: 'motion', tool: 'motion', wcag: '2.2.2', criteria: '2.2.2 and 2.3.3', buttonId: 'run-motion', kind: 'simple',
    files: [...MECHANISM, 'checkers/motion-check.js'], fnName: 'motion', allFrames: true,
    batchDefault: true },
  { id: 'audio', tool: 'audio', wcag: '1.4.2', buttonId: 'run-audio', kind: 'audio',
    files: [...MECHANISM, 'checkers/audio-check.js'],
    batchDefault: true },
  { id: 'focus-visibility', tool: 'focus-visibility', wcag: '2.4.7', buttonId: 'run-focus', kind: 'simple',
    files: [OVERLAY, FOCUS_STYLE, 'checkers/focus-walker.js'], fnName: 'focusWalker',
    batchDefault: true },
  { id: 'keyboard-access', tool: 'keyboard-access', wcag: '2.1.1', buttonId: 'run-keyboard-access', kind: 'keyboard',
    files: [OVERLAY, 'checkers/keyboard-access.js'],
    batchDefault: true },
  { id: 'form-labels', tool: 'form-labels', wcag: '1.3.1', buttonId: 'run-form-labels', kind: 'simple',
    files: [...FORMS, 'checkers/form-labels.js'], fnName: 'formLabels', allFrames: true,
    batchDefault: true },
  { id: 'tables', tool: 'tables', wcag: '1.3.1', buttonId: 'run-tables', kind: 'tables',
    files: TABLE_FILES,
    batchDefault: true },
  // Reads layout, so it runs before text-spacing applies its overrides.
  { id: 'css-position', tool: 'css-position', wcag: '1.3.2', buttonId: 'run-css-position', kind: 'css-position',
    files: CSS_POSITION_FILES,
    batchDefault: true },
  // Reads the page's colors and text sizes, so it too runs before text-spacing.
  { id: 'contrast', tool: 'contrast', wcag: '1.4.3', buttonId: 'run-contrast', kind: 'contrast',
    files: CONTRAST_FILES,
    batchDefault: true },
  { id: 'target-size', tool: 'target-size', wcag: '2.5.8', buttonId: 'run-target-size', kind: 'simple',
    files: [OVERLAY, 'checkers/target-size.js'], fnName: 'targetSize', allFrames: true,
    batchDefault: true },
  { id: 'reflow', tool: 'reflow', wcag: '1.4.10', buttonId: 'run-reflow-scan', kind: 'simple',
    files: ['checkers/reflow-scan.js'], fnName: 'reflowScan',
    // state: the emulation state of the batch's own tab (see stateOf).
    gate: (state) => !!(state && state.reflow),
    gateHint: 'enable the Reflow test toggle first',
    batchDefault: true },
  { id: 'text-spacing-analyze', tool: 'text-spacing', wcag: '1.4.12', buttonId: 'run-text-spacing', kind: 'simple',
    files: ['checkers/text-spacing.js'], fnName: 'textSpacing', allFrames: true, arg: 'analyze',
    after: (target) => setLabel(target, $('toggle-text-spacing'), 'Remove overrides'),
    // Batch only: the analyze pass leaves the overrides applied (matching the
    // single-button behavior); in a batch we remove them so they can't skew
    // anything and the page is left untouched.
    batchCleanup: async (target) => {
      await callChecker('textSpacing', 'remove', true, target.id);
      setLabel(target, $('toggle-text-spacing'), 'Apply overrides');
    },
    batchDefault: true },
  { id: 'hover-static', tool: 'hover-content', wcag: '1.4.13', buttonId: null, kind: 'hover',
    probe: false, batchDefault: true },
  { id: 'hover-probe', tool: 'hover-content', wcag: '1.4.13', buttonId: 'run-hover', kind: 'hover',
    probe: true, batchDefault: false },
];

// Adds a note to the tool's '(page)' finding for this criterion, or adds one
// as a review. One '(page)' finding per tool|wcag keeps the diff fingerprint
// unique. Matching the criterion too keeps the fingerprint stable: the motion
// checker's own '(page)' note is 2.3.3 and comes and goes with reduced motion,
// so a 2.2.2 note joined to "any (page)" moved between fingerprints.
function addPageNote(findings, tool, wcag, note) {
  const page = findings.find((f) => f.selector === '(page)' && f.wcag === wcag);
  if (page) page.details += ` ${note}`;
  else findings.push({ tool, wcag, severity: 'review', selector: '(page)', snippet: '', details: note });
}

// A null result is a frame whose checker threw (the exec route nulls a
// subframe error), not a frame with nothing found: it must never read as
// "0 findings".
function noteFailedFrames(entry, results, findings) {
  const failed = results.filter((r) => r.result == null).length;
  if (!failed) return;
  addPageNote(
    findings,
    entry.tool,
    entry.wcag,
    `The ${entry.tool} check failed in ${failed} frame${failed === 1 ? '' : 's'}, so content there was not checked. ` +
      `Check those frames by hand (WCAG ${entry.criteria || entry.wcag}).`
  );
}

// Every exec* takes `target` ({id, url}), the tab the run started on (see
// takeTarget), and uses it for every step: never the mutable `tab`.
async function execChecker(entry, target) {
  const allFrames = entry.allFrames === true;
  await inject([...LIBS, ...entry.files], allFrames, target.id);
  const results = await callChecker(entry.fnName, entry.arg ?? null, allFrames, target.id);
  const merged = results.flatMap((r) => (Array.isArray(r.result) ? r.result : []));
  noteFailedFrames(entry, results, merged);
  const { findings } = await storeToolFindings(entry.tool, merged, { target });
  if (entry.after) entry.after(target);
  return { tool: entry.tool, count: findings.length };
}

async function execHover(entry, target) {
  let probing = false;
  try {
    await inject([...LIBS, 'checkers/lib/accname.js', 'checkers/hover-content.js'], false, target.id);
    const [top] = await callChecker('hoverStatic', null, false, target.id);
    const { findings, candidates } = top.result;

    if (candidates.length && !entry.probe) {
      findings.push({
        tool: 'hover-content',
        wcag: '1.4.13',
        severity: 'review',
        selector: '(page)',
        snippet: '',
        details: `${candidates.length} hover/focus-reveal candidates found; the dynamic dismissability probe was skipped (batch static pass). Run the full Hover/focus content checker to verify Escape-dismissability.`,
      });
    } else if (candidates.length) {
      const start = await send({ type: 'hoverProbe', action: 'start', tabId: target.id });
      if (!start.ok) {
        findings.push({
          tool: 'hover-content',
          wcag: '1.4.13',
          severity: 'review',
          selector: '(page)',
          snippet: '',
          details: `${candidates.length} hover/focus-reveal candidates were found but the dynamic dismissability probe could not run: ${start.error}`,
        });
      } else {
        probing = true;
        for (const c of candidates) {
          const prep = await hoverCall('prepare', c.index, target.id);
          if (!prep || !prep.ok) continue;
          if (prep.kind === 'hover') {
            await send({ type: 'hoverProbe', action: 'move', x: prep.x, y: prep.y, tabId: target.id });
          }
          await sleep(350);
          const obs = await hoverCall('observe', c.index, target.id);
          if (obs && obs.revealed) {
            await send({ type: 'hoverProbe', action: 'escape', tabId: target.id });
            await sleep(250);
            const verdict = await hoverCall('verdict', c.index, target.id);
            if (verdict && verdict.finding) findings.push(verdict.finding);
          }
          await hoverCall('finish', c.index, target.id);
          if (prep.kind === 'hover') {
            await send({ type: 'hoverProbe', action: 'move', x: 0, y: 0, tabId: target.id });
            await sleep(120);
          }
        }
      }
    }
    const stored = await storeToolFindings('hover-content', findings, { target });
    return { tool: 'hover-content', count: stored.findings.length };
  } finally {
    if (probing) await send({ type: 'hoverProbe', action: 'end', tabId: target.id }).catch(() => {});
  }
}

// Audio (1.4.2): the checker returns { findings, playing } per frame. Chrome's
// tab-level "audible" flag also catches sound the frames can't see (Web Audio,
// cross-origin iframes); it is added as a page-level finding only when no
// frame found an unmuted media element playing.
async function execAudio(entry, target) {
  await inject([...LIBS, ...entry.files], true, target.id);
  const results = await callChecker('audio', null, true, target.id);
  const findings = [];
  let playing = 0;
  let hooked = false;
  for (const r of results) {
    if (!r.result || !Array.isArray(r.result.findings)) continue;
    findings.push(...r.result.findings);
    playing += r.result.playing || 0;
    if (r.frameId === 0) hooked = !!r.result.hooked;
  }
  noteFailedFrames(entry, results, findings);
  const live = await chrome.tabs.get(target.id);
  if (live.audible && !playing) {
    const note =
      'Chrome reports that this tab is playing sound, but no unmuted media element in the page is playing. ' +
      'The sound may come from Web Audio or from a cross-origin iframe. Find the source, check whether it started without user action and plays for more than 3 seconds, ' +
      'and if so check for a control within the first three elements (WCAG 1.4.2 / Trusted Tester 2.A).';
    addPageNote(findings, 'audio', '1.4.2', note);
  }
  const stored = await storeToolFindings('audio', findings, { target });
  return { tool: 'audio', count: stored.findings.length, hooked };
}

// Mouse-only scan (2.1.1 / TT 4.A): the SW reads the page's click listeners
// over CDP first (content scripts cannot see them), then the checker runs in
// every frame with them. Without the listeners the scan still runs on its
// static signals, and one '(page)' note says what was not covered.
async function execKeyboardAccess(entry, target) {
  const res = await send({ type: 'clickListeners', tabId: target.id }).catch((e) => ({ ok: false, error: e.message }));
  await inject([...LIBS, ...entry.files], true, target.id);
  const arg = { listenerPaths: res && res.ok ? res.paths : null };
  const results = await callChecker('keyboardAccess', arg, true, target.id);
  const all = results.flatMap((r) => (Array.isArray(r.result) ? r.result : []));
  // Each frame that hits the cap returns its own '(page)' note. Merge them
  // (and the listener note below) into one, so the diff fingerprint
  // tool|wcag|(page) stays unique.
  const findings = all.filter((f) => f.selector !== '(page)');
  const pageNotes = all.filter((f) => f.selector === '(page)');
  if (pageNotes.length) {
    findings.push({ ...pageNotes[0], details: [...new Set(pageNotes.map((f) => f.details))].join(' ') });
  }
  noteFailedFrames(entry, results, findings);
  let note = '';
  if (!res || !res.ok) {
    note =
      `The page's click listeners could not be read (${(res && res.error) || 'no response'}). ` +
      'Elements whose only sign of being clickable is a script click handler (no pointer cursor, onclick attribute or role) were not checked. ' +
      'Close DevTools on this tab and run the scan again, or check those elements by hand.';
  } else if (res.truncated) {
    note = 'The page has more elements with click listeners than the scan reads; some were not checked by their listeners.';
  }
  if (note) addPageNote(findings, 'keyboard-access', '2.1.1', note);
  const stored = await storeToolFindings('keyboard-access', findings, { target });
  return { tool: 'keyboard-access', count: stored.findings.length };
}

// Whole seconds from the watch-time field. Empty, zero, negative or
// non-numeric uses the default; a fraction rounds down; capped at the max.
function parseWatchSeconds(raw) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return AUTO_UPDATE_DEFAULT_S;
  return Math.min(n, AUTO_UPDATE_MAX_S);
}

async function initAutoUpdateSeconds() {
  const field = $('auto-update-seconds');
  const stored = (await chrome.storage.local.get('autoUpdateSeconds')).autoUpdateSeconds;
  field.value = String(parseWatchSeconds(stored));
  field.addEventListener('change', async () => {
    const seconds = parseWatchSeconds(field.value);
    field.value = String(seconds);
    await chrome.storage.local.set({ autoUpdateSeconds: seconds });
  });
}

// Auto-update (2.2.2 / TT 2.C, 4.1.2 / TT 2.D): the page watches itself for
// the set time; this page waits it out with a visible countdown, then
// collects. Top frame only. Like Reload and record, it holds the tab: if the
// side panel switches tabs meanwhile, the countdown stops at once and the run
// is abandoned (the page-side watch ends on its own). The Run button stays
// busy for the whole watch (a batch run included; the panel's restricted-UI
// reset does not clear it), so a second run cannot share the countdown.
// entry.resume: pick up a watch that an earlier popup started (see
// resumeAutoUpdate) instead of starting one.
async function execAutoUpdate(entry, target) {
  autoUpdateRunning = true;
  setBusy($('run-auto-update'), true);
  try {
    return await watchAndCollect(entry, target);
  } finally {
    autoUpdateRunning = false;
    setBusy($('run-auto-update'), false);
  }
}

async function watchAndCollect(entry, target) {
  const watchedTabId = target.id;
  await inject([...LIBS, ...entry.files], false, target.id);
  let endAt;
  if (entry.resume) {
    const [st] = await callChecker('autoUpdate', { action: 'status' }, false, target.id);
    const status = st.result || {};
    if (!status.active && !status.finished) return { tool: 'auto-update', count: 0, note: 'no earlier watch to collect' };
    endAt = Date.now() + (status.remainingMs || 0);
    announce(
      status.active
        ? `auto-update: a watch started earlier is still running. Results in ${Math.ceil(status.remainingMs / 1000)} seconds. Do not touch the page.`
        : 'auto-update: collecting a watch that ended while no popup was open.'
    );
  } else {
    const seconds = parseWatchSeconds($('auto-update-seconds').value);
    const [start] = await callChecker('autoUpdate', { action: 'start', seconds }, false, target.id);
    if (start.result && start.result.busy) {
      throw new Error('Auto-update is already watching this page (from the popup or the side panel). Wait for it to finish.');
    }
    announce(`auto-update: watching the page for ${seconds} seconds. Do not touch the page.`);
    endAt = Date.now() + seconds * 1000;
  }
  const progress = $('auto-update-progress');
  try {
    for (let left = endAt - Date.now(); left > 0 && tab.id === watchedTabId; left = endAt - Date.now()) {
      progress.textContent = `Watching… ${Math.ceil(left / 1000)} s`;
      await sleep(Math.min(250, left));
    }
  } finally {
    progress.textContent = '';
  }
  if (tab.id !== watchedTabId) throw new Error('The tab changed during the auto-update watch. Run it again.');
  // Inject again: if the page navigated, the new document has no checker,
  // and collect must answer "missing" rather than fail on an undefined.
  await inject([...LIBS, ...entry.files], false, target.id);
  const [res] = await callChecker('autoUpdate', { action: 'collect' }, false, target.id);
  if (!res.result || res.result.missing) {
    throw new Error('The page navigated or reloaded during the auto-update watch, so nothing was reported. Run it again.');
  }
  const { findings, watchedMs } = res.result;
  const stored = await storeToolFindings('auto-update', findings, { target });
  return { tool: 'auto-update', count: stored.findings.length, note: `watched ${Math.round(watchedMs / 1000)} seconds` };
}

// ------------------------------------------------------------------- tables

// Tables (1.3.1 / TT section 14). The SW reads Chrome's role for each table
// first (debugger, top document only); then the checker runs in every frame
// with those roles and the tester's saved Data / Layout choices
// (chrome.storage.local `tableClass:${normUrl}`, keyed `${page}|${selector}`).
// draw: the Run button draws the overlay; a batch run and a changed choice
// only scan (the page redraws an overlay that is already on). focus: the
// radio button to keep focused (see renderTables). The last list is kept in
// chrome.storage.session `tables:${tabId}` for the next popup.
const tablesKey = (t = tab) => `tables:${t.id}`;
const tableClassKey = (t = tab) => `tableClass:${normUrl(t.url)}`;
const TABLES_ENTRY = () => CHECKERS.find((c) => c.id === 'tables');
// The stamp of the list this page stored last. The side panel re-renders a
// list that the popup stored, but not its own (that would drop focus from
// the radio button just changed).
let ownTablesStamp = null;

// The `target` default is taken when the call starts. A caller that awaits
// anything first must pass its own target, or a side panel switch during
// that await sends this run to the new tab (same for execCssPosition).
async function execTables(entry, { draw = true, focus = null, target = takeTarget() } = {}) {
  const ax = await send({ type: 'tableAX', tabId: target.id }).catch((e) => ({ ok: false, error: e.message }));
  const classKey = tableClassKey(target);
  const overrides = (await chrome.storage.local.get(classKey))[classKey] || {};
  await inject([...LIBS, ...entry.files], true, target.id);
  const arg = {
    action: draw ? 'show' : 'scan',
    axTables: ax && ax.ok ? ax.tables : null,
    axError: ax && ax.ok ? null : (ax && ax.error) || 'no response',
    overrides,
  };
  const results = await callChecker('tables', arg, true, target.id);
  const tables = [];
  const findings = [];
  let failed = 0;
  for (const r of results) {
    // A null result is a frame whose checker threw (the exec route nulls a
    // subframe error), not a frame with no tables.
    if (!r.result) {
      failed++;
      continue;
    }
    tables.push(...(r.result.tables || []));
    findings.push(...(r.result.findings || []));
  }
  if (failed) {
    addPageNote(findings, 'tables', '1.3.1',
      `The Tables check failed in ${failed} frame${failed === 1 ? '' : 's'}, so tables there were not checked. Check the tables in those frames by hand (WCAG 1.3.1, TT section 14).`);
  }
  let note = '';
  if (!ax || !ax.ok) {
    note =
      `Chrome's role for each table could not be read (${(ax && ax.error) || 'no response'}), so the data or layout guess does not use it and no finding checks it. ` +
      'Close DevTools on this tab and run the check again.';
  } else if (ax.truncated) {
    note = 'The page has more tables than the tool reads Chrome roles for. Some tables have no Chrome role.';
  }
  if (note && tables.length) addPageNote(findings, 'tables', '1.3.1', note);
  ownTablesStamp = `${Date.now()}-${Math.random()}`;
  await chrome.storage.session.set({ [tablesKey(target)]: { url: target.url, tables, stamp: ownTablesStamp } });
  if (showsTarget(target)) renderTables(tables, focus);
  const stored = await storeToolFindings('tables', findings, { target });
  if (draw) setLabel(target, $('toggle-tables-overlay'), 'Hide overlay');
  return { tool: 'tables', count: stored.findings.length, note: `${tables.length} table${tables.length === 1 ? '' : 's'}`, tables };
}

const CLASS_NAMES = { data: 'Data', layout: 'Layout', unsure: 'Unsure' };

function chromeText(c) {
  switch (c.status) {
    case 'ok':
      return `Chrome: ${c.role}`;
    case 'frame':
      return 'Chrome: not read (in a frame)';
    case 'error':
      return 'Chrome: not read (see the page note)';
    case 'missing':
      return 'Chrome: not found';
    default:
      return 'Chrome: not read';
  }
}

// One list item per table; `focus` is the radio button to focus after a
// rebuild. When the list holds the same tables in the same order (a changed
// Data / Layout choice, a re-run), each item is patched in place, so a
// focused control stays in the DOM. Rebuilding removed it, and NVDA read the
// whole page context again on every choice (#6).
function renderTables(tables, focus = null) {
  const panel = $('tables-panel');
  const list = $('tables-list');
  if (!tables) {
    panel.hidden = true;
    list.replaceChildren();
    return;
  }
  panel.hidden = false;
  const counts = { data: 0, layout: 0, unsure: 0 };
  for (const t of tables) counts[t.cls]++;
  $('tables-summary').textContent = tables.length
    ? `${tables.length} table${tables.length === 1 ? '' : 's'}: ${counts.data} data, ${counts.layout} layout, ${counts.unsure} not decided.`
    : 'No tables found on this page.';
  const fresh = tables.map(tableItem);
  const old = [...list.children];
  if (old.length === fresh.length && old.every((li, i) => li.dataset.key === fresh[i].dataset.key)) {
    old.forEach((li, i) => patchTableItem(li, fresh[i]));
    // `focus` is not needed here: patchTableItem keeps every focusable part
    // in place, so focus never left. A new focusable part must be kept there.
    return;
  }
  list.replaceChildren(...fresh);
  if (focus) {
    const again = [...list.querySelectorAll('input[type="radio"]')].find(
      (r) => r.dataset.key === focus.key && r.value === focus.value
    );
    if (again) again.focus();
  }
}

// Patches an item in place. The three parts that can hold focus stay in the
// DOM (moving a focused element, even back to its place, blurs it) and take
// what they show from `fresh`: the reveal button (the rest of its line is
// replaced), the radio group (checked radio, the guess named in the first
// label) and the evidence <details> (its list is replaced). The other parts
// are replaced. Both items come from tableItem, so they have the same shape;
// change the two functions together.
function patchTableItem(li, fresh) {
  const group = li.querySelector('.table-class');
  const freshGroup = fresh.querySelector('.table-class');
  group.querySelector('legend').textContent = freshGroup.querySelector('legend').textContent;
  const labels = group.querySelectorAll('label');
  freshGroup.querySelectorAll('label').forEach((label, k) => {
    labels[k].querySelector('input').checked = label.querySelector('input').checked;
    labels[k].lastChild.textContent = label.lastChild.textContent;
  });

  const line = li.querySelector('.table-line');
  const freshLine = fresh.querySelector('.table-line');
  const reveal = line.querySelector('.table-reveal');
  const freshReveal = freshLine.querySelector('.table-reveal');
  Object.assign(reveal.dataset, freshReveal.dataset);
  reveal.textContent = freshReveal.textContent;
  reveal.title = freshReveal.title;
  for (const child of [...line.children]) if (child !== reveal) child.remove();
  reveal.after(...[...freshLine.children].filter((c) => c !== freshReveal));

  const evidence = li.querySelector('.table-evidence');
  const freshEvidence = fresh.querySelector('.table-evidence');
  evidence.querySelector('ul').replaceWith(freshEvidence.querySelector('ul'));

  // Put the fresh parts in order around the kept ones, which never move.
  const kept = new Map([[freshLine, line], [freshGroup, group], [freshEvidence, evidence]]);
  const keptOld = new Set(kept.values());
  for (const child of [...li.children]) if (!keptOld.has(child)) child.remove();
  let prev = null;
  for (const part of [...fresh.children]) {
    if (kept.has(part)) {
      prev = kept.get(part);
      continue;
    }
    if (prev) prev.after(part);
    else li.prepend(part);
    prev = part;
  }
}

function tableItem(t, i) {
  const li = document.createElement('li');
  li.className = 'table-item';
  li.dataset.key = t.key;

  const line = document.createElement('div');
  line.className = 'table-line';
  const reveal = document.createElement('button');
  reveal.type = 'button';
  reveal.className = 'table-reveal secondary';
  reveal.dataset.selector = t.selector;
  reveal.dataset.severity = t.severity || 'review';
  reveal.textContent = t.label;
  reveal.title = `Scroll to and highlight ${t.label} (${t.selector})`;
  const cls = document.createElement('strong');
  cls.textContent = `${CLASS_NAMES[t.cls]}${t.confirmed ? ' (your choice)' : " (tool's guess)"}`;
  line.append(reveal, cls);
  if (t.severity) {
    const sev = document.createElement('span');
    sev.className = `sev sev-${t.severity}`;
    sev.textContent = t.severity;
    line.appendChild(sev);
  }
  li.appendChild(line);

  const facts = document.createElement('p');
  facts.className = 'table-facts';
  facts.textContent = `${t.rows} × ${t.cols}${t.kind === 'aria' ? ' (ARIA)' : ''} · ${chromeText(t.chrome)}`;
  li.appendChild(facts);

  // The tester's choice. "Tool's guess" removes a saved choice.
  const group = document.createElement('fieldset');
  group.className = 'table-class';
  const legend = document.createElement('legend');
  legend.textContent = `${t.label} is a`;
  group.appendChild(legend);
  const options = [
    ['auto', `Tool's guess (${CLASS_NAMES[t.guess]})`],
    ['data', 'Data table'],
    ['layout', 'Layout table'],
  ];
  for (const [value, text] of options) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = `table-class-${i}`;
    input.value = value;
    input.dataset.key = t.key;
    input.checked = (t.confirmed || 'auto') === value;
    label.append(input, ` ${text}`);
    group.appendChild(label);
  }
  li.appendChild(group);

  if (t.issues.length) {
    const ul = document.createElement('ul');
    ul.className = 'table-issues';
    for (const issue of t.issues) {
      const item = document.createElement('li');
      item.textContent = `${issue.severity}: ${issue.text}`;
      ul.appendChild(item);
    }
    li.appendChild(ul);
  }

  const evidence = document.createElement('details');
  evidence.className = 'table-evidence';
  const sum = document.createElement('summary');
  sum.textContent = 'Why the tool guessed this';
  const ev = document.createElement('ul');
  for (const [side, items] of [['Signs of data', t.signals.data], ['Signs of layout', t.signals.layout]]) {
    const item = document.createElement('li');
    item.textContent = `${side}: ${items.length ? items.join(', ') : 'none'}.`;
    ev.appendChild(item);
  }
  evidence.append(sum, ev);
  li.appendChild(evidence);

  const check = document.createElement('p');
  check.className = 'table-check';
  check.textContent = t.check;
  li.appendChild(check);

  return li;
}

// As renderStoredContrast: key and tab taken before the read.
async function renderStoredTables(focus = null) {
  const t = { id: tab.id, url: tab.url };
  const key = `tables:${t.id}`;
  const stored = (await chrome.storage.session.get(key))[key];
  if (!showsTarget(t)) return;
  renderTables(stored && normUrl(stored.url) === normUrl(t.url) ? stored.tables : null, focus);
}

// Save the tester's Data / Layout choice ('auto' removes it), then check
// again so the findings and the overlay use it.
async function setTableClass(key, value) {
  const target = takeTarget();
  const k = tableClassKey(target);
  const all = (await chrome.storage.local.get(k))[k] || {};
  if (value === 'auto') delete all[key];
  else all[key] = value;
  if (Object.keys(all).length) await chrome.storage.local.set({ [k]: all });
  else await chrome.storage.local.remove(k);
  const { count } = await execTables(TABLES_ENTRY(), { draw: false, focus: { key, value }, target });
  announce(`tables: saved. ${count} findings.`);
}

async function refreshTablesButton(markers = pageMarkers()) {
  try {
    const m = await markers;
    $('toggle-tables-overlay').textContent = m.tables ? 'Hide overlay' : 'Show overlay';
  } catch {
    // leave default label
  }
}

// ---------------------------------------------------------- CSS positioning

// CSS positioning (1.3.2 / TT 15.B). Run draws the overlay (own layer, marker
// data-a11y-css-position, not removed by Clear overlays); a batch run only
// scans, and redraws an overlay that is on. Linearize is page-side state
// (marker data-a11y-linearize); every frame runs it.
async function execCssPosition(entry, { draw = true, target = takeTarget() } = {}) {
  await inject([...LIBS, ...entry.files], true, target.id);
  const results = await callChecker('cssPosition', { action: draw ? 'show' : 'scan' }, true, target.id);
  let moved = 0;
  let changed = 0;
  let failed = 0;
  const findings = [];
  for (const r of results) {
    // A null result is a frame whose checker threw (the exec route nulls a
    // subframe error), not a frame with nothing moved.
    if (!r.result) {
      failed++;
      continue;
    }
    moved += r.result.items.length;
    changed += r.result.items.filter((i) => i.order === 'changed').length;
    findings.push(...r.result.findings);
  }
  if (failed) {
    addPageNote(findings, 'css-position', '1.3.2',
      `The CSS positioning check failed in ${failed} frame${failed === 1 ? '' : 's'}, so content positioned with CSS there was not checked. Check the reading order in those frames by hand (WCAG 1.3.2, TT 15.B).`);
  }
  const stored = await storeToolFindings('css-position', findings, { target });
  if (draw) setLabel(target, $('toggle-css-position-overlay'), 'Hide overlay');
  return { tool: 'css-position', count: stored.findings.length, note: `${moved} moved, ${changed} out of reading order` };
}

// ------------------------------------------------------------ Color contrast

// Color contrast (1.4.3 / 1.4.6 / APCA). The three checks are a preference
// in chrome.storage.local `contrastChecks`, read at Run (a change applies to
// the next Run). The table (one row per element with a problem) is kept in
// chrome.storage.session `contrast:${tabId}` = {url, items, checks, stamp},
// so a reopened popup and the side panel show it.
const CONTRAST_CHECKS_DEFAULT = { aa: true, aaa: false, apca: true };
const CONTRAST_CHECK_IDS = { aa: 'contrast-aa', aaa: 'contrast-aaa', apca: 'contrast-apca' };
const CONTRAST_MAX_ROWS = 300;
const CONTRAST_STORE_MAX = 1000;
// True from the moment a clear parks focus on Run until focus moves again.
let contrastFocusParked = false;
document.addEventListener('focusin', () => {
  contrastFocusParked = false;
});
const contrastKey = (t = tab) => `contrast:${t.id}`;
let ownContrastStamp = null;
// `contrast:` keys this page removed itself (after a failed table write); the
// side panel's storage listener skips that one change.
const contrastSelfRemoved = new Set();

async function contrastChecks() {
  const stored = (await chrome.storage.local.get('contrastChecks')).contrastChecks;
  return { ...CONTRAST_CHECKS_DEFAULT, ...(stored || {}) };
}

function showContrastChecks(checks) {
  for (const [k, id] of Object.entries(CONTRAST_CHECK_IDS)) $(id).checked = !!checks[k];
}

async function initContrastChecks() {
  showContrastChecks(await contrastChecks());
  for (const id of Object.values(CONTRAST_CHECK_IDS)) {
    // Each change writes all three boxes as they show now. A read-modify-
    // write per box let two quick changes overwrite each other.
    $(id).addEventListener('change', async () => {
      const cur = Object.fromEntries(Object.entries(CONTRAST_CHECK_IDS).map(([k, boxId]) => [k, $(boxId).checked]));
      await chrome.storage.local.set({ contrastChecks: cur });
      announce('Contrast checks saved. They apply at the next Run.');
    });
  }
  // The popup and the side panel can both be open: a change in one updates
  // the boxes in the other, so the boxes always show the checks a Run uses.
  chrome.storage.local.onChanged.addListener((changes) => {
    if (changes.contrastChecks) showContrastChecks({ ...CONTRAST_CHECKS_DEFAULT, ...(changes.contrastChecks.newValue || {}) });
  });
}

// target: the tab the run started on (see takeTarget).
async function execContrast(entry, target) {
  // The side panel can switch tabs while the checker runs. Results from one
  // tab must never be stored under another, so a run whose tab changed stops
  // (as Reload and record does).
  const checks = await contrastChecks();
  if (!checks.aa && !checks.aaa && !checks.apca) {
    throw new Error('Turn on at least one contrast check (WCAG AA, WCAG AAA or APCA).');
  }
  // Both requests go to the tab the run started on, even if the side panel
  // switches `tab` (and back) while one is pending.
  await inject([...LIBS, ...entry.files], true, target.id);
  const results = await callChecker('contrast', { checks, draw: true }, true, target.id);
  if (!tab || tab.id !== target.id || tab.url !== target.url) {
    throw new Error('The tab changed during the contrast check. Run it again on the tab to check.');
  }
  const items = [];
  const findings = [];
  const pageNotes = [];
  let measured = 0;
  let failed = 0;
  let truncated = false;
  for (const r of results) {
    // A null result is a frame whose checker threw (the exec route nulls a
    // subframe error), not a frame with good contrast.
    if (!r.result) {
      failed++;
      continue;
    }
    measured += r.result.measured;
    truncated = truncated || !!r.result.truncated;
    items.push(...r.result.items);
    for (const f of r.result.findings) (f.selector === '(page)' ? pageNotes : findings).push(f);
  }
  if (failed) {
    pageNotes.push({ details: `The contrast check failed in ${failed} frame${failed === 1 ? '' : 's'}, so text there was not checked. Check the text in those frames by hand.` });
  }
  // Each frame can give its own '(page)' note (a frame with no background,
  // the element cap). One finding keeps tool|wcag|(page) unique; the key is
  // always 1.4.3, like the checker's reviews.
  if (pageNotes.length) {
    findings.push({
      tool: 'contrast', wcag: '1.4.3', severity: 'review', selector: '(page)', snippet: '',
      details: [...new Set(pageNotes.map((f) => f.details))].join(' '),
    });
  }
  ownContrastStamp = `${Date.now()}-${Math.random()}`;
  // The stored table keeps the worst CONTRAST_STORE_MAX rows (the table shows
  // CONTRAST_MAX_ROWS; the report has every finding), so it stays far below
  // the 10 MB session quota on a page with thousands of problems.
  const rank = { fail: 0, warn: 1, review: 2 };
  const kept = [...items].sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, CONTRAST_STORE_MAX);
  // Every write below uses the tab the run started on (`target`), never the
  // mutable `tab`, which the side panel can switch during an await.
  const tableKey = `contrast:${target.id}`;
  const data = { url: target.url, items: kept, total: items.length, checks, measured, truncated, stamp: ownContrastStamp };
  renderContrast(data);
  // A marker an earlier removal left (it fired no change) must not skip a
  // later, real clear.
  contrastSelfRemoved.delete(tableKey);
  try {
    await chrome.storage.session.set({ [tableKey]: data });
  } catch (e) {
    // The old table must not come back in a reopened popup next to the new
    // badges: remove it. The table on screen is this run's.
    // The side panel's storage listener must not treat this removal as
    // "cleared" and hide the new table on screen. Mark it only when a table
    // is stored: removing a missing key fires no change to consume the mark.
    const had = await chrome.storage.session.get(tableKey).then((s) => !!s[tableKey], () => false);
    if (had) {
      contrastSelfRemoved.add(tableKey);
      await chrome.storage.session.remove(tableKey).catch(() => contrastSelfRemoved.delete(tableKey));
    }
    banner(`The contrast table could not be kept for this tab (${e && e.message ? e.message : e}). The report below has the findings.`);
  }
  const stored = await storeToolFindings('contrast', findings, { target });
  return {
    tool: 'contrast',
    count: stored.findings.length,
    note: `${measured} text element${measured === 1 ? '' : 's'} measured, ${items.length} with a problem`,
  };
}

const RESULT_TEXT = { pass: 'Pass', fail: 'Fail', warn: 'Below', review: 'Review' };

function resultCell(value) {
  const td = document.createElement('td');
  td.textContent = RESULT_TEXT[value] || value;
  if (value !== 'pass') td.className = `result-${value}`;
  return td;
}

function colorCell(fg, bg) {
  const td = document.createElement('td');
  td.className = 'contrast-colors';
  for (const [label, c] of [['Text', fg], ['Background', bg]]) {
    const line = document.createElement('div');
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = c;
    sw.setAttribute('aria-hidden', 'true');
    line.append(sw, `${label} ${c}`);
    td.appendChild(line);
  }
  return td;
}

// The table holds a Show button per row, so a re-render puts focus back on
// the same row's button (or on the table's scroll box) when it was inside.
// `keep` ({selector}) is that focus taken by refreshForActiveTab before its
// clear, which already moved focus out of the emptied table. It is used only
// while focus is still where the clear left it: a tester who moved on (to a
// checkbox, say) keeps their own focus.
function renderContrast(data, keep = null) {
  const panel = $('contrast-panel');
  const body = $('contrast-rows');
  if (!data) {
    // Clearing a table that holds focus: put focus on the Run button, or
    // Chrome drops it to <body> (clear findings from the popup while the
    // side panel's Show button has focus).
    const inside = panel.contains(document.activeElement);
    panel.hidden = true;
    body.replaceChildren();
    if (inside) {
      $('run-contrast').focus();
      contrastFocusParked = true; // set after focus(): its focusin clears it
    }
    return;
  }
  const active = document.activeElement;
  // Run counts as "left by the clear" only while focus is still parked there;
  // a tester who moved focus (even back to Run) is not pulled to the table.
  const leftByClear =
    !active || [document.body, $('report-summary')].includes(active) || (active === $('run-contrast') && contrastFocusParked);
  const hadFocus = panel.contains(active) || (!!keep && leftByClear);
  const focusSel = keep && leftByClear ? keep.selector : hadFocus && active.dataset ? active.dataset.selector : null;

  const { items, checks, measured } = data;
  const total = data.total ?? items.length; // the stored rows are capped
  const cols = [
    ['Text', ''],
    ['Colors', ''],
    ['Size', 'num'],
    ['Ratio', 'num'],
    ['APCA Lc', 'num'],
    ...(checks.aa ? [['AA', '']] : []),
    ...(checks.aaa ? [['AAA', '']] : []),
    ...(checks.apca ? [['APCA', '']] : []),
  ];
  $('contrast-head').replaceChildren(
    ...cols.map(([name, cls]) => {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = name;
      if (cls) th.className = cls;
      return th;
    })
  );
  const rank = { fail: 0, warn: 1, review: 2 };
  const sorted = [...items].sort((a, b) => rank[a.severity] - rank[b.severity]);
  const shown = sorted.slice(0, CONTRAST_MAX_ROWS);
  const rows = shown.map((it) => {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.scope = 'row';
    th.className = 'contrast-text';
    const text = document.createElement('div');
    text.textContent = it.kind === 'placeholder' ? `Placeholder: ${it.text}` : it.text;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'secondary contrast-reveal';
    btn.textContent = 'Show';
    btn.dataset.selector = it.selector;
    btn.setAttribute('aria-label', `Show “${it.text}” on the page`);
    btn.addEventListener('click', () => revealFinding({ selector: it.selector, severity: it.severity }));
    th.append(text, btn);
    const size = document.createElement('td');
    size.className = 'num';
    size.textContent = `${it.size}px ${it.weight}${it.large ? ' (large)' : ''}`;
    const ratio = document.createElement('td');
    ratio.className = 'num';
    ratio.textContent = `${it.ratio.toFixed(2)}:1${it.unsure ? '?' : ''}`;
    const lc = document.createElement('td');
    lc.className = 'num';
    lc.textContent = `${it.lc}${it.apcaLevel ? ` / ${it.apcaLevel}` : ''}`;
    tr.append(th, colorCell(it.fg, it.bg), size, ratio, lc);
    if (checks.aa) tr.appendChild(resultCell(it.result.aa));
    if (checks.aaa) tr.appendChild(resultCell(it.result.aaa));
    if (checks.apca) tr.appendChild(resultCell(it.result.apca));
    return tr;
  });
  body.replaceChildren(...rows);
  const more = total - shown.length;
  $('contrast-summary').textContent =
    `${measured} text element${measured === 1 ? '' : 's'} measured; ${total} with a problem` +
    (more > 0 ? ` (the first ${CONTRAST_MAX_ROWS} are shown; the report lists all)` : '') +
    '.' +
    (data.truncated ? ` A frame has more than 5000 elements with text, so some text was not checked (see the report).` : '') +
    ' "?" = the tool cannot be sure of the colors. APCA Lc shows the value and the level needed.';
  panel.hidden = false;
  // No rows: hide the focusable scroll box too, not only the table.
  const scroll = panel.querySelector('.contrast-scroll');
  scroll.hidden = !items.length;

  if (hadFocus && !panel.contains(document.activeElement)) {
    const again = focusSel && [...body.querySelectorAll('.contrast-reveal')].find((b) => b.dataset.selector === focusSel);
    (again || (scroll.hidden ? $('run-contrast') : scroll)).focus();
  }
}

// The key and tab are taken before the read: the side panel can switch `tab`
// during it, and a stale read must not draw (or empty) the new tab's table.
async function renderStoredContrast(keep = null) {
  const t = { id: tab.id, url: tab.url };
  const key = `contrast:${t.id}`;
  const stored = (await chrome.storage.session.get(key))[key];
  if (!showsTarget(t)) return;
  renderContrast(stored && normUrl(stored.url) === normUrl(t.url) ? stored : null, keep);
}

async function refreshCssPositionButtons(markers = pageMarkers()) {
  try {
    const m = await markers;
    $('toggle-css-position-overlay').textContent = m.cssPosition ? 'Hide overlay' : 'Show overlay';
    $('toggle-css-linearize').textContent = m.linearize ? 'Undo linearize' : 'Linearize';
  } catch {
    // leave default labels
  }
}

// opts.target: the batch's tab; a single run takes the shown tab here, before
// any await.
function execEntry(entry, opts = {}) {
  const target = opts.target || takeTarget();
  if (entry.kind === 'hover') return execHover(entry, target);
  if (entry.kind === 'audio') return execAudio(entry, target);
  if (entry.kind === 'keyboard') return execKeyboardAccess(entry, target);
  if (entry.kind === 'auto-update') return execAutoUpdate(entry, target);
  if (entry.kind === 'tables') return execTables(entry, { draw: !opts.batch, target });
  if (entry.kind === 'css-position') return execCssPosition(entry, { draw: !opts.batch, target });
  if (entry.kind === 'contrast') return execContrast(entry, target);
  return execChecker(entry, target);
}

async function runFromButton(button, entry) {
  if (isBusy(button)) return;
  setBusy(button, true);
  banner('');
  try {
    const { tool, count, note } = await execEntry(entry);
    announce(`${tool}: ${count} findings${note ? ` (${note})` : ''}`);
  } catch (e) {
    checkerError(e);
  } finally {
    setBusy(button, false);
  }
}

// ------------------------------------------------------------- batch running

async function initBatchSelection() {
  const stored = (await chrome.storage.local.get('batchSelection')).batchSelection || {};
  for (const box of document.querySelectorAll('.batch-select')) {
    const id = box.dataset.batchId;
    const entry = CHECKERS.find((c) => c.id === id);
    if (!entry) {
      // data-batch-id in popup.html and CHECKERS[].id are a hand-synced pair.
      console.warn(`Batch checkbox has no matching CHECKERS entry: ${id}`);
      continue;
    }
    box.checked = Object.prototype.hasOwnProperty.call(stored, id)
      ? !!stored[id]
      : !!entry.batchDefault;
    box.addEventListener('change', async () => {
      const cur = (await chrome.storage.local.get('batchSelection')).batchSelection || {};
      cur[id] = box.checked;
      await chrome.storage.local.set({ batchSelection: cur });
    });
  }
}

// The last batch's outcome, in chrome.storage.session `batch:${tabId}`:
// {at, ran, total, errors: [{id, tool, wcag, error, skipped}]}. The headless
// runner (tools/headless-run) waits for it, and turns each error into a
// '(page)' review: a checker that did not run must not read as 0 findings.
const batchKey = (t = tab) => `batch:${t.id}`;

// The emulation state of a run's tab: the one shown (kept fresh by
// renderState), else asked of the SW (the side panel switched tabs).
async function stateOf(target) {
  if (showsTarget(target)) return lastState;
  const res = await send({ type: 'getState', tabId: target.id }).catch(() => null);
  return res && res.ok ? res.state : null;
}

async function runBatch() {
  const btn = $('run-selected');
  if (isBusy(btn)) return;
  setBusy(btn, true);
  banner('');
  // One tab for the whole batch: the side panel can switch `tab` during the
  // run, and every step, the stores and the outcome stay on this one.
  const target = takeTarget();
  const key = batchKey(target);
  const selected = new Set(
    [...document.querySelectorAll('.batch-select')]
      .filter((b) => b.checked && !b.disabled)
      .map((b) => b.dataset.batchId)
  );
  // The full probe runs the static pass itself — don't do it twice.
  if (selected.has('hover-probe')) selected.delete('hover-static');
  const queue = CHECKERS.filter((e) => selected.has(e.id));
  if (!queue.length) {
    banner('Nothing selected — tick the checkbox on at least one checker.');
    await chrome.storage.session.set({ [key]: { at: Date.now(), ran: 0, total: 0, errors: [] } });
    setBusy(btn, false);
    return;
  }
  announce(`Running ${queue.length} checker${queue.length === 1 ? '' : 's'}…`);
  const errors = [];
  const fail = (entry, error, skipped = false) =>
    errors.push({ id: entry.id, tool: entry.tool, wcag: entry.wcag, error, skipped });
  let total = 0;
  let ran = 0;
  let i = 0;
  for (const entry of queue) {
    $('batch-progress').textContent = `${++i}/${queue.length}: ${entry.tool}…`;
    if (entry.gate && !entry.gate(await stateOf(target))) {
      fail(entry, entry.gateHint || 'not available', true);
      continue;
    }
    try {
      const { count } = await execEntry(entry, { batch: true, target });
      total += count;
      ran++;
      if (entry.batchCleanup) await entry.batchCleanup(target);
    } catch (e) {
      fail(entry, e && e.message ? e.message : String(e));
    }
  }
  $('batch-progress').textContent = '';
  await chrome.storage.session.set({ [key]: { at: Date.now(), ran, total, errors } });
  announce(
    `Batch complete: ${total} findings across ${ran} checker${ran === 1 ? '' : 's'}` +
      (errors.length ? `; ${errors.length} skipped/failed` : '')
  );
  if (errors.length) {
    banner(errors.map((e) => `${e.tool}: ${e.skipped ? 'skipped — ' : ''}${e.error}`).join(' · '));
  }
  setBusy(btn, false);
}

async function refreshTextSpacingButton() {
  try {
    await inject([...LIBS, 'checkers/text-spacing.js']);
    const [res] = await callChecker('textSpacing', 'status');
    $('toggle-text-spacing').textContent = res.result.applied ? 'Remove overrides' : 'Apply overrides';
    return res.result.applied;
  } catch {
    return false;
  }
}

async function refreshAccnameButton(markers = pageMarkers()) {
  try {
    const m = await markers;
    $('toggle-accname').textContent = m.accname ? 'Stop inspector' : 'Start inspector';
  } catch {
    // leave default label
  }
}

async function refreshFocusLocatorButton(markers = pageMarkers()) {
  try {
    const m = await markers;
    $('toggle-focus-locator').textContent = m.focusLocator ? 'Stop locator' : 'Start locator';
  } catch {
    // leave default label
  }
}

// Error capture keeps its results page-side. A capture window that closed
// while no popup or panel was open is picked up here.
async function refreshErrorCaptureButton() {
  try {
    const target = takeTarget();
    await inject([OPS], false, target.id);
    const [res] = await pageCall('__a11yOps', 'errorCaptureState', [], false, target.id);
    const state = res.result;
    setLabel(target, $('toggle-error-capture'), state && state.active ? 'Stop capture' : 'Start capture');
    if (state && state.captures) await storeToolFindings('error-capture', state.findings, { final: false, target });
  } catch {
    // leave default label
  }
}

// "Resume" when the SW still holds an active log but the page script is gone
// (the page navigated): starting again continues the same log.
async function refreshInputWatcherButton(markers = pageMarkers()) {
  const key = `watch:${tab.id}`;
  const sw = (await chrome.storage.session.get(key))[key];
  const idle = sw && sw.active ? 'Resume watcher' : 'Start watcher';
  try {
    const m = await markers;
    $('toggle-input-watcher').textContent = m.inputWatcher ? 'Stop watcher' : idle;
  } catch {
    // No access to the page (side panel after a tab switch): the SW log still
    // says whether a session is open, so the label never keeps another tab's.
    $('toggle-input-watcher').textContent = idle;
  }
}

// A popup closes when the tester clicks the page, which kills its Auto-update
// countdown. The page keeps watching and marks the watch (data-a11y-auto-update);
// the next popup or panel refresh resumes the countdown, or collects the
// watch at once if it has ended.
async function resumeAutoUpdate(markers) {
  if (autoUpdateRunning) return;
  const tabId = tab.id;
  let m;
  try {
    m = await markers;
  } catch {
    return;
  }
  // The markers belong to tabId; the side panel may have switched since.
  if (!m || !m.autoUpdate || autoUpdateRunning || tab.id !== tabId) return;
  runFromButton($('run-auto-update'), { ...CHECKERS.find((c) => c.id === 'auto-update'), resume: true });
}

async function refreshLiveRegionsButton(markers = pageMarkers()) {
  try {
    const m = await markers;
    $('toggle-live-regions').textContent = m.liveMonitor ? 'Stop monitor' : 'Start monitor';
  } catch {
    // leave default label
  }
}

function wireCheckers() {
  for (const entry of CHECKERS) {
    if (!entry.buttonId) continue;
    const btn = $(entry.buttonId);
    btn.addEventListener('click', () => runFromButton(btn, entry));
  }

  $('run-selected').addEventListener('click', runBatch);

  // Reload and record: the SW installs a page-world hook, reloads the tab and
  // waits for the load; then the audio checker runs with the hook's records.
  // While it runs, the button stays busy (the side panel's restricted-UI
  // reset does not clear that), and recordingAudio skips the panel's reload
  // refresh (the run re-syncs the labels itself when it ends). It also holds `tab` fixed: a tab
  // switch in the side panel is deferred until the run ends, so the reload and
  // the checker always target the same tab. No injection carries the click's
  // gesture (they all go through the SW), so the checker runs as soon as the
  // page has settled.
  $('record-audio').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    const target = takeTarget();
    recordingAudio = true;
    setBusy(btn, true);
    banner('');
    try {
      announce('audio: reloading the page with recording hooks…');
      const res = await send({ type: 'recordAudio', tabId: target.id });
      if (!res || !res.ok) {
        banner(res && res.error ? res.error : 'Could not reload the page with recording hooks.');
        return;
      }
      await sleep(RECORD_SETTLE_MS);
      if (tab.id !== target.id) throw new Error('The tab changed during Reload and record. Run it again.');
      const { count, hooked } = await execAudio(CHECKERS.find((c) => c.id === 'audio'), target);
      announce(`audio: ${count} findings after a recorded reload`);
      const problems = [];
      if (!hooked) problems.push('The recorder did not run on this page, so these are static results only (script-started audio is not covered). Try Reload and record again.');
      if (!res.loaded) problems.push('The page did not finish loading within 30 seconds. The recorded results may be incomplete.');
      if (problems.length) banner(problems.join(' '));
      // The reload reset page-side tool state; re-sync the toggle labels.
      refreshTextSpacingButton();
      const markers = pageMarkers();
      refreshAccnameButton(markers);
      refreshLiveRegionsButton(markers);
      refreshFocusLocatorButton(markers);
      refreshErrorCaptureButton();
      refreshInputWatcherButton(markers);
      refreshTablesButton(markers);
      refreshCssPositionButtons(markers);
    } catch (err) {
      checkerError(err);
    } finally {
      recordingAudio = false;
      setBusy(btn, false);
      if (tabSwitchedWhileRecording) {
        tabSwitchedWhileRecording = false;
        refreshForActiveTab();
      }
    }
  });

  // Tables overlay: Show runs the check and draws; Hide removes the overlay
  // in every frame. Ask the page, not the label (popup and side panel).
  $('toggle-tables-overlay').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    setBusy(btn, true);
    banner('');
    try {
      const target = takeTarget();
      const markers = await pageMarkers(target.id);
      if (markers.tables) {
        await inject([...LIBS, ...TABLE_FILES], true, target.id);
        await callChecker('tables', { action: 'hide' }, true, target.id);
        setLabel(target, btn, 'Show overlay');
        announce('tables: overlay off.');
      } else {
        const { count, note } = await execTables(TABLES_ENTRY(), { target });
        announce(`tables: ${count} findings (${note}); overlay on.`);
      }
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(btn, false);
    }
  });

  // CSS positioning overlay: Show runs the check and draws; Hide removes the
  // overlay (and ends Linearize) in every frame.
  $('toggle-css-position-overlay').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    setBusy(btn, true);
    banner('');
    try {
      const target = takeTarget();
      const markers = await pageMarkers(target.id);
      if (markers.cssPosition) {
        await inject([...LIBS, ...CSS_POSITION_FILES], true, target.id);
        await callChecker('cssPosition', { action: 'hide' }, true, target.id);
        setLabel(target, btn, 'Show overlay');
        setLabel(target, $('toggle-css-linearize'), 'Linearize');
        announce('css-position: overlay off.');
      } else {
        const { count, note } = await execCssPosition(CHECKERS.find((c) => c.id === 'css-position'), { target });
        announce(`css-position: ${count} findings (${note}); overlay on.`);
      }
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(btn, false);
    }
  });

  // Linearize: on also draws the overlay, so the outlines follow the content
  // to its reading-order place.
  $('toggle-css-linearize').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    setBusy(btn, true);
    banner('');
    try {
      const target = takeTarget();
      const markers = await pageMarkers(target.id);
      const on = !markers.linearize;
      if (on && !markers.cssPosition) await execCssPosition(CHECKERS.find((c) => c.id === 'css-position'), { target });
      else await inject([...LIBS, ...CSS_POSITION_FILES], true, target.id);
      await callChecker('cssPosition', { action: 'linearize', on }, true, target.id);
      setLabel(target, btn, on ? 'Undo linearize' : 'Linearize');
      announce(on ? 'css-position: page linearized. Moved content now shows in reading order.' : 'css-position: linearize off.');
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(btn, false);
    }
  });

  $('tables-list').addEventListener('click', (e) => {
    const reveal = e.target.closest('.table-reveal');
    if (reveal) revealFinding({ selector: reveal.dataset.selector, severity: reveal.dataset.severity });
  });

  $('tables-list').addEventListener('change', async (e) => {
    const input = e.target.closest('input[type="radio"]');
    if (!input || !input.checked) return;
    banner('');
    try {
      await setTableClass(input.dataset.key, input.value);
    } catch (err) {
      checkerError(err);
    }
  });

  $('toggle-text-spacing').addEventListener('click', async (e) => {
    if (isBusy(e.target)) return;
    setBusy(e.target, true);
    try {
      const target = takeTarget();
      await inject([...LIBS, 'checkers/text-spacing.js'], true, target.id);
      const applied = (await callChecker('textSpacing', 'status', false, target.id))[0].result.applied;
      await callChecker('textSpacing', applied ? 'remove' : 'apply', true, target.id);
      setLabel(target, e.target, applied ? 'Apply overrides' : 'Remove overrides');
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(e.target, false);
    }
  });

  $('toggle-accname').addEventListener('click', async (e) => {
    if (isBusy(e.target)) return;
    setBusy(e.target, true);
    try {
      const target = takeTarget();
      await inject([...LIBS, 'checkers/lib/accname.js', 'checkers/accname-inspector.js'], false, target.id);
      const starting = e.target.textContent.startsWith('Start');
      const [res] = await callChecker('accnameInspector', starting ? 'start' : 'stop', false, target.id);
      if (starting) {
        const { findings } = await storeToolFindings('accname', res.result.findings, { target });
        announce(`accname: ${findings.length} findings; inspector active — hover the page, Escape to exit`);
        setLabel(target, e.target, 'Stop inspector');
      } else {
        setLabel(target, e.target, 'Start inspector');
      }
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(e.target, false);
    }
  });

  // Focus locator: watches focus while the tester presses Tab by hand.
  $('toggle-focus-locator').addEventListener('click', async (e) => {
    if (isBusy(e.target)) return;
    setBusy(e.target, true);
    try {
      const target = takeTarget();
      await inject(LOCATOR_FILES, false, target.id);
      // Ask the page, not the button label: the popup and the side panel can
      // both be open, and the other one may have started or stopped it.
      const [status] = await callChecker('focusLocator', 'status', false, target.id);
      const starting = !status?.result?.active;
      await callChecker('focusLocator', starting ? 'start' : 'stop', false, target.id);
      setLabel(target, e.target, starting ? 'Stop locator' : 'Start locator');
      announce(
        starting
          ? 'focus locator: on. Click the page, then press Tab; the outline follows focus.'
          : 'focus locator: off.'
      );
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(e.target, false);
    }
  });

  // Error capture: records what the form shows after the tester submits.
  // Results arrive as errorCaptureUpdate messages (wired in init); Stop
  // stores the final set before it removes the capture.
  $('toggle-error-capture').addEventListener('click', async (e) => {
    if (isBusy(e.target)) return;
    setBusy(e.target, true);
    try {
      const target = takeTarget();
      await inject(ERROR_FILES, false, target.id);
      // Ask the page, not the button label (the popup and the side panel can
      // both be open).
      const [status] = await callChecker('errorCapture', 'status', false, target.id);
      const starting = !status?.result?.active;
      if (starting) {
        const [res] = await callChecker('errorCapture', 'start', false, target.id);
        setLabel(target, e.target, 'Stop capture');
        announce(
          `error capture: on, ${res.result.fields} fields recorded. Type bad data and submit the form yourself; ` +
            'the capture records what the page shows.'
        );
      } else {
        const [res] = await callChecker('errorCapture', 'collect', false, target.id);
        if (status.result.captures) await storeToolFindings('error-capture', res.result, { target }); // final
        await callChecker('errorCapture', 'stop', false, target.id);
        setLabel(target, e.target, 'Start capture');
        announce('error capture: off.');
      }
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(e.target, false);
    }
  });

  // Input watcher: logs what the tester's own field changes cause. The SW
  // keeps the log (it outlives a navigation); the page script reports to it.
  $('toggle-input-watcher').addEventListener('click', async (e) => {
    if (isBusy(e.target)) return;
    setBusy(e.target, true);
    try {
      const target = takeTarget();
      await inject(WATCH_FILES, false, target.id);
      const [status] = await callChecker('inputWatcher', 'status', false, target.id);
      const starting = !status?.result?.active;
      if (starting) {
        const res = await send({ type: 'inputWatch', action: 'start', tabId: target.id });
        if (!res || !res.ok) throw new Error((res && res.error) || 'The service worker did not start the watcher.');
        await callChecker('inputWatcher', 'start', false, target.id);
        setLabel(target, e.target, 'Stop watcher');
        const logged = res.state.events.length;
        announce(
          `input watcher: on${logged ? `, continuing a log of ${logged} change${logged === 1 ? '' : 's'}` : ''}. ` +
            'Change the fields yourself and tab away; each effect a change causes is logged.'
        );
        await syncWatchFindings(undefined, { target });
      } else {
        // The page's open window (a change less than 1 s ago) goes to the SW
        // with the stop message, so it is in the final log.
        const [res] = await callChecker('inputWatcher', 'stop', false, target.id);
        const sw = await send({ type: 'inputWatch', action: 'stop', events: (res.result && res.result.events) || [], tabId: target.id });
        await syncWatchFindings(sw && sw.ok ? sw.state : undefined, { final: true, target });
        setLabel(target, e.target, 'Start watcher');
        announce('input watcher: off. Its findings stay in the report.');
      }
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(e.target, false);
    }
  });

  $('toggle-live-regions').addEventListener('click', async (e) => {
    if (isBusy(e.target)) return;
    setBusy(e.target, true);
    try {
      const target = takeTarget();
      await inject(LIVE_FILES, false, target.id);
      const starting = e.target.textContent.startsWith('Start');
      const [res] = await callChecker('liveRegions', starting ? 'start' : 'stop', false, target.id);
      if (starting) {
        const { findings } = await storeToolFindings('live-regions', res.result.findings, { target });
        announce(
          `live-regions: monitoring ${findings.length} region${findings.length === 1 ? '' : 's'} — ` +
            'interact with the page; the on-page log panels update live'
        );
        setLabel(target, e.target, 'Stop monitor');
      } else {
        setLabel(target, e.target, 'Start monitor');
        announce('live-regions: monitor stopped; its log has been discarded.');
      }
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(e.target, false);
    }
  });

  $('export-live-log').addEventListener('click', async () => {
    try {
      const target = takeTarget();
      await inject(LIVE_FILES, false, target.id);
      const [res] = await callChecker('liveRegions', 'export', false, target.id);
      const rows = res.result || [];
      if (!rows.length) {
        banner('No announcements logged yet — start the monitor and trigger page updates first. (Stopping the monitor discards its log.)');
        return;
      }
      for (const r of rows) r.url = target.url;
      let host = 'page';
      try {
        host = new URL(target.url).hostname || 'page';
      } catch {
        // keep default
      }
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      downloadTable(LIVE_LOG_COLUMNS, rows, `a11y-live-log-${host}-${stamp}.csv`, {
        url: target.url,
        exported: new Date().toISOString(),
      });
    } catch (e) {
      checkerError(e);
    }
  });

  $('clear-overlays').addEventListener('click', async () => {
    try {
      const target = takeTarget();
      await inject([OVERLAY, OPS], true, target.id);
      await pageCall('__a11yOps', 'clearOverlays', [], true, target.id);
    } catch (e) {
      checkerError(e);
    }
  });

  // Full reset: every artifact a checker leaves on the page (overlay layer,
  // text-spacing override stylesheet, live accname inspector, live-region log
  // panels, focus locator, Tables overlay, CSS positioning overlay and
  // linearize, error capture, input watcher and
  // its SW log), plus this tab's stored findings and Tables list (the saved
  // Data / Layout choices stay). Motion/reflow/
  // hover leave nothing behind.
  $('clear-all-checkers').addEventListener('click', async (e) => {
    if (isBusy(e.target)) return;
    setBusy(e.target, true);
    banner('');
    try {
      const target = takeTarget();
      const id = target.id;
      // The SW log first: it needs no page access, so a failed injection
      // below cannot leave it behind.
      await send({ type: 'inputWatch', action: 'stop', tabId: id });
      await inject([OVERLAY, OPS], true, id);
      await pageCall('__a11yOps', 'clearOverlays', [], true, id);
      await inject([...LIBS, 'checkers/text-spacing.js'], true, id);
      await callChecker('textSpacing', 'remove', true, id);
      setLabel(target, $('toggle-text-spacing'), 'Apply overrides');
      await inject([...LIBS, 'checkers/lib/accname.js', 'checkers/accname-inspector.js'], false, id);
      await callChecker('accnameInspector', 'stop', false, id);
      setLabel(target, $('toggle-accname'), 'Start inspector');
      await inject(LIVE_FILES, false, id);
      await callChecker('liveRegions', 'stop', false, id);
      setLabel(target, $('toggle-live-regions'), 'Start monitor');
      await inject(LOCATOR_FILES, false, id);
      await callChecker('focusLocator', 'stop', false, id);
      setLabel(target, $('toggle-focus-locator'), 'Start locator');
      await inject([...LIBS, ...TABLE_FILES], true, id);
      await callChecker('tables', { action: 'hide' }, true, id);
      setLabel(target, $('toggle-tables-overlay'), 'Show overlay');
      await inject([...LIBS, ...CSS_POSITION_FILES], true, id);
      await callChecker('cssPosition', { action: 'hide' }, true, id);
      setLabel(target, $('toggle-css-position-overlay'), 'Show overlay');
      setLabel(target, $('toggle-css-linearize'), 'Linearize');
      // Error capture and the Input watcher: inject only when the page says
      // one is running.
      const running = await pageMarkers(id);
      if (running.errorCapture) {
        await inject(ERROR_FILES, false, id);
        await callChecker('errorCapture', 'stop', false, id);
      }
      setLabel(target, $('toggle-error-capture'), 'Start capture');
      if (running.inputWatcher) {
        await inject(WATCH_FILES, false, id);
        await callChecker('inputWatcher', 'stop', false, id);
      }
      setLabel(target, $('toggle-input-watcher'), 'Start watcher');
      await clearFindingsStore(target);
      announce('Cleared overlays, spacing overrides, inspectors, and findings for this tab.');
    } catch (err) {
      checkerError(err);
    } finally {
      setBusy(e.target, false);
    }
  });
}

// -------------------------------------------------------------- report wiring

function wireReport() {
  // One delegated listener — finding rows are re-rendered on every run.
  $('findings-groups').addEventListener('click', (e) => {
    const reveal = e.target.closest('.finding-reveal');
    if (reveal) {
      revealFinding({ selector: reveal.dataset.selector, severity: reveal.dataset.severity });
      return;
    }
    const hl = e.target.closest('.highlight-all');
    if (hl) {
      highlightAllForTool(hl.dataset.tool);
      return;
    }
    const more = e.target.closest('.show-all');
    if (more) {
      expandedTools.add(more.dataset.tool);
      if (lastStore) renderReport(lastStore);
      announce(`${more.dataset.tool}: showing all findings.`);
    }
  });

  $('export-csv').addEventListener('click', async () => {
    const store = await getStore();
    const { current, resolved } = allFindings(store);
    const rows = [...current, ...resolved];
    if (!rows.length) {
      banner('Nothing to export yet — run a checker first.');
      return;
    }
    let host = 'page';
    try {
      host = new URL(store.url).hostname || 'page';
    } catch {
      // keep default
    }
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    downloadCsv(rows, `a11y-findings-${host}-${stamp}.csv`, {
      url: store.url,
      exported: new Date().toISOString(),
    });
  });

  $('clear-findings').addEventListener('click', async () => {
    await clearFindingsStore();
    announce('Cleared the findings for this tab.');
  });

  $('clear-history').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    setBusy(btn, true);
    banner('');
    try {
      // Match the URL part exactly: a prefix test would also take "…/b:x" for "…/b".
      const url = normUrl(tab.url);
      const keys = (await historyKeys()).filter((k) => historyUrlOf(k) === url);
      if (keys.length) await chrome.storage.local.remove(keys);
      announce(`Cleared ${keys.length} stored run(s) for this URL.`);
    } catch (err) {
      banner(`Could not clear the history: ${err && err.message ? err.message : err}`);
    } finally {
      setBusy(btn, false);
    }
  });

  // Removes every history:* key and nothing else (settings, table choices and
  // contrast checks stay). No confirmation, as for Clear history for this URL.
  $('clear-all-history').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (isBusy(btn)) return;
    setBusy(btn, true);
    banner('');
    try {
      const keys = await historyKeys();
      if (keys.length) await chrome.storage.local.remove(keys);
      const urls = new Set(keys.map(historyUrlOf)).size;
      announce(`Cleared ${keys.length} stored run(s) for ${urls} URL(s).`);
    } catch (err) {
      banner(`Could not clear the history: ${err && err.message ? err.message : err}`);
    } finally {
      setBusy(btn, false);
    }
  });
}

// ----------------------------------------------------------------------- init

// Reversible restricted-page UI (the panel moves between tabs, so a one-way
// disable is not enough).
function setRestrictedUI(on) {
  $('restricted-msg').hidden = !on;
  for (const el of document.querySelectorAll('input, button')) el.disabled = on;
  if (!on) {
    // Re-apply state-dependent disables the blanket enable just cleared;
    // renderState corrects these again as soon as fresh state arrives. A
    // running Reload and record or Auto-update watch keeps its button busy
    // (aria-disabled), which this reset does not touch.
    const reflowOn = !!(lastState && lastState.reflow);
    $('run-reflow-scan').disabled = !reflowOn;
    const reflowBatchBox = document.querySelector('.batch-select[data-batch-id="reflow"]');
    if (reflowBatchBox) reflowBatchBox.disabled = !reflowOn;
  }
}

// Re-resolves the active tab and re-renders everything that is per-tab. The
// popup runs this once; the side panel re-runs it on tab switch/navigation.
let refreshToken = 0;
// True while the newest refresh waits for the active tab: `tab` can still be
// the old tab then, so the panel's findings listener must not draw (the
// refresh reads the store itself once it has set `tab`).
let refreshPending = false;
// The focus a refresh took before its clear, until a refresh draws again. A
// newer refresh can start after an older one's clear and before its redraw
// (an SPA route change fires two close together): it uses this instead.
let refreshFocus = null;

async function refreshForActiveTab() {
  const token = ++refreshToken; // last-wins guard against rapid tab switches
  const prevTabId = tab && tab.id;
  refreshPending = true;
  let active;
  try {
    [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  } finally {
    // Only the newest refresh ends the wait; `tab` is set in the same task.
    if (token === refreshToken) refreshPending = false;
  }
  if (token !== refreshToken) return;
  tab = active;
  restricted = isRestricted(tab && tab.url);
  setRestrictedUI(restricted);

  // Clear per-tab UI before any early return — a switch to a restricted tab
  // must not leave the previous tab's findings on screen. For the same tab
  // (the side panel refreshes on its reload or route change while the
  // tester works in the panel), focus in the report or on a Tables radio is
  // taken first, so the renders below can put it back. Another tab is a new
  // context: focus is not carried over.
  const sameTab = prevTabId === (tab && tab.id);
  const radio = sameTab && document.activeElement && document.activeElement.closest('#tables-list input[type="radio"]');
  // Focus on a contrast Show button, or on the table's scroll box.
  const inContrast = sameTab && $('contrast-panel').contains(document.activeElement);
  let keep = sameTab
    ? {
        report: reportFocus($('findings-groups')),
        table: radio ? { key: radio.dataset.key, value: radio.value } : null,
        contrast: inContrast ? { selector: document.activeElement.dataset.selector || null } : null,
      }
    : null;
  // Only while focus is still where an older refresh's clear left it, so a
  // tester who has moved on keeps their own focus.
  const leftByClear = [$('report-summary'), document.body].includes(document.activeElement);
  if (keep && !keep.report && !keep.table && !keep.contrast && leftByClear && refreshFocus) keep = refreshFocus;
  refreshFocus = keep;
  const reportKey = keep ? keep.report : undefined;
  const tableFocus = keep ? keep.table : null;
  const contrastFocus = keep ? keep.contrast : null;
  banner('');
  for (const id of Object.values(BADGE_BY_TOOL)) $(id).hidden = true;
  $('batch-progress').textContent = '';
  renderReport({ url: tab && tab.url, tools: {} }, reportKey);
  renderTables(null);
  renderContrast(null);
  if (restricted) return;

  const res = await send({ type: 'getState' });
  if (token !== refreshToken) return;
  if (res && res.ok) renderState(res.state, res.caps);
  const store = await getStore();
  if (token !== refreshToken) return;
  renderReport(store, reportKey);
  await renderStoredTables(tableFocus);
  if (token !== refreshToken) return;
  await renderStoredContrast(contrastFocus);
  if (token !== refreshToken) return;
  refreshFocus = null;
  refreshTextSpacingButton();
  // One read of the page markers for every label (and a watch to resume).
  const markers = pageMarkers();
  refreshAccnameButton(markers);
  refreshLiveRegionsButton(markers);
  refreshFocusLocatorButton(markers);
  refreshErrorCaptureButton();
  refreshInputWatcherButton(markers);
  refreshTablesButton(markers);
  refreshCssPositionButtons(markers);
  resumeAutoUpdate(markers);
  // Catch up on watcher entries logged while no popup was open (a
  // navigation, for example).
  syncWatchFindings().catch(() => {});
}

async function init() {
  if (IS_PANEL) document.documentElement.classList.add('panel');

  try {
    wireEmulation();
    wireCheckers();
    wireReport();
    $('open-side-panel').hidden = IS_PANEL;
    if (!IS_PANEL) {
      $('open-side-panel').addEventListener('click', () => {
        // Must run synchronously in the click handler (user-gesture rule).
        chrome.sidePanel.open({ tabId: tab.id });
        window.close();
      });
    }
  } catch (e) {
    // A wiring failure (e.g. stale cached popup.js against a newer
    // popup.html) would otherwise leave every button dead with no clue.
    banner(`Popup failed to initialize: ${e.message}. Reload the extension at chrome://extensions and reopen.`);
    throw e;
  }

  await refreshForActiveTab();
  initBatchSelection(); // once — the selection is a user preference, not per-tab
  initAutoUpdateSeconds(); // likewise
  initContrastChecks(); // likewise

  chrome.runtime.onMessage.addListener((msg, sender) => {
    // stateChanged comes only from the SW's broadcast, which has no sender.tab.
    // A content script (which a compromised page process can act as) could
    // post a false emulation state and banner text otherwise.
    const fromWorker =
      !!sender && !sender.tab && sender.id === chrome.runtime.id && (sender.url || '').startsWith(chrome.runtime.getURL(''));
    if (msg && msg.type === 'stateChanged' && fromWorker && tab && msg.tabId === tab.id) {
      renderState(msg.state, null);
      if (msg.reason) banner(msg.reason);
    }
    // Posted by the page's Error capture after each capture window.
    if (
      msg && msg.type === 'errorCaptureUpdate' && tab && !restricted &&
      sender.tab && sender.tab.id === tab.id && Array.isArray(msg.findings)
    ) {
      storeToolFindings('error-capture', msg.findings, { final: false }).then(({ findings }) =>
        announce(`error capture: ${findings.length} field${findings.length === 1 ? '' : 's'} with an error so far`)
      );
    }
  });

  // The Input watcher's log grows in session storage (SW-written); fold each
  // new entry into the report while this popup or panel is open. Marks
  // (one per keystroke) change `last`, not `seq`, and are skipped.
  chrome.storage.session.onChanged.addListener((changes) => {
    const c = tab && changes[`watch:${tab.id}`];
    if (!c || restricted) return;
    // seq, not the length: the log is capped, so its length stops changing.
    const seq = (v) => (v && v.seq) || 0;
    if (seq(c.newValue) && seq(c.newValue) !== seq(c.oldValue)) syncWatchFindings().catch(() => {});
  });

  if (IS_PANEL) {
    chrome.tabs.onActivated.addListener(() => {
      // Deferred during Reload and record, which must keep targeting its tab.
      if (recordingAudio) {
        tabSwitchedWhileRecording = true;
        return;
      }
      refreshForActiveTab();
    });
    chrome.tabs.onUpdated.addListener((tabId, info) => {
      // Fires for every tab — only react to the one this panel tracks.
      // Skipped during Reload and record, which re-syncs when it ends.
      if (recordingAudio) return;
      if (tab && tabId === tab.id && (info.status === 'complete' || info.url)) {
        refreshForActiveTab();
      }
    });
    // Checkers run from the popup while the panel is open should update the
    // panel's report too. Shared storage is last-write-wins by design.
    chrome.storage.session.onChanged.addListener((changes) => {
      if (tab && changes[`findings:${tab.id}`] && !restricted) {
        // getStore keeps the tab it was given, so check that the panel still
        // shows it before drawing (a tab switch during the read). A refresh
        // that started before or during the read has not set `tab` yet while
        // it waits for the active tab (`refreshPending`), and one that started
        // during the read changes the token: either way it reads the store
        // itself, so this read does not draw.
        const t = { id: tab.id, url: tab.url };
        const token = refreshToken;
        getStore(t).then((store) => {
          if (!refreshPending && token === refreshToken && showsTarget(t)) renderReport(store);
        });
      }
      const t = tab && changes[`tables:${tab.id}`];
      if (t && !restricted && !(t.newValue && t.newValue.stamp === ownTablesStamp)) {
        renderStoredTables();
      }
      const ckey = tab && `contrast:${tab.id}`;
      const ct = ckey && changes[ckey];
      // Skip our own stores (stamp) and our own removal after a failed write
      // (the table on screen is that run's, and it stays).
      if (ct && !ct.newValue && contrastSelfRemoved.delete(ckey)) {
        // own removal
      } else if (ct && !restricted && !(ct.newValue && ct.newValue.stamp === ownContrastStamp)) {
        renderStoredContrast();
      }
    });
  }
}

init();

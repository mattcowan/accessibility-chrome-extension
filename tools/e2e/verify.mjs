// End-to-end verify for the extension: loads it into a real Chromium with
// Playwright, drives the real popup buttons and the real chrome.runtime
// message protocol from an extension page, and asserts checker findings
// against the data-expect attributes in test-pages/.
//
// Run from the repo root (needs the scanner's Playwright install first:
// `cd tools/keyboard-trap-scan && npm ci`):
//   node tools/e2e/verify.mjs          all but the audio sections, muted
//   node tools/e2e/verify.mjs --audio  only the audio sections (plays sound)
//   node tools/e2e/verify.mjs --all    both
//   --only <id>[,<id>...]              only these sections (ids: SECTIONS below)
//   --headed                           open the browser windows (hands off: a
//                                      real click or key press breaks checks)
// Prints PASS/FAIL per check as it goes, then the failures again and
// "N/M passed"; exits 1 on any failure, 2 on a wrong option.
//
// Coverage today: motion 2.2.2 / TT 2.B mechanisms, the audio checker
// (1.4.2 / TT 2.A) under allowed and blocked autoplay, Reload and record
// (popup and side-panel contexts), the batch runner, the recorder
// handshake, no user activation from checker runs (#15), the auto-update
// checker (2.2.2 / TT 2.C, 4.1.2 / TT 2.D), the keyboard access scan
// (2.1.1 / TT 4.A), the focus locator
// (real Tab / Shift+Tab presses), and the Trusted Tester section 5 tools: form
// labels (5.C), error capture (5.F / 5.G) and the input watcher (5.D / 5.E),
// where the test plays the tester with real clicks, keys and selects, and
// the Tables checker (1.3.1 / TT section 14: guess, Chrome role, header
// algorithm, overlay, the tester's saved choice), and CSS positioning
// (1.3.2 / TT 15.B: order check, overlay, Linearize), color contrast
// (1.4.3 / 1.4.6 / APCA: the math in Node, the fixture, the table), the Reflow
// scan skipping the extension's own layers (1.4.10, #31), and the headless
// runner (#33: the popup's findings, output, exit codes, a failed frame). Older checkers (text spacing, target size, focus, hover,
// accname, live regions) are not covered yet; add a section per checker.
//
// How it works (see CLAUDE.md "Verify changes" for the gotchas):
// - The extension is staged to a temp folder with host_permissions added, so
//   chrome.scripting works without an activeTab click. Each run has its own
//   folder, so runs from two worktrees can go at the same time.
// - Each section launches its own browser and does not depend on another
//   section. An error in one is a failed check, and the next one still runs.
// - test-pages/ is served over a local HTTP server (extensions cannot inject
//   into file:// pages).
// - Autoplay behavior is set per browser launch with --autoplay-policy.
// - Page state is probed from the service worker when user activation
//   matters: Playwright's page.evaluate carries a user gesture into the page,
//   and so does a chrome.scripting call made from the popup tab right after
//   a click on it (this script's expectations() helper does that; the
//   extension itself injects only through the SW).
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(REPO, 'tools', 'keyboard-trap-scan', 'x.js'));
const { chromium } = require('playwright');

// ---- options
// The audio checker sections play real sound, so they run only on request:
//   (no flag)  every section except the audio ones; all browsers muted
//   --audio    only the audio sections, with sound
//   --all      both
// A wrong option stops the run: a misspelled --only must not run everything.
function usageError(message) {
  console.error(`${message}\nOptions: --audio | --all | --only <id>[,<id>...], --headed`);
  process.exit(2);
}
const opts = { audio: false, all: false, headed: false, only: null };
for (let i = 2; i < process.argv.length; i++) {
  const [name, inline] = process.argv[i].split(/=(.*)/s);
  if (name === '--only') {
    const value = inline ?? process.argv[++i];
    opts.only = (value || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!opts.only.length || value.startsWith('--')) usageError('--only needs at least one section id.');
  } else if (['--audio', '--all', '--headed'].includes(process.argv[i])) {
    opts[name.slice(2)] = true;
  } else {
    usageError(`Unknown option: ${process.argv[i]}`);
  }
}
if (opts.only && (opts.audio || opts.all)) usageError('--only does not go with --audio or --all.');

// ---- one temp folder per run: the staged extension and the browser profiles
// A run that was killed, or stopped while its browser was open, can leave its
// folder. So each run deletes the ones that are over a day old. A newer one
// can belong to a run that is still going.
for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('a11y-e2e-'))) {
  const old = path.join(os.tmpdir(), name);
  try {
    if (Date.now() - fs.lstatSync(old).mtimeMs > 24 * 3600 * 1000) fs.rmSync(old, { recursive: true, force: true });
  } catch {
    // Locked, or another run deleted it first.
  }
}
const RUN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'a11y-e2e-'));
function removeRunDir() {
  try {
    // The retries are for Windows, which can hold a file lock for a moment.
    fs.rmSync(RUN_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Still locked; the OS temp cleanup gets it.
  }
}
process.on('exit', removeRunDir);

// Playwright kills its open browsers in an exit listener of its own. The
// folder must go after that, because a running browser holds files in it.
function quit(code) {
  process.off('exit', removeRunDir);
  process.on('exit', removeRunDir);
  process.exit(code);
}
// Node runs no exit listener when a signal ends it. On SIGTERM and SIGHUP
// Playwright closes its browsers but does not exit, so the run would go on.
// On a busy Windows PC the folder can still stay, because the browser ends some
// time after the kill. A later run deletes it (above).
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => quit(code));
}

// ---- stage the extension with host_permissions (no activeTab gesture in E2E)
const STAGE = path.join(RUN_DIR, 'extension');
for (const dir of ['background', 'checkers', 'popup', 'icons']) {
  fs.cpSync(path.join(REPO, dir), path.join(STAGE, dir), { recursive: true });
}
const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['<all_urls>'];
fs.writeFileSync(path.join(STAGE, 'manifest.json'), JSON.stringify(manifest, null, 2));

// ---- serve test-pages over http (extensions can't inject into file://)
const server = http.createServer((req, res) => {
  const p = path.join(REPO, 'test-pages', decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(path.join(REPO, 'test-pages')) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) {
    res.writeHead(404).end('nf');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' }).end(fs.readFileSync(p));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

let pass = 0;
let fail = 0;
const failures = [];
// Printed at once, so a run that hangs shows how far it got.
function check(name, ok, info = '') {
  const line = `${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  -- ${info}`}`;
  if (ok) {
    pass++;
  } else {
    fail++;
    failures.push(line);
  }
  console.log(line);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// sound: false adds --mute-audio (Chromium mutes all output; autoplay policy
// and the media elements' own state are unchanged, so the #15 play() probe
// still sees NotAllowedError).
// Headless needs the full Chromium (channel): the default headless shell loads
// no extensions. Playwright's headless mode hides scrollbars, which gives the
// page about 15 px more width and changes the Reflow results, so that flag is
// dropped, as in tools/headless-run/run.mjs. It also mutes audio, so the
// sections with sound always open a window.
const openContexts = new Set();
async function launch(policy, { panel = false, sound = false } = {}) {
  const mode = opts.headed || sound
    ? { headless: false }
    : { headless: true, channel: 'chromium', ignoreDefaultArgs: ['--hide-scrollbars'] };
  const profile = fs.mkdtempSync(path.join(RUN_DIR, 'profile-'));
  // Throwaway profile: delete it when the browser closes.
  const removeProfile = () => {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      // Windows can still hold a file lock for a moment; the exit handler gets it.
    }
  };
  const ctx = await chromium.launchPersistentContext(profile, {
    ...mode,
    args: [
      `--disable-extensions-except=${STAGE}`,
      `--load-extension=${STAGE}`,
      `--autoplay-policy=${policy}`,
      ...(sound ? [] : ['--mute-audio']),
    ],
  });
  openContexts.add(ctx);
  ctx.on('close', () => {
    openContexts.delete(ctx);
    removeProfile();
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${id}/popup/popup.html${panel ? '?context=panel' : ''}`);
  return { ctx, popup, id };
}

// Open fixture as the active tab and point the (background-tab) popup at it.
async function openFixture(env, file, waitMs = 2500) {
  const page = await env.ctx.newPage();
  await page.goto(BASE + file);
  await page.bringToFront();
  await sleep(waitMs);
  await env.popup.reload();
  await env.popup.waitForFunction(() => document.getElementById('report-summary'));
  await sleep(300);
  const tabId = await env.popup.evaluate(async () => {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    return t.id;
  });
  return { page, tabId };
}

// Selector + expectation for each [data-expect] element, computed in the
// isolated world with the extension's own selector.js.
async function expectations(env, tabId, attr) {
  return env.popup.evaluate(
    async ({ tabId, attr }) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['checkers/lib/selector.js'] });
      const [r] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (a) =>
          [...document.querySelectorAll('[data-expect]')].map((el) => ({
            id: el.id || el.tagName.toLowerCase(),
            tag: el.tagName.toLowerCase(),
            sel: el === document.body ? '(page)' : globalThis.__a11ySelector(el),
            expect:
              (a && el.getAttribute(a)) ||
              (a === 'data-expect-recorded' && el.getAttribute('data-expect-blocked')) ||
              el.getAttribute('data-expect'),
          })),
        args: [attr],
      });
      return r.result;
    },
    { tabId, attr: attr || null }
  );
}

async function clickAndWait(env, buttonId, doneRe, timeout = 60000) {
  await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
  await env.popup.click(`#${buttonId}`);
  await env.popup.waitForFunction(
    (re) => new RegExp(re).test(document.getElementById('status').textContent),
    doneRe.source,
    { timeout }
  );
  // A handler can announce its result and still be busy for a moment. The
  // popup ignores a click on a busy button, so do not go on before it is free.
  await env.popup.waitForFunction((s) => document.querySelector(s)?.getAttribute('aria-disabled') !== 'true', `#${buttonId}`, { timeout });
}

// Reads until `ok(value)`, or until the timeout, and gives the last value.
// For what a page reports to the popup later: a moment on a quiet machine,
// seconds on a busy one. The checks after it decide, so a timeout is a FAIL.
async function readUntil(read, ok, timeout = 20000) {
  const end = Date.now() + timeout;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(200);
    value = await read();
  }
  return value;
}

async function storedFindings(env, tabId, tool) {
  return env.popup.evaluate(
    async ({ tabId, tool }) => {
      const key = `findings:${tabId}`;
      const store = (await chrome.storage.session.get(key))[key];
      return (store && store.tools[tool] && store.tools[tool].findings) || [];
    },
    { tabId, tool }
  );
}

const RANK = { fail: 3, warn: 2, review: 1 };
function severityFor(findings, sel, wcag) {
  let best = 'pass';
  for (const f of findings) {
    if (f.selector !== sel || (wcag && f.wcag !== wcag)) continue;
    if (best === 'pass' || RANK[f.severity] > RANK[best]) best = f.severity;
  }
  return best;
}

async function assertPage(env, label, file, { tool, buttonId, attr, wcag, only, waitMs, recorded }) {
  const { page, tabId } = await openFixture(env, file, waitMs);
  await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
  if (recorded) await clickAndWait(env, 'record-audio', /after a recorded reload/);
  else await clickAndWait(env, buttonId, new RegExp(`^${tool}: \\d+ findings`));
  const findings = await storedFindings(env, tabId, tool);
  let exps = await expectations(env, tabId, attr);
  if (only) exps = exps.filter(only);
  for (const e of exps) {
    const got = severityFor(findings, e.sel, wcag);
    check(`${label} ${file} #${e.id} → ${e.expect}`, got === e.expect, `got ${got}; findings: ${JSON.stringify(findings.map((f) => [f.severity, f.selector, f.details.slice(0, 90)]))}`);
  }
  await page.close();
  return findings;
}

// ======================= motion (autoplay allowed) =======================
async function motionSection() {
  const env = await launch('no-user-gesture-required');

  // #3 — motion 2.B mechanisms (videos only; other motion.html cases depend on RM emulation).
  for (const file of ['motion.html', 'video-pause-controls.html', 'video-pause-all.html']) {
    await assertPage(env, '[motion]', file, {
      tool: 'motion', buttonId: 'run-motion', wcag: '2.2.2', only: (e) => e.tag === 'video', waitMs: 800,
    });
  }
  // <audio> no longer reported by the motion checker.
  {
    const { page, tabId } = await openFixture(env, 'audio-autoplay.html');
    await clickAndWait(env, 'run-motion', /^motion: \d+ findings/);
    const f = await storedFindings(env, tabId, 'motion');
    check('[motion] audio-autoplay.html has no 2.2.2 finding for <audio>', !f.some((x) => x.wcag === '2.2.2' && /audio/.test(x.snippet)), JSON.stringify(f));
    await page.close();
  }

  await env.ctx.close();
}

// ======================= #15 (autoplay blocked) =======================
async function activationSection() {
  const env = await launch('document-user-activation-required');
  // #15: no checker path gives the page user activation. Each step is a real
  // click on the popup (so the popup has transient activation when it sends
  // the exec message); the page is probed from the SW, which has no gesture.
  {
    const { page, tabId } = await openFixture(env, 'audio-autoplay.html', 500);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    const [sw] = env.ctx.serviceWorkers();
    const probe = () =>
      sw.evaluate(async (tabId) => {
        const [r] = await chrome.scripting.executeScript({
          target: { tabId },
          func: async () => ({
            active: navigator.userActivation.hasBeenActive,
            // A blocked play() rejects with NotAllowedError.
            play: await document.getElementById('scripted').play().then(() => 'played', (e) => e.name),
          }),
        });
        return r.result;
      }, tabId);
    const fresh = await probe();
    check('[#15] fresh page has no user activation and play() is blocked', !fresh.active && fresh.play === 'NotAllowedError', JSON.stringify(fresh));
    const steps = [
      ['Run', () => clickAndWait(env, 'run-audio', /^audio: \d+ findings/)],
      ['Run selected', async () => {
        await env.popup.evaluate(() => {
          for (const b of document.querySelectorAll('.batch-select')) b.checked = b.dataset.batchId === 'audio' || b.dataset.batchId === 'motion';
        });
        await clickAndWait(env, 'run-selected', /^Batch complete/);
      }],
      ['click-to-reveal', async () => {
        await env.popup.click('details.tool-group[data-tool="audio"] > summary');
        await env.popup.click('details.tool-group[data-tool="audio"] .finding-reveal');
        await sleep(800);
      }],
      ['Highlight all', () => clickAndWait(env, 'findings-groups .highlight-all[data-tool="audio"]', /^audio: highlighted/)],
      ['a stateful toggle (Start inspector)', () => clickAndWait(env, 'toggle-accname', /^accname: /)],
    ];
    for (const [label, act] of steps) {
      await act();
      const got = await probe();
      check(`[#15] after ${label}: no user activation, play() still blocked`, !got.active && got.play === 'NotAllowedError', JSON.stringify(got));
    }
    // Control: a real click on the page does give activation, so the probe
    // can see it. Nothing may touch the page with page.evaluate before this
    // (evaluate itself gives activation and would make the control pass).
    await page.bringToFront();
    await page.mouse.click(5, 5);
    const clicked = await probe();
    check('[#15] control: a real page click gives activation (the probe works)', clicked.active === true, JSON.stringify(clicked));
    const overlay = await page.evaluate(() => document.querySelectorAll('#__a11y-overlay > *').length);
    check('[#15] reveal and Highlight all drew on the page through the SW route', overlay > 0, `overlay children: ${overlay}`);
    await page.close();
  }
  await env.ctx.close();
}

// ============ #11 / #14: auto-update (2.2.2 / TT 2.C, 4.1.2 / TT 2.D) ============
async function autoUpdateSection() {
  // Wait for the page's own watch marker, not a fixed sleep: the time from
  // the Run click to the watch start varies with machine load (fixed 500-
  // 800 ms sleeps failed at random on 2026-10-15). true = the marker came.
  const autoUpdateMarker = (page, value, timeout = 10000) =>
    page
      .waitForFunction((v) => document.documentElement.dataset.a11yAutoUpdate === v, value, { timeout })
      .then(() => true, () => false);
  const env = await launch('no-user-gesture-required');
  {
    // Watch-time field: whole seconds; empty, zero, negative and non-numeric
    // use the default (10). A number input reads 'abc' as ''.
    const parsed = await env.popup.evaluate(async () => {
      const field = document.getElementById('auto-update-seconds');
      const out = {};
      for (const v of ['', '0', '-3', 'abc', '2.7', '6']) {
        field.value = v;
        field.dispatchEvent(new Event('change'));
        await new Promise((r) => setTimeout(r, 100));
        out[v] = field.value;
      }
      return out;
    });
    const want = { '': '10', 0: '10', '-3': '10', abc: '10', 2.7: '2', 6: '6' };
    check('[auto-update] watch time: empty, 0, -3 and non-numeric use 10; 2.7 → 2; 6 stays', Object.entries(want).every(([k, v]) => parsed[k] === v), JSON.stringify(parsed));

    // openFixture reloads the popup, which must keep the 6.
    const { page, tabId } = await openFixture(env, 'auto-update.html', 500);
    // The popup fills the field after its start-up refresh, so wait for it.
    await env.popup
      .waitForFunction(() => document.getElementById('auto-update-seconds').value === '6', null, { timeout: 20000 })
      .catch(() => {});
    const kept = await env.popup.evaluate(() => document.getElementById('auto-update-seconds').value);
    check('[auto-update] watch time is kept across popup reloads', kept === '6', kept);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    await env.popup.click('#run-auto-update');
    await env.popup
      .waitForFunction(() => /Watching… \d s/.test(document.getElementById('auto-update-progress').textContent), null, { timeout: 10000 })
      .catch(() => {});
    // Busy, not disabled: a disabled button would drop keyboard focus (#6).
    const during = await env.popup.evaluate(() => ({
      progress: document.getElementById('auto-update-progress').textContent,
      busy: document.getElementById('run-auto-update').getAttribute('aria-disabled') === 'true',
      status: document.getElementById('status').textContent,
    }));
    check('[auto-update] the popup shows that it is watching', /Watching… \d s/.test(during.progress) && during.busy && /watching the page for 6 seconds/.test(during.status), JSON.stringify(during));
    await env.popup.waitForFunction(() => /^auto-update: \d+ findings \(watched 6 seconds\)/.test(document.getElementById('status').textContent), null, { timeout: 20000 });
    const f = await storedFindings(env, tabId, 'auto-update');
    const show = JSON.stringify(f.map((x) => [x.wcag, x.severity, x.selector, x.details.slice(0, 100)]));
    for (const e of await expectations(env, tabId)) {
      const got = severityFor(f, e.sel, '2.2.2');
      check(`[auto-update] auto-update.html ${e.sel} 2.2.2 → ${e.expect}`, got === e.expect, `got ${got}; findings: ${show}`);
    }
    for (const e of await expectations(env, tabId, 'data-expect-notify')) {
      const got = severityFor(f, e.sel, '4.1.2');
      check(`[auto-update] auto-update.html ${e.sel} 4.1.2 (TT 2.D) → ${e.expect}`, got === e.expect, `got ${got}; findings: ${show}`);
    }
    const det = (sel, wcag) => (f.find((x) => x.selector === sel && x.wcag === wcag) || {}).details || '';
    check('[auto-update] (b) names the Pause button and counts the updates', /Candidate control "Pause"/.test(det('#ticker', '2.2.2')) && /updated on its own [3-6] times in 6 seconds, about every 1\.\d seconds/.test(det('#ticker', '2.2.2')), det('#ticker', '2.2.2'));
    // Any control named Pause is a candidate (the checker cannot tell what a
    // button controls), so (a) sees the ticker's, out of place.
    check('[auto-update] (a) the ticker\'s Pause is a candidate outside the TT 2.C location', /not where Trusted Tester 2\.C expects it/.test(det('#carousel-a', '2.2.2')) && /#ticker-pause/.test(det('#carousel-a', '2.2.2')), det('#carousel-a', '2.2.2'));
    check('[auto-update] (e) names its own live region', /in a live region \(#counter-live, polite\)/.test(det('#counter-live', '4.1.2')), det('#counter-live', '4.1.2'));
    check('[auto-update] (h) names the slide status beside the track', /live region in or next to this content \(#carousel-h-status, polite\)/.test(det('#carousel-h', '4.1.2')), det('#carousel-h', '4.1.2'));
    check('[auto-update] (h) its Pause button is the control', /Candidate control "Pause" at #carousel-h-pause/.test(det('#carousel-h', '2.2.2')), det('#carousel-h', '2.2.2'));
    check('[auto-update] (i) the live neighbor does not hide the silent counter', /not told about the updates/.test(det('#stat-price', '4.1.2')), det('#stat-price', '4.1.2'));
    check('[auto-update] (j) style writes only: says it cannot tell decoration from information', /Only inline styles changed/.test(det('#progress-bar', '4.1.2')), det('#progress-bar', '4.1.2'));
    check('[auto-update] (k) a headline link is not the control, even one that starts with "Stop"', !/Candidate control "(Markets|Bus|High|Stop the)/.test(det('#link-ticker', '2.2.2')), det('#link-ticker', '2.2.2'));
    check('[auto-update] (m) a dialog in the page wrapper is not "next to" the carousel', /not told about the updates/.test(det('#carousel-m', '4.1.2')), det('#carousel-m', '4.1.2'));
    check('[auto-update] (l) Previous/Next with aria-controls are not a pause control', !/Candidate control "(Previous|Next)/.test(det('#carousel-l', '2.2.2')), det('#carousel-l', '2.2.2'));
    check('[auto-update] a dialog that opened once elsewhere is no notice for any case', !f.some((x) => x.wcag === '4.1.2' && /A dialog \(/.test(x.details) && x.selector !== '[role="dialog"]' && !/dialog/.test(x.selector)), show);
    check('[auto-update] (g) the scroll carousel is found with no DOM change', /updated on its own/.test(det('#scroller', '2.2.2')), det('#scroller', '2.2.2'));
    check('[auto-update] no page note when reduced motion is off and nobody touched the page', !f.some((x) => x.selector === '(page)'), show);
    check('[auto-update] every finding is 2.2.2 or 4.1.2', f.length > 0 && f.every((x) => x.wcag === '2.2.2' || x.wcag === '4.1.2'), show);
    const tickerPaused = await page.evaluate(() => document.getElementById('ticker-pause').disabled);
    check('[auto-update] the checker clicked nothing', !tickerPaused);

    // With both Pause buttons gone (removed gesture-free from the SW), (a)
    // has no candidate at all.
    const [sw] = env.ctx.serviceWorkers();
    await sw.evaluate(async (tabId) => {
      await chrome.scripting.executeScript({
        target: { tabId },
        // Also (k)'s "Stop the presses" link: skipped inside its own ticker,
        // but anywhere else on the page a matching name is a candidate.
        func: () => {
          ['ticker-pause', 'carousel-h-pause'].forEach((id) => document.getElementById(id).remove());
          document.querySelector('#link-ticker a:not(.rotating)').remove();
        },
      });
    }, tabId);
    await env.popup.evaluate(() => {
      const field = document.getElementById('auto-update-seconds');
      field.value = '3';
      field.dispatchEvent(new Event('change'));
    });
    await clickAndWait(env, 'run-auto-update', /^auto-update: \d+ findings/, 20000);
    const f2 = await storedFindings(env, tabId, 'auto-update');
    const a2 = (f2.find((x) => x.selector === '#carousel-a' && x.wcag === '2.2.2') || {}).details || '';
    check('[auto-update] (a) with no Pause anywhere: no control found, asks about the essential exception', /No control to pause, stop, or hide it/.test(a2) && /essential exception/.test(a2), a2);
    await page.close();
  }
  // A page with no changes: no findings, and the status says how long it watched.
  {
    const { page, tabId } = await openFixture(env, 'tiny-targets.html', 500);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await clickAndWait(env, 'run-auto-update', /^auto-update: \d+ findings/, 20000);
    const status = await env.popup.evaluate(() => document.getElementById('status').textContent);
    const f = await storedFindings(env, tabId, 'auto-update');
    check('[auto-update] static page: no findings, status says it watched 3 seconds', f.length === 0 && status === 'auto-update: 0 findings (watched 3 seconds)', `${status} ${JSON.stringify(f)}`);

    // Reduced motion on, and a key press during the watch: one page note
    // names both.
    await env.popup.evaluate((tabId) => chrome.runtime.sendMessage({ type: 'setMediaFeature', feature: 'prefers-reduced-motion', value: 'reduce', tabId }), tabId);
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    await env.popup.click('#run-auto-update');
    await autoUpdateMarker(page, 'watching');
    await page.keyboard.press('Shift');
    await env.popup.waitForFunction(() => /^auto-update: \d+ findings/.test(document.getElementById('status').textContent), null, { timeout: 20000 });
    const g = await storedFindings(env, tabId, 'auto-update');
    const note = (g.find((x) => x.selector === '(page)') || {}).details || '';
    check('[auto-update] page note: reduced motion was on, and user input was seen', g.length === 1 && /Reduced-motion emulation was on/.test(note) && /User input .* happened 1 time/.test(note), JSON.stringify(g));
    await env.popup.evaluate((tabId) => chrome.runtime.sendMessage({ type: 'setMediaFeature', feature: 'prefers-reduced-motion', value: null, tabId }), tabId);

    // A reload during the watch must not be reported as a clean page.
    await env.popup.evaluate(() => (document.getElementById('banner').textContent = ''));
    await env.popup.click('#run-auto-update');
    await autoUpdateMarker(page, 'watching');
    await page.reload();
    await env.popup.waitForFunction(() => document.getElementById('run-auto-update').getAttribute('aria-disabled') !== 'true', null, { timeout: 20000 });
    const reloaded = await env.popup.evaluate(() => document.getElementById('banner').textContent);
    check('[auto-update] a reload during the watch says nothing was reported', /navigated or reloaded during the auto-update watch/.test(reloaded), reloaded);

    // A hidden tab during the watch gets a page note (timers slow down).
    // Playwright keeps every page visible, even behind another tab, so the
    // test hides it in the checker's own (isolated) world: an own-property
    // document.hidden plus a visibilitychange event. It hides the tab before
    // Run, so the hidden time starts with the watch whatever the start delay,
    // and shows it again 1.5 s after the watch starts.
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    const [swHide] = env.ctx.serviceWorkers();
    const setHidden = (hidden) =>
      swHide.evaluate(async ({ tabId, hidden }) => {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: (h) => {
            if (h) Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
            else delete document.hidden;
            document.dispatchEvent(new Event('visibilitychange'));
          },
          args: [hidden],
        });
      }, { tabId, hidden });
    await setHidden(true);
    await env.popup.click('#run-auto-update');
    await autoUpdateMarker(page, 'watching');
    await sleep(1500);
    await setHidden(false);
    await env.popup.waitForFunction(() => /^auto-update: \d+ findings/.test(document.getElementById('status').textContent), null, { timeout: 20000 });
    const hiddenNote = ((await storedFindings(env, tabId, 'auto-update')).find((x) => x.selector === '(page)') || {}).details || '';
    check('[auto-update] a tab hidden during the watch gets a page note', /The tab was hidden for [123] of the 3 seconds/.test(hiddenNote), hiddenNote);

    // exec calls only a page object's own function properties.
    const bad = await env.popup.evaluate((tabId) => chrome.runtime.sendMessage({ type: 'exec', tabId, global: '__a11yCheckers', method: 'constructor', args: [] }), tabId);
    check('[exec] an inherited name (constructor) is refused with a clear error', bad && !bad.ok && /not a page method/.test(bad.error), JSON.stringify(bad));
    // A checker that throws is reported, not read as a clean "0 findings"
    // (executeScript itself returns null for a thrown error).
    const thrown = await env.popup.evaluate((tabId) => chrome.runtime.sendMessage({ type: 'exec', tabId, global: '__a11yCheckers', method: 'autoUpdate', args: [{ action: 'bogus' }] }), tabId);
    check('[exec] a checker that throws fails the call with its message', thrown && !thrown.ok && /Unknown autoUpdate action/.test(thrown.error), JSON.stringify(thrown));
    await page.close();
  }
  // The action popup closes when the tester clicks the page, which kills its
  // countdown. The page keeps watching; the next popup picks the watch up.
  {
    const { page, tabId } = await openFixture(env, 'auto-update.html', 500);
    const popupUrl = env.popup.url();
    const marker = () => page.evaluate(() => document.documentElement.dataset.a11yAutoUpdate || null);
    // (1) Reopened while the watch still runs: resumes the countdown.
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    await env.popup.click('#run-auto-update');
    check('[auto-update] the page marks a running watch', await autoUpdateMarker(page, 'watching'), String(await marker()));
    await env.popup.goto('about:blank'); // the popup closes
    await env.popup.goto(popupUrl);
    await env.popup.waitForFunction(() => /^auto-update: \d+ findings/.test(document.getElementById('status').textContent), null, { timeout: 20000 });
    const resumed = await storedFindings(env, tabId, 'auto-update');
    check('[auto-update] a reopened popup resumes the running watch and collects it', severityFor(resumed, '#carousel-a', '2.2.2') === 'warn', JSON.stringify(resumed.map((x) => [x.wcag, x.severity, x.selector])));
    check('[auto-update] collect removes the page marker', (await marker()) === null, String(await marker()));
    // (2) Reopened after the watch ended: collects at once.
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.click('#run-auto-update');
    await autoUpdateMarker(page, 'watching');
    await env.popup.goto('about:blank');
    check('[auto-update] the page marks a finished, uncollected watch', await autoUpdateMarker(page, 'done', 15000), String(await marker()));
    await env.popup.goto(popupUrl);
    await env.popup.waitForFunction(() => /^auto-update: \d+ findings/.test(document.getElementById('status').textContent), null, { timeout: 10000 });
    const late = await storedFindings(env, tabId, 'auto-update');
    check('[auto-update] a popup opened after the watch ended collects it', severityFor(late, '#carousel-a', '2.2.2') === 'warn', JSON.stringify(late.map((x) => [x.wcag, x.severity, x.selector])));
    await page.close();
  }
  // Batch runs it (first in the registry).
  {
    const { page, tabId } = await openFixture(env, 'auto-update.html', 500);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => {
      for (const b of document.querySelectorAll('.batch-select')) b.checked = b.dataset.batchId === 'auto-update' || b.dataset.batchId === 'motion';
    });
    await clickAndWait(env, 'run-selected', /^Batch complete/, 30000);
    const bf = await storedFindings(env, tabId, 'auto-update');
    check('[batch] Run selected runs the auto-update checker', severityFor(bf, '#carousel-a', '2.2.2') === 'warn', JSON.stringify(bf.map((x) => [x.wcag, x.severity, x.selector])));
    await page.close();
  }
  await env.ctx.close();
}

// ============ #20: keyboard access scan (2.1.1 / TT 4.A) + focus locator ============
async function keyboardSection() {
  const env = await launch('no-user-gesture-required');
  {
    const { page, tabId } = await openFixture(env, 'keyboard-access.html', 800);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await clickAndWait(env, 'run-keyboard-access', /^keyboard-access: \d+ findings/);
    const f = await storedFindings(env, tabId, 'keyboard-access');
    for (const e of await expectations(env, tabId)) {
      const got = severityFor(f, e.sel, '2.1.1');
      check(`[keyboard-access] keyboard-access.html #${e.id} → ${e.expect}`, got === e.expect, `got ${got}; findings: ${JSON.stringify(f.map((x) => [x.severity, x.selector, x.details.slice(0, 90)]))}`);
    }
    const shadow = severityFor(f, '#shadow-host >>> #shadow-span', '2.1.1');
    check('[keyboard-access] span role=button in an open shadow root → review', shadow === 'review', `got ${shadow}`);
    const inertShadow = severityFor(f, '#inert-host >>> #inert-span', '2.1.1');
    check('[keyboard-access] span role=button in a shadow root under an inert host → pass', inertShadow === 'pass', `got ${inertShadow}`);
    check('[keyboard-access] every finding is 2.1.1 review', f.length > 0 && f.every((x) => x.wcag === '2.1.1' && x.severity === 'review'), JSON.stringify(f.map((x) => [x.wcag, x.severity])));
    const listenerDiv = f.find((x) => x.selector === '#listener-div');
    check('[keyboard-access] #listener-div found through its CDP click listener', !!listenerDiv && /a click listener/.test(listenerDiv.details), JSON.stringify(listenerDiv));
    check('[keyboard-access] no "(page)" note: click listeners were read', !f.some((x) => x.selector === '(page)'), JSON.stringify(f.filter((x) => x.selector === '(page)')));
    const state = await env.popup.evaluate(
      async (tabId) => (await chrome.storage.session.get(`tab:${tabId}`))[`tab:${tabId}`] || null,
      tabId
    );
    check('[keyboard-access] extension detached after reading listeners', !state || !state.attached, JSON.stringify(state));

    // Debugger holds: a listener read during a hover probe must not detach
    // the probe's session; the probe's 'end' detaches.
    const held = await env.popup.evaluate(async (tabId) => {
      const tabState = async () => ((await chrome.storage.session.get(`tab:${tabId}`))[`tab:${tabId}`] || {}).attached === true;
      const start = await chrome.runtime.sendMessage({ type: 'hoverProbe', action: 'start', tabId });
      const read = await chrome.runtime.sendMessage({ type: 'clickListeners', tabId });
      const duringProbe = await tabState();
      await chrome.runtime.sendMessage({ type: 'hoverProbe', action: 'end', tabId });
      return { start: start.ok, read: read.ok, duringProbe, afterEnd: await tabState() };
    }, tabId);
    check('[keyboard-access] listener read keeps a running hover probe attached', held.start && held.read && held.duringProbe, JSON.stringify(held));
    check('[keyboard-access] hover probe end then detaches', !held.afterEnd, JSON.stringify(held));

    // Turning the last emulation toggle off during a hold must not detach.
    const toggled = await env.popup.evaluate(async (tabId) => {
      const tabState = async () => ((await chrome.storage.session.get(`tab:${tabId}`))[`tab:${tabId}`] || {}).attached === true;
      const send = (m) => chrome.runtime.sendMessage({ ...m, tabId });
      await send({ type: 'hoverProbe', action: 'start' });
      await send({ type: 'setMediaFeature', feature: 'prefers-reduced-motion', value: 'reduce' });
      const off = await send({ type: 'setMediaFeature', feature: 'prefers-reduced-motion', value: null });
      const duringHold = await tabState();
      await send({ type: 'hoverProbe', action: 'end' });
      return { offOk: off.ok, duringHold, afterEnd: await tabState() };
    }, tabId);
    check('[holds] last emulation toggle off during a hover probe keeps it attached', toggled.offOk && toggled.duringHold, JSON.stringify(toggled));
    check('[holds] hover probe end then detaches (emulation all off)', !toggled.afterEnd, JSON.stringify(toggled));

    // An orphaned hover hold (popup closed before 'end') lapses after 15 s
    // with no hover message, so turning emulation off then detaches.
    const orphan = await env.popup.evaluate(async (tabId) => {
      const tabState = async () => ((await chrome.storage.session.get(`tab:${tabId}`))[`tab:${tabId}`] || {}).attached === true;
      const send = (m) => chrome.runtime.sendMessage({ ...m, tabId });
      await send({ type: 'hoverProbe', action: 'start' }); // never ended
      await send({ type: 'setMediaFeature', feature: 'prefers-reduced-motion', value: 'reduce' });
      await new Promise((r) => setTimeout(r, 16000));
      await send({ type: 'setMediaFeature', feature: 'prefers-reduced-motion', value: null });
      const afterOff = await tabState();
      // The lapsed hold must not survive into the next probe: a second probe
      // run to 'end' (emulation off) detaches.
      await send({ type: 'hoverProbe', action: 'start' });
      const duringSecond = await tabState();
      await send({ type: 'hoverProbe', action: 'end' });
      return { afterOff, duringSecond, afterSecondEnd: await tabState() };
    }, tabId);
    check('[holds] orphaned hover hold lapses; emulation off then detaches', !orphan.afterOff, JSON.stringify(orphan));
    check('[holds] a probe after a lapsed one detaches at its end', orphan.duringSecond && !orphan.afterSecondEnd, JSON.stringify(orphan));

    // The outline:none button is a 2.4.7 problem for Focus visibility, not 2.1.1.
    await clickAndWait(env, 'run-focus', /^focus-visibility: \d+ findings/);
    const fv = await storedFindings(env, tabId, 'focus-visibility');
    const got = severityFor(fv, '#no-outline', '2.4.7');
    check('[focus-visibility] keyboard-access.html #no-outline → 2.4.7 fail', got === 'fail', `got ${got}`);

    // Batch runs the scan.
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => {
      for (const b of document.querySelectorAll('.batch-select')) b.checked = b.dataset.batchId === 'keyboard-access';
    });
    await clickAndWait(env, 'run-selected', /^Batch complete/);
    const bf = await storedFindings(env, tabId, 'keyboard-access');
    check('[batch] Run selected runs the keyboard access scan', bf.some((x) => x.selector === '#click-div'), JSON.stringify(bf.map((x) => x.selector)));
    await page.close();
  }

  // Focus locator: real Tab / Shift+Tab presses; the locator must follow
  // focus into the shadow root and the same-origin iframe, and grade the
  // page's own indicator per data-expect-focus.
  {
    const { page, tabId } = await openFixture(env, 'keyboard-access.html', 800);
    // The element the page really focused, as the locator's selector would
    // name it (selector.js is id-first; every tab stop has an id).
    const realFocus = () =>
      page.evaluate(() => {
        let doc = document;
        for (;;) {
          let a = doc.activeElement;
          const chain = [];
          while (a && a.shadowRoot && a.shadowRoot.activeElement) {
            chain.push(a);
            a = a.shadowRoot.activeElement;
          }
          if (a && a.tagName === 'IFRAME' && a.contentDocument) {
            doc = a.contentDocument;
            continue;
          }
          const leaf = a;
          return {
            sel: [...chain, leaf].map((e) => `#${e.id}`).join(' >>> '),
            expect: leaf.getAttribute('data-expect-focus'),
          };
        }
      });
    const locator = () =>
      page.evaluate(() => {
        const l = document.getElementById('__a11y-focus-locator');
        if (!l) return null;
        const r = l.firstChild.getBoundingClientRect();
        return { ...l.dataset, box: { x: r.x, y: r.y, w: r.width, h: r.height } };
      });
    const pageRect = (sel) =>
      page.evaluate((sel) => {
        if (sel === '#frame-btn') {
          const fr = document.getElementById('frame');
          const o = fr.getBoundingClientRect();
          const r = fr.contentDocument.getElementById('frame-btn').getBoundingClientRect();
          return { x: o.x + fr.clientLeft + r.x, y: o.y + fr.clientTop + r.y };
        }
        const r = document.getElementById('shadow-host').shadowRoot.getElementById('shadow-btn').getBoundingClientRect();
        return { x: r.x, y: r.y };
      }, sel);

    await page.keyboard.press('Tab'); // #offscreen, before the locator starts
    await sleep(200);
    const before = await realFocus();
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    await env.popup.click('#toggle-focus-locator');
    await env.popup.waitForFunction(() => /focus locator: on/.test(document.getElementById('status').textContent));
    await sleep(400);
    const after = await realFocus();
    check('[locator] starting it does not move focus', before.sel === after.sel && after.sel === '#offscreen', `${before.sel} → ${after.sel}`);
    let loc = await locator();
    check('[locator] off-screen skip link → hidden (4.D, not 4.A)', loc && loc.target === '#offscreen' && loc.verdict === 'hidden', JSON.stringify(loc));
    // The fixture has `::backdrop { background: rgba(0,0,0,.5) }`; the
    // locator's top-layer box must not take it and dim the page.
    const backdrop = await page.evaluate(() => {
      const cs = getComputedStyle(document.getElementById('__a11y-focus-locator'), '::backdrop');
      return { display: cs.display, background: cs.backgroundColor };
    });
    check('[locator] page ::backdrop rule does not dim the page', backdrop.display === 'none' || backdrop.background === 'rgba(0, 0, 0, 0)', JSON.stringify(backdrop));

    // Every element with a locator expectation, so a fixture change that
    // drops one from the Tab walk fails instead of skipping its check.
    const expectFocus = await page.evaluate(() => [...document.querySelectorAll('[data-expect-focus]')].map((e) => `#${e.id}`));
    const visited = ['#offscreen'];
    const step = async (key) => {
      await page.keyboard.press(key);
      await sleep(300);
      const real = await realFocus();
      loc = await locator();
      visited.push(real.sel);
      check(`[locator] ${key} → ${real.sel} tracked`, !!loc && loc.target === real.sel, `locator ${JSON.stringify(loc)}`);
      if (real.expect) {
        check(`[locator] ${real.sel} verdict → ${real.expect}`, loc && loc.verdict === real.expect, `got ${loc && loc.verdict}`);
      }
      if (real.sel === '#frame-btn' || real.sel === '#shadow-host >>> #shadow-btn') {
        const r = await pageRect(real.sel);
        // Box = element rect grown by GAP (4) + border (3) on each side.
        const ok = Math.abs(loc.box.x + 7 - r.x) < 2 && Math.abs(loc.box.y + 7 - r.y) < 2;
        check(`[locator] box drawn on ${real.sel}`, ok, `box ${JSON.stringify(loc.box)} vs element ${JSON.stringify(r)}`);
      }
    };
    for (let i = 0; i < 11; i++) await step('Tab');
    for (let i = 0; i < 3; i++) await step('Shift+Tab');
    check('[locator] walk reached the shadow-root and iframe buttons', visited.includes('#shadow-host >>> #shadow-btn') && visited.includes('#frame-btn'), JSON.stringify(visited));
    const missed = expectFocus.filter((sel) => !visited.includes(sel));
    check(`[locator] walk visited all ${expectFocus.length} data-expect-focus elements`, expectFocus.length >= 5 && !missed.length, `missed ${JSON.stringify(missed)}`);
    // A button added after the start gets its baseline when it is inserted,
    // so its first verdict is a real one ('none'), not 'unknown'.
    await page.evaluate(() => {
      const b = document.createElement('button');
      b.id = 'late-btn';
      b.type = 'button';
      b.textContent = 'Added later';
      b.style.outline = 'none';
      b.setAttribute('data-expect-focus', 'none');
      document.getElementById('agree').after(b);
    });
    await sleep(200);
    await step('Tab');
    check('[locator] Tab reached the button added after the start', visited[visited.length - 1] === '#late-btn', JSON.stringify(visited.slice(-1)));

    // The popup re-syncs its button label from the page marker.
    await env.popup.reload();
    await env.popup.waitForFunction(() => document.getElementById('toggle-focus-locator').textContent === 'Stop locator', null, { timeout: 20000 }).catch(() => {});
    const label = await env.popup.evaluate(() => document.getElementById('toggle-focus-locator').textContent);
    check('[locator] reopened popup shows "Stop locator"', label === 'Stop locator', label);

    // Turning it off removes everything it added, and it stays gone on Tab.
    // The label is made stale first ("Start" while the locator runs, as when
    // the side panel stopped and restarted it): the toggle must ask the page.
    await env.popup.evaluate(() => {
      document.getElementById('status').textContent = '';
      document.getElementById('toggle-focus-locator').textContent = 'Start locator';
    });
    await env.popup.click('#toggle-focus-locator');
    await env.popup.waitForFunction(() => /focus locator: off/.test(document.getElementById('status').textContent));
    await page.keyboard.press('Tab');
    await sleep(300);
    const leftovers = await page.evaluate(() => ({
      layer: !!document.getElementById('__a11y-focus-locator'),
      marker: document.documentElement.hasAttribute('data-a11y-focus-locator'),
      ids: [...document.querySelectorAll('[id^="__a11y"]')].map((e) => e.id),
    }));
    check('[locator] stop removes the layer and the marker', !leftovers.layer && !leftovers.marker, JSON.stringify(leftovers));

    // Clear all checkers also stops it.
    await env.popup.click('#toggle-focus-locator');
    await env.popup.waitForFunction(() => /focus locator: on/.test(document.getElementById('status').textContent));
    await clickAndWait(env, 'clear-all-checkers', /^Cleared/);
    await sleep(200);
    const cleared = await page.evaluate(() => !document.getElementById('__a11y-focus-locator') && !document.documentElement.hasAttribute('data-a11y-focus-locator'));
    const label2 = await env.popup.evaluate(() => document.getElementById('toggle-focus-locator').textContent);
    check('[locator] Clear all checkers stops the locator', cleared && label2 === 'Start locator', `${cleared} ${label2}`);
    await page.close();
  }
  await env.ctx.close();
}

// ============ #24: form labels (1.3.1 / TT 5.C) ============
async function formLabelsSection() {
  const env = await launch('no-user-gesture-required');
  {
    const f = await assertPage(env, '[form-labels]', 'form-labels.html', {
      tool: 'form-labels', buttonId: 'run-form-labels', wcag: '1.3.1', waitMs: 500,
    });
    const det = (sel) => (f.find((x) => x.selector === sel) || {}).details || '';
    const qty = det('#qty-a');
    check('[form-labels] repeated "Quantity": row and column headers listed for each field', /"Widget A"/.test(qty) && /"Widget B"/.test(qty) && /column header "Quantity"/.test(qty) && !/Nothing tells/.test(qty), qty);
    check('[form-labels] table with no th: the finding says nothing tells the fields apart', /Nothing tells/.test(det('#qty-plain-a')), det('#qty-plain-a'));
    check('[form-labels] group with aria-describedby quotes the description', /Do you want the newsletter/.test(det('#newsletter-yes')), det('#newsletter-yes'));
    check('[form-labels] bulk-select checkboxes with row headers: review, headers named', /Every member is in a table cell with headers/.test(det('#order-1001')), det('#order-1001'));
    check('[form-labels] aria-labelledby that joins the question: review, name quoted', /joins more than one element \("How do you want to pay\? Card"\)/.test(det('#pay-card')), det('#pay-card'));
    check('[form-labels] every finding is 1.3.1', f.length > 0 && f.every((x) => x.wcag === '1.3.1'), JSON.stringify(f.map((x) => x.wcag)));
  }
  {
    const { page, tabId } = await openFixture(env, 'form-labels.html', 500);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => {
      for (const b of document.querySelectorAll('.batch-select')) b.checked = b.dataset.batchId === 'form-labels';
    });
    await clickAndWait(env, 'run-selected', /^Batch complete/);
    const bf = await storedFindings(env, tabId, 'form-labels');
    check('[batch] Run selected runs the form labels checker', severityFor(bf, '#contact-email', '1.3.1') === 'fail', JSON.stringify(bf.map((x) => [x.severity, x.selector])));
    await page.close();
  }
  await env.ctx.close();
}

// ============ #27: tables (1.3.1 / TT section 14) ============
// data-expect = the table's finding with the tool's guess;
// data-expect-class = the guess; data-expect-chrome = Chrome's role;
// data-expect-confirmed-data / -layout = the finding after the tester's
// choice; data-expect-headers = a cell's headers ("|"-joined, any order).
async function tablesSection() {
  const env = await launch('no-user-gesture-required');
  {
    const { page, tabId } = await openFixture(env, 'tables.html', 800);
    await env.popup.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('tableClass:')));
    });
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    const attrs = await env.popup.evaluate(async (tabId) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['checkers/lib/selector.js'] });
      const [r] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => ({
          tables: [...document.querySelectorAll('[data-expect-class]')].map((el) => ({
            id: el.id,
            sel: globalThis.__a11ySelector(el),
            cls: el.dataset.expectClass,
            chrome: el.dataset.expectChrome || null,
            asData: el.dataset.expectConfirmedData || null,
            asLayout: el.dataset.expectConfirmedLayout || null,
          })),
          cells: [...document.querySelectorAll('[data-expect-headers]')].map((el) => ({
            sel: globalThis.__a11ySelector(el),
            want: el.dataset.expectHeaders.split('|').sort().join('|'),
          })),
        }),
      });
      return r.result;
    }, tabId);
    const sessionTables = () => env.popup.evaluate(async (k) => ((await chrome.storage.session.get(k))[k] || {}).tables || [], `tables:${tabId}`);
    const runTables = async () => {
      await clickAndWait(env, 'run-tables', /^tables: \d+ findings/);
      return storedFindings(env, tabId, 'tables');
    };

    let f = await runTables();
    const exps = await expectations(env, tabId);
    for (const e of exps) {
      const got = severityFor(f, e.sel, '1.3.1');
      check(`[tables] #${e.id} → ${e.expect}`, got === e.expect, `got ${got}; ${JSON.stringify(f.filter((x) => x.selector === e.sel).map((x) => x.details))}`);
    }
    let list = await sessionTables();
    for (const t of attrs.tables) {
      const s = list.find((x) => !x.frame && x.selector === t.sel);
      check(`[tables] #${t.id} guessed ${t.cls}`, s && s.cls === t.cls, s ? `${s.cls}; data: ${s.signals.data.join(', ')}; layout: ${s.signals.layout.join(', ')}` : 'not in the list');
      if (t.chrome) check(`[tables] #${t.id} Chrome role ${t.chrome}`, s && s.chrome.status === 'ok' && s.chrome.role === t.chrome, JSON.stringify(s && s.chrome));
    }
    check('[tables] the hidden table is not listed', !list.some((x) => x.selector === '#hidden-table'), JSON.stringify(list.map((x) => x.selector)));
    const framed = list.find((x) => x.frame && x.selector === '#frame-noth' && x.label === 'Frame 1 T1');
    check('[tables] the table in the iframe is listed, guessed data, Chrome not read', framed && framed.cls === 'data' && framed.chrome.status === 'frame', JSON.stringify(list.filter((x) => x.frame)));
    const labels = list.map((x) => x.label);
    check('[tables] a second iframe gets its own label, and no two labels are the same', labels.includes('Frame 2 T1') && new Set(labels).size === labels.length, JSON.stringify(labels));
    check('[tables] the table in the iframe gets a review (no headers)', severityFor(f, '#frame-noth', '1.3.1') === 'review', JSON.stringify(f.map((x) => [x.severity, x.selector])));
    check('[tables] no page note when Chrome roles were read', !f.some((x) => x.selector === '(page)'), JSON.stringify(f.filter((x) => x.selector === '(page)')));

    // Header association (the HTML header algorithm), read through the exec route.
    for (const c of attrs.cells) {
      const res = await env.popup.evaluate(
        async ({ tabId, sel }) => chrome.runtime.sendMessage({ type: 'exec', tabId, global: '__a11yCheckers', method: 'tables', args: [{ action: 'headers', selector: sel }] }),
        { tabId, sel: c.sel }
      );
      const top = res && res.ok && res.results.find((r) => r.frameId === 0);
      const got = top && top.result ? top.result.headers.map((h) => h.text).sort().join('|') : null;
      check(`[tables] headers of ${c.sel} = ${c.want}`, got === c.want, `got ${got}`);
    }

    // Overlay: drawn by Run, in its own layer that Clear overlays leaves alone.
    const overlay = () =>
      page.evaluate(() => {
        const layer = document.getElementById('__a11y-tables');
        if (!layer) return null;
        const boxes = [...layer.querySelectorAll('[data-key]')];
        return {
          count: Number(layer.dataset.count),
          marker: document.documentElement.dataset.a11yTables || null,
          kinds: [...new Set([...layer.querySelectorAll('[data-kind]')].map((b) => b.dataset.kind))].sort().join(','),
          boxes: boxes.map((b) => ({ key: b.dataset.key, cls: b.dataset.cls, confirmed: b.dataset.confirmed })),
        };
      });
    const boxFor = (o, sel) => o && o.boxes.find((b) => b.key.endsWith(`|${sel}`));
    let o = await overlay();
    const topCount = list.filter((x) => !x.frame).length;
    check('[tables] Run draws the overlay: one box per top-frame table, marker on', o && o.count === topCount && o.boxes.length === topCount && o.marker === 'on', JSON.stringify(o && { count: o.count, boxes: o.boxes.length, topCount, marker: o.marker }));
    check('[tables] the overlay colors column headers, row headers and headers with neither', o && o.kinds === 'col,none,row', o && o.kinds);
    check('[tables] the overlay box of #noth-plain says unsure', boxFor(o, '#noth-plain') && boxFor(o, '#noth-plain').cls === 'unsure', JSON.stringify(boxFor(o, '#noth-plain')));
    check('[tables] the toggle reads Hide overlay', (await env.popup.evaluate(() => document.getElementById('toggle-tables-overlay').textContent)) === 'Hide overlay');
    await env.popup.click('#clear-overlays');
    await sleep(500);
    check('[tables] Clear overlays leaves the tables overlay', !!(await overlay()));
    const dbgState = await env.popup.evaluate(async (k) => (await chrome.storage.session.get(k))[k] || null, `tab:${tabId}`);
    check('[tables] the debugger is detached after the read', !dbgState || !dbgState.attached, JSON.stringify(dbgState));

    // The tester's choice: Data on #noth-plain, Layout on #layout-th.
    const choose = async (sel, value) => {
      await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
      await env.popup.click(`#tables-list input[data-key$="|${sel}"][value="${value}"]`);
      await env.popup.waitForFunction(() => /^tables: saved/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
      return storedFindings(env, tabId, 'tables');
    };
    for (const t of attrs.tables.filter((x) => x.asData || x.asLayout)) {
      const value = t.asData ? 'data' : 'layout';
      f = await choose(t.sel, value);
      const want = t.asData || t.asLayout;
      check(`[tables] #${t.id} chosen as ${value} → ${want}`, severityFor(f, t.sel, '1.3.1') === want, JSON.stringify(f.filter((x) => x.selector === t.sel).map((x) => x.details)));
    }
    const focused = await env.popup.evaluate(() => {
      const a = document.activeElement;
      return a && a.type === 'radio' ? `${a.dataset.key.split('|').pop()}=${a.value}` : a && a.tagName;
    });
    check('[tables] focus stays on the radio button that was changed', focused === '#layout-th=layout', focused);
    o = await overlay();
    check('[tables] the overlay redraws with the choice', boxFor(o, '#noth-plain') && boxFor(o, '#noth-plain').cls === 'data' && boxFor(o, '#noth-plain').confirmed === 'yes', JSON.stringify(boxFor(o, '#noth-plain')));
    const details = (f.find((x) => x.selector === '#noth-plain') || {}).details || '';
    check('[tables] the confirmed data table names Chrome\'s LayoutTable role', /your choice/.test(details) && /LayoutTable/.test(details), details);

    // The choice stays after a reload of the page and the popup.
    await page.reload();
    await sleep(800);
    await env.popup.reload();
    await env.popup.waitForFunction(() => document.getElementById('report-summary'));
    await sleep(300);
    f = await runTables();
    check('[tables] the choice stays after a reload', severityFor(f, '#noth-plain', '1.3.1') === 'fail', JSON.stringify(f.map((x) => [x.severity, x.selector])));
    list = await sessionTables();
    const kept = list.find((x) => x.selector === '#noth-plain');
    check('[tables] the list shows the saved choice', kept && kept.confirmed === 'data' && (await env.popup.evaluate(() => document.querySelector('#tables-list input[data-key$="|#noth-plain"][value="data"]').checked)), JSON.stringify(kept));
    f = await choose('#noth-plain', 'auto');
    check("[tables] Tool's guess removes the choice", severityFor(f, '#noth-plain', '1.3.1') === 'review', JSON.stringify(f.filter((x) => x.selector === '#noth-plain')));

    // Hide removes the overlay; a batch run scans without drawing one.
    await clickAndWait(env, 'toggle-tables-overlay', /^tables: overlay off/);
    o = await overlay();
    check('[tables] Hide overlay removes the layer and the marker', !o && !(await page.evaluate(() => document.documentElement.dataset.a11yTables)), JSON.stringify(o));
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => {
      for (const b of document.querySelectorAll('.batch-select')) b.checked = b.dataset.batchId === 'tables';
    });
    await clickAndWait(env, 'run-selected', /^Batch complete/);
    f = await storedFindings(env, tabId, 'tables');
    check('[batch] Run selected runs the tables checker without an overlay', severityFor(f, '#empty-th', '1.3.1') === 'fail' && !(await overlay()), JSON.stringify(f.map((x) => [x.severity, x.selector])));

    // Clear all checkers removes the overlay and the list.
    await runTables();
    await clickAndWait(env, 'clear-all-checkers', /^Cleared/);
    const panelHidden = await env.popup.evaluate(() => document.getElementById('tables-panel').hidden);
    check('[tables] Clear all checkers removes the overlay and the list', !(await overlay()) && panelHidden, String(panelHidden));
    await env.popup.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('tableClass:')));
    });
    await page.close();
  }
  await env.ctx.close();
}

// ============ CDP helpers in an isolated world (audit 2026-12-10, finding 8) ============
// hostile-dom.html replaces parentNode, children, host, tagName, shadowRoot,
// querySelectorAll, getAttribute and Array.prototype.unshift / includes in
// the main world. The SW's listener-path and table-list helpers run in a CDP
// isolated world, so Keyboard access still finds the click-listener elements
// and Tables still gets Chrome's role for each table.
async function cdpIsolatedSection() {
  const env = await launch('no-user-gesture-required');
  {
    const { page, tabId } = await openFixture(env, 'hostile-dom.html', 800);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    // Read in the isolated world: the page's replacements would break a main-world read.
    const fixture = await env.popup.evaluate(async (tabId) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['checkers/lib/selector.js'] });
      const [r] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => ({
          hostile: document.documentElement.dataset.hostile || null,
          chrome: [...document.querySelectorAll('[data-expect-chrome]')].map((el) => ({ id: el.id, sel: globalThis.__a11ySelector(el), role: el.dataset.expectChrome })),
        }),
      });
      return r.result;
    }, tabId);
    check('[hostile-dom] the page replaced the DOM methods before and after load', fixture.hostile === '2', String(fixture.hostile));
    const exps = await expectations(env, tabId);

    await clickAndWait(env, 'run-keyboard-access', /^keyboard-access: \d+ findings/);
    const kf = await storedFindings(env, tabId, 'keyboard-access');
    for (const e of exps.filter((x) => x.tag !== 'table')) {
      const got = severityFor(kf, e.sel, '2.1.1');
      check(`[hostile-dom] keyboard-access #${e.id} → ${e.expect}`, got === e.expect, `got ${got}; findings: ${JSON.stringify(kf.map((x) => [x.severity, x.selector, x.details.slice(0, 90)]))}`);
    }
    const div = kf.find((x) => x.selector === '#hostile-listener');
    check('[hostile-dom] #hostile-listener found through its CDP click listener', !!div && /a click listener/.test(div.details), JSON.stringify(div));
    const span = kf.find((x) => x.selector === '#hostile-host >>> #hostile-shadow-listener');
    check('[hostile-dom] the span in the open shadow root found through its CDP click listener', !!span && span.severity === 'review' && /a click listener/.test(span.details), JSON.stringify(kf.map((x) => x.selector)));
    check('[hostile-dom] no keyboard-access "(page)" note: the read did not fail (a listener in a frame is skipped)', !kf.some((x) => x.selector === '(page)'), JSON.stringify(kf.filter((x) => x.selector === '(page)')));

    await clickAndWait(env, 'run-tables', /^tables: \d+ findings/);
    const tf = await storedFindings(env, tabId, 'tables');
    for (const e of exps.filter((x) => x.tag === 'table')) {
      const got = severityFor(tf, e.sel, '1.3.1');
      check(`[hostile-dom] tables #${e.id} → ${e.expect}`, got === e.expect, `got ${got}; ${JSON.stringify(tf.filter((x) => x.selector === e.sel).map((x) => x.details))}`);
    }
    const list = await env.popup.evaluate(async (k) => ((await chrome.storage.session.get(k))[k] || {}).tables || [], `tables:${tabId}`);
    for (const t of fixture.chrome) {
      const s = list.find((x) => !x.frame && x.selector === t.sel);
      check(`[hostile-dom] tables #${t.id} Chrome role ${t.role}`, s && s.chrome.status === 'ok' && s.chrome.role === t.role, JSON.stringify(s && s.chrome));
    }
    check('[hostile-dom] no tables "(page)" note', !tf.some((x) => x.selector === '(page)'), JSON.stringify(tf.filter((x) => x.selector === '(page)')));
    const dbgState = await env.popup.evaluate(async (k) => (await chrome.storage.session.get(k))[k] || null, `tab:${tabId}`);
    check('[hostile-dom] the debugger is detached after the reads', !dbgState || !dbgState.attached, JSON.stringify(dbgState));
    await page.close();
  }
  await env.ctx.close();
}

// ============ #29: CSS positioning (1.3.2 / TT 15.B) ============
// data-expect = review (shows out of reading order) or pass (no finding).
async function cssPositionSection() {
  const env = await launch('no-user-gesture-required');
  {
    await assertPage(env, '[css-position]', 'css-position.html', { tool: 'css-position', buttonId: 'run-css-position', wcag: '1.3.2', waitMs: 800 });
    const { page, tabId } = await openFixture(env, 'css-position.html', 800);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await clickAndWait(env, 'run-css-position', /^css-position: \d+ findings/);
    let f = await storedFindings(env, tabId, 'css-position');
    check('[css-position] every finding is review', f.length > 0 && f.every((x) => x.severity === 'review'), JSON.stringify(f.map((x) => [x.severity, x.selector])));
    const rr = (f.find((x) => x.selector === '#row-reverse') || {}).details || '';
    check('[css-position] a row-reverse container gives one finding that names the items', f.filter((x) => x.selector === '#row-reverse').length === 1 && /“Second” shows before “First”/.test(rr), rr);
    const status = await env.popup.evaluate(() => document.getElementById('status').textContent);
    check('[css-position] the status says how many moved and how many are out of order', /\d+ moved, \d+ out of reading order/.test(status), status);
    const chat = (f.find((x) => x.selector === '#fixed-chat') || {}).details || '';
    check('[css-position] a bottom-fixed element with a control names the control', /fixed to the bottom or side/.test(chat) && /“Chat with us”/.test(chat), chat);
    // Fixed elements are judged as the page shows at scroll 0, wherever the
    // page is scrolled when the tool runs.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await sleep(300);
    // After a page scroll the outlines still sit on their elements: a normal
    // one reuses its page extent, a fixed one is measured again.
    const follows = await page.evaluate(() => {
      const layer = document.getElementById('__a11y-css-position');
      const on = (sel) => {
        const b = layer && layer.querySelector(`[data-selector="${sel}"]`);
        if (!b) return false;
        const o = b.getBoundingClientRect();
        const r = document.querySelector(sel).getBoundingClientRect();
        return o.left <= r.left + 1 && o.top <= r.top + 1 && o.right >= r.right - 1 && o.bottom >= r.bottom - 1;
      };
      return { gridSwap: on('#grid-swap'), fixedTop: on('#fixed-top') };
    });
    check('[css-position] after a page scroll, outlines follow their elements (normal and fixed)', follows.gridSwap && follows.fixedTop, JSON.stringify(follows));
    await clickAndWait(env, 'run-css-position', /^css-position: \d+ findings/);
    const scrolled = await storedFindings(env, tabId, 'css-position');
    check('[css-position] scrolled to the end: the top-fixed header is still out of order, the note still not',
      severityFor(scrolled, '#fixed-top', '1.3.2') === 'review' && severityFor(scrolled, '#fixed-chat', '1.3.2') === 'review' && severityFor(scrolled, '#fixed-note', '1.3.2') === 'pass',
      JSON.stringify(scrolled.filter((x) => x.selector.startsWith('#fixed')).map((x) => [x.severity, x.selector])));
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(300);
    await clickAndWait(env, 'run-css-position', /^css-position: \d+ findings/);
    f = await storedFindings(env, tabId, 'css-position');

    const overlay = () =>
      page.evaluate(() => {
        const layer = document.getElementById('__a11y-css-position');
        if (!layer) return null;
        const box = (sel) => {
          const b = layer.querySelector(`[data-selector="${sel}"]`);
          return b ? b.getBoundingClientRect().toJSON() : null;
        };
        return {
          count: Number(layer.dataset.count),
          marker: document.documentElement.dataset.a11yCssPosition || null,
          changed: layer.querySelectorAll('[data-order="changed"]').length,
          collapsed: box('#collapsed'),
          img: document.querySelector('#collapsed img').getBoundingClientRect().toJSON(),
        };
      });
    let o = await overlay();
    check('[css-position] Run draws the overlay with the marker on', o && o.count > 0 && o.changed === f.length && o.marker === 'on', JSON.stringify(o && { count: o.count, changed: o.changed, findings: f.length, marker: o.marker }));
    const encloses = (a, b) => a && a.left <= b.left + 1 && a.top <= b.top + 1 && a.right >= b.right - 1 && a.bottom >= b.bottom - 1;
    check('[css-position] the outline of a zero-height wrapper goes around its image', o && encloses(o.collapsed, o.img), JSON.stringify(o && { box: o.collapsed, img: o.img }));
    check('[css-position] the overlay toggle reads Hide overlay', (await env.popup.evaluate(() => document.getElementById('toggle-css-position-overlay').textContent)) === 'Hide overlay');
    await env.popup.click('#clear-overlays');
    await sleep(500);
    check('[css-position] Clear overlays leaves the CSS positioning overlay', !!(await overlay()));

    // Linearize: moved content goes back into the flow, reordering is undone,
    // and Undo puts the page's own values back.
    const layout = () =>
      page.evaluate(() => ({
        price: getComputedStyle(document.getElementById('price')).position,
        aside: getComputedStyle(document.getElementById('aside')).float,
        flex: getComputedStyle(document.getElementById('row-reverse')).flexDirection,
        order: getComputedStyle(document.querySelector('#ordered .first')).order,
        gridInline: document.getElementById('gi-inline').style.gridColumnStart,
        marked: document.querySelectorAll('[data-a11y-linearize]').length,
        marker: document.documentElement.dataset.a11yLinearize || null,
      }));
    await clickAndWait(env, 'toggle-css-linearize', /^css-position: page linearized/);
    let l = await layout();
    check('[css-position] Linearize removes positioning, floats and flex reordering', l.price === 'static' && l.aside === 'none' && l.flex === 'row' && l.order === '0' && l.marked > 0 && l.marker === 'on', JSON.stringify(l));
    check('[css-position] the Linearize button reads Undo linearize', (await env.popup.evaluate(() => document.getElementById('toggle-css-linearize').textContent)) === 'Undo linearize');
    await clickAndWait(env, 'toggle-css-linearize', /^css-position: linearize off/);
    l = await layout();
    check('[css-position] Undo linearize puts the page\'s values back, including a partial inline grid placement', l.price === 'absolute' && l.aside === 'right' && l.flex === 'row-reverse' && l.order === '-1' && l.gridInline === '1' && l.marked === 0 && !l.marker, JSON.stringify(l));
    await clickAndWait(env, 'toggle-css-linearize', /^css-position: page linearized/);
    await clickAndWait(env, 'toggle-css-position-overlay', /^css-position: overlay off/);
    l = await layout();
    check('[css-position] Hide overlay also ends Linearize', !(await overlay()) && l.price === 'absolute' && !l.marker, JSON.stringify(l));

    // A batch run scans without drawing; Clear all removes overlay and linearize.
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => {
      for (const b of document.querySelectorAll('.batch-select')) b.checked = b.dataset.batchId === 'css-position';
    });
    await clickAndWait(env, 'run-selected', /^Batch complete/);
    f = await storedFindings(env, tabId, 'css-position');
    check('[batch] Run selected runs the CSS positioning checker without an overlay', severityFor(f, '#price', '1.3.2') === 'review' && !(await overlay()), JSON.stringify(f.map((x) => [x.severity, x.selector])));
    await clickAndWait(env, 'toggle-css-linearize', /^css-position: page linearized/);
    await clickAndWait(env, 'clear-all-checkers', /^Cleared/);
    l = await layout();
    check('[css-position] Clear all checkers removes the overlay and ends Linearize', !(await overlay()) && l.price === 'absolute' && !l.marker, JSON.stringify(l));
    await page.close();
  }
  await env.ctx.close();
}

// ============ Color contrast (1.4.3 / 1.4.6 / APCA) ============
async function contrastSection() {
  const env = await launch('no-user-gesture-required');
  // The math first, in Node: the library is a classic script with no DOM use
  // on these paths. The APCA values are apca-w3 0.0.98G-4g's (−68.541 is the
  // sample in its README); the same code matched color.js on 2000 random
  // pairs when it was written.
  {
    const ctx = {};
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(REPO, 'checkers', 'lib', 'contrast.js'), 'utf8'), ctx);
    const C = ctx.__a11yContrast;
    const g = (v) => ({ r: v, g: v, b: v, a: 1 });
    const W = g(255);
    const K = g(0);
    const near = (a, b, eps) => Math.abs(a - b) < eps;
    check('[contrast] ratio: black on white is 21:1', near(C.wcagRatio(K, W), 21, 1e-9));
    check('[contrast] ratio: #777 on white is 4.48:1 (fails 4.5:1)', near(C.wcagRatio(g(0x77), W), 4.478, 0.001));
    check('[contrast] ratio: #767676 on white is 4.54:1 (passes)', near(C.wcagRatio(g(0x76), W), 4.542, 0.001));
    check('[contrast] APCA: black on white is Lc 106.04', near(C.apcaLc(K, W), 106.041, 0.001), String(C.apcaLc(K, W)));
    check('[contrast] APCA: white on black is Lc −107.88', near(C.apcaLc(W, K), -107.885, 0.001), String(C.apcaLc(W, K)));
    check('[contrast] APCA: #fff on #888 is Lc −68.541', near(C.apcaLc(W, g(0x88)), -68.541, 0.001), String(C.apcaLc(W, g(0x88))));
    check('[contrast] APCA: #888 on #fff is Lc 63.056', near(C.apcaLc(g(0x88), W), 63.056, 0.001), String(C.apcaLc(g(0x88), W)));
    const lv = (s, w) => C.apcaLevel(s, w).lc;
    check('[contrast] APCA levels: 16/400 → 90, 18/400 → 75, 24/400 → 60, 16/700 → 60, 36/400 → 45, 12/400 → none',
      lv(16, 400) === 90 && lv(18, 400) === 75 && lv(24, 400) === 60 && lv(16, 700) === 60 && lv(36, 400) === 45 && lv(12, 400) === null,
      JSON.stringify([lv(16, 400), lv(18, 400), lv(24, 400), lv(16, 700), lv(36, 400), lv(12, 400)]));
    check('[contrast] large text: 24px, or 14pt (18.6667px) bold; not 18.66px bold',
      C.isLargeText(24, 400) && C.isLargeText((14 * 4) / 3, 700) && C.isLargeText(18.6667, 700) &&
        !C.isLargeText(18.66, 700) && !C.isLargeText(18, 700) && !C.isLargeText(23.9, 400));
    check('[contrast] APCA levels: 24/200 → 90 (the thin-font entry), 20/200 → none',
      C.apcaLevel(24, 200).lc === 90 && C.apcaLevel(20, 200).lc === null, JSON.stringify([C.apcaLevel(24, 200), C.apcaLevel(20, 200)]));
    const a = C.blend({ r: 0, g: 0, b: 0, a: 0.4 }, W);
    check('[contrast] blend: black at 40% on white is #999999', C.hex(a) === '#999999', C.hex(a));
  }

  // The page, with all three checks on (set before openFixture reloads the
  // popup, so the checkboxes show it).
  {
    await env.popup.evaluate(() => chrome.storage.local.set({ contrastChecks: { aa: true, aaa: true, apca: true } }));
    let { page, tabId } = await openFixture(env, 'contrast.html', 800);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    // The popup fills the checkboxes after its start-up refresh, so wait for it.
    const shown = await env.popup
      .waitForFunction(() => ['contrast-aa', 'contrast-aaa', 'contrast-apca'].every((id) => document.getElementById(id).checked), null, { timeout: 10000 })
      .then(() => true, () => false);
    check('[contrast] the three checkboxes show the stored choice', shown);
    await clickAndWait(env, 'run-contrast', /^contrast: \d+ findings/);
    let f = await storedFindings(env, tabId, 'contrast');
    const dump = (list) => JSON.stringify(list.map((x) => [x.wcag, x.severity, x.selector]));
    for (const [attr, wcag] of [[null, '1.4.3'], ['data-expect-aaa', '1.4.6'], ['data-expect-apca', 'APCA']]) {
      for (const e of await expectations(env, tabId, attr)) {
        const got = severityFor(f, e.sel, wcag);
        check(`[contrast] contrast.html #${e.id} ${wcag} → ${e.expect}`, got === e.expect, `got ${got}; ${dump(f.filter((x) => x.selector === e.sel))}`);
      }
    }
    check('[contrast] text in an open shadow root fails 1.4.3',
      f.some((x) => x.selector.startsWith('#shadow-host >>> ') && x.wcag === '1.4.3' && x.severity === 'fail'), dump(f));
    check('[contrast] text in a frame fails 1.4.3',
      f.some((x) => x.selector === '#frame-text' && x.wcag === '1.4.3' && x.severity === 'fail'), dump(f));
    // A frame with no background: ONE (page) review for the frame, not a
    // review per text; the table still lists the element, marked '?'.
    const pageNotes = f.filter((x) => x.selector === '(page)');
    check('[contrast] a frame with no background gives one (page) review, not one per text',
      pageNotes.length === 1 && pageNotes[0].wcag === '1.4.3' && pageNotes[0].severity === 'review' && /no background/.test(pageNotes[0].details) &&
        !f.some((x) => x.selector === '#frame-bare-text'),
      dump([...pageNotes, ...f.filter((x) => x.selector === '#frame-bare-text')]));
    const bareRow = (await env.popup.evaluate(async (k) => ((await chrome.storage.session.get(k))[k] || {}).items || [], `contrast:${tabId}`))
      .find((it) => it.selector === '#frame-bare-text');
    check('[contrast] the table lists the bare frame\'s text, marked unsure', !!bareRow && bareRow.unsure === true, JSON.stringify(bareRow));
    check('[contrast] a review case gives ONE finding (on 1.4.3), not one per check',
      f.filter((x) => x.selector === '#gradient').length === 1, dump(f.filter((x) => x.selector === '#gradient')));
    check('[contrast] the report keeps the existing CSV columns', f.every((x) => Object.keys(x).sort().join() === 'details,selector,severity,snippet,status,timestamp,tool,url,wcag'), Object.keys(f[0] || {}).join());
    // A password field's value attribute never reaches a snippet (shared
    // findings.js), and the table shows it masked.
    const pw = f.filter((x) => x.selector === '#pw');
    check('[contrast] a password field is reported with its value redacted',
      pw.length > 0 && pw.every((x) => !x.snippet.includes('secret-value-123') && /value="•••"/.test(x.snippet)) &&
        !JSON.stringify(f).includes('secret-value-123'),
      JSON.stringify(pw.map((x) => x.snippet)));

    // The popup's table: one row per element with a problem, a column per check.
    const table = await env.popup.evaluate(() => ({
      hidden: document.getElementById('contrast-panel').hidden,
      head: [...document.querySelectorAll('#contrast-head th')].map((th) => th.textContent),
      rows: document.querySelectorAll('#contrast-rows tr').length,
      rowHeaders: [...document.querySelectorAll('#contrast-rows tr > th[scope="row"]')].length,
      shows: [...document.querySelectorAll('#contrast-rows .contrast-reveal')].length,
    }));
    const items = await env.popup.evaluate(async (k) => ((await chrome.storage.session.get(k))[k] || {}).items || [], `contrast:${tabId}`);
    const pwRow = items.find((it) => it.selector === '#pw');
    const tableText = await env.popup.evaluate(() => document.getElementById('contrast-table').textContent);
    check('[contrast] the stored table and the popup table show the password masked',
      !!pwRow && pwRow.text === '•••' && !JSON.stringify(items).includes('secret-value-123') && !tableText.includes('secret-value-123'),
      JSON.stringify(pwRow));
    check('[contrast] the table shows, with AA, AAA and APCA columns', !table.hidden && ['AA', 'AAA', 'APCA'].every((h) => table.head.includes(h)), JSON.stringify(table));
    check('[contrast] the table has one row (with a row header and a Show button) per element with a problem',
      table.rows === items.length && table.rowHeaders === items.length && table.shows === items.length && items.length > 0, JSON.stringify({ table, items: items.length }));
    const badges = await page.evaluate(() => {
      const layer = document.getElementById('__a11y-overlay');
      return layer ? layer.childElementCount : 0;
    });
    check('[contrast] Run draws badges on the page', badges > 0, String(badges));

    // AAA off from its checkbox: the next Run has no 1.4.6 finding and no AAA column.
    await env.popup.click('#contrast-aaa');
    await env.popup.waitForFunction(async () => (await chrome.storage.local.get('contrastChecks')).contrastChecks.aaa === false);
    await clickAndWait(env, 'run-contrast', /^contrast: \d+ findings/);
    f = await storedFindings(env, tabId, 'contrast');
    const head = await env.popup.evaluate(() => [...document.querySelectorAll('#contrast-head th')].map((th) => th.textContent));
    check('[contrast] AAA off: no 1.4.6 finding and no AAA column', !f.some((x) => x.wcag === '1.4.6') && !head.includes('AAA') && f.some((x) => x.wcag === '1.4.3'), JSON.stringify({ head, f: dump(f) }));
    // A second Run replaces its badges: one per item in the top frame, not
    // the first Run's badges plus the second's.
    const topItems = await env.popup.evaluate(async (k) => ((await chrome.storage.session.get(k))[k] || {}).items || [], `contrast:${tabId}`);
    const badgeCount = await page.evaluate(() => document.querySelectorAll('#__a11y-overlay [data-a11y-contrast]').length);
    const frameItems = topItems.filter((it) => /^#frame-(bare-)?text$/.test(it.selector)).length;
    check('[contrast] a second Run replaces its badges (no pile-up)', badgeCount === topItems.length - frameItems, JSON.stringify({ badgeCount, items: topItems.length, frameItems }));

    // A reopened popup shows the stored table.
    await env.popup.reload();
    await env.popup.waitForFunction(() => !document.getElementById('contrast-panel').hidden, null, { timeout: 10000 }).catch(() => {});
    const reopened = await env.popup.evaluate(() => document.querySelectorAll('#contrast-rows tr').length);
    check('[contrast] a reopened popup shows the stored table', reopened > 0, String(reopened));

    // Clear all checkers removes the table and the badges.
    await clickAndWait(env, 'clear-all-checkers', /^Cleared/);
    const cleared = await env.popup.evaluate(() => document.getElementById('contrast-panel').hidden);
    check('[contrast] Clear all checkers hides the table', cleared);
    await page.close();

    // The dark canvas: a <meta name="color-scheme" content="dark"> page with
    // no backgrounds. #333 text fails there; on a white canvas it would pass.
    await env.popup.evaluate(() => chrome.storage.local.set({ contrastChecks: { aa: true, aaa: true, apca: true } }));
    ({ page, tabId } = await openFixture(env, 'contrast-dark.html', 500));
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await clickAndWait(env, 'run-contrast', /^contrast: \d+ findings/);
    f = await storedFindings(env, tabId, 'contrast');
    for (const [attr, wcag] of [[null, '1.4.3'], ['data-expect-aaa', '1.4.6'], ['data-expect-apca', 'APCA']]) {
      for (const e of await expectations(env, tabId, attr)) {
        const got = severityFor(f, e.sel, wcag);
        check(`[contrast] contrast-dark.html #${e.id} ${wcag} → ${e.expect}`, got === e.expect, `got ${got}; ${dump(f.filter((x) => x.selector === e.sel))}`);
      }
    }
    await env.popup.evaluate(() => chrome.storage.local.remove('contrastChecks'));
    await page.close();
  }
  await env.ctx.close();
}

// ============ #22: error capture (3.3.1 / TT 5.F, 5.G) ============
// The test plays the tester: it clicks each Submit button with the fields
// empty. The capture only watches.
async function errorCaptureSection() {
  const env = await launch('no-user-gesture-required');
  {
    const { page, tabId } = await openFixture(env, 'form-errors.html', 500);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    // (h)'s valid field has focus at Start, so its first baseline is its
    // focus style (the capture replaces it when the field loses focus).
    await page.focus('#h-company');
    await clickAndWait(env, 'toggle-error-capture', /^error capture: on/);
    const captures = () => page.evaluate(() => Number(document.documentElement.dataset.a11yErrorCaptures || 0));
    const enterIn = (sel) => async () => {
      await page.click(sel);
      await page.keyboard.press('Enter');
    };
    const steps = [
      ...['submit-a', 'submit-b', 'submit-c', 'submit-d', 'submit-e', 'submit-f'].map((id) => [id, () => page.click(`#${id}`)]),
      ['Enter in #g-code', enterIn('#g-code')],
      ['Enter in #h-company', enterIn('#h-company')],
    ];
    for (const [id, act] of steps) {
      const before = await captures();
      await act();
      const done = await page
        .waitForFunction((n) => Number(document.documentElement.dataset.a11yErrorCaptures || 0) > n, before, { timeout: 8000 })
        .then(() => true, () => false);
      check(`[error-capture] a capture window closed after #${id}`, done, `captures still ${before}`);
    }
    await sleep(500);
    // Pushed by the page to the open popup (errorCaptureUpdate), no popup click.
    // Each push holds every field so far, so the last field means all are in.
    const exps = await expectations(env, tabId);
    const f = await readUntil(
      () => storedFindings(env, tabId, 'error-capture'),
      (list) => exps.every((e) => e.expect === 'pass' || list.some((x) => x.selector === e.sel))
    );
    for (const e of exps) {
      const got = severityFor(f, e.sel, '3.3.1');
      check(`[error-capture] form-errors.html #${e.id} → ${e.expect}`, got === e.expect, `got ${got}; findings: ${JSON.stringify(f.map((x) => [x.severity, x.selector, x.details.slice(0, 120)]))}`);
    }
    const det = (sel) => (f.find((x) => x.selector === sel) || {}).details || '';
    check('[error-capture] (a) quotes the error text and names aria-describedby and aria-invalid', /"Enter your email address, for example name@example.com\." \(tied by aria-describedby\)/.test(det('#a-email')) && /Cues found:[^.]*aria-invalid="true"/.test(det('#a-email')), det('#a-email'));
    check('[error-capture] (a) names the missing announcement', /Cues missing:[^]*an announcement/.test(det('#a-email')), det('#a-email'));
    check('[error-capture] (b) text near the field is "not tied", and the tie is a missing cue', /"Enter your first name\." \(near the field, not tied\)/.test(det('#b-first')) && /Cues missing: [^]*text tied to the field/.test(det('#b-first')), det('#b-first'));
    check('[error-capture] (c) color only: says no error text was found', /No error text was found/.test(det('#c-city')) && /border color/.test(det('#c-city')), det('#c-city'));
    check('[error-capture] (d) type="button" script form: role="alert" announcement found', /Announced: "Phone number is required\." \(role="alert"\)/.test(det('#d-phone')), det('#d-phone'));
    check('[error-capture] (e) error summary link and the focus move to it', /"Enter your full name" \(in an error summary link\)/.test(det('#e-name')) && /Focus moved to #e-summary/.test(det('#e-name')), det('#e-name'));
    check('[error-capture] (f) browser validation (invalid event) recorded', /Browser validation message: "/.test(det('#f-zip')) && /Focus moved to the field/.test(det('#f-zip')), det('#f-zip'));
    const g = det('#g-code');
    check('[error-capture] (g) Enter in the field: focus that stays is not a focus move', /"Enter the promo code from your email."/.test(g) && !/Focus moved/.test(g) && /Cues missing:[^]*an announcement/.test(g), g);
    check('[error-capture] (g) a focus style is not counted as an error color', !/a color change/.test(g), g);
    // Eight capture windows each pushed an incremental store; a fresh profile
    // has no history, so every finding must still be "new".
    check('[error-capture] incremental updates keep every finding "new"', f.length > 0 && f.every((x) => x.status === 'new'), JSON.stringify(f.map((x) => [x.selector, x.status])));
    check('[error-capture] every finding is 3.3.1', f.length > 0 && f.every((x) => x.wcag === '3.3.1'), JSON.stringify(f.map((x) => x.wcag)));

    // The popup re-syncs its label from the page.
    await env.popup.reload();
    await env.popup.waitForFunction(() => document.getElementById('toggle-error-capture').textContent === 'Stop capture', null, { timeout: 20000 }).catch(() => {});
    check('[error-capture] reopened popup shows "Stop capture"', (await env.popup.evaluate(() => document.getElementById('toggle-error-capture').textContent)) === 'Stop capture');

    // Stop removes everything the capture added; the findings stay.
    await clickAndWait(env, 'toggle-error-capture', /^error capture: off/);
    const leftovers = await page.evaluate(() => [...document.documentElement.attributes].map((a) => a.name).filter((n) => n.startsWith('data-a11y')));
    check('[error-capture] Stop removes the page markers', !leftovers.length, JSON.stringify(leftovers));
    check('[error-capture] findings stay after Stop', (await storedFindings(env, tabId, 'error-capture')).length === f.length);

    // Clear all checkers also stops it.
    await clickAndWait(env, 'toggle-error-capture', /^error capture: on/);
    await clickAndWait(env, 'clear-all-checkers', /^Cleared/);
    const cleared = await page.evaluate(() => !document.documentElement.hasAttribute('data-a11y-error-capture'));
    const label = await env.popup.evaluate(() => document.getElementById('toggle-error-capture').textContent);
    check('[error-capture] Clear all checkers stops the capture', cleared && label === 'Start capture', `${cleared} ${label}`);
    await page.close();
  }
  await env.ctx.close();
}

// ============ #23: input watcher (3.2.2 / 4.1.2, TT 5.D / 5.E) ============
// The test plays the tester (real clicks, keys and selects); the watcher
// only watches. The select in (a) navigates last, and the findings are then
// read from the SW-kept log by a freshly loaded popup.
async function inputWatcherSection() {
  const env = await launch('no-user-gesture-required');
  {
    const { page, tabId } = await openFixture(env, 'form-input.html', 500);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await clickAndWait(env, 'toggle-input-watcher', /^input watcher: on/);
    const settle = () => sleep(1400); // the watcher's effect window is 1 s
    // (f) Type, then Tab away: a user focus move, not logged.
    await page.click('#plain');
    await page.keyboard.type('Sam', { delay: 40 });
    await page.keyboard.press('Tab');
    await settle();
    // (c) The page moves focus after the third digit.
    await page.click('#phone-area');
    await sleep(200);
    await page.keyboard.type('312', { delay: 60 });
    await settle();
    await page.click('#ship-other'); // (d)
    await settle();
    await page.click('#gift-yes'); // (e)
    await settle();
    await page.selectOption('#sort', 'price'); // (g)
    await settle();
    await page.click('#instock'); // (j) the page then runs filterButton.click()
    await settle();
    // (i) ArrowDown on a closed select changes its value; the page then
    // moves focus. Arrow keys outside a radio group are not a user focus move.
    // A label click focuses the select like a tester would (page.focus() is
    // a script focus, which the watcher rightly logs) and leaves it closed.
    await page.click('label[for="units"]');
    await page.keyboard.press('ArrowDown');
    await settle();
    const opened = env.ctx.waitForEvent('page', { timeout: 5000 }).catch(() => null);
    await page.click('#newwin'); // (b)
    const newTab = await opened;
    check('[input-watcher] the checkbox opened a new tab', !!newTab);
    await sleep(800);
    if (newTab) await newTab.close();
    await page.bringToFront();
    await sleep(500);
    // Before the navigation: the open popup has synced the log once per new
    // entry on this page, and none of those incremental stores may turn a
    // finding found seconds earlier into "existing".
    const exps = await expectations(env, tabId);
    const logged = (skip) => (list) => exps.every((e) => e.expect === 'pass' || e.id === skip || list.some((x) => x.selector === e.sel));
    const mid = await readUntil(() => storedFindings(env, tabId, 'input-watcher'), logged('country'));
    check('[input-watcher] incremental syncs keep every finding "new"', mid.length >= 5 && mid.every((x) => x.status === 'new'), JSON.stringify(mid.map((x) => [x.selector, x.status])));
    const firstUrl = page.url();
    await Promise.all([page.waitForURL(/country=ca/), page.selectOption('#country', 'ca')]); // (a)
    await page.waitForLoadState('load');
    await sleep(800);

    await env.popup.reload();
    await env.popup.waitForFunction(() => document.getElementById('report-summary'));
    await env.popup.waitForFunction(() => document.getElementById('toggle-input-watcher').textContent === 'Resume watcher', null, { timeout: 20000 }).catch(() => {});
    await sleep(1500);
    const f = await readUntil(() => storedFindings(env, tabId, 'input-watcher'), logged());
    for (const e of exps) {
      const got = severityFor(f, e.sel);
      check(`[input-watcher] form-input.html #${e.id} → ${e.expect}`, got === e.expect, `got ${got}; findings: ${JSON.stringify(f.map((x) => [x.wcag, x.selector, x.details.slice(0, 140)]))}`);
    }
    const one = (sel, wcag) => f.find((x) => x.selector === sel && x.wcag === wcag) || { details: '' };
    const nav = one('#country', '3.2.2');
    check('[input-watcher] (a) navigation logged and kept after the page navigated', /The page navigated or reloaded to [^ ]*country=ca/.test(nav.details), nav.details);
    check('[input-watcher] (a) the finding keeps the URL of the page the field was on', nav.url === firstUrl, `${nav.url} vs ${firstUrl}`);
    // window.open tabs have no URL yet at tabs.onCreated, so none is asserted.
    check('[input-watcher] (b) new tab logged', /A new tab or window opened/.test(one('#newwin', '3.2.2').details), one('#newwin', '3.2.2').details);
    check('[input-watcher] (c) script focus move logged', /A script moved focus to #phone-rest/.test(one('#phone-area', '3.2.2').details), one('#phone-area', '3.2.2').details);
    check('[input-watcher] (d) content shown, not announced', /shown or added at #other-address/.test(one('#ship-other', '4.1.2').details) && /no live region changed/.test(one('#ship-other', '4.1.2').details), one('#ship-other', '4.1.2').details);
    check('[input-watcher] (e) content shown and announced', /shown or added at #gift-fields/.test(one('#gift-yes', '4.1.2').details) && /live region changed to "A gift message field was added below\."/.test(one('#gift-yes', '4.1.2').details), one('#gift-yes', '4.1.2').details);
    check('[input-watcher] (i) ArrowDown on a select, then a script focus move, is logged', /A script moved focus to #height/.test(one('#units', '3.2.2').details), one('#units', '3.2.2').details);
    check('[input-watcher] (j) a script click on the submit button is not a user action: submit logged', /A form was submitted/.test(one('#instock', '3.2.2').details), one('#instock', '3.2.2').details);
    check('[input-watcher] (g) form submit on change logged', /A form was submitted/.test(one('#sort', '3.2.2').details), one('#sort', '3.2.2').details);
    check('[input-watcher] a Tab press is not logged as a script focus move', !f.some((x) => /#after-plain/.test(x.details)), JSON.stringify(f.map((x) => x.details)));
    check('[input-watcher] the radio click focus is not logged as a script move', !/A script moved focus/.test(one('#ship-other', '3.2.2').details + one('#gift-yes', '3.2.2').details), one('#ship-other', '3.2.2').details + ' | ' + one('#gift-yes', '3.2.2').details);
    check('[input-watcher] every finding is review', f.length > 0 && f.every((x) => x.severity === 'review'));
    const dbgState = await env.popup.evaluate(async (k) => (await chrome.storage.session.get(k))[k] || null, `tab:${tabId}`);
    check('[input-watcher] the debugger was never attached', !dbgState || !dbgState.attached, JSON.stringify(dbgState));

    // After the navigation the page script is gone but the log is kept.
    const label = await env.popup.evaluate(() => document.getElementById('toggle-input-watcher').textContent);
    check('[input-watcher] popup offers to resume after the navigation', label === 'Resume watcher', label);
    await clickAndWait(env, 'toggle-input-watcher', /^input watcher: on, continuing a log/);

    // Type, Tab, then Space on the submit button: the user's own submit. The
    // navigation must not be logged against the field (Space fires click,
    // never pointerdown).
    await page.click('#search');
    await page.keyboard.type('abc', { delay: 40 });
    await page.keyboard.press('Tab');
    await Promise.all([page.waitForURL(/q=abc/), page.keyboard.press('Space')]);
    await page.waitForLoadState('load');
    await sleep(800);
    await env.popup.reload();
    await env.popup.waitForFunction(() => document.getElementById('toggle-input-watcher').textContent === 'Resume watcher', null, { timeout: 20000 }).catch(() => {});
    await sleep(800);
    const f2 = await storedFindings(env, tabId, 'input-watcher');
    check('[input-watcher] Tab then Space on a submit button: no finding on the field', !f2.some((x) => x.selector === '#search'), JSON.stringify(f2.filter((x) => x.selector === '#search').map((x) => x.details)));
    check('[input-watcher] the log continued across both navigations', f2.length === f.length, `${f2.length} vs ${f.length}`);
    await clickAndWait(env, 'toggle-input-watcher', /^input watcher: on, continuing a log/);

    // Stop less than 1 s after a change: the open window's effect still
    // reaches the final log (a second identical content change on the field).
    // The Stop click goes through evaluate(): Playwright's click on the
    // background popup tab can take longer than the 1 s window.
    await page.click('#ship-other');
    await env.popup.evaluate(() => {
      document.getElementById('status').textContent = '';
      document.getElementById('toggle-input-watcher').click();
    });
    await env.popup.waitForFunction(() => /^input watcher: off/.test(document.getElementById('status').textContent));
    const f3 = await storedFindings(env, tabId, 'input-watcher');
    const ship = (f3.find((x) => x.selector === '#ship-other' && x.wcag === '4.1.2') || {}).details || '';
    // The same field logged changes on two pages: one finding (one
    // fingerprint), each sentence naming its page. The q=abc one is the
    // window that was still open at Stop.
    check('[input-watcher] Stop right after a change keeps the effect of the open window', /#other-address[^]*\(On [^ ]*form-input\.html\?q=abc\.\)/.test(ship), ship);
    check('[input-watcher] changes on two pages: one finding, both pages named', /\(On [^ ]*form-input\.html\.\)/.test(ship) && f3.filter((x) => x.selector === '#ship-other' && x.wcag === '4.1.2').length === 1, ship);
    // Start again to test that Stop removes everything.
    await clickAndWait(env, 'toggle-input-watcher', /^input watcher: on/);
    // Stop removes everything the watcher added, and its SW log; the findings stay.
    await clickAndWait(env, 'toggle-input-watcher', /^input watcher: off/);
    const marker = await page.evaluate(() => document.documentElement.hasAttribute('data-a11y-input-watcher'));
    const log = await env.popup.evaluate(async (k) => (await chrome.storage.session.get(k))[k] || null, `watch:${tabId}`);
    check('[input-watcher] Stop removes the page marker and the SW log', !marker && !log, JSON.stringify({ marker, log }));
    check('[input-watcher] findings stay after Stop', (await storedFindings(env, tabId, 'input-watcher')).length === f3.length);
    await page.close();
  }
  await env.ctx.close();
}

// ============ #6: the popup's own accessibility ============
async function popupSection() {
  const env = await launch('no-user-gesture-required');
  {
    const { page, tabId } = await openFixture(env, 'tables.html');
    const active = () => env.popup.evaluate(() => {
      const a = document.activeElement;
      return { tag: a.tagName, id: a.id, sel: a.dataset.selector || null, text: a.textContent.trim() };
    });

    // Show all: the button goes away; focus moves to the first row it added.
    await env.popup.evaluate(async ({ tabId, url }) => {
      const findings = Array.from({ length: 40 }, (_, i) => ({ tool: 'target-size', wcag: '2.5.8', severity: 'warn', selector: `#t${i}`, snippet: '', details: `Row ${i}`, url, timestamp: '', status: 'new' }));
      await chrome.storage.session.set({ [`findings:${tabId}`]: { url, tools: { 'target-size': { findings, resolved: [] } } } });
    }, { tabId, url: page.url() });
    await env.popup.reload();
    await env.popup.waitForFunction(() => document.querySelector('.show-all'));
    await env.popup.bringToFront();
    await env.popup.evaluate(() => { document.querySelector('details.tool-group').open = true; });
    await env.popup.focus('.show-all');
    await env.popup.keyboard.press('Enter');
    const afterShowAll = await active();
    check('[popup #6] Show all puts focus on the first row it added', afterShowAll.sel === '#t30', JSON.stringify(afterShowAll));
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);

    await clickAndWait(env, 'run-selected', /^Batch complete/);

    // Names, structure, badges, finding rows.
    const runNames = { 'run-motion': 'Motion respect', 'run-audio': 'Audio autoplay', 'run-auto-update': 'Auto-update', 'run-focus': 'Focus visibility', 'run-keyboard-access': 'Keyboard access', 'run-form-labels': 'Form labels', 'run-tables': 'Tables', 'run-css-position': 'CSS positioning', 'run-target-size': 'Target size', 'run-hover': 'Hover/focus content' };
    const unnamed = [];
    for (const [id, name] of Object.entries(runNames)) {
      if ((await env.popup.getByRole('button', { name: `Run ${name}`, exact: true }).getAttribute('id')) !== id) unnamed.push(id);
    }
    check('[popup #6] each Run button names its checker', !unnamed.length, unnamed.join(', '));
    const overlayNamed = (await env.popup.getByRole('button', { name: 'Show overlay Tables', exact: true }).count()) === 1;
    check('[popup #6] the overlay toggles name their checker', overlayNamed);
    const structure = await env.popup.evaluate(() => ({
      h2: [...document.querySelectorAll('h2')].map((h) => h.textContent),
      main: !!document.querySelector('main fieldset#report'),
    }));
    check('[popup #6] each section has an h2 inside main', structure.main && structure.h2.join('|') === 'Emulation modes|Vision simulation|Checkers|Report', JSON.stringify(structure));
    const badges = await env.popup.evaluate(() => [...document.querySelectorAll('.badge')].map((b) => ({ id: b.id, text: b.textContent, shown: getComputedStyle(b).display !== 'none' })));
    const badText = badges.filter((b) => b.shown && !/^(\d+ (fail|warn|review)|0 found)$/.test(b.text));
    check('[popup #6] badges say the severity in words', badges.some((b) => b.shown) && !badText.length, JSON.stringify(badText));
    const unrun = badges.find((b) => b.id === 'badge-auto-update');
    check('[popup #6] a badge with no run is not drawn', unrun && !unrun.shown, JSON.stringify(unrun));
    const rows = await env.popup.evaluate(() => ({
      buttons: document.querySelectorAll('.finding-reveal').length,
      nested: document.querySelectorAll('.finding-reveal .finding-details').length,
      longest: Math.max(0, ...[...document.querySelectorAll('.finding-reveal')].map((b) => b.textContent.length)),
    }));
    check('[popup #6] a finding button holds the head line only', rows.buttons > 0 && rows.nested === 0 && rows.longest < 200, JSON.stringify(rows));
    const pitch = await env.popup.evaluate(() => {
      const y = [...document.querySelectorAll('#vision input')].filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect().top);
      return Math.min(...y.slice(1).map((v, i) => v - y[i]));
    });
    check('[popup #6] Vision radios are at least 24px apart', pitch >= 24, String(pitch));
    await env.popup.emulateMedia({ colorScheme: 'dark' });
    const cleanColor = await env.popup.evaluate(() => getComputedStyle(document.querySelector('.badge.clean')).color);
    check('[popup #6] dark mode: the "0 found" badge text is dark', cleanColor === 'rgb(5, 46, 43)', cleanColor);
    await env.popup.emulateMedia({ colorScheme: 'light' });

    // Focus stays on the pressed button (a disabled button drops it to <body>).
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    await env.popup.focus('#run-form-labels');
    await env.popup.keyboard.press('Enter');
    await env.popup.waitForFunction(() => /^form-labels: \d+ findings/.test(document.getElementById('status').textContent));
    const afterRun = await env.popup.evaluate(() => ({ id: document.activeElement.id, busy: document.activeElement.getAttribute('aria-disabled') }));
    check('[popup #6] focus stays on Run after a keyboard run', afterRun.id === 'run-form-labels' && afterRun.busy === null, JSON.stringify(afterRun));
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    await env.popup.focus('#toggle-focus-locator');
    await env.popup.keyboard.press('Enter');
    await env.popup.waitForFunction(() => /focus locator: on/.test(document.getElementById('status').textContent));
    const afterToggle = await active();
    check('[popup #6] a toggle keeps focus and shows its new name', afterToggle.id === 'toggle-focus-locator' && afterToggle.text === 'Stop locator', JSON.stringify(afterToggle));
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    await env.popup.keyboard.press('Enter');
    await env.popup.waitForFunction(() => /focus locator: off/.test(document.getElementById('status').textContent));

    // Tables: a changed choice keeps the same radio element in the DOM.
    await env.popup.evaluate(() => {
      const item = document.querySelector('#tables-list .table-item');
      window.__dataRadio = item.querySelector('input[value="data"]');
      item.querySelector('input[value="auto"]').focus();
      document.getElementById('status').textContent = '';
    });
    await env.popup.keyboard.press('ArrowDown');
    await env.popup.waitForFunction(() => /^tables: saved/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
    const kept = await env.popup.evaluate(() => ({ same: document.activeElement === window.__dataRadio, connected: window.__dataRadio.isConnected, checked: window.__dataRadio.checked }));
    check('[popup #6] a changed table choice keeps its radio focused, not replaced', kept.same && kept.connected && kept.checked, JSON.stringify(kept));
    await env.popup.evaluate(() => (document.getElementById('status').textContent = ''));
    await env.popup.keyboard.press('ArrowUp');
    await env.popup.waitForFunction(() => /^tables: saved/.test(document.getElementById('status').textContent), null, { timeout: 60000 });

    // Side panel at 320px: no horizontal scroll (WCAG 1.4.10). A new page is
    // the active tab, so bring the fixture back and reload the panel: it
    // binds to the active tab at init (its onActivated listener is added only
    // at the end of init, so a switch right after goto can be missed).
    const panel = await env.ctx.newPage();
    await panel.setViewportSize({ width: 320, height: 800 });
    await panel.goto(`chrome-extension://${env.id}/popup/popup.html?context=panel`);
    await page.bringToFront();
    await panel.reload();
    await panel.waitForFunction(() => document.querySelector('.badge:not([hidden])') && document.querySelector('#tables-list .table-item'), null, { timeout: 15000 });
    const width = await panel.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    check('[popup #6] the side panel fits 320px with no horizontal scroll', width.scroll <= width.client, JSON.stringify(width));

    // Re-renders keep focus (#6 review). The panel redraws when the popup
    // stores findings or a Tables list. `redraws` counts mutations of a list.
    const watchRedraws = (sel) => panel.evaluate((s) => {
      window.__redraws = 0;
      new MutationObserver(() => window.__redraws++).observe(document.querySelector(s), { childList: true, subtree: true });
    }, sel);
    const redrawn = () => panel.waitForFunction(() => window.__redraws > 0, null, { timeout: 60000 }).then(() => sleep(300));
    for (const [label, sel] of [['the table reveal button', '#tables-list .table-reveal'], ['the evidence summary', '#tables-list .table-evidence summary']]) {
      await panel.evaluate((s) => { window.__kept = document.querySelector(s); window.__kept.focus(); }, sel);
      await watchRedraws('#tables-list');
      await clickAndWait(env, 'run-tables', /^tables:/);
      await redrawn();
      const kept = await panel.evaluate(() => ({ same: document.activeElement === window.__kept, connected: window.__kept.isConnected }));
      check(`[popup #6] a Tables redraw keeps focus on ${label}`, kept.same && kept.connected, JSON.stringify(kept));
    }
    const writeTargets = (note) => env.popup.evaluate(async ({ tabId, url, note }) => {
      const key = `findings:${tabId}`;
      const store = (await chrome.storage.session.get(key))[key];
      store.tools['target-size'] = { resolved: [], findings: Array.from({ length: 40 }, (_, i) => ({ tool: 'target-size', wcag: '2.5.8', severity: 'warn', selector: `#t${i}`, snippet: '', details: `Row ${i} ${note}`, url, timestamp: '', status: 'new' })) };
      await chrome.storage.session.set({ [key]: store });
    }, { tabId, url: page.url(), note });
    await watchRedraws('#findings-groups');
    await writeTargets('a');
    await redrawn();
    await panel.evaluate(() => {
      document.querySelector('details.tool-group[data-tool="target-size"]').open = true;
      document.querySelector('details.tool-group[data-tool="target-size"] .show-all').focus();
    });
    await watchRedraws('#findings-groups');
    await writeTargets('b');
    await redrawn();
    const onShowAll = await panel.evaluate(() => document.activeElement.classList.contains('show-all'));
    check('[popup #6] a redraw keeps focus on Show all that was not pressed', onShowAll);

    // A reload of the tracked tab refreshes the panel (it clears the report
    // and the Tables list, then draws them again); focus stays put. Each
    // check waits for the redraw first: focus is already in place before it.
    await panel.evaluate(() => document.querySelector('details.tool-group[data-tool="target-size"] .finding-reveal[data-selector="#t5"]').focus());
    await watchRedraws('#findings-groups');
    await page.reload();
    await panel.waitForFunction(() => window.__redraws > 0 && document.querySelector('details.tool-group[data-tool="target-size"]'), null, { timeout: 15000 });
    await sleep(300);
    const rowBack = await panel.evaluate(() => document.activeElement.dataset.selector === '#t5');
    check('[popup #6] a reload of the page keeps focus on the same finding in the side panel', rowBack, await panel.evaluate(() => document.activeElement.outerHTML.slice(0, 120)));
    await panel.waitForFunction(() => document.querySelector('#tables-list .table-item input[value="layout"]'), null, { timeout: 15000 });
    const radio = await panel.evaluate(() => {
      const r = document.querySelector('#tables-list .table-item input[value="layout"]');
      r.focus();
      return { key: r.dataset.key, value: r.value };
    });
    await watchRedraws('#tables-list');
    await page.reload();
    await panel.waitForFunction(() => window.__redraws > 0 && document.querySelector('#tables-list .table-item'), null, { timeout: 15000 });
    await sleep(300);
    const radioBack = await panel.evaluate((r) => document.activeElement.dataset.key === r.key && document.activeElement.value === r.value, radio);
    check('[popup #6] a reload of the page keeps focus on the same Tables radio in the side panel', radioBack, await panel.evaluate(() => document.activeElement.outerHTML.slice(0, 120)));
    await panel.close();

    // The same announcement twice must change the status text, or NVDA stays
    // silent the second time (PR #35 review, verified with NVDA).
    const revealSel = 'details.tool-group[data-tool="tables"] .finding-reveal';
    await env.popup.evaluate(() => {
      document.querySelector('details.tool-group[data-tool="tables"]').open = true;
      document.getElementById('status').textContent = '';
    });
    await env.popup.click(revealSel);
    await env.popup.waitForFunction(() => /^Highlighted on the page/.test(document.getElementById('status').textContent), null, { timeout: 20000 });
    const firstSay = await env.popup.evaluate(() => document.getElementById('status').textContent);
    await env.popup.click(revealSel);
    const secondSay = await env.popup
      .waitForFunction((t) => document.getElementById('status').textContent !== t && document.getElementById('status').textContent, firstSay, { timeout: 20000 })
      .then((h) => h.jsonValue(), () => firstSay);
    check('[popup #6] a repeated announcement changes the status text', secondSay !== firstSay && secondSay.trim() === firstSay.trim(), JSON.stringify([firstSay, secondSay]));

    await clickAndWait(env, 'clear-findings', /^Cleared the findings/);
    check('[popup #6] Clear findings is announced', true);
    await page.close();
  }
  await env.ctx.close();
}

// ============ #31: Reflow scan (1.4.10) skips the extension's own layers ============
// Run selected uses the default ticks here (a fresh profile). Overlay boxes
// drawn at the wide layout keep their page position after the 320 px
// override and used to read as fails.
async function reflowSection() {
  const env = await launch('no-user-gesture-required');
  {
    const setReflow = async (page, id, narrow) => {
      await env.popup.click(`#${id}`);
      await env.popup.waitForFunction((on) => document.getElementById('run-reflow-scan').disabled !== on, narrow, { timeout: 10000 });
      await page.waitForFunction((on) => (document.documentElement.clientWidth <= 340) === on, narrow, { timeout: 10000 });
      await sleep(500);
    };
    const scan = async (tabId) => {
      await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
      await clickAndWait(env, 'run-reflow-scan', /^reflow: \d+ findings/);
      return storedFindings(env, tabId, 'reflow');
    };
    const summary = (f) => f.map((x) => `${x.severity} ${x.selector}`).sort();
    const overlayBoxes = (page) => page.evaluate(() => {
      const layer = document.getElementById('__a11y-overlay');
      return layer ? layer.childElementCount : 0;
    });

    // The fixture alone: data-expect per element.
    let { page, tabId } = await openFixture(env, 'reflow.html', 500);
    await setReflow(page, 'reflow-320', true);
    const base = await scan(tabId);
    // The fixture marks a wrapper; the scan reports the wide element inside
    // it (the table, the pre). An expectation counts the worst finding on its
    // element or inside it. Keyed by the wrapper's own selector (the same
    // string expectations() gives as e.sel), and the finding selectors are
    // resolved with __a11yResolve, so a ' >>> ' shadow path also works.
    const inside = await env.popup.evaluate(async ({ tabId, sels }) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['checkers/lib/selector.js', 'checkers/lib/resolve.js'] });
      const [r] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sels) => {
          const out = {};
          for (const w of document.querySelectorAll('[data-expect]')) {
            if (w === document.body) continue;
            out[globalThis.__a11ySelector(w)] = sels.filter((s) => {
              const el = globalThis.__a11yResolve(s);
              return !!el && w.contains(el);
            });
          }
          return out;
        },
        args: [sels],
      });
      return r.result;
    }, { tabId, sels: base.map((x) => x.selector) });
    const exps = await expectations(env, tabId);
    for (const e of exps) {
      const mine = inside[e.sel] || [];
      const got = severityFor(base.map((x) => (mine.includes(x.selector) ? { ...x, selector: e.sel } : x)), e.sel, '1.4.10');
      check(`[reflow] reflow.html ${e.sel} → ${e.expect}`, got === e.expect, `got ${got}; ${JSON.stringify(summary(base))}`);
    }
    // The loop above only looks at marked elements: a finding outside all of
    // them (a new false positive) would pass it.
    const allowed = new Set([...exps.map((e) => e.sel), ...Object.values(inside).flat()]);
    const extra = base.filter((x) => !allowed.has(x.selector));
    check('[reflow] reflow.html: no finding outside the marked elements', extra.length === 0, JSON.stringify(summary(extra)));
    await setReflow(page, 'reflow-off', false);

    // The same page with every overlay on, drawn at the wide layout: the
    // badge overlay (focus), the Tables and CSS positioning overlays and the
    // focus locator. The result must not change.
    await clickAndWait(env, 'run-focus', /^focus-visibility: \d+ findings/);
    await clickAndWait(env, 'run-tables', /^tables: \d+ findings/);
    await clickAndWait(env, 'run-css-position', /^css-position: \d+ findings/);
    await clickAndWait(env, 'toggle-focus-locator', /^focus locator: on/);
    await page.keyboard.press('Tab');
    await sleep(300);
    const layers = await page.evaluate(() => ['__a11y-overlay', '__a11y-tables', '__a11y-css-position', '__a11y-focus-locator'].filter((id) => document.getElementById(id)));
    check('[reflow] reflow.html: all four extension layers are on before the scan', layers.length === 4, JSON.stringify(layers));
    await setReflow(page, 'reflow-320', true);
    const withLayers = await scan(tabId);
    check('[reflow] reflow.html: the same findings with every overlay on', JSON.stringify(summary(withLayers)) === JSON.stringify(summary(base)), JSON.stringify({ base: summary(base), withLayers: summary(withLayers) }));
    const kept = await page.evaluate(() => ['__a11y-overlay', '__a11y-tables', '__a11y-css-position', '__a11y-focus-locator'].filter((id) => document.getElementById(id)));
    check('[reflow] reflow.html: the scan leaves every overlay on', kept.length === 4, JSON.stringify(kept));
    await setReflow(page, 'reflow-off', false);
    await clickAndWait(env, 'clear-all-checkers', /^Cleared/);
    await page.close();

    // The steps from the issue: Run selected (default ticks), Reflow 320 px,
    // Scan overflow → no findings, and the badge overlay is still there.
    for (const file of ['form-labels.html', 'focus-styles.html']) {
      ({ page, tabId } = await openFixture(env, file, 500));
      await clickAndWait(env, 'run-selected', /^Batch complete/, 120000);
      const boxes = await overlayBoxes(page);
      check(`[reflow] ${file}: Run selected drew overlay boxes`, boxes > 0, String(boxes));
      await setReflow(page, 'reflow-320', true);
      // The badges must widen the page, or the scan returns early (page fits)
      // and the 0-findings check below proves nothing about the isTool skip.
      const wide = await page.evaluate(() => {
        const s = document.scrollingElement || document.documentElement;
        return { scroll: s.scrollWidth, client: document.documentElement.clientWidth };
      });
      check(`[reflow] ${file}: the overlay boxes widen the page at 320 px`, wide.scroll > wide.client + 1, JSON.stringify(wide));
      const f = await scan(tabId);
      check(`[reflow] ${file}: Scan overflow after Run selected gives 0 findings`, f.length === 0, JSON.stringify(summary(f)));
      check(`[reflow] ${file}: the scan does not remove the overlay`, (await overlayBoxes(page)) === boxes, String(await overlayBoxes(page)));
      await setReflow(page, 'reflow-off', false);
      await page.close();
    }
  }
  await env.ctx.close();
}

// ============ audit 7: a tab switch in the side panel during a run ============
// Every run takes its tab once, at its start. The panel switches `tab` on
// tabs.onActivated; the batch must still run every step on, and store
// every result under, the tab it started on (A), and must not draw A's
// results into B's view. The auto-update watch (first in the batch) makes
// the switch land before the other steps: its own guard abandons it on a
// switch, and the batch goes on.
async function runTabSection() {
  const env = await launch('no-user-gesture-required', { panel: true });
  {
    const pageB = await env.ctx.newPage();
    await pageB.goto(BASE + 'focus-styles.html');
    // A last, so it is the active tab when the panel binds.
    const { page: pageA, tabId: tabA } = await openFixture(env, 'form-labels.html', 800);
    const urlA = pageA.url();
    const urlB = pageB.url();
    const tabB = await env.popup.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, urlB);
    // The panel adds its tab listeners at the end of init.
    await sleep(1500);
    const ids = ['auto-update', 'motion', 'focus-visibility', 'form-labels', 'tables', 'css-position', 'contrast', 'target-size', 'text-spacing-analyze'];
    await env.popup.evaluate((ids) => {
      for (const b of document.querySelectorAll('.batch-select')) b.checked = ids.includes(b.dataset.batchId);
      document.getElementById('auto-update-seconds').value = '6';
      document.getElementById('status').textContent = '';
    }, ids);
    await env.popup.click('#run-selected');
    const watching = await pageA
      .waitForFunction(() => document.documentElement.dataset.a11yAutoUpdate === 'watching', null, { timeout: 15000 })
      .then(() => true, () => false);
    check('[run-tab] the batch started its auto-update watch on tab A', watching);
    await pageB.bringToFront();
    await env.popup.waitForFunction(() => /^Batch complete/.test(document.getElementById('status').textContent), null, { timeout: 180000, polling: 100 });
    const got = await env.popup.evaluate(async ({ tabA, tabB }) => {
      const s = await chrome.storage.session.get(null);
      const history = Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('history:'));
      return {
        storeA: s[`findings:${tabA}`] || null,
        storeB: s[`findings:${tabB}`] || null,
        batchA: s[`batch:${tabA}`] || null,
        batchB: s[`batch:${tabB}`] || null,
        tablesA: s[`tables:${tabA}`] || null,
        tablesB: s[`tables:${tabB}`] || null,
        contrastA: s[`contrast:${tabA}`] || null,
        contrastB: s[`contrast:${tabB}`] || null,
        history,
        summary: document.getElementById('report-summary').textContent,
        badges: [...document.querySelectorAll('.badge:not([hidden])')].map((b) => b.id),
        tablesShown: !document.getElementById('tables-panel').hidden,
      };
    }, { tabA, tabB });
    const tools = ['motion', 'focus-visibility', 'form-labels', 'tables', 'css-position', 'target-size', 'text-spacing'];
    const storedA = got.storeA ? Object.keys(got.storeA.tools) : [];
    check('[run-tab] the batch outcome is stored for tab A only, and every step after the switch ran',
      !!got.batchA && !got.batchB && got.batchA.ran === tools.length,
      JSON.stringify({ batchA: got.batchA, batchB: got.batchB }));
    // Their own guards: the watch and the contrast run stop on a tab switch.
    const stopped = got.batchA ? got.batchA.errors.filter((e) => /tab changed/i.test(e.error)).map((e) => e.id).sort() : [];
    check('[run-tab] auto-update and contrast stop on the switch (their own guards), the batch goes on',
      JSON.stringify(stopped) === JSON.stringify(['auto-update', 'contrast']) && !got.contrastA && !got.contrastB,
      JSON.stringify({ errors: got.batchA && got.batchA.errors, contrastA: !!got.contrastA, contrastB: !!got.contrastB }));
    check('[run-tab] findings of every step are stored under tab A with tab A\'s URL',
      !!got.storeA && got.storeA.url === urlA && tools.every((t) => storedA.includes(t)) &&
        Object.values(got.storeA.tools).every((d) => d.findings.every((f) => f.url === urlA)),
      JSON.stringify({ url: got.storeA && got.storeA.url, tools: storedA }));
    check('[run-tab] nothing from the run is stored under tab B (findings, Tables list)',
      (!got.storeB || !Object.keys(got.storeB.tools).length) && !got.tablesB && !!got.tablesA && got.tablesA.url === urlA,
      JSON.stringify({ storeB: got.storeB && Object.keys(got.storeB.tools), tablesB: !!got.tablesB, tablesA: got.tablesA && got.tablesA.url }));
    const histA = `history:${urlA}:`;
    check('[run-tab] the run history is written for tab A\'s URL only',
      tools.every((t) => got.history.includes(histA + t)) && !got.history.some((k) => k.startsWith(`history:${urlB}:`)),
      JSON.stringify(got.history));
    check('[run-tab] the panel shows tab B\'s empty report, not tab A\'s results',
      got.summary === 'No findings yet.' && !got.badges.length && !got.tablesShown,
      JSON.stringify({ summary: got.summary, badges: got.badges, tablesShown: got.tablesShown }));
    // The panel's own refresh injects text-spacing and the ops helper into
    // B; no checker of the batch may be there.
    const inB = await env.popup.evaluate(async (tabB) => {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: tabB },
        func: () => Object.keys(globalThis.__a11yCheckers || {}),
      });
      return r.result;
    }, tabB);
    const batchFns = ['motion', 'focusWalker', 'formLabels', 'tables', 'cssPosition', 'targetSize', 'autoUpdate'];
    check('[run-tab] no batch checker ran on tab B', !inB.some((n) => batchFns.includes(n)), JSON.stringify(inB));
    await pageA.close();
    await pageB.close();
  }
  await env.ctx.close();
}

// ====== content scripts cannot use the SW routes or chrome.storage.local ======
// (security audit 2026-12-10). The checkers run as content scripts, and code
// in a compromised page process can act as one, so every SW route that names
// a tab is for extension pages, and the run history is closed to them.
async function contentScriptSection() {
  const env = await launch('no-user-gesture-required');
  const { page, tabId } = await openFixture(env, 'tiny-targets.html', 500);
  // Runs one operation in the page's isolated world, where the checkers run
  // (no eval there: the extension's CSP applies).
  const inContentScript = (op, arg = null) =>
    env.popup.evaluate(
      async ({ tabId, op, arg }) => {
        const [r] = await chrome.scripting.executeScript({
          target: { tabId },
          func: (o, a) => {
            const refused = (e) => ({ refused: String(e) });
            if (o === 'send') return chrome.runtime.sendMessage(a).catch((e) => ({ threw: String(e) }));
            if (o === 'read') return chrome.storage.local.get(null).then((v) => ({ keys: Object.keys(v) }), refused);
            return chrome.storage.local.set(a).then(() => ({ wrote: true }), refused);
          },
          args: [op, arg],
        });
        return r.result;
      },
      { tabId, op, arg }
    );
  const sendFromPage = (msg) => inContentScript('send', { ...msg, tabId });
  for (const msg of [
    { type: 'getState' },
    { type: 'setMediaFeature', feature: 'prefers-color-scheme', value: 'dark' },
    { type: 'setVisionDeficiency', value: 'achromatopsia' },
    { type: 'setReflow', value: '320' },
    { type: 'hoverProbe', action: 'start' },
    { type: 'clickListeners' },
    { type: 'tableAX' },
    { type: 'recordAudio' },
    { type: 'inputWatch', action: 'start' },
    { type: 'inputWatch', action: 'status' },
    { type: 'exec', files: ['checkers/lib/ops.js'] },
    { type: 'resetTab' },
  ]) {
    const res = await sendFromPage(msg);
    check(`[content script] ${msg.type}${msg.action ? ` ${msg.action}` : ''} is refused`,
      !!res && res.ok === false && /extension pages only/.test(res.error), JSON.stringify(res));
  }
  const state = await env.popup.evaluate(async (k) => (await chrome.storage.session.get(k))[k], `tab:${tabId}`);
  check('[content script] the refused messages attached no debugger and set no emulation', !state || !state.attached, JSON.stringify(state));
  check('[content script] the page did not reload', await page.evaluate(() => performance.getEntriesByType('navigation')[0].type !== 'reload'));

  // chrome.storage.local (the run history) is closed to content scripts, for
  // reading and for writing.
  await env.popup.evaluate(() => chrome.storage.local.set({ 'history:e2e-probe': { findings: [] } }));
  const read = await inContentScript('read');
  check('[content script] cannot read chrome.storage.local', !!(read && read.refused) && !/history:e2e-probe/.test(JSON.stringify(read)), JSON.stringify(read));
  const write = await inContentScript('write', { batchSelection: [] });
  const sel = await env.popup.evaluate(async () => (await chrome.storage.local.get('batchSelection')).batchSelection);
  check('[content script] cannot write chrome.storage.local', !!(write && write.refused) && sel === undefined, JSON.stringify({ write, sel }));
  await env.popup.evaluate(() => chrome.storage.local.remove('history:e2e-probe'));

  // The same routes from an extension page still work.
  const own = await env.popup.evaluate((tabId) => chrome.runtime.sendMessage({ type: 'getState', tabId }), tabId);
  check('[content script] the popup can still use getState', !!own && own.ok === true, JSON.stringify(own));

  // The popup takes stateChanged only from the SW's broadcast: a content
  // script's copy (false state, banner text) is ignored, the SW's is shown.
  const bannerText = () => env.popup.evaluate(() => document.getElementById('banner').textContent);
  await env.popup.evaluate(() => (document.getElementById('banner').textContent = ''));
  await sendFromPage({ type: 'stateChanged', state: own.state, reason: 'FAKE-FROM-PAGE' });
  await sleep(300);
  check('[content script] the popup ignores a stateChanged from a content script', !/FAKE-FROM-PAGE/.test(await bannerText()), await bannerText());
  const [sw] = env.ctx.serviceWorkers();
  await sw.evaluate(({ tabId, state }) => chrome.runtime.sendMessage({ type: 'stateChanged', tabId, state, reason: 'REAL-FROM-SW' }).catch(() => {}),
    { tabId, state: own.state });
  await sleep(300);
  check('[content script] the popup still shows a stateChanged from the SW', /REAL-FROM-SW/.test(await bannerText()), await bannerText());
  await env.popup.evaluate(() => (document.getElementById('banner').textContent = ''));
  await page.close();
  await env.ctx.close();
}

// ============ #33: the headless runner (tools/headless-run/run.mjs) ============
// It drives this same popup headless, so on a fixture its findings must be
// the popup's own Run selected results. It runs as a child process against
// this script's server; its browser is headless and takes no focus.
const CLI = path.join(REPO, 'tools', 'headless-run', 'run.mjs');
function runCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { maxBuffer: 1e8 }, (err, stdout, stderr) => {
      let findings = null;
      try {
        findings = JSON.parse(stdout);
      } catch {
        // not JSON (a usage error, or --csv only)
      }
      resolve({ code: err ? err.code : 0, findings, stdout, stderr });
    });
  });
}
const findingKey = (f) => `${f.tool}|${f.wcag}|${f.selector}|${f.severity}`;
const CSV_COLUMNS = 'tool,wcag,severity,selector,snippet,details,url,timestamp,status';

async function cliSection() {
  const env = await launch('no-user-gesture-required');
  // Same findings as the popup. A fresh profile: the boxes hold their
  // defaults, as the runner's do when given no --checkers.
  for (const file of ['form-labels.html', 'tiny-targets.html', 'accname.html']) {
    const { page, tabId } = await openFixture(env, file, 1500);
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await clickAndWait(env, 'run-selected', /^Batch complete/);
    const popupFindings = await env.popup.evaluate(async (k) => {
      const store = (await chrome.storage.session.get(k))[k];
      return Object.values(store.tools).flatMap((t) => t.findings);
    }, `findings:${tabId}`);
    await page.close();
    const cli = await runCli([BASE + file, '--json', '-']);
    const a = new Set((cli.findings || []).map(findingKey));
    const b = new Set(popupFindings.map(findingKey));
    const diff = [...[...a].filter((k) => !b.has(k)).map((k) => `+${k}`), ...[...b].filter((k) => !a.has(k)).map((k) => `-${k}`)];
    check(`[cli] ${file}: the same findings as the popup's Run selected`, cli.findings && !diff.length && a.size > 0, diff.join(' ') || cli.stderr);
    const fails = popupFindings.some((f) => f.severity === 'fail');
    check(`[cli] ${file}: exit code ${fails ? 1 : 0} (${fails ? 'a' : 'no'} fail)`, cli.code === (fails ? 1 : 0), `exit ${cli.code}: ${cli.stderr}`);
  }
  await env.ctx.close();

  // Output: a JSON array in the shared schema (exactly its keys, in order),
  // and the popup/csv.js columns.
  {
    const csvFile = path.join(RUN_DIR, 'cli.csv');
    const cli = await runCli([BASE + 'tiny-targets.html', '--checkers', 'target-size', '--json', '-', '--csv', csvFile]);
    const shape = Array.isArray(cli.findings) && cli.findings.length > 0 &&
      cli.findings.every((f) => Object.keys(f).join(',') === CSV_COLUMNS && f.url === BASE + 'tiny-targets.html' && f.tool === 'target-size');
    check('[cli] --json writes an array of findings in the shared schema', shape, `exit ${cli.code}: ${cli.stdout.slice(0, 300)} ${cli.stderr.slice(-600)}`);
    const csv = fs.existsSync(csvFile) ? fs.readFileSync(csvFile, 'utf8').split('\r\n') : [];
    fs.rmSync(csvFile, { force: true });
    check('[cli] --csv writes the popup/csv.js columns, one row per finding', csv.includes(CSV_COLUMNS) &&
      csv.length - csv.indexOf(CSV_COLUMNS) - 2 === (cli.findings || []).length, csv.slice(0, 5).join(' | '));
  }
  // An unknown id is an error that lists the valid ids.
  {
    const cli = await runCli([BASE + 'tiny-targets.html', '--checkers', 'motion,nope']);
    check('[cli] an unknown checker id exits 2 and lists the valid ids', cli.code === 2 && /Unknown checker id: nope/.test(cli.stderr) &&
      /Valid ids: .*motion.*target-size/.test(cli.stderr), `exit ${cli.code}: ${cli.stderr}`);
  }
  // A checker that fails in a frame gives a '(page)' review, never 0 found:
  // in a subframe the popup adds it (both runs give it), in the top frame the
  // batch cannot run the checker and the runner adds it.
  {
    const cli = await runCli([BASE + 'frame-crash.html', '--checkers', 'target-size']);
    const f = cli.findings || [];
    check('[cli] a checker that fails in a subframe gives a (page) review', f.length === 1 && f[0].selector === '(page)' &&
      f[0].severity === 'review' && /failed in 1 frame/.test(f[0].details) && cli.code === 0, `exit ${cli.code}: ${JSON.stringify(f)}`);
    const top = await runCli([BASE + 'frame-crash.html?top=1', '--checkers', 'target-size']);
    const t = top.findings || [];
    check('[cli] a checker that fails in the top frame gives a (page) review', t.length === 1 && t[0].selector === '(page)' &&
      t[0].severity === 'review' && /check failed, so the page was not checked/.test(t[0].details) && top.code === 0, `exit ${top.code}: ${JSON.stringify(t)}`);
  }
  {
    const popupEnv = await launch('no-user-gesture-required');
    await assertPage(popupEnv, '[popup frame crash]', 'frame-crash.html', { tool: 'target-size', buttonId: 'run-target-size', wcag: '2.5.8', waitMs: 1500 });
    await popupEnv.ctx.close();
  }
  // The local-file server (audit 2026-12-10, #5): a local target whose own
  // name starts with a dot is a usage error; during a real run the server
  // refuses another Host (403) and any dot-file or dot-folder path (404), and
  // still serves a plain file. The probes use the address the run itself
  // prints, while a long --settle keeps the server up.
  {
    const site = fs.mkdtempSync(path.join(RUN_DIR, 'cli-site-'));
    fs.mkdirSync(path.join(site, '.git'));
    fs.writeFileSync(path.join(site, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(site, '.git', 'config'), 'x');
    fs.writeFileSync(path.join(site, 'data.txt'), 'plain');
    fs.copyFileSync(path.join(REPO, 'test-pages', 'form-labels.html'), path.join(site, 'page.html'));
    fs.copyFileSync(path.join(REPO, 'test-pages', 'form-labels.html'), path.join(site, '.hidden.html'));
    const dot = await runCli([path.join(site, '.hidden.html')]);
    check('[cli] a local target whose name starts with a dot exits 2 with the usage message', dot.code === 2 &&
      /does not serve dot-files/.test(dot.stderr) && !dot.stdout, `exit ${dot.code}: ${dot.stderr}`);

    const child = execFile(process.execPath, [CLI, path.join(site, 'page.html'), '--checkers', 'form-labels',
      '--settle', '15000', '--json', '-'], { maxBuffer: 1e8 });
    let stderr = '';
    const done = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    const origin = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 60000);
      child.stderr.on('data', (d) => {
        stderr += d;
        const m = stderr.match(/Loading (http:\/\/127\.0\.0\.1:\d+)\//);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
    });
    const get = (url, headers = {}) => new Promise((resolve) => {
      http.get(url, { headers }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', (e) => resolve(e.code));
    });
    if (!origin) {
      check('[cli] the local-file server printed its address', false, stderr);
    } else {
      const port = new URL(origin).port;
      check('[cli] the local-file server serves a plain file', (await get(`${origin}/data.txt`)) === 200);
      check('[cli] the local-file server refuses another Host header (403)',
        (await get(`${origin}/data.txt`, { Host: 'evil.example' })) === 403 &&
        (await get(`${origin}/data.txt`, { Host: `localhost:${port}` })) === 403);
      check('[cli] the local-file server does not serve dot-files or dot-folders (404)',
        (await get(`${origin}/.env`)) === 404 && (await get(`${origin}/.git/config`)) === 404 &&
        (await get(`${origin}/%2eenv`)) === 404 && (await get(`${origin}/.hidden.html`)) === 404);
      // Windows 8.3 short names open a dot-file under a name with no dot
      // (ENV~1 = .env). Only where the volume made them; elsewhere nothing
      // to probe, and the check says so.
      const shortNames = ['ENV~1', path.join('GIT~1', 'config')].filter((n) => fs.existsSync(path.join(site, n)));
      const shortCodes = await Promise.all(shortNames.map((n) => get(`${origin}/${n.split(path.sep).join('/')}`)));
      check(`[cli] the local-file server does not serve a dot-file by its 8.3 short name (404; ${shortNames.length ? shortNames.join(', ') : 'no short names on this volume'})`,
        shortCodes.every((c) => c === 404), JSON.stringify({ shortNames, shortCodes }));
    }
    const code = await done;
    check('[cli] the run that was probed still finished (exit 0 or 1)', code === 0 || code === 1, `exit ${code}: ${stderr.slice(-300)}`);
    fs.rmSync(site, { recursive: true, force: true });
  }
}

// What the tool stores and exports (security audit 2026-12-10): no field
// value in a snippet, no formula at the start of an exported cell.
async function securitySection() {
  const env = await launch('no-user-gesture-required');
  // The fixture's data-expect (Target size), then the snippets of that run.
  const f = await assertPage(env, '[security]', 'security.html', { tool: 'target-size', buttonId: 'run-target-size', wcag: '2.5.8', waitMs: 500 });
  const snippetOf = (sel) => (f.find((x) => x.selector === sel) || {}).snippet || '';
  for (const [sel, secret, what] of [
    ['#sec-email', 'jane.doe', 'a text field'],
    ['#sec-password', 'hunter2', 'a password field'],
    ['#sec-untyped', '555-0100', 'a field with no type attribute'],
  ]) {
    check(`[security] ${what}: the value is not in its snippet`,
      /value="•••"/.test(snippetOf(sel)) && !JSON.stringify(f).includes(secret), snippetOf(sel));
  }
  check('[security] a submit button keeps its value (its label) in the snippet', /value="Send"/.test(snippetOf('#sec-submit')), snippetOf('#sec-submit'));
  check('[security] a radio button keeps its value (its option) in the snippet', /value="premium"/.test(snippetOf('#sec-radio')), snippetOf('#sec-radio'));
  const history = await env.popup.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
  check('[security] the run history holds no field value', /sec-email/.test(history) && !/hunter2|jane\.doe|555-0100/.test(history), history.slice(0, 300));

  // The live-region log export: a message that starts with "=" gets a
  // leading apostrophe, so a spreadsheet shows it as text.
  const { page, tabId } = await openFixture(env, 'security.html', 500);
  await clickAndWait(env, 'toggle-live-regions', /^live-regions: monitoring/);
  await page.click('#sec-announce');
  await sleep(500);
  const [download] = await Promise.all([env.popup.waitForEvent('download', { timeout: 15000 }), env.popup.click('#export-live-log')]);
  const csvFile = path.join(RUN_DIR, 'live.csv');
  await download.saveAs(csvFile);
  const csv = fs.readFileSync(csvFile, 'utf8');
  fs.rmSync(csvFile, { force: true });
  check('[security] the live-region log export has the message', /HYPERLINK/.test(csv), csv.slice(0, 300));
  check('[security] the exported message cell starts with an apostrophe, not =', /,"'=HYPERLINK/.test(csv) && !/(^|,)"?=/m.test(csv), csv.slice(0, 400));
  await clickAndWait(env, 'toggle-live-regions', /^live-regions: monitor stopped/);

  // CSS positioning names the control in a bar pinned to the bottom; a
  // field's value must not be that name (the details go to history and CSV).
  await clickAndWait(env, 'run-css-position', /^css-position: \d+ findings/);
  const cp = await storedFindings(env, tabId, 'css-position');
  const pinned = cp.find((x) => x.selector === '#sec-pinned');
  check('[security] CSS positioning reports the pinned bar without the field\'s value',
    !!pinned && pinned.severity === 'review' && !JSON.stringify(cp).includes('PINNED-SECRET'), JSON.stringify(pinned));
  const notes = cp.find((x) => x.selector === '#sec-pinned-notes');
  const editor = cp.find((x) => x.selector === '#sec-pinned-editor');
  check('[security] CSS positioning names a pinned textarea and an editable element without their text',
    !!notes && !!editor && !/PINNED-TEXTAREA|PINNED-EDITABLE/.test(JSON.stringify(cp)), JSON.stringify({ notes, editor }));

  // snippet() on the cases the fixture does not report: an empty value stays
  // as it is, a hidden token and an image input's value are masked, a button
  // keeps its label.
  const snips = await env.popup.evaluate(async (tabId) => {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['checkers/lib/selector.js', 'checkers/lib/findings.js'] });
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const make = (html) => {
          const t = document.createElement('template');
          t.innerHTML = html;
          return globalThis.__a11yFindings.snippet(t.content.firstElementChild);
        };
        return {
          empty: make('<input id="e" value="">'),
          hidden: make('<input type="hidden" name="csrf" value="tok-123">'),
          image: make('<input type="image" src="x.png" value="img-456">'),
          button: make('<input type="BUTTON" value="Go">'),
        };
      },
    });
    return r.result;
  }, tabId);
  check('[security] snippet(): an empty value stays, a hidden token and an image value are masked, a button keeps its label',
    /value=""/.test(snips.empty) && /value="•••"/.test(snips.hidden) && !/tok-123/.test(snips.hidden) &&
      /value="•••"/.test(snips.image) && /value="Go"/.test(snips.button), JSON.stringify(snips));
  await page.close();
  await env.ctx.close();

  // The scanner's sibling writer treats the same cells the same way.
  const { pathToFileURL } = await import('node:url');
  const scannerCsv = await import(pathToFileURL(path.join(REPO, 'tools', 'keyboard-trap-scan', 'lib', 'csv.js')).href);
  const out = scannerCsv.toCsv([{ tool: 't', wcag: '\tz', selector: '=1+1', snippet: '@x', details: '-2', url: '+y' }]);
  check('[security] the scanner CSV puts an apostrophe before = + - @ and tab cells',
    out.includes("\r\nt,'\tz,,'=1+1,'@x,'-2,'+y,,\r\n"), JSON.stringify(out));
}

// The audio checker (1.4.2 / TT 2.A) and Reload and record: real sound.
// Run with --audio or --all.
async function audioSection() {
  // ======================= autoplay ALLOWED, with sound =======================
  let env = await launch('no-user-gesture-required', { sound: true });

  // #10 — audio, playing case.
  // 5 s wait: #over (3.5 s clip) must have ended, so its plain-Run grade is stable.
  await assertPage(env, '[audio allowed]', 'audio-autoplay.html', { tool: 'audio', buttonId: 'run-audio', wcag: '1.4.2', waitMs: 5000 });
  await assertPage(env, '[audio allowed]', 'audio-pause-first.html', { tool: 'audio', buttonId: 'run-audio', wcag: '1.4.2' });
  await assertPage(env, '[audio allowed]', 'audio-script.html', { tool: 'audio', buttonId: 'run-audio', wcag: '1.4.2' });

  // Batch includes audio.
  {
    const { page, tabId } = await openFixture(env, 'audio-pause-first.html');
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await env.popup.evaluate(() => {
      for (const b of document.querySelectorAll('.batch-select')) b.checked = b.dataset.batchId === 'audio' || b.dataset.batchId === 'motion';
    });
    await clickAndWait(env, 'run-selected', /^Batch complete/);
    const f = await storedFindings(env, tabId, 'audio');
    check('[batch] Run selected runs the audio checker', f.length >= 1, JSON.stringify(f));
    await page.close();
  }
  // Reload and record with autoplay allowed: the hook proves the script
  // started #scripted with no user action, so it is a definite fail.
  {
    const { page, tabId } = await openFixture(env, 'audio-autoplay.html', 500);
    await clickAndWait(env, 'record-audio', /after a recorded reload/);
    const f = await storedFindings(env, tabId, 'audio');
    for (const id of ['#scripted', '#delayed', '#over']) {
      const got = severityFor(f, id, '1.4.2');
      check(`[audio allowed recorded] audio-autoplay.html ${id} → fail`, got === 'fail', `got ${got}: ${JSON.stringify(f.map((x) => [x.severity, x.selector]))}`);
    }
    const banner = await env.popup.evaluate(() => document.getElementById('banner').textContent);
    check('[audio allowed recorded] no "recorder did not run" banner', !/recorder did not run/i.test(banner), banner);
    await page.close();
  }
  // Plain Run after a 3.5 s autoplay clip has ended: still reported (never
  // silently missed), capped at review without a recording (PR #16 review).
  {
    const { page, tabId } = await openFixture(env, 'audio-autoplay.html', 6000);
    await clickAndWait(env, 'run-audio', /^audio: \d+ findings/);
    const f = await storedFindings(env, tabId, 'audio');
    const got = severityFor(f, '#over', '1.4.2');
    check('[audio allowed late] ended 3.5 s autoplay #over → review (no recording)', got === 'review', `got ${got}`);
    await page.close();
  }
  // Without Reload and record, the checker must report that no hook ran.
  {
    const { page, tabId } = await openFixture(env, 'audio-pause-first.html', 500);
    const hooked = await env.popup.evaluate(async (tabId) => {
      for (const file of ['checkers/lib/selector.js', 'checkers/lib/findings.js', 'checkers/lib/accname.js', 'checkers/lib/mechanism.js', 'checkers/audio-check.js']) {
        await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
      }
      const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => globalThis.__a11yCheckers.audio().hooked });
      return r.result;
    }, tabId);
    check('[handshake] plain page reports hooked: false', hooked === false, String(hooked));
    await page.close();
  }
  await env.ctx.close();

  // ======================= autoplay BLOCKED, with sound =======================
  env = await launch('document-user-activation-required', { sound: true });
  for (const file of ['audio-autoplay.html', 'audio-pause-first.html', 'audio-script.html']) {
    await assertPage(env, '[audio blocked]', file, { tool: 'audio', buttonId: 'run-audio', attr: 'data-expect-blocked', wcag: '1.4.2' });
  }
  for (const file of ['audio-autoplay.html', 'audio-script.html']) {
    await assertPage(env, '[audio recorded]', file, { tool: 'audio', attr: 'data-expect-recorded', wcag: '1.4.2', recorded: true });
  }
  // Review item 4: play() blocked on load, then the USER starts it from the
  // native controls (a real click; no JS play()). Must not report as autoplay.
  {
    const { page, tabId } = await openFixture(env, 'audio-autoplay.html', 500);
    await clickAndWait(env, 'record-audio', /after a recorded reload/);
    const [sw] = env.ctx.serviceWorkers();
    // Gesture-free (SW) injection: give #scripted native controls.
    await sw.evaluate(async (tabId) => {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const el = document.getElementById('scripted');
          el.controls = true;
          el.scrollIntoView({ block: 'center' });
        },
      });
    }, tabId);
    await page.bringToFront();
    await sleep(300);
    const box = await page.locator('#scripted').boundingBox();
    await page.mouse.click(box.x + 20, box.y + box.height / 2); // native play button
    await sleep(1500);
    const playingNow = await sw.evaluate(async (tabId) => {
      const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => !document.getElementById('scripted').paused });
      return r.result;
    }, tabId);
    check('[item 4] native-controls click started #scripted', playingNow, 'still paused — click missed the play button');
    await env.popup.reload();
    await sleep(500);
    await clickAndWait(env, 'run-audio', /^audio: \d+ findings/);
    const f = await storedFindings(env, tabId, 'audio');
    const got = severityFor(f, '#scripted', '1.4.2');
    check('[item 4] user-started #scripted after blocked play() → pass', got === 'pass', `got ${got}: ${JSON.stringify(f.filter((x) => x.selector === '#scripted').map((x) => x.details.slice(0, 80)))}`);
    await page.close();
  }
  // PR #16 review item 3: a second recordAudio on the same tab is refused.
  {
    const { page, tabId } = await openFixture(env, 'audio-script.html', 500);
    const [a, b] = await env.popup.evaluate(
      (tabId) =>
        Promise.all([
          chrome.runtime.sendMessage({ type: 'recordAudio', tabId }),
          chrome.runtime.sendMessage({ type: 'recordAudio', tabId }),
        ]),
      tabId
    );
    const oks = [a, b].filter((r) => r && r.ok).length;
    const refused = [a, b].find((r) => r && !r.ok);
    check('[concurrent] exactly one recordAudio runs', oks === 1, JSON.stringify([a, b]));
    check('[concurrent] the other is refused as already running', !!refused && /already running/.test(refused.error), JSON.stringify(refused));
    await page.close();
  }
  // Reload and record must leave the debugger detached when no emulation is on.
  {
    const { page, tabId } = await openFixture(env, 'audio-script.html', 500);
    await clickAndWait(env, 'record-audio', /after a recorded reload/);
    // Playwright's own CDP session makes getTargets() report attached:true, so
    // check the extension's stored state (detachIfIdle clears it on detach).
    const state = await env.popup.evaluate(
      async (tabId) => (await chrome.storage.session.get(`tab:${tabId}`))[`tab:${tabId}`] || null,
      tabId
    );
    check('[recorded] extension detached after Reload and record', !state || !state.attached, JSON.stringify(state));
    // A later reload is not hooked (script removed).
    await page.reload();
    await sleep(1000);
    const hooked = await page.evaluate(() => !!window.__a11yAudioHook);
    check('[recorded] hook not installed on the next reload', !hooked, 'hook present after plain reload');
    await page.close();
  }
  await env.ctx.close();

  // ============ autoplay BLOCKED, SIDE PANEL context (review item 2) ============
  env = await launch('document-user-activation-required', { panel: true, sound: true });
  {
    const { page, tabId } = await openFixture(env, 'audio-autoplay.html', 500);
    // Watch for the record button leaving its busy state (aria-disabled, #6)
    // before the cycle finishes; the panel's restricted-UI reset must not
    // clear it.
    await env.popup.evaluate(() => {
      window.__enabledEarly = false;
      const b = document.getElementById('record-audio');
      new MutationObserver(() => {
        const done = /after a recorded reload/.test(document.getElementById('status').textContent);
        if (b.getAttribute('aria-disabled') !== 'true' && !done) window.__enabledEarly = true;
      }).observe(b, { attributes: true, attributeFilter: ['disabled', 'aria-disabled'] });
    });
    await env.popup.evaluate(async (k) => chrome.storage.session.remove(k), `findings:${tabId}`);
    await clickAndWait(env, 'record-audio', /after a recorded reload/);
    const early = await env.popup.evaluate(() => window.__enabledEarly);
    check('[panel recorded] record button stays busy for the whole cycle', !early, 'button left its busy state mid-cycle');
    const f = await storedFindings(env, tabId, 'audio');
    const exps = await expectations(env, tabId, 'data-expect-recorded');
    for (const e of exps) {
      const got = severityFor(f, e.sel, '1.4.2');
      check(`[panel recorded] audio-autoplay.html #${e.id} → ${e.expect}`, got === e.expect, `got ${got}`);
    }
    await page.close();
  }
  await env.ctx.close();
}

// Run history in chrome.storage.local (audit 2026-12-10, finding 6): the
// slim stored shape, old full entries, pruning the oldest URLs near the
// quota, a full store that pruning cannot help, and Clear history for all
// URLs. Its own browser (fresh profile); it clears storage.local at the end.
async function historySection() {
  const env = await launch('no-user-gesture-required');
  const run = () => clickAndWait(env, 'run-target-size', /^target-size: \d+ findings/);
  const store = (tabId) =>
    env.popup.evaluate(async (k) => (await chrome.storage.session.get(k))[k], `findings:${tabId}`);
  const getLocal = (keys) => env.popup.evaluate(async (k) => chrome.storage.local.get(k), keys);
  const bannerText = () =>
    env.popup.evaluate(() => (document.getElementById('banner').hidden ? '' : document.getElementById('banner').textContent));
  const SLIM_FIELDS = new Set(['wcag', 'severity', 'selector', 'snippet', 'details', 'url']);
  // popup.js normUrl: origin + path + query (the hash dropped).
  const normUrlE2E = (u) => {
    const x = new URL(u);
    return x.origin + x.pathname + x.search;
  };

  // ---- slim shape, an old full entry, resolved rows
  {
    const { page, tabId } = await openFixture(env, 'tiny-targets.html', 800);
    const url = BASE + 'tiny-targets.html';
    const key = `history:${url}:target-size`;
    // An entry in the old full shape (no `at`), with a finding the page does not have.
    await env.popup.evaluate(
      ({ key, url }) =>
        chrome.storage.local.set({
          [key]: { findings: [{ tool: 'target-size', wcag: '2.5.8', severity: 'fail', selector: '#gone', snippet: '<button id="gone">', details: 'Old full entry.', url, timestamp: '2026-01-01T00:00:00.000Z', status: 'new' }] },
        }),
      { key, url }
    );
    await run();
    let s = await store(tabId);
    let tf = s.tools['target-size'];
    const old = tf.resolved.find((f) => f.selector === '#gone');
    check('[history] an old full entry still gives a resolved row', !!old && old.tool === 'target-size' && old.wcag === '2.5.8' && old.severity === 'fail' && old.snippet === '<button id="gone">' && old.details === 'Old full entry.' && old.url === url && old.status === 'resolved', JSON.stringify(tf.resolved));
    let entry = (await getLocal(key))[key];
    check('[history] the stored entry has a written-at time', typeof entry.at === 'number' && Math.abs(Date.now() - entry.at) < 120000, JSON.stringify(entry.at));
    check('[history] the stored entry has the slim shape (no tool, timestamp, status, or url of the run)', entry.findings.length === tf.findings.length && entry.findings.length > 0 && entry.findings.every((f) => Object.keys(f).every((k) => SLIM_FIELDS.has(k)) && !('url' in f) && f.wcag && f.severity && f.selector), JSON.stringify(entry.findings[0]));
    const fullBytes = JSON.stringify({ findings: tf.findings }).length;
    const slimBytes = JSON.stringify(entry).length;
    const n = tf.findings.length;
    check(`[history] slim entry is smaller: ${fullBytes} → ${slimBytes} bytes for ${n} findings (${Math.round(fullBytes / n)} → ${Math.round(slimBytes / n)} per finding)`, slimBytes < fullBytes * 0.85, `${fullBytes} → ${slimBytes}`);

    // A finding goes away: its resolved row comes from the slim entry.
    const gone = tf.findings.find((f) => /spaced-button/.test(f.snippet));
    await page.evaluate(() => document.querySelector('.spaced-button').remove());
    await run();
    s = await store(tabId);
    tf = s.tools['target-size'];
    const res = tf.resolved.find((f) => gone && f.selector === gone.selector);
    check('[history] a finding that went away is a full resolved row from the slim entry', !!res && res.tool === 'target-size' && res.wcag === gone.wcag && res.severity === gone.severity && res.snippet === gone.snippet && res.details === gone.details && res.url === url && res.status === 'resolved' && !!res.timestamp, JSON.stringify(tf.resolved));
    check('[history] the other findings read "existing" against the slim entry', tf.findings.length > 0 && tf.findings.every((f) => f.status === 'existing'), JSON.stringify(tf.findings.map((f) => f.status)));
    const summary = await env.popup.evaluate(() => document.getElementById('report-summary').textContent);
    check('[history] the report counts the resolved row', /\b1 resolved\./.test(summary), summary);
    await page.close();
  }

  // ---- near the quota: the oldest URLs are pruned, the current URL is kept
  {
    const { page, tabId } = await openFixture(env, 'tiny-targets.html?q=prune', 800);
    const url = BASE + 'tiny-targets.html?q=prune';
    const B = 400000;
    const info = await env.popup.evaluate(
      async ({ url, B }) => {
        await chrome.storage.local.clear();
        const blob = (n) => ({ findings: [{ wcag: '1.1.1', severity: 'review', selector: '(page)', details: 'x'.repeat(n) }] });
        const now = Date.now();
        // The current URL's other tool, with no `at` (the oldest): never removed.
        await chrome.storage.local.set({ [`history:${url}:motion`]: blob(B) });
        for (let i = 0; i < 3; i++) await chrome.storage.local.set({ [`history:https://noat-${i}.example:8080/p:target-size`]: blob(B) });
        for (let i = 0; i < 5; i++) {
          const v = { ...blob(B / 2), at: 1000 + i };
          await chrome.storage.local.set({ [`history:https://old-${i}.example/p?a=1:motion`]: v, [`history:https://old-${i}.example/p?a=1:target-size`]: v });
        }
        for (let i = 0; i < 16; i++) await chrome.storage.local.set({ [`history:https://new-${i}.example/:motion`]: { ...blob(B), at: now } });
        await chrome.storage.local.set({ contrastChecks: { aa: true, aaa: false, apca: true } });
        return { used: await chrome.storage.local.getBytesInUse(null), budget: Math.floor(chrome.storage.local.QUOTA_BYTES * 0.8) };
      },
      { url, B }
    );
    check('[history] the prune fixture fills storage past the budget', info.used > info.budget + 1.2e6, JSON.stringify(info));
    await run();
    const s = await store(tabId);
    const tf = s && normUrlE2E(s.url) === url && s.tools['target-size'];
    check('[history] near the quota the run still stores and shows its findings', !!tf && tf.findings.length > 0 && (await bannerText()) === '', `${JSON.stringify(s && s.url)} banner=${await bannerText()}`);
    const after = await env.popup.evaluate(async () => ({
      keys: Object.keys(await chrome.storage.local.get(null)),
      used: await chrome.storage.local.getBytesInUse(null),
    }));
    const has = (k) => after.keys.includes(k);
    check('[history] the current URL keeps its other tool and gets its new entry', has(`history:${url}:motion`) && has(`history:${url}:target-size`), JSON.stringify(after.keys.filter((k) => k.includes('q=prune'))));
    check('[history] URLs with no written-at time are pruned first', [0, 1, 2].every((i) => !has(`history:https://noat-${i}.example:8080/p:target-size`)), JSON.stringify(after.keys.filter((k) => k.includes('noat'))));
    const oldKept = [0, 1, 2, 3, 4].map((i) => has(`history:https://old-${i}.example/p?a=1:motion`));
    const pairs = [0, 1, 2, 3, 4].every((i) => has(`history:https://old-${i}.example/p?a=1:motion`) === has(`history:https://old-${i}.example/p?a=1:target-size`));
    check('[history] then the oldest URLs, with all their tool keys, in written-at order', !oldKept[0] && pairs && oldKept.every((k, i) => !k || oldKept.slice(i).every(Boolean)), JSON.stringify(oldKept));
    check('[history] recently written URLs and settings are kept', [...Array(16).keys()].every((i) => has(`history:https://new-${i}.example/:motion`)) && has('contrastChecks'), JSON.stringify(after.keys.length));
    check('[history] the store is under the budget after the prune', after.used <= info.budget, JSON.stringify({ used: after.used, budget: info.budget }));
    await page.close();
  }

  // ---- storage full of other data: pruning cannot help, the run still shows findings
  {
    const { page, tabId } = await openFixture(env, 'tiny-targets.html?q=full', 800);
    const url = BASE + 'tiny-targets.html?q=full';
    await env.popup.evaluate(async () => {
      await chrome.storage.local.clear();
      let n = 0;
      for (const size of [200000, 20000, 2000, 200, 20]) {
        for (;;) {
          try {
            await chrome.storage.local.set({ [`filler-${n}`]: 'x'.repeat(size) });
            n++;
          } catch (e) {
            if (!/quota/i.test(e.message)) throw e;
            break;
          }
        }
      }
    });
    await run();
    const s = await store(tabId);
    const tf = s && normUrlE2E(s.url) === url && s.tools['target-size'];
    check('[history] with a full store the run still stores and shows its findings', !!tf && tf.findings.length > 0, JSON.stringify(s && s.url));
    const b = await bannerText();
    check('[history] with a full store the banner says the history was not saved', /history of this run was not saved/.test(b) && !/Checker failed/.test(b), b);
    const key = `history:${url}:target-size`;
    check('[history] with a full store no history entry is written', !(key in (await getLocal(key))), 'entry was written');
    await page.close();
  }

  // ---- Clear history for all URLs removes history:* only
  {
    const { page } = await openFixture(env, 'tiny-targets.html', 300);
    const settings = {
      'tableClass:http://h/p': { 'http://h/p|table': 'data' },
      contrastChecks: { aa: true, aaa: true, apca: false },
      autoUpdateSeconds: 12,
      batchSelection: { motion: false },
    };
    await env.popup.evaluate(async (settings) => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        ...settings,
        'history:http://h:8080/p:motion': { findings: [] },
        'history:http://h:8080/p:target-size': { findings: [], at: 1 },
        'history:https://other.example/:contrast': { findings: [] },
      });
    }, settings);
    const named = await env.popup.getByRole('button', { name: 'Clear history for all URLs' }).count();
    check('[history] Clear history for all URLs has its accessible name', named === 1, String(named));
    await clickAndWait(env, 'clear-all-history', /^Cleared \d+ stored run/);
    const after = await getLocal(null);
    const status = await env.popup.evaluate(() => document.getElementById('status').textContent);
    check('[history] Clear history for all URLs removes every history key', !Object.keys(after).some((k) => k.startsWith('history:')), JSON.stringify(Object.keys(after)));
    check('[history] Clear history for all URLs keeps the settings keys', JSON.stringify(Object.fromEntries(Object.keys(settings).map((k) => [k, after[k]]))) === JSON.stringify(settings), JSON.stringify(after));
    check('[history] Clear history for all URLs announces the count', /^Cleared 3 stored run\(s\) for 2 URL\(s\)\./.test(status), status);
    const focus = await env.popup.evaluate(() => {
      const b = document.getElementById('clear-all-history');
      return { focused: document.activeElement === b, busy: b.getAttribute('aria-disabled'), disabled: b.disabled };
    });
    check('[history] Clear history for all URLs keeps focus and is not left busy', focus.focused && focus.busy === null && !focus.disabled, JSON.stringify(focus));
    await page.close();
  }

  await env.popup.evaluate(() => chrome.storage.local.clear());
  await env.ctx.close();
}

// The ids that --only takes, in run order. Everything here is muted. The audio
// section is not in the list, because it plays sound: only --audio and --all
// run it.
const SECTIONS = {
  'content-script': contentScriptSection,
  motion: motionSection,
  activation: activationSection,
  'auto-update': autoUpdateSection,
  keyboard: keyboardSection,
  'form-labels': formLabelsSection,
  tables: tablesSection,
  'cdp-isolated': cdpIsolatedSection,
  'css-position': cssPositionSection,
  contrast: contrastSection,
  'error-capture': errorCaptureSection,
  'input-watcher': inputWatcherSection,
  popup: popupSection,
  reflow: reflowSection,
  'run-tab': runTabSection,
  history: historySection,
  cli: cliSection,
  security: securitySection,
};

const unknown = (opts.only || []).filter((id) => !Object.hasOwn(SECTIONS, id));
if (unknown.length) usageError(`Unknown section id: ${unknown.join(', ')}\nValid ids: ${Object.keys(SECTIONS).join(', ')}`);

const plan = [];
if (opts.all || !opts.audio) plan.push(...Object.entries(SECTIONS).filter(([id]) => !opts.only || opts.only.includes(id)));
if (opts.all || opts.audio) plan.push(['audio', audioSection]);

// Rejects when the promise takes longer than ms.
function within(promise, ms, message) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
// A call into a page that never answers has no time limit in Playwright. This
// one keeps a section that hangs from holding up the sections after it. The
// longest section takes under a minute on GitHub, and minutes on a busy PC.
const SECTION_LIMIT = 10 * 60000;

for (const [id, run] of plan) {
  const start = Date.now();
  const before = pass + fail;
  console.log(`\n== ${id}`);
  let ended = false;
  const running = run().finally(() => {
    ended = true;
  });
  try {
    await within(running, SECTION_LIMIT, `the section did not end in ${SECTION_LIMIT / 60000} minutes`);
  } catch (e) {
    check(`[${id}] script error`, false, e.stack);
  }
  // A section that threw or hung leaves its browser open.
  for (const ctx of [...openContexts]) await within(ctx.close(), 30000, 'close').catch(() => {});
  // With its browser closed, a section that hung ends too. If one does not,
  // its late checks would count in the next section, so the run stops here.
  await within(running, 30000, 'end').catch(() => {});
  if (!ended) {
    check(`[${id}] ended after its browser closed`, false, 'the run stops here; the sections after this one did not run');
    break;
  }
  // A section that checked nothing proves nothing.
  if (pass + fail === before) check(`[${id}] ran at least one check`, false, 'the section made no check');
  console.log(`== ${id}: ${pass + fail - before} checks, ${Math.round((Date.now() - start) / 1000)} s`);
}
server.close();

if (failures.length) console.log(`\nFailed:\n${failures.join('\n')}`);
// On Linux, output to a pipe is asynchronous, and CI pipes this to tee. Exit
// after the last line is out, or the end of the report can be lost.
process.stdout.write(`\n${pass}/${pass + fail} passed\n`, () => quit(fail ? 1 : 0));

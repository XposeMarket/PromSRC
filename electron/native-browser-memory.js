'use strict';

// Memory guardrails for in-app browser tabs.
//
// Every in-app tab is a Chromium renderer (plus one more per cross-site ad
// iframe). The Dec 1 2026 pressure test reached 98 Electron processes and
// 7.3 GB private memory with 16 heavy tabs, and a finished chat's hidden tab
// stayed alive at ~320 MB. These pure helpers decide which tabs to put to
// SLEEP (renderer destroyed, URL + title kept, reloaded when used again) and
// which to CLOSE outright. main.js applies the plan; nothing here touches
// Electron, so the rules are unit-testable.
//
// Never touched: the presented tab (the user is looking at it), any tab
// holding an activity lease (an action is running on it), and any tab the
// caller marks `protected` (main.js does this for pages with edited form
// fields, a non-empty editor or playing media, like Chrome's Memory Saver, so
// a composer prepared for an approval is never reloaded away).
//
// Closing stays on the existing idle limit (24 h by default,
// PROMETHEUS_NATIVE_BROWSER_IDLE_CLOSE_HOURS), which matches the pending
// approval max age. Sleeping is what frees the memory.

const MB = 1024 * 1024;
const GB = 1024 * MB;

const NATIVE_BROWSER_MEMORY_DEFAULTS = Object.freeze({
  // Awake (rendering) tabs per chat/agent; older hidden ones sleep.
  maxLiveTabsPerSession: 6,
  // Awake tabs across every chat/agent together.
  maxLiveTabsTotal: 12,
  // Hard ceiling on tabs (awake + asleep) per chat; the oldest close.
  maxTabsPerSession: 30,
  // A hidden tab nobody touched for this long goes to sleep.
  sleepAfterMs: 10 * 60_000,
  // A hidden or sleeping tab nobody touched for this long is closed
  // (main.js passes the existing idle-close setting).
  closeAfterMs: 24 * 3_600_000,
  // Memory pressure: system free memory below this share of RAM...
  minFreeMemoryRatio: 0.1,
  // ...or in-app browser pages using more than this (0 = derive from RAM).
  browserBudgetBytes: 0,
  // Under pressure, a hidden tab must have been idle this long to sleep.
  pressureMinIdleMs: 30_000,
  // Under pressure, at most this many tabs sleep per check (checks run every 10 s).
  pressureSleepsPerPass: 3,
});

function positiveNumber(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= min) return fallback;
  return Math.min(max, number);
}

/** min(4 GB, 25 % of RAM), never below 1 GB. */
function defaultBrowserBudgetBytes(totalMemBytes) {
  const total = Number(totalMemBytes) || 8 * GB;
  return Math.max(1 * GB, Math.min(4 * GB, Math.floor(total * 0.25)));
}

/**
 * Policy from defaults, user settings / main.js (overrides) and env knobs:
 *   PROMETHEUS_NATIVE_BROWSER_SLEEP_MINUTES (0 disables idle sleep)
 *   PROMETHEUS_NATIVE_BROWSER_MAX_LIVE_TABS (total awake tabs)
 * overrides.closeAfterMs comes from PROMETHEUS_NATIVE_BROWSER_IDLE_CLOSE_HOURS
 * (resolveNativeBrowserIdleCloseMs); 0 disables idle closing.
 */
function resolveNativeBrowserMemoryPolicy(overrides = {}, env = process.env, totalMemBytes = 0) {
  const d = NATIVE_BROWSER_MEMORY_DEFAULTS;
  const policy = { ...d };
  const sleepMinutes = String(env?.PROMETHEUS_NATIVE_BROWSER_SLEEP_MINUTES ?? '').trim();
  if (sleepMinutes !== '' && Number.isFinite(Number(sleepMinutes)) && Number(sleepMinutes) >= 0) {
    policy.sleepAfterMs = Math.floor(Number(sleepMinutes) * 60_000);
  }
  if (overrides && Number.isFinite(Number(overrides.closeAfterMs)) && Number(overrides.closeAfterMs) >= 0) {
    policy.closeAfterMs = Math.floor(Number(overrides.closeAfterMs));
  }
  policy.maxLiveTabsTotal = Math.round(positiveNumber(env?.PROMETHEUS_NATIVE_BROWSER_MAX_LIVE_TABS, d.maxLiveTabsTotal, { min: 1, max: 64 }));
  if (overrides && typeof overrides === 'object') {
    if (overrides.maxLiveTabsPerSession != null) {
      policy.maxLiveTabsPerSession = Math.round(positiveNumber(overrides.maxLiveTabsPerSession, d.maxLiveTabsPerSession, { min: 0, max: 30 }));
    }
    if (overrides.maxLiveTabsTotal != null) {
      policy.maxLiveTabsTotal = Math.round(positiveNumber(overrides.maxLiveTabsTotal, policy.maxLiveTabsTotal, { min: 0, max: 64 }));
    }
  }
  // A chat may never be allowed more awake tabs than the whole app.
  policy.maxLiveTabsTotal = Math.max(policy.maxLiveTabsTotal, policy.maxLiveTabsPerSession);
  policy.browserBudgetBytes = positiveNumber(overrides?.browserBudgetBytes, defaultBrowserBudgetBytes(totalMemBytes));
  return policy;
}

/**
 * Is the machine (or the in-app browser) short on memory right now?
 * freeBytes/totalBytes: os.freemem()/os.totalmem(). browserBytes: private
 * memory of in-app browser pages (renderers other than the Prometheus UI).
 */
function nativeMemoryPressure({ freeBytes, totalBytes, browserBytes, policy } = {}) {
  const p = policy || NATIVE_BROWSER_MEMORY_DEFAULTS;
  const total = Number(totalBytes) || 0;
  const free = Number(freeBytes);
  if (total > 0 && Number.isFinite(free) && free / total < p.minFreeMemoryRatio) {
    return { pressured: true, reason: 'low-system-memory', freeRatio: free / total };
  }
  const budget = Number(p.browserBudgetBytes) || 0;
  if (budget > 0 && Number(browserBytes) > budget) {
    return { pressured: true, reason: 'browser-budget', browserBytes: Number(browserBytes) };
  }
  return { pressured: false, reason: '' };
}

// Unknown activity time never counts as idle (kept, as before).
function idleFor(tab, now) {
  const last = Number(tab.lastActivityAt);
  if (!Number.isFinite(last) || last <= 0) return 0;
  return Math.max(0, now - last);
}

function movable(tab) {
  return !tab.presented && !tab.leased && !tab.protected;
}

// Least recently used first.
function byLru(a, b) {
  return (Number(a.lastActivityAt) || 0) - (Number(b.lastActivityAt) || 0);
}

/**
 * Which tabs to close outright. tabs: [{ key, sessionId, presented, leased,
 * asleep, lastActivityAt, protected? }].
 * Returns [{ key, reason: 'idle' | 'tab-limit' }].
 */
function planNativeTabCloses(tabs, { now = Date.now(), policy = NATIVE_BROWSER_MEMORY_DEFAULTS } = {}) {
  const out = [];
  const closing = new Set();
  const list = Array.isArray(tabs) ? tabs : [];
  if (policy.closeAfterMs > 0) {
    for (const tab of list) {
      if (movable(tab) && idleFor(tab, now) >= policy.closeAfterMs) {
        out.push({ key: tab.key, reason: 'idle' });
        closing.add(tab.key);
      }
    }
  }
  const bySession = new Map();
  for (const tab of list) {
    if (closing.has(tab.key)) continue;
    const sid = String(tab.sessionId || '');
    if (!bySession.has(sid)) bySession.set(sid, []);
    bySession.get(sid).push(tab);
  }
  for (const sessionTabs of bySession.values()) {
    let excess = sessionTabs.length - policy.maxTabsPerSession;
    if (excess <= 0) continue;
    for (const tab of sessionTabs.filter(movable).sort(byLru)) {
      if (excess <= 0) break;
      out.push({ key: tab.key, reason: 'tab-limit' });
      closing.add(tab.key);
      excess -= 1;
    }
  }
  return out;
}

/**
 * Which awake tabs to put to sleep. Same tab shape as planNativeTabCloses.
 * pressure: result of nativeMemoryPressure (or null).
 * Returns [{ key, reason: 'idle' | 'chat-limit' | 'app-limit' | 'memory' }].
 */
function planNativeTabSleeps(tabs, { now = Date.now(), policy = NATIVE_BROWSER_MEMORY_DEFAULTS, pressure = null } = {}) {
  const out = [];
  const sleeping = new Set();
  const awake = (Array.isArray(tabs) ? tabs : []).filter((tab) => !tab.asleep);
  const take = (tab, reason) => {
    if (sleeping.has(tab.key)) return false;
    sleeping.add(tab.key);
    out.push({ key: tab.key, reason });
    return true;
  };
  if (policy.sleepAfterMs > 0) {
    for (const tab of awake) {
      if (movable(tab) && idleFor(tab, now) >= policy.sleepAfterMs) take(tab, 'idle');
    }
  }
  // Per chat/agent awake cap.
  const bySession = new Map();
  for (const tab of awake) {
    const sid = String(tab.sessionId || '');
    if (!bySession.has(sid)) bySession.set(sid, []);
    bySession.get(sid).push(tab);
  }
  if (policy.maxLiveTabsPerSession > 0) {
    for (const sessionTabs of bySession.values()) {
      let excess = sessionTabs.filter((tab) => !sleeping.has(tab.key)).length - policy.maxLiveTabsPerSession;
      for (const tab of sessionTabs.filter(movable).sort(byLru)) {
        if (excess <= 0) break;
        if (take(tab, 'chat-limit')) excess -= 1;
      }
    }
  }
  // Whole-app awake cap.
  if (policy.maxLiveTabsTotal > 0) {
    let excess = awake.filter((tab) => !sleeping.has(tab.key)).length - policy.maxLiveTabsTotal;
    for (const tab of awake.filter(movable).sort(byLru)) {
      if (excess <= 0) break;
      if (take(tab, 'app-limit')) excess -= 1;
    }
  }
  // Memory pressure: a few least recently used, briefly idle tabs per pass.
  if (pressure?.pressured) {
    let budget = Math.max(1, Number(policy.pressureSleepsPerPass) || 1);
    for (const tab of awake.filter(movable).sort(byLru)) {
      if (budget <= 0) break;
      if (idleFor(tab, now) < policy.pressureMinIdleMs) continue;
      if (take(tab, 'memory')) budget -= 1;
    }
  }
  return out;
}

const SLEEP_REASON_TEXT = Object.freeze({
  idle: 'unused for a while',
  'chat-limit': 'this chat has too many open tabs',
  'app-limit': 'too many tabs are open across chats',
  memory: 'the computer is low on memory',
});

/** One plain line for tool results / logs. */
function describeNativeTabSleep({ title = '', url = '', reason = '' } = {}) {
  const name = String(title || '').trim() || String(url || '').trim() || 'a tab';
  const why = SLEEP_REASON_TEXT[reason] || 'to save memory';
  return `Put "${name.slice(0, 80)}" to sleep (${why}). It reloads when selected or used.`;
}

// Run in a page before it sleeps. A page is NOT safe to sleep when it has
// edited form fields, a non-empty editor (contenteditable) or audible media:
// reloading it would lose the user's or agent's work (for example a composer
// prepared for an approval). Anything that throws is treated as unsafe.
const NATIVE_SLEEP_SAFETY_SCRIPT = `(() => {
  try {
    const texty = /^(text|search|email|url|tel|password|number|date|datetime-local|month|week|time|color|range)$/i;
    // The value a field shows before anyone touches it. A range or color input
    // without a value attribute starts at its midpoint / #000000, not '', so
    // build a fresh input with the same attributes and read its value.
    const initialValue = (el) => {
      if (el.tagName === 'TEXTAREA') return el.defaultValue;
      const fresh = document.createElement('input');
      fresh.type = el.type;
      for (const name of ['min', 'max', 'step', 'value']) if (el.hasAttribute(name)) fresh.setAttribute(name, el.getAttribute(name));
      return fresh.value;
    };
    // A single-choice select with no option marked selected starts on its
    // first enabled option.
    const selectChanged = (el) => {
      const options = [...el.options];
      if (el.multiple || el.size > 1) return options.some((o) => o.selected !== o.defaultSelected);
      let initial = options.findIndex((o) => o.defaultSelected);
      if (initial < 0) initial = options.findIndex((o) => !o.disabled);
      return el.selectedIndex !== initial;
    };
    let dirty = false;
    for (const el of document.querySelectorAll('input, textarea, select')) {
      if (el.disabled || el.type === 'hidden') continue;
      if (el.tagName === 'SELECT') { if (selectChanged(el)) { dirty = true; break; } continue; }
      if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked !== el.defaultChecked) { dirty = true; break; } continue; }
      if (el.tagName === 'TEXTAREA' || texty.test(el.type || 'text')) { if (el.value !== initialValue(el)) { dirty = true; break; } }
    }
    // An editor that loaded with content (a CMS page, a doc viewer) is not
    // dirty; one that someone typed into (NATIVE_EDIT_TRACKER_SCRIPT saw an
    // input event) and still holds text is.
    if (!dirty && window.__promEdited === true) {
      for (const el of document.querySelectorAll('[contenteditable]')) {
        if (el.isContentEditable && String(el.innerText || '').trim().length > 0) { dirty = true; break; }
      }
    }
    const media = [...document.querySelectorAll('video, audio')].some((m) => !m.paused && !m.muted && m.readyState > 2);
    return { safe: !dirty && !media, dirty, media };
  } catch (error) {
    return { safe: false, error: String(error && error.message || error) };
  }
})()`;

// Installed on every in-app page at dom-ready (main.js): remembers that
// someone typed (the user, an agent fill, or CDP text input all fire input
// events), so the sleep check can tell an edited editor from one that loaded
// with content.
const NATIVE_EDIT_TRACKER_SCRIPT = `(() => {
  if (window.__promEditTracker) return;
  window.__promEditTracker = true;
  const mark = () => { window.__promEdited = true; };
  addEventListener('beforeinput', mark, true);
  addEventListener('input', mark, true);
})()`;

/** Sum private bytes of renderer processes that are not the Prometheus UI. */
function sumNativeBrowserPageBytes(processMetrics, excludePids = []) {
  const skip = new Set((excludePids || []).map(Number).filter((pid) => pid > 0));
  let total = 0;
  for (const metric of Array.isArray(processMetrics) ? processMetrics : []) {
    const type = String(metric?.type || '').toLowerCase();
    if (type !== 'tab' && type !== 'renderer') continue;
    if (skip.has(Number(metric?.pid))) continue;
    const bytes = Number(metric?.memory?.privateBytes ?? metric?.memory?.workingSetSize ?? 0);
    if (Number.isFinite(bytes) && bytes > 0) total += bytes;
  }
  return total;
}

module.exports = {
  NATIVE_EDIT_TRACKER_SCRIPT,
  NATIVE_SLEEP_SAFETY_SCRIPT,
  NATIVE_BROWSER_MEMORY_DEFAULTS,
  defaultBrowserBudgetBytes,
  resolveNativeBrowserMemoryPolicy,
  nativeMemoryPressure,
  planNativeTabCloses,
  planNativeTabSleeps,
  describeNativeTabSleep,
  sumNativeBrowserPageBytes,
};

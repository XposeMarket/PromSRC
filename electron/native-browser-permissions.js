'use strict';
// Site permissions for the in-app browser (plans/inapp-browser-permissions/PLAN.md,
// challenge in DEBATE.md).
//
// Electron grants every permission when no handler is installed. Here a few
// harmless ones are allowed, device access, screen capture and unknown kinds
// are denied, and everything else (camera, microphone, location,
// notifications, clipboard reading, MIDI, opening other apps, ...) waits for
// the user's answer: a bar above the page on the desktop, or a question card
// in the chat that owns the tab. No answer = denied.
//
// Answers are keyed by profile partition + the page's top-level origin.
// Requests from an embedded cross-site frame are kept apart from the page's
// own (their own waiting request, never "Always"), and some kinds are denied
// outright for frames. A remembered "Always" for camera, microphone, location
// or clipboard reading only applies to the tab on screen: a hidden (agent)
// tab is asked every time. A remembered Block applies everywhere.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ALLOWED = new Set(['fullscreen', 'pointerLock', 'keyboardLock', 'clipboard-sanitized-write', 'mediaKeySystem', 'storage-access', 'top-level-storage-access']);
// 'sensors' (motion sensors) is denied without asking: sites like x.com request it on
// every load, desktops rarely have the hardware, and Firefox never offers it.
const DENIED = new Set(['hid', 'serial', 'usb', 'fileSystem', 'display-capture', 'sensors', 'unknown']);
const LABELS = Object.freeze({
  camera: 'use your camera',
  microphone: 'use your microphone',
  geolocation: 'know your location',
  notifications: 'show notifications',
  'clipboard-read': 'read your clipboard',
  midi: 'use MIDI devices',
  midiSysex: 'fully control MIDI devices',
  'idle-detection': 'know when you are away',
  'window-management': 'manage windows on all your screens',
  'speaker-selection': 'choose your speakers',
});
// Denied outright when an embedded cross-site frame asks.
const FRAME_DENIED = new Set(['notifications', 'idle-detection', 'window-management']);
// A remembered allow for these only applies to the tab on screen.
const ON_SCREEN_ONLY = new Set(['camera', 'microphone', 'geolocation', 'clipboard-read']);
// App links that may be allowed "Always" (others are asked every time).
const SAFE_EXTERNAL_SCHEMES = new Set(['mailto', 'tel', 'sms', 'zoommtg', 'zoomus', 'msteams', 'slack', 'spotify']);
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
// Waiting requests per tab: a page with many frames cannot flood the bar or the chat.
const MAX_WAITING_PER_TAB = 3;
// Of those slots, frames (any embedded origin) may hold at most this many; the page always keeps one.
const MAX_FRAME_WAITING_PER_TAB = 2;
const DECISIONS = new Set(['allow', 'allow-always', 'block']);

/** 'allow' | 'deny' | 'ask' for an Electron permission name. */
function classifyNativePermission(permission) {
  const name = String(permission || '');
  if (ALLOWED.has(name)) return 'allow';
  if (DENIED.has(name) || !name) return 'deny';
  return 'ask';
}

/** What is asked for, one entry per thing the user decides on. */
function nativePermissionKinds(permission, details = {}) {
  if (permission === 'media') {
    const types = Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
    const kinds = [];
    if (types.includes('video')) kinds.push('camera');
    if (types.includes('audio')) kinds.push('microphone');
    return kinds.length ? kinds : ['camera', 'microphone'];
  }
  if (permission === 'openExternal') return [`openExternal:${externalScheme(details.externalURL)}`];
  return [String(permission || 'unknown')];
}

function externalScheme(url) {
  const m = /^([a-z][a-z0-9+.-]{0,30}):/i.exec(String(url || ''));
  return m ? m[1].toLowerCase() : 'unknown';
}

/** http(s) origin of a URL, '' for anything else (file:, data:, about:, chrome-error:). */
function webOrigin(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch { return ''; }
}

function kindLabel(kind) {
  if (kind.startsWith('openExternal:')) return `open ${kind.slice(13)}: links in another app`;
  return LABELS[kind] || '';
}

function hostOf(origin) {
  try { return new URL(origin).host; } catch { return String(origin || ''); }
}

function describeNativePermissionRequest(origin, kinds, fromFrame = '') {
  const wants = kinds.map((k) => kindLabel(k) || `use "${k}"`);
  const list = wants.length > 1 ? `${wants.slice(0, -1).join(', ')} and ${wants[wants.length - 1]}` : wants[0];
  return fromFrame ? `${hostOf(fromFrame)} (embedded in ${hostOf(origin)}) wants to ${list}` : `${hostOf(origin)} wants to ${list}`;
}

/** Whether "Always" may be offered/stored for this request. */
function canRememberAllow(kinds, fromFrame) {
  if (fromFrame) return false;
  return kinds.every((k) => (k.startsWith('openExternal:') ? SAFE_EXTERNAL_SCHEMES.has(k.slice(13)) : !!LABELS[k]));
}

/**
 * Decides before asking: 'deny' for frame-only denials and hidden-tab app
 * links, 'ask' otherwise. (Remembered answers are applied by the broker.)
 */
function preDecideNativePermission({ kinds, fromFrame = '', onScreen = true }) {
  if (fromFrame && kinds.some((k) => FRAME_DENIED.has(k) || k.startsWith('openExternal:'))) return 'deny';
  if (!onScreen && kinds.some((k) => k.startsWith('openExternal:'))) return 'deny';
  return 'ask';
}

// --- remembered answers ------------------------------------------------------

/**
 * <userData>/inapp-site-permissions.json:
 *   { version: 1, sites: { "<partition>|<origin>": { "<kind>": { decision: "allow"|"block", at } } } }
 * A missing file reads as empty; a file that is not JSON is moved aside to
 * "<name>.corrupt-<timestamp>". Any other read error reads as empty for now,
 * is not cached, and blocks writes until a read succeeds, so a transient error
 * never overwrites the real file. Writes are atomic (temp + rename).
 */
function createSitePermissionStore(file) {
  let cache = null;
  const emptyStore = () => ({ version: 1, sites: {} });
  const read = () => {
    if (cache) return cache;
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') return (cache = emptyStore());
      // Not cached: the next call retries, and writes wait until a read succeeds.
      console.warn(`[site-permissions] could not read ${file} (${error?.code || error?.message || error}); answers are not saved until it reads again`);
      return emptyStore();
    }
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {
      const quarantine = `${file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(file, quarantine);
        console.warn(`[site-permissions] ${file} was not valid JSON; moved it to ${quarantine}`);
      } catch (error) {
        console.warn(`[site-permissions] ${file} is not valid JSON and could not be moved aside (${error?.message || error}); answers are not saved until it is fixed`);
        return emptyStore();
      }
    }
    const sites = {};
    if (parsed && typeof parsed === 'object' && parsed.sites && typeof parsed.sites === 'object') {
      for (const [key, kinds] of Object.entries(parsed.sites)) {
        if (!/^[^|]+\|https?:\/\/[^|]+$/.test(key) || !kinds || typeof kinds !== 'object') continue;
        for (const [kind, entry] of Object.entries(kinds)) {
          const decision = entry && typeof entry === 'object' ? entry.decision : entry;
          if (decision !== 'allow' && decision !== 'block') continue;
          (sites[key] ||= {})[kind] = { decision, at: Number(entry?.at) || 0 };
        }
      }
    }
    return (cache = { version: 1, sites });
  };
  const write = () => {
    // No cache means the file could not be read: never overwrite it blind.
    if (!cache) { console.warn(`[site-permissions] not saving ${file}: it could not be read`); return; }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
      fs.renameSync(tmp, file);
    } catch (error) {
      console.warn(`[site-permissions] could not save ${file}: ${error?.message || error}`);
    }
  };
  const keyOf = (partition, origin) => `${String(partition || '')}|${origin}`;
  return {
    get(partition, origin, kind) {
      return read().sites[keyOf(partition, origin)]?.[kind]?.decision;
    },
    set(partition, origin, kind, decision) {
      if (!origin || !partition || (decision !== 'allow' && decision !== 'block')) return;
      const sites = read().sites;
      (sites[keyOf(partition, origin)] ||= {})[kind] = { decision, at: Date.now() };
      write();
    },
    /** Forget one kind, or every kind for the site when kind is empty. Returns how many were removed. */
    forget(partition, origin, kind = '') {
      const sites = read().sites;
      const key = keyOf(partition, origin);
      if (!sites[key]) return 0;
      let removed = 0;
      if (kind) {
        if (sites[key][kind]) { delete sites[key][kind]; removed = 1; }
      } else {
        removed = Object.keys(sites[key]).length;
        sites[key] = {};
      }
      if (!Object.keys(sites[key]).length) delete sites[key];
      if (removed) write();
      return removed;
    },
    list() {
      const out = [];
      for (const [key, kinds] of Object.entries(read().sites)) {
        const split = key.indexOf('|');
        for (const [kind, entry] of Object.entries(kinds)) {
          out.push({ partition: key.slice(0, split), origin: key.slice(split + 1), kind, label: kindLabel(kind) || kind, decision: entry.decision, at: entry.at });
        }
      }
      return out.sort((a, b) => a.origin.localeCompare(b.origin) || a.kind.localeCompare(b.kind));
    },
  };
}

/** A remembered decision as it applies to this tab: an allow for on-screen-only kinds counts only on screen. */
function effectiveRemembered(store, partition, origin, kind, onScreen) {
  const decision = store.get(partition, origin, kind);
  if (decision === 'allow' && ON_SCREEN_ONLY.has(kind) && !onScreen) return undefined;
  return decision;
}

// --- waiting requests ----------------------------------------------------------

/**
 * Holds requests that wait for the user. request() answers from memory when it
 * can, otherwise waits; repeats for the same tab, site, frame and kinds share
 * one waiting request. Every request ends: answered, the tab closed or left
 * the page, or denied after timeoutMs.
 */
function createNativePermissionBroker({ store, timeoutMs = DEFAULT_TIMEOUT_MS, onChange = () => {} } = {}) {
  const pending = new Map(); // id -> entry
  const plain = (e) => ({ id: e.id, sessionId: e.sessionId, tabId: e.tabId, partition: e.partition, origin: e.origin,
    kinds: e.kinds.slice(), text: e.text, fromFrame: e.fromFrame || '', onScreen: e.onScreen !== false,
    canAlways: e.canAlways, createdAt: e.createdAt, expiresAt: e.expiresAt });

  const settle = (id, granted, reason) => {
    const entry = pending.get(id);
    if (!entry) return null;
    pending.delete(id);
    clearTimeout(entry.timer);
    for (const cb of entry.callbacks) { try { cb(granted); } catch {} }
    const out = { ...plain(entry), granted, reason };
    try { onChange({ type: 'settled', request: out }); } catch {}
    return out;
  };

  return {
    /** @returns {'allow'|'block'|'deny'|string} the remembered/immediate answer, or the waiting request id */
    request({ partition, origin, kinds, sessionId = '', tabId = '', fromFrame = '', onScreen = true }, callback) {
      if (preDecideNativePermission({ kinds, fromFrame, onScreen }) === 'deny') { callback(false); return 'deny'; }
      if (!fromFrame) {
        const remembered = kinds.map((k) => effectiveRemembered(store, partition, origin, k, onScreen));
        if (remembered.some((d) => d === 'block')) { callback(false); return 'block'; }
        if (remembered.length && remembered.every((d) => d === 'allow')) { callback(true); return 'allow'; }
      } else if (kinds.some((k) => store.get(partition, origin, k) === 'block')) {
        // A site the user blocked stays blocked for its embedded frames too.
        callback(false); return 'block';
      }
      // Repeats from the same requester (page, or one frame origin) share one waiting request;
      // frames of different origins wait apart. An embedded frame with no web origin is 'an embedded frame'.
      const key = `${partition}|${tabId}|${origin}|${fromFrame}|${kinds.join(',')}`;
      for (const entry of pending.values()) {
        if (entry.key === key) { entry.callbacks.push(callback); return entry.id; }
      }
      // Slots: at most MAX_WAITING_PER_TAB per tab, and frames may hold at most
      // MAX_FRAME_WAITING_PER_TAB of them, so a busy frame cannot starve the page.
      const tabWaiting = [...pending.values()].filter((e) => e.partition === partition && e.tabId === tabId);
      if (tabWaiting.length >= MAX_WAITING_PER_TAB || (fromFrame && tabWaiting.filter((e) => e.fromFrame).length >= MAX_FRAME_WAITING_PER_TAB)) {
        callback(false);
        return 'deny-cap';
      }

      const id = crypto.randomUUID();
      const createdAt = Date.now();
      const entry = { id, key, partition, origin, kinds: kinds.slice(), sessionId, tabId, fromFrame, onScreen: onScreen !== false,
        canAlways: canRememberAllow(kinds, fromFrame), text: describeNativePermissionRequest(origin, kinds, fromFrame),
        createdAt, expiresAt: createdAt + timeoutMs, callbacks: [callback] };
      entry.timer = setTimeout(() => settle(id, false, 'timeout'), timeoutMs);
      entry.timer.unref?.();
      pending.set(id, entry);
      try { onChange({ type: 'pending', request: plain(entry) }); } catch {}
      return id;
    },
    /**
     * decision: 'allow' (this time) | 'allow-always' | 'block'. "Always" is
     * accepted only where it can be remembered (see canRememberAllow); otherwise
     * it counts as this time. Block is remembered for the page's own requests.
     */
    answer(id, decision) {
      const entry = pending.get(String(id || ''));
      if (!entry || !DECISIONS.has(decision)) return null;
      const effective = decision === 'allow-always' && !entry.canAlways ? 'allow' : decision;
      if (effective === 'allow-always') for (const k of entry.kinds) store.set(entry.partition, entry.origin, k, 'allow');
      if (effective === 'block' && !entry.fromFrame) for (const k of entry.kinds) store.set(entry.partition, entry.origin, k, 'block');
      return settle(entry.id, effective !== 'block', `user:${effective}`);
    },
    /** A closed tab, or one that left the page, can no longer use an answer: deny its waiting requests. */
    dropTab(partition, tabId) {
      for (const entry of [...pending.values()]) if (entry.partition === partition && entry.tabId === tabId) settle(entry.id, false, 'tab-closed');
    },
    pendingForSession(sessionId) {
      return [...pending.values()].filter((e) => e.sessionId === String(sessionId || '')).map(plain);
    },
    pendingForTab(partition, tabId) {
      return [...pending.values()].filter((e) => e.partition === partition && e.tabId === tabId).map(plain);
    },
    all() { return [...pending.values()].map(plain); },
  };
}

/**
 * Permission checks (navigator.permissions.query, clipboard checks) never
 * grant on their own. Electron's check handler can only say yes or no, so an
 * unanswered permission reads as "denied" (not "prompt") until it is allowed.
 */
function decideNativePermissionCheck({ store, partition, origin, permission, mediaType = '', onScreen = true, requestingOrigin = '' }) {
  const cls = classifyNativePermission(permission);
  if (cls === 'allow') return true;
  if (cls === 'deny' || !origin) return false;
  // An embedded cross-site frame (or an opaque one) never reads the page's remembered answers.
  if (requestingOrigin && webOrigin(requestingOrigin) !== origin) return false;
  const kinds = permission === 'media'
    ? (mediaType === 'video' ? ['camera'] : mediaType === 'audio' ? ['microphone'] : ['camera', 'microphone'])
    : [String(permission)];
  return kinds.every((k) => effectiveRemembered(store, partition, origin, k, onScreen) === 'allow');
}

module.exports = {
  LABELS,
  DEFAULT_TIMEOUT_MS,
  SAFE_EXTERNAL_SCHEMES,
  classifyNativePermission,
  nativePermissionKinds,
  webOrigin,
  kindLabel,
  describeNativePermissionRequest,
  canRememberAllow,
  preDecideNativePermission,
  createSitePermissionStore,
  createNativePermissionBroker,
  decideNativePermissionCheck,
};

'use strict';
// In-app browser snapshot and element targeting that reach open shadow roots
// and iframes, same-origin and cross-origin. Each iframe is a WebFrameMain, and
// Electron can run a script in it even when another site's process owns it.
//
// Refs: main-frame elements keep refs 1..N (data-prometheus-native-ref), as
// before. Elements inside frames get the following refs; main.js keeps a map
// from those refs to { chain of frames, local ref } and turns a frame
// element's position into top-level page coordinates, which is where trusted
// CDP input is delivered (Chromium routes it into the frame).

const REF_ATTR = 'data-prometheus-native-ref';
const FRAME_ATTR = 'data-prometheus-native-frame';
const MAIN_ELEMENT_LIMIT = 240;
const FRAME_ELEMENT_LIMIT = 120;
const MAX_FRAMES = 12;
const MAX_FRAME_DEPTH = 2;
const FRAME_SCRIPT_TIMEOUT_MS = 1500;

// Collect matches in a root and every open shadow root below it.
const DEEP_ALL_SOURCE = `const __promDeepAll = (root, sel, out) => {
      out = out || [];
      for (const el of root.querySelectorAll(sel)) out.push(el);
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) __promDeepAll(el.shadowRoot, sel, out);
      return out;
    };`;

/** Expression for one element: a ref from the last snapshot or a CSS selector, searched through open shadow roots. */
function nativeDeepTarget(payload = {}) {
  const sel = payload.selector ? String(payload.selector) : `[${REF_ATTR}="${Number(payload.ref || 0)}"]`;
  return `((sel) => {
      const find = (root) => {
        const hit = root.querySelector(sel);
        if (hit) return hit;
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) { const found = find(el.shadowRoot); if (found) return found; }
        }
        return null;
      };
      return find(document);
    })(${JSON.stringify(sel)})`;
}

function buildNativeSnapshotScript({ limit = MAIN_ELEMENT_LIMIT } = {}) {
  return `(() => {
    ${DEEP_ALL_SOURCE}
    const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"],summary';
    const visible = (el) => {
      const rect = el.getBoundingClientRect && el.getBoundingClientRect();
      if (!rect || (rect.width <= 0 && rect.height <= 0)) return false;
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0;
    };
    const textOf = (el) => String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || ((el.type === 'password' || /password|one-time-code/i.test(el.autocomplete || '') || el.hasAttribute('data-prom-secret')) ? '' : el.value) || el.href || el.tagName || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
    const roleOf = (el) => String(el.getAttribute('role') || el.tagName || '').toLowerCase();
    const inputish = (el) => {
      const tag = String(el.tagName || '').toLowerCase();
      const role = roleOf(el);
      return ['input','textarea','select'].includes(tag) || el.isContentEditable || ['textbox','searchbox','combobox'].includes(role);
    };
    // Refs from an earlier snapshot must not linger on elements that left the list.
    for (const old of __promDeepAll(document, '[${REF_ATTR}]')) old.removeAttribute('${REF_ATTR}');
    const elements = __promDeepAll(document, selector).filter(visible).slice(0, ${Math.max(0, Number(limit) || 0)}).map((el, index) => {
      const ref = index + 1;
      try { el.setAttribute('${REF_ATTR}', String(ref)); } catch {}
      const rect = el.getBoundingClientRect();
      return {
        ref,
        role: roleOf(el),
        tag: String(el.tagName || '').toLowerCase(),
        name: textOf(el),
        isInput: inputish(el),
        selector: el.id ? '#' + CSS.escape(el.id) : '',
        shadow: el.getRootNode() !== document,
        bounds: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
      };
    });
    // Frames: the content-box position of every iframe, so a frame element's
    // position can be turned into this page's coordinates.
    const frames = __promDeepAll(document, 'iframe,frame').map((f, idx) => {
      try { f.setAttribute('${FRAME_ATTR}', String(idx)); } catch {}
      const r = f.getBoundingClientRect();
      const cs = getComputedStyle(f);
      return {
        idx,
        name: String(f.getAttribute('name') || ''),
        src: String(f.src || ''),
        x: Math.round(r.left + f.clientLeft + (parseFloat(cs.paddingLeft) || 0)),
        y: Math.round(r.top + f.clientTop + (parseFloat(cs.paddingTop) || 0)),
        width: f.clientWidth,
        height: f.clientHeight,
        shown: cs.display !== 'none' && cs.visibility !== 'hidden' && f.clientWidth > 1 && f.clientHeight > 1,
      };
    });
    return { url: location.href, title: document.title || '', viewportWidth: innerWidth, viewportHeight: innerHeight, elements, frames };
  })()`;
}

/** Locate one element, optionally scroll it into view, and return its center click point (this frame's coordinates). */
function buildNativeLocateScript(targetExpr, { scroll = 'center' } = {}) {
  const scrollLine = scroll === 'none' ? '' : `el.scrollIntoView?.({ block: ${JSON.stringify(scroll)}, inline: ${JSON.stringify(scroll)} });`;
  return `(() => {
    const el = ${targetExpr};
    if (!el) return { ok: false, error: 'Target element not found.' };
    ${scrollLine}
    const rect = el.getBoundingClientRect();
    const cx = Math.round(Math.max(1, Math.min(window.innerWidth - 1, rect.left + rect.width / 2)));
    const cy = Math.round(Math.max(1, Math.min(window.innerHeight - 1, rect.top + rect.height / 2)));
    const tag = String(el.tagName || '').toLowerCase();
    const name = String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || ((el.type === 'password' || /password|one-time-code/i.test(el.autocomplete || '') || el.hasAttribute('data-prom-secret')) ? '' : el.value) || el.tagName || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    const role = String(el.getAttribute('role') || el.tagName || '').toLowerCase();
    const editable = tag === 'input' || tag === 'textarea' || el.isContentEditable === true;
    return { ok: true, x: cx, y: cy, tag, role, name, editable,
      bounds: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) } };
  })()`;
}

/** Content-box position of the iframe a snapshot tagged with `idx` (keeps it in view). */
function buildFrameBoxScript(idx) {
  return `(() => {
    ${DEEP_ALL_SOURCE}
    const f = __promDeepAll(document, '[${FRAME_ATTR}="${Number(idx)}"]')[0];
    if (!f) return { ok: false };
    const before = f.getBoundingClientRect();
    if (before.bottom < 0 || before.top > innerHeight || before.right < 0 || before.left > innerWidth) f.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = f.getBoundingClientRect();
    const cs = getComputedStyle(f);
    return { ok: true, x: Math.round(r.left + f.clientLeft + (parseFloat(cs.paddingLeft) || 0)), y: Math.round(r.top + f.clientTop + (parseFloat(cs.paddingTop) || 0)), width: f.clientWidth, height: f.clientHeight };
  })()`;
}

function frameKeyOf(frame) {
  return `${frame.processId}:${frame.routingId}`;
}

function safeFrameField(frame, field) {
  try { return String(frame[field] || ''); } catch { return ''; }
}

function findFrameByKey(wc, key) {
  try { return wc.mainFrame.framesInSubtree.find((f) => frameKeyOf(f) === key) || null; } catch { return null; }
}

/**
 * Pair child frames (WebFrameMain: key, name, url) with the iframe elements a
 * snapshot found in their parent (idx, name, src). Name first, then URL, then
 * document order for what is left (srcdoc and about:blank frames).
 */
function matchChildFrames(children = [], descriptors = []) {
  const result = new Map();
  const used = new Set();
  const pending = [];
  for (const child of children) {
    let match = child.name ? descriptors.find((d) => !used.has(d.idx) && d.name && d.name === child.name) : null;
    if (!match && child.url && !/^about:/i.test(child.url)) match = descriptors.find((d) => !used.has(d.idx) && d.src === child.url);
    if (match) { used.add(match.idx); result.set(child.key, match); } else pending.push(child);
  }
  const rest = descriptors.filter((d) => !used.has(d.idx));
  pending.forEach((child, i) => { if (rest[i]) result.set(child.key, rest[i]); });
  return result;
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not answer within ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// userGesture false: frame reads (snapshot, locate, hit-test) never give the
// page user activation. Activation comes only from the trusted input itself.
function runInFrame(frame, code, ms = FRAME_SCRIPT_TIMEOUT_MS) {
  return withTimeout(Promise.resolve().then(() => frame.executeJavaScript(code, false)), ms, 'The frame');
}

/**
 * Elements inside the page's iframes (up to MAX_FRAMES frames, two levels deep),
 * numbered after the main frame's refs, in top-level page coordinates.
 * Returns { elements, refs: Map(ref -> { chain: [{ key, idx }], localRef }), scanned }.
 */
async function collectNativeFrameElements(wc, mainResult, { run = runInFrame } = {}) {
  const elements = [];
  const refs = new Map();
  let next = (Array.isArray(mainResult?.elements) ? mainResult.elements.length : 0) + 1;
  let scanned = 0;
  // Set whenever a frame could not be fully inspected (missing frame API or
  // descriptor list, unmatched or hidden iframe, failed script). Zero scanned
  // frames then does not prove the page is frame-free, so it is reported as null.
  let uncertain = false;
  const visit = async (frame, descriptors, chain, ox, oy, depth) => {
    let children = null;
    try {
      const raw = frame.frames;
      if (raw && typeof raw.length === 'number') children = Array.from(raw);
    } catch {}
    if (!children) { uncertain = true; return; }
    if (!Array.isArray(descriptors)) { uncertain = true; return; }
    if (!children.length) {
      // Iframe descriptors in the DOM but no child frames the API can see.
      if (descriptors.length) uncertain = true;
      return;
    }
    const matches = matchChildFrames(children.map((c) => ({ key: frameKeyOf(c), name: safeFrameField(c, 'name'), url: safeFrameField(c, 'url') })), descriptors);
    for (const child of children) {
      if (scanned >= MAX_FRAMES || elements.length >= FRAME_ELEMENT_LIMIT) return;
      const box = matches.get(frameKeyOf(child));
      if (!box || !box.shown) { uncertain = true; continue; }
      scanned += 1;
      let result;
      try { result = await run(child, buildNativeSnapshotScript({ limit: FRAME_ELEMENT_LIMIT - elements.length })); } catch { uncertain = true; continue; }
      if (!result || !Array.isArray(result.elements)) { uncertain = true; continue; }
      const link = { key: frameKeyOf(child), idx: box.idx };
      const nextChain = [...chain, link];
      const fx = ox + box.x;
      const fy = oy + box.y;
      let where = String(result.url || '');
      try { const u = new URL(where); where = u.protocol === 'about:' ? 'embedded frame' : u.host; } catch {}
      for (const el of result.elements) {
        if (elements.length >= FRAME_ELEMENT_LIMIT) break;
        const ref = next;
        next += 1;
        refs.set(ref, { chain: nextChain, localRef: el.ref });
        elements.push({ ...el, ref, selector: '', frame: where || 'frame',
          bounds: { x: el.bounds.x + fx, y: el.bounds.y + fy, width: el.bounds.width, height: el.bounds.height } });
      }
      if (depth + 1 < MAX_FRAME_DEPTH) {
        await visit(child, result.frames, nextChain, fx, fy, depth + 1);
      }
    }
  };
  let main = null;
  try { main = wc.mainFrame || null; } catch {}
  if (!main) uncertain = true;
  else await visit(main, mainResult?.frames, [], 0, 0, 0);
  // scanned > 0 is always a real count; 0 is only trusted when nothing was uncertain.
  return { elements, refs, scanned: scanned === 0 && uncertain ? null : scanned };
}


/** The text agents read: one line per element, frame elements say which frame. */
function formatNativeSnapshot(result, frameElements = []) {
  const all = [...(result?.elements || []), ...frameElements];
  return [
    'Page: ' + (result?.title || result?.url || ''),
    'URL: ' + (result?.url || ''),
    'Elements (' + all.length + '):',
    ...all.map((el) => '@' + el.ref + ' [' + (el.isInput ? 'INPUT ' : '') + (el.role || el.tag || 'element') + '] '
      + (el.name || el.selector || el.tag) + (el.frame ? ` (in frame ${el.frame})` : '')),
  ].join('\n');
}

/**
 * Locate an element that lives in a frame: scroll it into view inside the
 * frame, then add each parent iframe's content-box position (outermost first).
 * Returns the plain located data plus the WebFrameMain to run follow-up
 * scripts in.
 */
async function locateNativeFrameElement(wc, entry, { run = runInFrame, scroll = 'center', timeoutMs } = {}) {
  const frames = entry.chain.map((link) => findFrameByKey(wc, link.key));
  if (frames.some((f) => !f)) throw new Error('That element was inside a frame that has since gone away. Take a new snapshot.');
  const target = frames[frames.length - 1];
  const local = await run(target, buildNativeLocateScript(nativeDeepTarget({ ref: entry.localRef }), { scroll }), timeoutMs);
  if (!local?.ok) return { located: local || { ok: false, error: 'Target element not found.' }, frame: target };
  let ox = 0;
  let oy = 0;
  let parent = wc.mainFrame;
  for (let i = 0; i < entry.chain.length; i += 1) {
    const box = await run(parent, buildFrameBoxScript(entry.chain[i].idx), timeoutMs);
    if (!box?.ok) throw new Error('The frame holding that element is no longer on the page. Take a new snapshot.');
    ox += box.x;
    oy += box.y;
    parent = frames[i];
  }
  return {
    located: { ...local, x: local.x + ox, y: local.y + oy, inFrame: true,
      bounds: { ...local.bounds, x: local.bounds.x + ox, y: local.bounds.y + oy } },
    frame: target,
  };
}

module.exports = {
  REF_ATTR,
  FRAME_ATTR,
  MAX_FRAMES,
  FRAME_ELEMENT_LIMIT,
  nativeDeepTarget,
  buildNativeSnapshotScript,
  buildNativeLocateScript,
  buildFrameBoxScript,
  matchChildFrames,
  collectNativeFrameElements,
  formatNativeSnapshot,
  locateNativeFrameElement,
  findFrameByKey,
  frameKeyOf,
  runInFrame,
};

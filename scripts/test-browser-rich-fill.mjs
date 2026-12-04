#!/usr/bin/env node
// Real-Chrome check for rich-text (contenteditable) fill in src/gateway/browser/snapshot.ts.
// Localhost fixtures inside a disposable Chrome profile. Never touches real tabs, profiles, or accounts.
//
// Run:       node --import tsx scripts/test-browser-rich-fill.mjs
// Benchmark: node --import tsx scripts/test-browser-rich-fill.mjs --before <old-snapshot.ts> [--runs 3]
//            (<old-snapshot.ts> = an earlier copy of snapshot.ts, e.g. from `git show <rev>:src/gateway/browser/snapshot.ts`)
// Env:       PROM_TEST_CHROME=<chrome executable>  (optional; otherwise Playwright's bundled Chromium)
import 'tsx/esm';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argAt = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined; };
const RUNS = Math.max(1, Number(argAt('--runs')) || 3);
const BEFORE_FILE = argAt('--before');
const chromeExe = process.env.PROM_TEST_CHROME || undefined;

const SAMPLE_200 = 'Rich text fill check 0123456789 - lorem ipsum dolor sit amet, consectetur. '.repeat(4).slice(0, 200);
const normalize = (s) => String(s).replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');

// ---- localhost fixtures -----------------------------------------------------
const EDITOR_STYLE = 'white-space:pre-wrap;min-height:48px;width:640px;border:1px solid #777;padding:6px';
const EDITOR = `<div id="ed" contenteditable="true" aria-label="Composer" style="${EDITOR_STYLE}"></div>`
  + '<input id="other" aria-label="Other field" style="width:300px;margin-top:12px">';
const page = (body, script = '') => `<!doctype html><meta charset="utf-8"><body style="font:16px sans-serif">${body}<script>${script}</script>`;

const RERENDER_SCRIPT = `
document.getElementById('ed').addEventListener('input', (e) => {
  const ed = e.currentTarget;
  const span = document.createElement('span');
  span.append(...Array.from(ed.childNodes));
  ed.replaceChildren(span);
  const range = document.createRange();
  range.selectNodeContents(span);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
});`;
// Focus theft after 40 characters.
const DRIFT_SCRIPT = `
const ed = document.getElementById('ed');
ed.addEventListener('input', () => {
  if (!window.__moved && ed.textContent.length >= 40) { window.__moved = true; document.getElementById('other').focus(); }
});`;
// Synchronous click handler diverts focus to a sibling input.
const CLICK_STEAL_SCRIPT = `
window.__clicks = 0;
document.getElementById('ed').addEventListener('click', () => { window.__clicks++; document.getElementById('other').focus(); });`;
// Enter-to-send composer: a bare Enter keydown "sends" (counter++) and clears the draft.
const ENTER_SEND_SCRIPT = `
window.__submits = 0;
document.getElementById('ed').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); window.__submits++; e.currentTarget.textContent = ''; }
});`;
// Focus moves INSIDE a keydown handler (after the host's focus check, before the character is
// delivered): without a delivery-time guard the character lands in the other field.
const KEYDOWN_STEAL_SCRIPT = `
const ed = document.getElementById('ed');
ed.addEventListener('keydown', () => {
  if (!window.__moved && ed.textContent.length >= 10) { window.__moved = true; document.getElementById('other').focus(); }
});`;
// The editor sits inside a clickable "Post" card: any click on the editor bubbles up and posts.
const FORM_WRAP_BODY = `<div id="post" role="button" onclick="window.__submits = (window.__submits || 0) + 1;">${EDITOR}</div>`;
// Discards text: every input event clears the editor.
const DISCARD_SCRIPT = `
document.getElementById('ed').addEventListener('input', (e) => { e.currentTarget.textContent = ''; });`;

const NESTED_BODY = `<div id="ed" contenteditable="true" aria-label="Composer" style="${EDITOR_STYLE}"><input id="inner" aria-label="Nested field"></div>`;
const NESTED_SCRIPT = `
window.__clicks = 0;
document.getElementById('ed').addEventListener('click', (e) => { window.__clicks++; if (e.target.id === 'ed') document.getElementById('inner').focus(); });`;

const FIXTURES = {
  '/plain': page(EDITOR),
  '/rerender': page(EDITOR, RERENDER_SCRIPT),
  '/drift': page(EDITOR, DRIFT_SCRIPT),
  '/click-steal': page(EDITOR, CLICK_STEAL_SCRIPT),
  '/discard': page(EDITOR, DISCARD_SCRIPT),
  '/click-nested': page(NESTED_BODY, NESTED_SCRIPT),
  '/enter-send': page(EDITOR, ENTER_SEND_SCRIPT),
  '/keydown-steal': page(EDITOR, KEYDOWN_STEAL_SCRIPT),
  '/form-wrap': page(FORM_WRAP_BODY),
  '/shadow': page('<div id="host"></div>', `
const root = document.getElementById('host').attachShadow({ mode: 'open' });
root.innerHTML = '<div id="ed" contenteditable="true" aria-label="Composer" style="${EDITOR_STYLE}"></div>';`),
};

const server = http.createServer((req, res) => {
  const html = FIXTURES[new URL(req.url, 'http://localhost').pathname];
  if (!html) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- modules ----------------------------------------------------------------
const after = await import(pathToFileURL(path.join(repoRoot, 'src/gateway/browser/snapshot.ts')).href);
let beforeDir = null;
let before = null;
if (BEFORE_FILE) {
  let src = fs.readFileSync(BEFORE_FILE, 'utf8');
  // Type-only import of ./types.js; swap for local aliases so the copy loads standalone.
  src = src.replace(/^import \{[^}]*\} from '\.\/types\.js';?/m, 'type PwPage = any;\ntype SnapElement = any;');
  beforeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rich-fill-before-'));
  const file = path.join(beforeDir, 'snapshot-before.ts');
  fs.writeFileSync(file, src);
  before = await import(pathToFileURL(file).href);
}

// ---- helpers ----------------------------------------------------------------
const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
}

// prefill: string sets ed text; null leaves the fixture untouched.
async function openPage(context, fixture, prefill = '', entry = 'selector') {
  const p = await context.newPage();
  await p.goto(base + fixture);
  if (prefill !== null) await p.evaluate((t) => { document.getElementById('ed').textContent = t; }, prefill);
  if (entry === 'ref') await p.evaluate(() => document.getElementById('ed').setAttribute('data-sc-ref', '7'));
  return p;
}
const fillVia = (mod, p, entry, text) => {
  if (entry === 'ref') return mod.fillByRef(p, 7, text);
  if (entry === 'fallback') return mod.fillByRef(p, 1, text); // no data-sc-ref: positional scan
  return mod.fillBySelector(p, '#ed', text);
};
// Independent copy of Chrome's contenteditable line model for reading editor text back. Deliberately
// not imported from snapshot.ts, so the test checks the product against a second implementation.
// Iterative, no nested named functions: the transpiler would wrap those in helpers the page lacks.
function editorLinesInPage(arg) {
  const host = arg && arg.shadowHost ? document.getElementById(arg.shadowHost) : null;
  const el = host ? host.shadowRoot.getElementById('ed') : document.getElementById('ed');
  const BLOCK = /^(DIV|P|LI|H[1-6]|BLOCKQUOTE|PRE|SECTION|ARTICLE|HEADER|FOOTER|UL|OL)$/;
  const lines = [];
  const open = [];
  const work = [{ node: el, exit: false, block: null }];
  let cur = '';
  while (work.length) {
    const item = work.pop();
    if (item.exit) { open.pop(); if (cur !== '' || !item.block.hadBr) lines.push(cur); cur = ''; continue; }
    const node = item.node;
    if (node.nodeType === 3) { cur += node.data; continue; }
    if (node.nodeType !== 1) continue;
    const tag = String(node.tagName || '');
    if (tag === 'BR') { lines.push(cur); cur = ''; if (open.length) open[open.length - 1].hadBr = true; continue; }
    if (node !== el && BLOCK.test(tag)) {
      if (cur !== '') { lines.push(cur); cur = ''; }
      const block = { hadBr: false };
      open.push(block);
      work.push({ node, exit: true, block });
    }
    const kids = Array.from(node.childNodes);
    for (let i = kids.length - 1; i >= 0; i--) work.push({ node: kids[i], exit: false, block: null });
  }
  if (cur !== '') lines.push(cur);
  return lines.join('\n');
}
const readEditor = (p, shadowHost = null) => p.evaluate(editorLinesInPage, { shadowHost });
const readOther = (p) => p.evaluate(() => (document.getElementById('other') || document.getElementById('inner'))?.value ?? '');
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
// 'fallback' (no data-sc-ref) now fails closed on real pages; it is checked separately below.
const ENTRIES = ['ref', 'selector'];

// Hides handle-based APIs (what a relay/personal-Chrome shim lacks) to exercise the legacy path.
function hideHandleApis(p) {
  const wrapLocator = (loc) => new Proxy(loc, {
    get(t, k) {
      if (k === 'evaluateHandle') return undefined;
      const v = Reflect.get(t, k, t);
      if (k === 'first' || k === 'nth' || k === 'last') return (...a) => wrapLocator(v.apply(t, a));
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return new Proxy(p, {
    get(t, k) {
      if (k === 'evaluateHandle') return undefined;
      if (k === 'locator') return (...a) => wrapLocator(t.locator(...a));
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

// ---- run --------------------------------------------------------------------
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-rich-fill-profile-'));
const context = await chromium.launchPersistentContext(userDataDir, {
  executablePath: chromeExe,
  headless: true,
  args: ['--no-first-run', '--no-default-browser-check'],
});
const report = { chrome: null, runsPerTiming: RUNS, baseline: before ? BEFORE_FILE : 'not run (pass --before)', timing: {}, drift: {}, clickSteal: {}, discard: {}, shim: {} };

try {
  report.chrome = context.browser()?.version() ?? 'unknown';

  // 1) Exact text + verified on the working copy, across fixtures and all three entry points.
  const CASES = [
    { name: 'ascii multiline', text: 'Line one\nLine two: ok' },
    { name: 'non-ASCII', text: 'Café naïve – 日本語 🚀 ñ ü' },
    { name: 'replace existing', text: 'Replaced text', prefill: 'OLD TEXT' },
    { name: 'empty clears', text: '', prefill: 'OLD TEXT' },
    { name: 'trailing newline kept', text: 'Trailing break\n' },
    { name: 'sample 200', text: SAMPLE_200 },
  ];
  for (const fixture of ['/plain', '/rerender']) {
    for (const entry of ENTRIES) {
      for (const c of CASES) {
        const label = `${fixture} ${entry} ${c.name}`;
        const p = await openPage(context, fixture, c.prefill || '', entry);
        try {
          const res = await fillVia(after, p, entry, c.text);
          const got = await readEditor(p);
          const other = await readOther(p);
          const ok = normalize(got) === normalize(c.text) && res.verified === true && other === '';
          record(label, ok, ok ? '' : `verified=${res.verified} got=${Array.from(got).length} chars other="${other}"`);
        } catch (err) {
          record(label, false, String(err?.message || err).slice(0, 200));
        } finally { await p.close(); }
      }
    }
  }

  // 2) Focus drift during typing: stop at the next keystroke, never type into the unrelated input.
  for (const entry of ENTRIES) {
    const label = `drift ${entry}`;
    const p = await openPage(context, '/drift', '', entry);
    try {
      await fillVia(after, p, entry, SAMPLE_200);
      record(label, false, 'fill did not stop on focus drift');
    } catch (err) {
      const msg = String(err?.message || err);
      const editorChars = Array.from(await readEditor(p)).length;
      const other = await readOther(p);
      const ok = /Focus left the rich-text editor/.test(msg) && editorChars === 40 && other === '';
      record(label, ok, `editor=${editorChars} chars, other="${other}"`);
    } finally { await p.close(); }
  }

  // 3) Click handlers that divert focus: fill no longer clicks the editor, so the handler never runs.
  //    The text lands in the bound editor (or the fill fails closed); the sibling field stays empty.
  for (const [fixture, label0, probeId] of [['/click-steal', 'click-steal', 'other'], ['/click-nested', 'click-nested', 'inner']]) {
    for (const entry of ENTRIES) {
      const label = `${label0} ${entry}`;
      const p = await openPage(context, fixture, fixture === '/click-nested' ? null : '', entry);
      let outcome = 'verified';
      let msg = '';
      try {
        const res = await fillVia(after, p, entry, 'typed into editor');
        if (res.verified !== true) outcome = 'unverified';
      } catch (err) {
        msg = String(err?.message || err);
        outcome = /Focus left the rich-text editor|readback mismatch/.test(msg) ? 'failed-closed' : 'error';
      }
      const clicks = await p.evaluate(() => window.__clicks);
      const probe = await p.evaluate((id) => document.getElementById(id)?.value ?? '', probeId);
      const edText = normalize(await readEditor(p));
      const exact = outcome === 'verified' && edText === 'typed into editor';
      const ok = clicks === 0 && probe === '' && (fixture === '/click-steal' ? exact : (exact || outcome === 'failed-closed'));
      record(label, ok, `clicks=${clicks} outcome=${outcome} probe=${probe.length} chars editor=${edText.length} chars${msg ? ` (${msg.slice(0, 80)})` : ''}`);
      report.clickSteal[label] = { ok, outcome, clicks };
      await p.close();
    }
  }

  // 3b) Editor inside a submit button: fill must never click, so the form is never submitted.
  for (const entry of ENTRIES) {
    const label = `form-wrap no submit ${entry}`;
    const p = await openPage(context, '/form-wrap', '', entry);
    try {
      const res = await fillVia(after, p, entry, 'draft only');
      const submits = await p.evaluate(() => window.__submits || 0);
      const got = normalize(await readEditor(p));
      record(label, submits === 0 && got === 'draft only' && res.verified === true, `submits=${submits} got="${got}"`);
    } catch (err) {
      const submits = await p.evaluate(() => window.__submits || 0);
      record(label, false, `submits=${submits} ${String(err?.message || err).slice(0, 160)}`);
    } finally { await p.close(); }
  }

  // 3c) Enter-to-send composer: multiline fill inserts line breaks as text; ZERO submits.
  for (const entry of ENTRIES) {
    for (const text of ['First line\nSecond line', 'a\n\nb\r\nc\n', 'tab\there']) {
      const label = `enter-send ${entry} ${JSON.stringify(text)}`;
      const p = await openPage(context, '/enter-send', '', entry);
      try {
        const res = await fillVia(after, p, entry, text);
        const submits = await p.evaluate(() => window.__submits);
        const got = normalize(await readEditor(p));
        const ok = submits === 0 && got === normalize(text) && res.verified === true;
        record(label, ok, `submits=${submits} got=${JSON.stringify(got)}`);
      } catch (err) {
        const submits = await p.evaluate(() => window.__submits);
        record(label, false, `submits=${submits} ${String(err?.message || err).slice(0, 160)}`);
      } finally { await p.close(); }
    }
  }
  // 3d) Shim surface (legacy path) on the Enter-to-send composer: also zero submits.
  {
    const label = 'enter-send shim legacy multiline';
    const p = await openPage(context, '/enter-send', 'KEEP DRAFT', 'selector');
    try {
      await after.fillBySelector(hideHandleApis(p), '#ed', 'shim one\nshim two');
      const submits = await p.evaluate(() => window.__submits);
      const got = normalize(await readEditor(p));
      record(label, submits === 0 && got === 'shim one\nshim two', `submits=${submits} got=${JSON.stringify(got)}`);
    } catch (err) {
      const submits = await p.evaluate(() => window.__submits);
      record(label, submits === 0 && (await readEditor(p)) === 'KEEP DRAFT' && /cannot insert line breaks or tabs as text/.test(String(err)), `submits=${submits} ${String(err)}`);
    } finally { await p.close(); }
  }

  // 3e) Delivery-time guard: focus moves inside the keydown handler (after the host focus check).
  //     The character must not reach the other field; the fill fails closed.
  for (const entry of ENTRIES) {
    const label = `keydown-steal guard ${entry}`;
    const p = await openPage(context, '/keydown-steal', '', entry);
    try {
      await fillVia(after, p, entry, SAMPLE_200);
      record(label, false, 'fill did not stop when focus moved mid-keystroke');
    } catch (err) {
      const msg = String(err?.message || err);
      const editorChars = Array.from(await readEditor(p)).length;
      const other = await readOther(p);
      const ok = /Focus left the rich-text editor/.test(msg) && other === '' && editorChars === 10;
      record(label, ok, `editor=${editorChars} chars, other="${other}" (${msg.slice(0, 100)})`);
    } finally { await p.close(); }
  }

  // 3f) Missing stable ref (no data-sc-ref) on a real page: fail closed, nothing focused or typed.
  {
    const label = 'missing stable ref fails closed';
    const p = await openPage(context, '/plain', 'KEEP', 'fallback');
    try {
      await fillVia(after, p, 'fallback', 'must not be typed');
      record(label, false, 'positional fallback still filled');
    } catch (err) {
      const msg = String(err?.message || err);
      const got = normalize(await readEditor(p));
      const focusedEd = await p.evaluate(() => document.activeElement?.id === 'ed');
      record(label, /no longer on the page/.test(msg) && got === 'KEEP' && !focusedEd, `got="${got}" focused=${focusedEd}`);
    } finally { await p.close(); }
  }

  {
    const p = await openPage(context, '/plain', 'KEEP');
    try {
      // tsx names nested functions in the serialized snapshot evaluator.
      await p.evaluate(() => { window.__name = fn => fn; });
      await after.takeSnapshot(p);
      const ref = Number(await p.locator('#ed').getAttribute('data-sc-ref'));
      if (!ref) throw Error('snapshot did not stamp the editor');
      await p.locator('#ed').evaluate(el => { const clone = el.cloneNode(true); clone.removeAttribute('data-sc-ref'); el.replaceWith(clone); });
      const msg = await after.fillByRef(hideHandleApis(p), ref, 'wrong').then(() => '', String);
      record('stale shim ref', msg.includes(`@${ref} is no longer on the page`) && await readEditor(p) === 'KEEP', msg);
    } finally { await p.close(); }
  }
  {
    const p = await openPage(context, '/plain', 'KEEP');
    try {
      await p.evaluate(() => {
        const frame = document.body.appendChild(document.createElement('iframe'));
        const input = frame.contentDocument.body.appendChild(frame.contentDocument.createElement('input'));
        document.querySelector('#ed').addEventListener('keydown', e => { if (e.key === 'x') input.focus(); });
      });
      // For the old global-keyboard path, steal focus after its host check and before dispatch.
      const type = p.keyboard.type.bind(p.keyboard);
      p.keyboard.type = async (...args) => { await p.frameLocator('iframe').locator('input').focus(); return type(...args); };
      const msg = await after.fillBySelector(p, '#ed', 'x').then(() => '', String);
      record('focus moved into iframe during delivery', /Focus left/.test(msg) && await p.evaluate(() => document.activeElement.tagName === 'IFRAME') && await p.frameLocator('iframe').locator('input').inputValue() === '' && await readEditor(p) === 'KEEP', msg);
    } finally { await p.close(); }
  }
  {
    const p = await openPage(context, '/plain', 'KEEP');
    try {
      const locator = p.locator('#ed').first();
      const handle = await locator.evaluateHandle(el => el);
      const evaluate = handle.evaluate.bind(handle);
      handle.evaluate = async (fn, ...args) => {
        const value = await evaluate(fn, ...args);
        if (fn.name === 'installRichFillGuard') await new Promise(resolve => setTimeout(resolve, 4200));
        return value;
      };
      locator.evaluateHandle = async () => handle;
      const surface = { keyboard: p.keyboard, locator: () => ({ first: () => locator }) };
      const msg = await after.fillBySelector(surface, '#ed', 'wrong').then(() => '', String);
      await p.locator('#other').focus();
      await p.keyboard.type('first'); await p.waitForTimeout(250); await p.keyboard.type(' second');
      record('late guard ack does not swallow subsequent typing', /Could not arm/.test(msg) && await readOther(p) === 'first second' && await readEditor(p) === 'KEEP', msg);
    } finally { await p.close(); }
  }

  // 4) Silently discarded text: readback mismatch must throw, not report success.
  for (const entry of ['ref', 'selector']) {
    const label = `discard ${entry}`;
    const p = await openPage(context, '/discard', '', entry);
    try {
      const res = await fillVia(after, p, entry, 'kept text?');
      record(label, false, `reported success verified=${res.verified}`);
    } catch (err) {
      const msg = String(err?.message || err);
      const ok = /readback mismatch/.test(msg);
      record(label, ok, msg.slice(0, 120));
      report.discard[entry] = { ok, message: msg.slice(0, 160) };
    } finally { await p.close(); }
  }

  // 5) Shadow-root editor (open shadow DOM): strict identity works through the shadow root.
  {
    const label = 'shadow root selector';
    const p = await openPage(context, '/shadow', null, 'selector');
    try {
      const res = await after.fillBySelector(p, '#ed', 'Shadow ok ✓');
      const got = await readEditor(p, 'host');
      record(label, normalize(got) === 'Shadow ok ✓' && res.verified === true, `verified=${res.verified} chars=${Array.from(got).length}`);
    } catch (err) {
      record(label, false, String(err?.message || err).slice(0, 200));
    } finally { await p.close(); }
  }

  // 6) Shim-style page without handle APIs keeps the legacy timed path (no guard, no verified flag).
  {
    const label = 'shim without handle APIs stays legacy';
    const p = await openPage(context, '/plain', '', 'selector');
    try {
      const t0 = performance.now();
      const res = await after.fillBySelector(hideHandleApis(p), '#ed', 'shim legacy');
      const ms = Math.round(performance.now() - t0);
      const got = await readEditor(p);
      const ok = normalize(got) === 'shim legacy' && res.verified === undefined;
      record(label, ok, `${ms} ms, text ${ok ? 'exact' : `${Array.from(got).length} chars`}`);
      report.shim = { ok, ms };
    } catch (err) {
      record(label, false, String(err?.message || err).slice(0, 200));
    } finally { await p.close(); }
  }

  // 7) Timing: 200-character contenteditable fill, median of RUNS. Old variant only with --before.
  const timeOne = async (mod, entry) => {
    const samples = [];
    let mismatches = 0;
    for (let i = 0; i < RUNS; i++) {
      const p = await openPage(context, '/plain', '', entry);
      const t0 = performance.now();
      await fillVia(mod, p, entry, SAMPLE_200);
      samples.push(performance.now() - t0);
      if (normalize(await readEditor(p)) !== SAMPLE_200) mismatches++;
      await p.close();
    }
    return { medianMs: Math.round(median(samples)), samplesMs: samples.map(Math.round), mismatches };
  };
  for (const entry of ['ref', 'selector']) {
    report.timing[entry] = { after: await timeOne(after, entry), before: before ? await timeOne(before, entry) : null };
    const t = report.timing[entry];
    console.log(`TIMING ${entry} 200 chars: ${t.before ? `before ${t.before.medianMs} ms, ` : ''}after ${t.after.medianMs} ms`);
    record(`timing ${entry} exact text`, t.after.mismatches === 0 && (!t.before || t.before.mismatches === 0));
  }
} finally {
  await context.close().catch(() => {});
  fs.rmSync(userDataDir, { recursive: true, force: true });
  if (beforeDir) fs.rmSync(beforeDir, { recursive: true, force: true });
  server.close();
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ ...report, summary: { total: results.length, failed: failed.length } }, null, 2));
process.exitCode = failed.length ? 1 : 0;

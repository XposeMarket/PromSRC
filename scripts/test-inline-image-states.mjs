// Regression (2026-12-15, desktop): workspace images in a final reply collapsed to
// 2px bordered lines while /api/canvas/inline was pending (gateway busy/restarting)
// and stayed broken forever after an error. Inline images now get a reserved
// pending box, a visible "didn't load" state and automatic retries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const mod = await import(pathToFileURL(path.join(root, 'web-ui/src/inline-image-states.js')).href);
const { inlineImageRetryUrl, INLINE_IMAGE_STATES_CSS, INLINE_IMAGE_RETRY_DELAYS_MS, installInlineImageStates } = mod;

// --- retry URL ---
assert.equal(inlineImageRetryUrl('/api/canvas/inline?path=a%2Fb.png', 7), '/api/canvas/inline?path=a%2Fb.png&r=7');
assert.equal(inlineImageRetryUrl('/api/canvas/inline?path=a.png&r=7', 8), '/api/canvas/inline?path=a.png&r=8', 'replaces an earlier retry marker');
assert.equal(inlineImageRetryUrl('/api/canvas/inline?r=1&path=a.png', 2), '/api/canvas/inline?path=a.png&r=2');
assert.equal(inlineImageRetryUrl('/api/canvas/inline?path=a.png&pt=tok#x', 3), '/api/canvas/inline?path=a.png&pt=tok&r=3#x', 'keeps the mobile pairing token and hash');
assert.equal(inlineImageRetryUrl('/x.png', 1), '/x.png?r=1');
assert.equal(inlineImageRetryUrl('data:image/png;base64,AA', 1), 'data:image/png;base64,AA');
assert.ok(INLINE_IMAGE_RETRY_DELAYS_MS.length >= 2, 'retries more than once before waiting for a click');

// --- CSS: delayed pending box, failed box hides the broken icon, both surfaces worded ---
assert.match(INLINE_IMAGE_STATES_CSS, /:not\(\.is-loaded\)[^{]*\{animation:prom-inline-pending-w 0s linear \.25s forwards/);
assert.match(INLINE_IMAGE_STATES_CSS, /prom-inline-pending-h\{to\{min-height:180px\}\}/);
assert.match(INLINE_IMAGE_STATES_CSS, /visibility:hidden/);
assert.match(INLINE_IMAGE_STATES_CSS, /Click to retry/);
assert.match(INLINE_IMAGE_STATES_CSS, /\.pm-mobile-active[^{]*\{content:'Image didn\\2019t load\. Tap to retry'\}/);

// --- install: idempotent, one style tag, capture-phase listeners ---
const listeners = [];
const appended = [];
const doc = {
  head: { appendChild: (n) => appended.push(n) },
  createElement: () => ({}),
  addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
};
installInlineImageStates(doc);
installInlineImageStates(doc);
assert.equal(appended.length, 1, 'style injected once');
assert.equal(appended[0].id, 'prom-inline-image-states');
assert.deepEqual(listeners.map((l) => `${l.type}:${l.capture}`).sort(), ['error:true', 'load:true']);

// --- utils.js installs it at module load and a click on a failed figure retries ---
const utils = read('web-ui/src/utils.js');
assert.match(utils, /import \{ installInlineImageStates, retryInlineImage \} from '\.\/inline-image-states\.js';/);
assert.match(utils, /window\.__promInlineMediaWired = true;\n  installInlineImageStates\(\);/);
assert.match(utils, /closest\?\.\('\.prom-inline-figure\.is-failed:not\(\.is-video\)'\)[\s\S]{0,400}retryInlineImage\(img, failedFigure\); return; \}/);

globalThis.HTMLImageElement = class {};
const preview = Object.assign(new HTMLImageElement(), { classList:{contains:()=>true}, dataset:{src:'/api/canvas/inline?path=photo.png'}, src:'https://example.test/api/canvas/inline?path=photo.png&preview=480', closest:()=>({classList:{remove(){throw Error('preview consumed retry');}}}) });
listeners.find(l=>l.type==='error').fn({target:preview});
console.log('inline image states: ok');

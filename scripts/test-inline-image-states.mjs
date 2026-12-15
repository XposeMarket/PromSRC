// Regression (2026-12-15, desktop): workspace images in a final reply collapsed to
// 2px bordered lines while /api/canvas/inline was pending (gateway busy/restarting)
// and stayed broken forever after an error. Inline images now get a reserved
// pending box, a visible "didn't load" state and automatic retries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const utils = read('web-ui/src/utils.js');

// --- retry URL helper (evaluated from the real source) ---
const fnSrc = utils.match(/export function inlineImageRetryUrl\([\s\S]*?\n}\n/)?.[0];
assert.ok(fnSrc, 'inlineImageRetryUrl exists in utils.js');
const inlineImageRetryUrl = new Function(`${fnSrc.replace('export ', '')}; return inlineImageRetryUrl;`)();
assert.equal(inlineImageRetryUrl('/api/canvas/inline?path=a%2Fb.png', 7), '/api/canvas/inline?path=a%2Fb.png&r=7');
assert.equal(inlineImageRetryUrl('/api/canvas/inline?path=a.png&r=7', 8), '/api/canvas/inline?path=a.png&r=8', 'replaces an earlier retry marker');
assert.equal(inlineImageRetryUrl('/api/canvas/inline?r=1&path=a.png', 2), '/api/canvas/inline?path=a.png&r=2');
assert.equal(inlineImageRetryUrl('/api/canvas/inline?path=a.png&pt=tok#x', 3), '/api/canvas/inline?path=a.png&pt=tok&r=3#x', 'keeps the mobile pairing token and hash');
assert.equal(inlineImageRetryUrl('/x.png', 1), '/x.png?r=1');
assert.equal(inlineImageRetryUrl('data:image/png;base64,AA', 1), 'data:image/png;base64,AA');

// --- state wiring: listeners run in the capture phase and are installed at module load ---
assert.match(utils, /document\.addEventListener\('load', \(event\) => \{[\s\S]*?classList\.add\('is-loaded'\)[\s\S]*?\}, true\);/);
assert.match(utils, /document\.addEventListener\('error', \(event\) => \{[\s\S]*?classList\.add\('is-failed'\)[\s\S]*?INLINE_IMAGE_RETRY_DELAYS_MS\[tries\][\s\S]*?\}, true\);/);
assert.match(utils, /closest\?\.\('\.prom-inline-figure\.is-failed:not\(\.is-video\)'\)/, 'a click on the failed box retries instead of opening the viewer');

// --- desktop and mobile CSS carry the same pending/failed states ---
const block = (css) => {
  const s = css.indexOf('.prom-inline-figure:not(.is-video) { position: relative; }');
  const e = css.indexOf(".prom-inline-figure.is-retrying:not(.is-video)::after", s);
  assert.ok(s >= 0 && e > s, 'image state block present');
  return css.slice(s, e).replace(/Click|Tap/g, 'ACT');
};
const desktop = block(read('web-ui/src/styles/components.css'));
const mobile = block(read('web-ui/src/styles/mobile.css'));
assert.equal(desktop, mobile, 'desktop and mobile inline image states stay in sync');
assert.match(desktop, /:not\(\.is-loaded\)[\s\S]*min-height: 180px/, 'pending images reserve a box');
assert.match(desktop, /visibility: hidden/, 'broken-image icon and alt text are hidden behind the retry box');

console.log('inline image states: ok');

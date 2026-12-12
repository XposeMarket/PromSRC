import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const mobileDocument = read('web-ui/mobile.html');
const generatedMobileDocument = read('generated/public-web-ui/mobile.html');
// The mobile chat camera module owns the scanner (split out of the page runtime 2026-10-13).
const scannerOwner = read('web-ui/src/mobile/mobile-chat-camera.js');
assert.match(read('web-ui/src/mobile/mobile-chat-page-runtime.js'), /createMobileChatCamera\(/, 'page runtime must mount the camera module');

for (const html of [mobileDocument, generatedMobileDocument]) {
  assert.doesNotMatch(html, /<script[^>]+jsqr\/jsQR\.js/, 'the decoder must not be eager');
}
const entry = read('web-ui/src/mobile/mobile-entry.js');
assert.match(entry, /__PROM_ENSURE_QR = \(\) => window\.__PROM_QR_READY \|\|= loadExternalScript\('\/vendor\/jsqr\/jsQR\.js'\)/, 'the scanner must share one lazy decoder load');
assert.match(entry, /if \(!result\.ok\)[\s\S]{0,160}__PROM_QR_READY = null/, 'a failed decoder download must be retryable');
assert.match(scannerOwner, /if \(!cameraPairScanDetector && !window\.jsQR\) await \(window\.__PROM_QR_READY \|\| window\.__PROM_ENSURE_QR\?\.\(\)\)/, 'scanning must await the Safari fallback');
assert.ok(fs.existsSync(path.join(root, 'generated/public-web-ui/vendor/jsqr/jsQR.js')), 'production must ship the fallback');
assert.match(scannerOwner, /BarcodeDetector/, 'pairing scanner must retain the native BarcodeDetector fast path');
assert.match(scannerOwner, /jsQR/, 'pairing scanner must retain the jsQR fallback path');
assert.match(scannerOwner, /attemptBoth/, 'jsQR fallback must support normal and inverted QR frames');

console.log('Mobile pairing QR decoder document contract passed.');

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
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
// Exercise the scanner bridge, including the teardown performed by camera setup.
const frames = [], detected = [];
let downloads = 0;
const window = {
  BarcodeDetector: class { async detect(video) { detected.push(video); return []; } },
  __PROM_ENSURE_QR() { downloads++; },
};
const classList = { add() {}, remove() {}, toggle() {} };
const stream = { getTracks: () => [] };
const video = { setAttribute() {}, async play() {} };
const ctx = { window, document: { body: { classList } }, navigator: { mediaDevices: { getUserMedia: async () => stream } },
  requestAnimationFrame: fn => frames.push(fn), cancelAnimationFrame() {}, setTimeout() {} };
vm.runInNewContext(scannerOwner.replace('export function', 'function'), ctx);
const camera = ctx.createMobileChatCamera({ cameraCapture: { classList }, cameraVideo: video,
  closeAttachSheet() {}, _stopMobileRealtimeLiveCameraVision() {} });
window.__pmMobilePairingScanner();
await new Promise(resolve => setImmediate(resolve));
assert.equal(video.srcObject, stream, 'camera opened on cold load');
for (const frame of frames.splice(0)) await frame(200);
assert.deepEqual(detected, [video], 'native scanner must process the first camera frame');
assert.equal(downloads, 0, 'native scanning must not load jsQR');
camera.stopCameraCapture();
assert.ok(fs.existsSync(path.join(root, 'generated/public-web-ui/vendor/jsqr/jsQR.js')), 'production must ship the fallback');
assert.match(scannerOwner, /BarcodeDetector/, 'pairing scanner must retain the native BarcodeDetector fast path');
assert.match(scannerOwner, /jsQR/, 'pairing scanner must retain the jsQR fallback path');
assert.match(scannerOwner, /attemptBoth/, 'jsQR fallback must support normal and inverted QR frames');

console.log('Mobile pairing QR decoder document contract passed.');

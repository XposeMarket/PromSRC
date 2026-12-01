// Guard the real CJS boot graph, not the spelling of a dynamic import.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-codec-startup-'));
Object.assign(process.env, { PROMETHEUS_DATA_DIR: root, PROMETHEUS_APP_DATA_DIR: root,
  PROMETHEUS_WORKSPACE_DIR: path.join(root, 'workspace'), PROMETHEUS_PREVIEW_MODE: '1', PROMETHEUS_SCREENSHOT_SHARP: '0' });
try {
  const normalize = require('../dist/gateway/screenshot-normalize.js');
  require('../dist/gateway/desktop/interaction-actions.js');
  require('../dist/gateway/desktop/interaction-context.js');
  require('../dist/gateway/creative/layer-extraction.js');
  assert.equal(require.cache[require.resolve('jimp')], undefined, 'non-image startup loaded image codecs');
  assert.equal(require.cache[require.resolve('../dist/gateway/creative/onnx/pipeline.js')], undefined, 'startup loaded segmentation');
  // pngjs generates a valid tiny input without preloading Jimp or native sharp.
  const { PNG } = require('pngjs');
  const fixture = PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
  assert.deepEqual(await normalize.readImageSize(fixture), { width: 2, height: 2 });
  assert.deepEqual(await normalize.readImageSize(await normalize.cropImageBuffer(fixture, 0, 0, 1, 1)), { width: 1, height: 1 });
  assert.ok(require.cache[require.resolve('jimp')], 'actual fallback did not load on demand');
  console.log('Startup codec graph clean; first-use fallback decodes and crops.');
} finally { fs.rmSync(root, { recursive: true, force: true }); }

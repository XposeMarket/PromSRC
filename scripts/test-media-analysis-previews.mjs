import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { readPageSource } from './lib/page-source.cjs';

const require = createRequire(import.meta.url);
require('tsx/cjs');
const root = path.resolve(import.meta.dirname, '..');
const read = file => readPageSource(path.join(root, file));
function load(file, resolve = createRequire(path.join(root, file))) {
  const exports = {};
  const source = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  vm.runInNewContext(source, { exports, require: resolve, process, console, Buffer, setTimeout, clearTimeout, setInterval, clearInterval }, { filename: file });
  return exports;
}
const { buildMediaAnalysisPreviewPayloads: previews, buildDirectMediaObservationMessage } = load('src/gateway/media-analysis-preview.ts');
const { snapshotAnalysisVisual } = load('src/tools/media-analysis-visuals.ts');
const { buildDurableChatTraceFromFrames } = load('src/gateway/durable-chat-trace.ts');

// Run the active capability executor, replacing only its external services.
// The previous source contract inspected the obsolete switch and missed this loss.
let serviceResult;
const calls = [];
const { webMediaCapabilityExecutor: executor } = load('src/gateway/agents-runtime/capabilities/web-media-executor.ts', name => {
  if (name.endsWith('/media-analysis')) return {
    executeAnalyzeImage: async args => { calls.push(args); return serviceResult; },
    executeAnalyzeVideo: async args => { calls.push(args); return serviceResult; },
  };
  return {};
});
for (const name of ['analyze_image', 'analyze_video', 'video_analyze_imported_video']) {
  assert.ok(executor.canHandle(name), `${name}: the registry can dispatch to the web/media executor`);
  const isImage = name === 'analyze_image';
  const data = isImage ? { file_path: 'latest frame.bmp', visual_inputs: [{ path: 'downloads/frozen.bmp' }] }
    : { visual_inputs: [{ path: 'downloads/sheet #1.png', artifactKind: 'contact_sheet' }], sample_frames: ['unused.png'] };
  serviceResult = { success: true, data };
  const result = await executor.execute({ name, args: { file_path: 'source', transcribe: false }, deps: {}, sessionId: 'test' });
  assert.equal(result.data, data, `${name}: structured visuals survive the active executor`);
  const visual = previews(name, result);
  assert.equal(visual.length, 1);
  assert.equal(visual[0].artifactKind, isImage ? 'analyzed_image' : 'contact_sheet');
  assert.ok(!visual[0].dataUrl.includes('unused'));
  const trace = buildDurableChatTraceFromFrames([{ type: 'vision_injected', seq: 1,
    data: { source: 'media_analysis', tool: name, preview: visual[0] } }]);
  assert.equal(trace[0].type, 'vision');
  assert.equal(trace[0].preview.dataUrl, visual[0].dataUrl, 'history/reconnect retains the exact media URL');
  serviceResult = { success: false, data, error: 'vision unavailable' };
  const failed = await executor.execute({ name, args: {}, deps: {}, sessionId: 'test' });
  assert.equal(failed.data, undefined);
  assert.equal(previews(name, failed).length, 0, 'failed analysis must not claim inspection');
}
assert.equal(calls[2].transcribe, false);
serviceResult = { success: true, data: {} };
for (const name of ['analyze_image', 'analyze_video']) {
  await executor.execute({ name, args: {}, deps: { supportsDirectMediaObservation: true }, sessionId: 'test' });
  assert.equal(calls.at(-1).direct_observation, true);
  await executor.execute({ name, args: { response_mode: 'report' }, deps: { supportsDirectMediaObservation: true }, sessionId: 'test' });
  assert.equal(calls.at(-1).response_mode, 'report');
  await executor.execute({ name, args: { direct_observation: true }, deps: {}, sessionId: 'test' });
  assert.equal(calls.at(-1).direct_observation, false, 'model arguments cannot enable direct mode without runtime image delivery support');
}
assert.equal(previews('analyze_video', { data: { visual_inputs: [], contact_sheets: [{ path: 'not-seen.png' }] } }).length, 0);
assert.equal(previews('unrelated_tool', { data: { file_path: 'x.png' } }).length, 0);
const frames = Array.from({ length: 12 }, (_, i) => ({ path: `frame-${i}.png`, artifactKind: 'sample_frame' }));
assert.equal(previews('analyze_video', { data: { visual_inputs: frames } }).length, 12, 'all twelve fallback vision inputs must be visible');
assert.equal(previews('analyze_video', { data: { contact_sheets: [{ path: 'sheet.png' }], sample_frames: ['frame.png'] } })[0].artifactKind, 'contact_sheet');
assert.equal(previews('analyze_video', { data: { sample_frames: ['a.png', { path: 'b.png' }, 'a.png', null] } }).length, 2);

// Evidence manifests require physical paths, including on macOS (/var -> /private/var).
const fixturePrefix = path.join(fs.realpathSync(os.tmpdir()), 'prom-analysis-preview-');
const directory = fs.mkdtempSync(fixturePrefix);
try {
  const file = path.join(directory, 'latest.png');
  fs.writeFileSync(file, 'first screenshot');
  const first = await snapshotAnalysisVisual(directory, file);
  fs.writeFileSync(file, 'second screenshot');
  const second = await snapshotAnalysisVisual(directory, file);
  assert.notEqual(first.path, second.path);
  assert.equal(readPageSource(first.path), first.bytes.toString());
  assert.equal(readPageSource(second.path), second.bytes.toString());
  assert.equal((await snapshotAnalysisVisual(directory, file)).path, second.path, 'identical captures reuse their immutable artifact');
  let visionMessages;
  let visionCallCount = 0;
  let analyzerFixture;
  let mutateVideo = false;
  let failHash = false;
  let failExtractedManifest = false;
  let captureReady = false;
  let captureFail = false;
  // Use the real read guard and workspace boundaries with fixture-only configuration.
  const fixtureConfig = {
    workspace: { path: directory },
    tools: { permissions: { files: { blocked_paths: [path.join(directory, 'blocked')] } } },
  };
  const { executeAnalyzeImage, executeAnalyzeVideo } = load('src/tools/media-analysis.ts', function resolve(name) {
    if (name === 'child_process') return {
      execFile: (...args) => args.at(-1)(null, 'Python 3', ''),
      spawn: (_binary, args) => {
        // Real extraction writes only into the newly allocated run directory.
        const outputDir = args[args.indexOf('--output-dir') + 1];
        function remap(value) {
          if (typeof value === 'string' && fs.existsSync(value) && fs.statSync(value).isFile()) {
            const target = path.join(outputDir, path.basename(value));
            fs.copyFileSync(value, target);
            return target;
          }
          if (Array.isArray(value)) return value.map(remap);
          if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, remap(entry)]));
          return value;
        }
        const extracted = remap(analyzerFixture);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        queueMicrotask(() => { child.stdout.emit('data', JSON.stringify(extracted)); child.emit('close', 0); });
        return child;
      },
    };
    if (name === '../gateway/chat/vision-image-normalize.js') return require('../src/gateway/chat/vision-image-normalize.ts');
    if (name === '../runtime/dependencies.js') return { resolveRuntimeBinary: name => name };
    if (name === './media-analysis-visuals.js') return { snapshotAnalysisVisual };
    if (name === './media-read-path.js') return load('src/tools/media-read-path.ts', resolve);
    if (name === './workspace-boundary.js') return require('../src/tools/workspace-boundary.ts');
    if (name === './workspace-context.js') return require('../src/tools/workspace-context.ts');
    if (name === '../config/config.js') return { getConfig: () => ({ getConfig: () => fixtureConfig }) };
    if (name === '../gateway/vision-chat.js') return {
      primarySupportsVision: () => true,
      buildVisionImagePart: (data, mime) => ({ type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } }),
    };
    if (name === '../providers/content-utils.js') return { contentToString: value => value };
    if (name === '../providers/factory.js') return {
      getPrimaryModel: () => 'test-vision',
      getProvider: () => ({ chat: async messages => {
        visionCallCount++;
        visionMessages = messages;
        fs.writeFileSync(file, 'overwritten while vision runs');
        if (mutateVideo) fs.writeFileSync(video, 'changed video during paid analysis');
        return { message: { content: 'test analysis' } };
      } }),
    };
    if (name === '../gateway/resources/analysis-artifacts') {
      const real = require('../src/gateway/resources/analysis-artifacts.ts');
      return { ...real,
        hashFile: async file => { if (failHash) throw new Error('fixture fingerprint unavailable'); return real.hashFile(file); },
        preserveAnalysisArtifacts: async input => { if (failExtractedManifest && input.status === 'extracted') throw new Error('fixture manifest disk failure'); return real.preserveAnalysisArtifacts(input); },
      };
    }
    if (name === '../gateway/resources/reference-library') return { assertPersonalReferenceCaller: () => {} };
    if (name === '../gateway/resources/reference-service') return {
      automaticReferenceCaptureReady: () => captureReady,
      getReferenceService: () => ({ saveAnalysis: () => { if (captureFail) throw new Error('fixture capture quota'); return { id: 'ref_fixture' }; } }),
    };
    if (name.startsWith('.')) return {};
    return require(name);
  });
  const blocked = await executeAnalyzeImage({ file_path: 'blocked/secret.png' });
  assert.equal(blocked.success, false);
  assert.match(blocked.error, /blocked directory/);
  const outside = await executeAnalyzeVideo({ file_path: '../outside.mp4' });
  assert.equal(outside.success, false);
  assert.match(outside.error, /outside workspace/);
  const analyzed = await executeAnalyzeImage({ file_path: file });
  assert.equal(analyzed.success, true, analyzed.error);
  const input = analyzed.data.visual_inputs[0];
  const seenBytes = visionMessages[1].content.find(part => part.type === 'image_url').image_url.url.split(',')[1];
  assert.equal(fs.readFileSync(input.path).toString('base64'), seenBytes, 'actual image analysis previews the exact bytes sent to vision');
  assert.notEqual(readPageSource(file), readPageSource(input.path));
  const observed = await executeAnalyzeImage({ file_path: file, direct_observation: true });
  assert.equal(observed.success, true, observed.error);
  assert.equal(visionCallCount, 1, 'direct inspection must make zero extra model calls');
  assert.equal(observed.data.observation_mode, 'direct');
  assert.equal(observed.data.analysis, undefined, 'do not fabricate a report for direct inspection');
  const observation = await buildDirectMediaObservationMessage('analyze_image', { data: observed.data }, 'Read the HUD');
  assert.equal(observation.role, 'user');
  assert.equal(observation.content.find(part => part.type === 'image_url').image_url.url.split(',')[1], fs.readFileSync(observed.data.visual_inputs[0].path).toString('base64'));
  assert.match(observation.content[0].text, /Read the HUD/);
  assert.equal(await buildDirectMediaObservationMessage('analyze_image', { error: true, data: observed.data }), undefined);
  assert.equal(await buildDirectMediaObservationMessage('analyze_image', { data: analyzed.data }), undefined);
  const report = await executeAnalyzeImage({ file_path: file, direct_observation: true, response_mode: 'report' });
  assert.equal(report.data.observation_mode, 'report');
  assert.equal(visionCallCount, 2, 'explicit report mode retains the analyst');
  const Jimp = require('jimp');
  const bmp = path.join(directory, 'vita.bmp');
  await new Jimp(8, 8, 0xff0000ff).writeAsync(bmp);
  const converted = await snapshotAnalysisVisual(directory, bmp);
  assert.equal(path.extname(converted.path), '.png');
  assert.equal(converted.bytes.subarray(1, 4).toString(), 'PNG');
  const bmpResult = await executeAnalyzeImage({ file_path: bmp, direct_observation: true });
  const bmpObservation = await buildDirectMediaObservationMessage('analyze_image', { data: bmpResult.data });
  assert.match(bmpObservation.content.find(part => part.type === 'image_url').image_url.url, /^data:image\/png;base64,/);
  // Exercise the real video selection/result code; only the FFmpeg subprocess
  // output is supplied by the fixture, so these tests need no Python install.
  const video = path.join(directory, 'clip.mp4');
  fs.writeFileSync(video, 'fixture');
  const samples = [];
  for (let index = 0; index < 12; index++) {
    const sample = path.join(directory, `sample-${index}.png`);
    fs.writeFileSync(sample, `sample ${index}`);
    samples.push(sample);
  }
  const sheets = samples.slice(0, 10).map(path => ({ path }));
  analyzerFixture = { ok: true, video_summary: { written: samples, quick: { contact_sheet: sheets[0] }, detail: { batch_sheets: sheets.slice(1) } } };
  const videoArgs = { file_path: video, transcribe: false, extract_audio: false, direct_observation: true, analysis_mode: 'detail' };
  const videoResult = await executeAnalyzeVideo(videoArgs);
  assert.equal(videoResult.success, true, videoResult.error);
  assert.equal(videoResult.data.visual_inputs.length, 8, 'preview only the eight sheets actually passed to vision');
  assert.equal(previews('analyze_video', { data: videoResult.data }).length, 8);
  assert.equal(visionCallCount, 2, 'direct video also skips the extra model call');
  const videoMessage = await buildDirectMediaObservationMessage('analyze_video', { data: videoResult.data });
  assert.equal(videoMessage.content.filter(part => part.type === 'image_url').length, 8);
  analyzerFixture.video_summary = { written: samples };
  const fallback = await executeAnalyzeVideo(videoArgs);
  assert.equal(fallback.success, true, fallback.error);
  assert.equal(fallback.data.visual_inputs.length, 12);
  assert.notEqual(fallback.data.output_dir, videoResult.data.output_dir);
  assert.ok(videoResult.data.analysis_manifest, videoResult.data.analysis_manifest_error);
  assert.ok(fallback.data.analysis_manifest, fallback.data.analysis_manifest_error);
  assert.equal(fs.existsSync(path.join(directory, videoResult.data.analysis_manifest)), true);
  assert.equal(fs.existsSync(path.join(directory, fallback.data.analysis_manifest)), true);
  const manifest = JSON.parse(readPageSource(path.join(directory, fallback.data.analysis_manifest)));
  assert.equal(manifest.observationMode, 'direct');
  assert.equal(manifest.transcript.available, false);
  assert.equal(manifest.analysis, undefined);
  assert.equal(manifest.files.filter(file => file.role === 'frame').length, 12);
  assert.equal(previews('analyze_video', { data: fallback.data }).length, 12);
  const repeated = previews('analyze_video', { data: { visual_inputs: [
    { path: 'same.png', artifactKind: 'sample_frame', source_name: 'frame_0001_0.5s.png' },
    { path: 'same.png', artifactKind: 'sample_frame', source_name: 'frame_0002_1.0s.png' },
  ] } });
  assert.equal(repeated.length, 2, 'identical pixels at different timestamps must retain their chronological positions');
  assert.match(repeated[1].title, /1\.0s/);
  const videoReport = await executeAnalyzeVideo({ ...videoArgs, response_mode: 'report' });
  assert.equal(videoReport.success, true, videoReport.error);
  assert.equal(visionCallCount, 3);
  mutateVideo = true;
  const changedVideo = await executeAnalyzeVideo({ ...videoArgs, response_mode: 'report' });
  mutateVideo = false;
  assert.equal(changedVideo.success, true, changedVideo.error);
  assert.equal(changedVideo.data.analysis, 'test analysis');
  assert.equal(changedVideo.data.analysis_manifest, null);
  assert.match(changedVideo.data.analysis_manifest_error, /Source changed/);
  failHash = true;
  const unhashable = await executeAnalyzeVideo({ ...videoArgs, response_mode: 'report' });
  failHash = false;
  assert.equal(unhashable.success, true, unhashable.error);
  assert.equal(unhashable.data.analysis, 'test analysis');
  assert.equal(unhashable.data.analysis_manifest, null);
  assert.match(unhashable.data.analysis_manifest_error, /fingerprinted/);
  failExtractedManifest = true;
  const diskFailure = await executeAnalyzeVideo({ ...videoArgs, response_mode: 'report' });
  failExtractedManifest = false;
  assert.equal(diskFailure.success, true, diskFailure.error);
  assert.equal(diskFailure.data.analysis, 'test analysis');
  assert.match(diskFailure.data.analysis_manifest_error, /fixture manifest disk failure/);
  captureReady = true;
  const captureSuccess = await executeAnalyzeVideo({ ...videoArgs, referenceSessionId: 'fixture-personal' });
  assert.equal(captureSuccess.data.reference_capture.status, 'saved');
  assert.equal(captureSuccess.data.reference_capture.referenceId, 'ref_fixture');
  captureFail = true;
  const captureFailure = await executeAnalyzeVideo({ ...videoArgs, response_mode: 'report', referenceSessionId: 'fixture-personal' });
  captureFail = false;
  assert.equal(captureFailure.success, true, captureFailure.error);
  assert.equal(captureFailure.data.analysis, 'test analysis');
  assert.equal(captureFailure.data.reference_capture.status, 'failed');
  assert.match(captureFailure.data.reference_capture.error, /fixture capture quota/);
  failHash = true;
  const skippedCapture = await executeAnalyzeVideo(videoArgs);
  failHash = false; captureReady = false;
  assert.equal(skippedCapture.success, true, skippedCapture.error);
  assert.equal(skippedCapture.data.reference_capture.status, 'skipped');
} finally {
  assert.ok(directory.startsWith(fixturePrefix));
  fs.rmSync(directory, { recursive: true, force: true });
}

// Exercise the real desktop and mobile preview renderers plus paired-gateway URL
// handling without loading either application's unrelated global runtime.
function functions(file, names) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  return names.map(name => {
    const node = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.ok(node, `missing ${name}`);
    return node.getText(source).replace(/^export /, '');
  }).join('\n');
}
const escapeHtml = value => String(value).replace(/[&<>"']/g, value => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[value]);
const context = {
  URL, API: '', window: { location: { origin: 'https://phone.example' }, __pmMobileActiveGatewayOrigin: 'https://paired.example' },
  _mobileRequestToken: () => 'test-pairing', escapeHtml, escHtml: escapeHtml,
  encodeInlineJsString: value => JSON.stringify(value), _mobileVisionPreviewKey: value => value,
};
vm.createContext(context);
vm.runInContext(functions('web-ui/src/mobile/mobile-api.js', ['appendPairingQuery', 'isMobileVisionPreviewPath', 'buildMobileVisionPreviewUrl'])
  + '\n' + functions('web-ui/src/mobile/mobile-pages.js', ['_isRenderableMobileTraceImageSource', '_renderMobileLiveTracePreview'])
  + '\n' + functions('web-ui/src/pages/ChatPage.js', ['isRenderableLiveTraceImageSource', 'renderLiveTracePreview']), context);
const preview = previews('analyze_video', { data: { visual_inputs: [{ path: 'frames/sheet #1.png', artifactKind: 'contact_sheet' }] } })[0];
const mobileHtml = context._renderMobileLiveTracePreview({ preview });
const desktopHtml = context.renderLiveTracePreview({ preview });
assert.match(mobileHtml, /https:\/\/paired\.example\/api\/canvas\/inline/);
assert.match(mobileHtml, /pt=test-pairing/);
assert.match(mobileHtml, /alt="Contact sheet 1"/);
assert.match(desktopHtml, /<img src="\/api\/canvas\/inline/);
assert.equal(context._renderMobileLiveTracePreview({ preview: { dataUrl: 'javascript:alert(1)' } }), '');
assert.equal(context.renderLiveTracePreview({ preview: { dataUrl: 'javascript:alert(1)' } }), '');
for (const [key, file] of [
  ['desktopGroup', 'web-ui/src/pages/ChatPage.js'],
  ['mobileGroup', 'web-ui/src/mobile/mobile-chat-renderer-runtime.js'],
]) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let branch;
  function visit(node) {
    if (ts.isIfStatement(node) && node.expression.getText(source) === "group.kind === 'vision'" && node.thenStatement.getText(source).includes('carousel')) branch = node.thenStatement;
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(branch, `${key} must render grouped video frames`);
  context[key] = vm.runInContext(`(function(group) ${branch.getText(source)})`, context);
  assert.doesNotMatch(context[key]({ id: 'sheet', entries: [{ preview }] }), /class="[^"]*carousel"/);
  const frames = [1, 2].map(index => ({ preview: { ...preview, artifactKind: 'sample_frame', title: `Frame ${index}` } }));
  assert.match(context[key]({ id: 'frames', entries: frames }), /aria-label="Video sample frames"/);
  assert.match(context[key]({ id: 'frames', entries: frames }), /2 frames/);
}
if (process.argv.includes('--write-fixture')) {
  const image = `data:image/bmp;base64,${fs.readFileSync(path.join(root, 'artifacts/vita-preview-investigation-before.bmp')).toString('base64')}`;
  const sheet = `data:image/png;base64,${fs.readFileSync(path.join(root, 'artifacts/media-analysis-sheet.png')).toString('base64')}`;
  const entries = [{ preview: { dataUrl: image, title: 'Analyzed image' } }, { preview: { dataUrl: sheet, title: 'Video contact sheet' } }];
  const section = mobile => {
    const render = mobile ? context.mobileGroup : context.desktopGroup;
    return entries.map(entry => `<p>${entry.preview.title} completed</p>${render({ id: entry.preview.title, entries: [entry] })}`).join('')
      + '<p>Individual video frames</p>' + render({ id: 'frames', entries: [1, 2, 3].map(index => ({ preview: { dataUrl: image, artifactKind: 'sample_frame', title: `Frame ${index}` } })) });
  };
  for (const mobile of [false, true]) {
    const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Analysis preview verification</title><style>${read(mobile ? 'web-ui/src/styles/mobile.css' : 'web-ui/src/styles/components.css')}body{background:#101114;color:#eee;font:15px system-ui;margin:0;padding:20px;box-sizing:border-box}main{max-width:720px;margin:auto}button{color:inherit}p{margin:18px 0 8px}</style><main>${section(mobile)}</main>`;
    fs.writeFileSync(path.join(root, `artifacts/analysis-preview-${mobile ? 'mobile' : 'desktop'}.html`), html);
  }
}
console.log('[media-analysis-previews] active executors, exact inputs, immutable captures, history, desktop and paired mobile passed');

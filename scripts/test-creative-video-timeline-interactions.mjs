import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readPageSource(path.join(root, ...parts));

const interactions = read('web-ui', 'src', 'components', 'creative', 'compositionInteractions.js');
const publicInteractions = read('generated', 'public-web-ui', 'static', 'components', 'creative', 'compositionInteractions.js');
const runtime = read('web-ui', 'src', 'components', 'creative', 'featureRuntime.js');
const publicRuntime = read('generated', 'public-web-ui', 'static', 'components', 'creative', 'featureRuntime.js');
const timeline = read('web-ui', 'src', 'components', 'creative', 'editor', 'timeline', 'editor.js');
const importer = read('web-ui', 'src', 'components', 'creative', 'editor', 'assets', 'importer.js');

assert.equal(publicInteractions, interactions, 'public composition interaction module must stay synced');
assert.equal(publicRuntime, runtime, 'public Creative feature runtime must stay synced');

assert.match(runtime, /installCreativeCompositionTimelineInteractions\(\)/, 'lazy Creative runtime must install composition interactions');
assert.match(runtime, /protected mode until `drop`/, 'runtime must document protected drag payload behavior');
assert.match(runtime, /dataTransfer\?\.types\?\.includes\?\.\('text\/ce-asset-id'\)/, 'dragover arming must use the drag type marker without reading protected payload data');

assert.match(interactions, /data-ce-comp-trim="head"/, 'composition clips must receive a head trim handle');
assert.match(interactions, /data-ce-comp-trim="tail"/, 'composition clips must receive a tail trim handle');
assert.match(interactions, /b\.moveClip\?\.\(current\.clipId, \{ atMs:/, 'direct composition drag must persist absolute clip movement');
assert.match(interactions, /b\.trimClip\?\.\(current\.clipId, 'head'/, 'head drag must persist trim edits');
assert.match(interactions, /b\.trimClip\?\.\(current\.clipId, 'tail'/, 'tail drag must persist trim edits');
assert.match(interactions, /lane: 'source-video'/, 'video assets added to sequence must use the source-video lane');
assert.match(interactions, /source: \{ kind: 'source-video', path: String\(asset\.path\) \}/, 'sequence assets must use persisted workspace-relative video paths');
assert.match(interactions, /data-ce-add-sequence/, 'persisted video assets must expose an explicit sequence-add affordance');
assert.match(interactions, /event\.stopImmediatePropagation\(\)[\s\S]*addVideoAssetToSequence/, 'composition-lane drops must not also add duplicate scene clips');
assert.match(interactions, /key === 'delete' \|\| key === 'backspace'/, 'Delete/Backspace must target an active composition clip');
assert.match(interactions, /key === 's'/, 'S split shortcut must target an active composition clip');

assert.ok(
  timeline.includes("e.target.closest?.('[data-ce-comp-action],[data-ce-comp-clip]')) return;"),
  'base timeline intentionally delegates composition pointer interaction to the capture-layer module',
);
assert.match(importer, /path: persisted\?\.path \|\| null/, 'video asset descriptors must retain workspace-relative paths for source-video composition clips');

console.log('[creative-video-timeline-interactions] direct sequence move/trim/drop/keyboard contracts passed');

// Exercise the bridge actually installed by ChatPage, not just the fallback REST bridge.
const { runInNewContext } = await import('node:vm');
const desktop = read('web-ui', 'src', 'pages', 'ChatPage.js');
const section = (text, first, last) => {
  const a = text.indexOf(first), b = text.indexOf(last, a + first.length);
  assert.ok(a >= 0 && b > a, `missing fixture boundary: ${first}`);
  return text.slice(a, b);
};
const state = { window: { activeChatSessionId: 'fixture', currentChatSessionId: undefined, chatSessions: [{id:'fixture'}], prometheusCreativeEditor: { store: { getState: () => ({ timeMs: 1750 }) } } }, creativeComposition: null, creativeCompositionOwnerSessionId: null, creativeTimelineMs: 0, creativeSceneDoc: null, creativeHtmlMotionClip: null, creativeSequenceState: {}, persistActiveChat() {}, renderCreativeWorkspace() {} };
runInNewContext(section(desktop, 'function compositionId(', 'function compositionLint('), state);
runInNewContext(section(interactions, 'async function addVideoAssetToSequence(', 'export function installCreativeCompositionTimelineInteractions').replace('const b = bridge();', 'const b = window.prometheusCreativeCompositionBridge;'), state);
const bridge = state.window.prometheusCreativeCompositionBridge;
let paintedIds = [];
state.window.prometheusCreativeEditor.setCompositionBridge = b => { paintedIds = Array.from(b.getComposition().clips, c => c.id); };
state.window.canvasSequenceOpen = () => { throw Error('must not open picker on add'); };
const clip = await state.addVideoAssetToSequence({type:'video', name:'Fixture', path:'take.mp4', duration:3000}, 0);
assert.equal(clip.source.path, 'take.mp4');
assert.throws(() => bridge.addClip({lane:'source-video', source:{kind:'source-video'}}), /path/);
bridge.trimClip(clip.id, 'head', 1000);
bridge.moveClip(clip.id, { atMs: 0 });
bridge.selectClip(clip.id);
assert.equal(bridge.getPlayheadMs(), 1750);
const { handleCreativeCommandMessage } = await import('../web-ui/src/features/chat/optional/creative-workspace-runtime.js');
let receipt;
const context = {...state, ensureCreativeFeatureRuntime() {}, ensureCreativeCommandSessionActive: () => true, normalizeCreativeMode: () => 'video', isStructuredCreativeMode: () => true, ensureCreativeSceneForMode() {}, sendCreativeCommandResult: (_, r) => {receipt = r;} };
// Ownership is read live from ChatPage (spreads would freeze it).
const liveOwner = (c) => Object.defineProperty(c, 'creativeCompositionOwnerSessionId', { enumerable: true, get: () => state.creativeCompositionOwnerSessionId });
liveOwner(context);
async function command(name, payload) {
  receipt = null;
  await handleCreativeCommandMessage(context, {sessionId:'fixture',command:name,payload});
  assert.ok(receipt?.success); return receipt.data;
}
const {right} = await command('composition_split_at', {clipId:clip.id, atMs:1000});
assert.equal(right.trimStartMs, 2000);
assert.deepEqual(paintedIds, [clip.id, right.id]);
assert.equal(bridge.getComposition().clips[1].id, right.id);

// The agent timeline command and desktop bridge traverse one reversible history.
state.normalizeCreativeMode = () => 'video';
runInNewContext(section(desktop, 'function applyCreativeTimelineCommand(', 'async function handleCreativeCommandMessage('), state);
context.applyCreativeTimelineCommand = state.applyCreativeTimelineCommand;
const history = action => command('timeline', {action: `composition_${action}`});
const snap = () => JSON.stringify(bridge.getComposition().clips);
const splitState = snap();
assert.equal((await history('history')).undoCount, 4); // add, trim, move, split
bridge.history('undo');
assert.equal(bridge.getComposition().clips.length, 1);
await history('undo');
assert.equal(bridge.getComposition().clips[0].inMs, 1000);
bridge.selectClip(clip.id);
assert.throws(() => bridge.trimClip(clip.id, 'head', 99999));
bridge.moveClip(clip.id, {atMs:1000});
assert.equal((await history('history')).redoCount, 2);
bridge.history('redo'); await history('redo');
assert.equal(snap(), splitState);
const {sourceFrameAt} = await import('../web-ui/src/components/creative/editor/preview/sourceMonitor.js');
const frame = t => sourceFrameAt(bridge.getComposition(), t);
assert.equal(frame(0).seconds, 1); assert.equal(frame(999).clip.id, clip.id);
assert.equal(frame(1000).clip.id, right.id); assert.equal(frame(1000).seconds, 2);
assert.equal(frame(2000), null); assert.equal(frame(500).seconds, 1.5);
// Branch from an undone move without replacing the split IDs used by the export fixture.
bridge.moveClip(right.id, {atMs:1500}); bridge.history('undo');
bridge.trimClip(right.id, 'tail', 1800);
assert.equal((await history('history')).redoCount, 0);
await history('undo'); assert.equal(snap(), splitState);
assert.equal((await command('composition_get', {})).composition, state.window.chatSessions[0].creativeComposition);
console.log('[shared editor] manual asset insert, trim, move → agent split/read → same persisted session clips');

// Optional media integration: node --import tsx scripts/test-creative-video-timeline-interactions.mjs --export
if (process.argv.includes('--export')) {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { renderComposition } = require('../src/gateway/creative/renderers/composition_renderer.ts');
  const { resolveRuntimeBinary } = require('../src/runtime/dependencies.ts');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'shared-editor-'));
  const ff = (args) => execFileSync(resolveRuntimeBinary('ffmpeg',{allowPathFallback:true}), ['-v','error',...args], { cwd:dir });
  try {
    ff(['-f','lavfi','-i','color=red:s=160x120:r=24:d=1','-f','lavfi','-i','color=green:s=160x120:r=24:d=1','-f','lavfi','-i','color=blue:s=160x120:r=24:d=1','-f','lavfi','-i','sine=frequency=440:duration=3','-filter_complex','[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]','-map','[v]','-map','3:a','-c:v','libx264','-c:a','aac','take.mp4']);
    const comp = {...bridge.getComposition(), width:160, height:120, frameRate:24};
    await renderComposition({composition:comp,workspacePath:dir,outputPath:path.join(dir,'out.mp4')});
    const probe = JSON.parse(execFileSync(resolveRuntimeBinary('ffprobe',{allowPathFallback:true}), ['-v','error','-show_streams','-show_format','-of','json','out.mp4'], {cwd:dir}));
    assert.ok(Math.abs(Number(probe.format.duration)-2) < 0.12);
    assert.ok(probe.streams.some(s=>s.codec_type==='audio'));
    const pixel = t => ff(['-ss',String(t),'-i','out.mp4','-vframes','1','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','-']);
    const a = pixel(0.5), b = pixel(1.5);
    assert.ok(a[1]>a[0]+50 && b[2]>b[0]+100 && b[2]>b[1]+100);
    console.log(`[shared editor export] decoded ${probe.format.duration}s: green then blue; removed red head; audio present`);
  } finally { fs.rmSync(dir, {recursive:true,force:true}); }
}

// A source-footage edit is saveable without inventing a named sequence ID.
let checkpoint;
Object.assign(state, {
  api: async (url, req) => { if (req.method === 'POST') { assert.equal(req.body.sessionId, 'fixture'); checkpoint = JSON.parse(JSON.stringify(req.body.composition)); return {success:true}; } return {saved:true,composition:checkpoint}; },
  fetch: async () => ({ok:true,json: async () => ({success:true,sequences:[]})}), showToast() {},
});
state.window.prompt = () => '1';
runInNewContext(section(desktop, 'window.canvasSequenceOpen =', 'window.canvasCompositionRender ='), state);
await bridge.saveSequence();
state.creativeComposition = null;
await bridge.openSequence();
assert.deepEqual(Array.from(bridge.getComposition().clips, c=>c.id), [clip.id,right.id]);
assert.equal(state.creativeSequenceState.id, null);
console.log('[shared editor] unnamed chat checkpoint reopens with both clip IDs');

assert.equal(bridge.history('history').undoCount, 0, 'reopened document must not inherit history');
assert.throws(()=>bridge.history('undo'), /No timeline edit/);

// Review fixes: composition commands are decided before session activation, against the chat that
// owns the loaded composition, and refused with a bare receipt (no active-editor scene or selection).
const snapshot = () => JSON.stringify(bridge.getComposition());
const before = snapshot();
assert.equal(state.creativeCompositionOwnerSessionId, 'fixture', 'persisting the active chat composition records its owner');
const realFetch = globalThis.fetch;
const bgFetches = [];
globalThis.fetch = async (url, req) => { bgFetches.push([url, req?.body]); return { ok: true, json: async () => ({ success: true, path: 'x.mp4' }) }; };
let release;
const gate = new Promise((resolve) => { release = resolve; });
const activations = [], refusals = [];
try {
  const raceContext = liveOwner({ ...context, getChatSessionById: () => null,
    summarizeCreativeSceneForCommand: () => ({ leaked: 'A scene' }), getCreativeCommandSelectedElement: () => ({ leaked: 'A selection' }),
    sendCreativeCommandResult: (msg, r) => refusals.push([msg.command, r]),
    async ensureCreativeCommandSessionActive(msg, { previousActiveSessionId }) {
      activations.push(msg.command);
      state.window.activeChatSessionId = msg.sessionId; // deferred activation of chat B
      await gate;
      state.window.activeChatSessionId = previousActiveSessionId;
      return true;
    } });
  const addB = { lane: 'source-video', source: { kind: 'source-video', path: 'b.mp4' } };
  await handleCreativeCommandMessage(raceContext, { sessionId: 'chat-b', command: 'composition_save', payload: {} });
  const warmUp = handleCreativeCommandMessage(raceContext, { sessionId: 'chat-b', command: 'warm_up', payload: {} }).catch((err) => err);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.window.activeChatSessionId, 'chat-b', 'fixture must overlap with chat B transiently active');
  await Promise.all([
    handleCreativeCommandMessage(raceContext, { sessionId: 'chat-b', command: 'composition_render', payload: {} }),
    handleCreativeCommandMessage(raceContext, { sessionId: 'chat-b', command: 'composition_add_clip', payload: addB }),
  ]);
  release();
  assert.match(String((await warmUp)?.message), /Unknown creative command/);
} finally { globalThis.fetch = realFetch; release(); }
assert.equal(state.window.activeChatSessionId, 'fixture');
assert.deepEqual(activations, ['warm_up'], 'refused composition commands must never activate or load another chat');
assert.deepEqual(refusals.map(([name]) => name), ['composition_save', 'composition_render', 'composition_add_clip']);
for (const [name, r] of refusals) {
  assert.deepEqual(Object.keys(r).sort(), ['bare', 'error', 'success'], `${name} refusal must be error-only`);
  assert.equal(r.success, false);
  assert.match(r.error, /active chat/);
}
assert.deepEqual(bgFetches, [], 'chat B composition commands must not save or render chat A composition');
assert.equal(snapshot(), before, 'chat B composition commands must not touch chat A timeline');
assert.equal(state.creativeCompositionOwnerSessionId, 'fixture');
// The real ChatPage sender must not attach the active editor's scene/selection to a bare refusal.
const sent = [];
runInNewContext(section(desktop, 'function sendCreativeCommandResult(', 'function isCreativeCommandForActiveSession('), Object.assign(state, {
  wsSend: (m) => sent.push(m),
  summarizeCreativeSceneForCommand: () => { throw Error('bare refusal must not summarize the scene'); },
  getCreativeCommandSelectedElement: () => { throw Error('bare refusal must not read the selection'); },
  CREATIVE_BRIDGE_ID: 'bridge-fixture',
}));
state.sendCreativeCommandResult({ commandId: 'c1', sessionId: 'chat-b' }, { success: false, bare: true, error: 'refused' });
assert.deepEqual(Object.keys(sent[0]).filter((k) => /scene|selected|snapshot/i.test(k)), [], 'bare receipt carries no scene/selectedElement/snapshot');
assert.equal(sent[0].sessionId, 'chat-b');
assert.equal(sent[0].bridgeId, 'bridge-fixture', 'the gateway drops refusals that are not pinned to the commanded bridge');
console.log('[shared editor] overlapping chat-B composition commands are refused bare, before activation, without touching chat A');

// Named sequence identity is stored per chat and restored on chat switch; the getter never overwrites it.
const calls = [];
const toasts = [];
Object.assign(state, {
  api: async (url, req) => { calls.push(['api', url, req?.method, req?.body?.sessionId, req?.body?.composition]); return { saved: false }; },
  fetch: async (url, req) => { calls.push(['fetch', url, req?.method, req?.body && JSON.parse(req.body).sessionId, req?.body && JSON.parse(req.body).composition]); return { ok: true, json: async () => ({ success: true, sequences: [{ id: 'seq-a', title: 'A cut', composition: JSON.parse(before), summary: { clipCount: 2 } }] }) }; },
  showToast: (...args) => toasts.push(args),
});
await bridge.openSequence();
const compA = bridge.getComposition();
assert.equal(state.creativeSequenceState.id, 'seq-a');
assert.equal(state.creativeSequenceState.ownerSessionId, 'fixture');
assert.equal(state.window.chatSessions[0].creativeSequenceState.id, 'seq-a', 'named identity is persisted on chat A');
calls.length = 0;
await bridge.saveSequence();
assert.deepEqual(calls.map(c => c[1]), ['/api/canvas/sequences/seq-a'], 'owner chat saves back to its named sequence');
state.window.activeChatSessionId = 'chat-b'; // getter alone (no restore yet) is read-only
assert.equal(bridge.getSequenceState().id, null, 'another chat must not see the named sequence');
assert.equal(state.creativeSequenceState.id, 'seq-a', 'getter must not overwrite stored identity');
const compB = { id: 'comp-b', width: 160, height: 120, frameRate: 24, durationMs: 1000, tracks: [{ id: 'tb', kind: 'video' }], clips: [] };
state.window.chatSessions.push({ id: 'chat-b', creativeComposition: compB });
state.restoreCreativeCompositionForSession(state.window.chatSessions[1]);
assert.equal(state.creativeCompositionOwnerSessionId, 'chat-b');
calls.length = 0;
assert.equal(await bridge.saveSequence(), true);
assert.deepEqual(calls.map(c => c.slice(0, 4)), [['api', '/api/canvas/composition', 'POST', 'chat-b']], 'chat B saves unnamed into its own checkpoint');
assert.equal(calls[0][4], compB, 'chat B save carries chat B composition');
state.window.activeChatSessionId = 'fixture';
state.restoreCreativeCompositionForSession(state.window.chatSessions[0]);
assert.equal(bridge.getComposition(), compA);
calls.length = 0;
assert.equal(await bridge.saveSequence(), true);
assert.deepEqual(calls.map(c => c.slice(0, 4)), [['fetch', '/api/canvas/sequences/seq-a', 'POST', 'fixture']], 'chat A saves back to its named sequence after switching back');
assert.deepEqual(calls[0][4], compA);
console.log('[shared editor] named sequence identity is per chat: A(named) -> B unnamed -> A named');

// 200 responses with unparseable or wrongly shaped bodies are failures, not successes.
const badJson = async () => ({ ok: true, json: async () => { throw new SyntaxError('not json'); } });
state.fetch = badJson;
assert.equal(await bridge.saveSequence(), false, 'unparseable named save is a failure');
state.fetch = async () => ({ ok: true, json: async () => ({ success: true }) });
state.api = async () => ({ saved: true, composition: { tracks: {} } });
toasts.length = 0;
await bridge.openSequence();
assert.equal(bridge.getComposition(), compA, 'a sequence list without sequences[] must not replace the timeline');
assert.equal(toasts.at(-1)?.[0], 'Could not open sequence');
for (const [name, body] of [['composition_save', null], ['composition_render', { success: true }]]) {
  globalThis.fetch = async () => ({ ok: true, json: async () => { if (!body) throw new SyntaxError('not json'); return body; } });
  try {
    await assert.rejects(handleCreativeCommandMessage(context, { sessionId: 'fixture', command: name, payload: {} }), /unexpected/, `${name} must reject a malformed 200`);
  } finally { globalThis.fetch = realFetch; }
}
console.log('[shared editor] malformed 200 responses fail named open/save and agent save/render');

// Route checkpoint shape: null or non-array tracks/clips is not a saved timeline.
{
  const { createRequire } = await import('node:module');
  const ts = createRequire(import.meta.url)('typescript');
  const routeSrc = read('src', 'gateway', 'routes', 'creative-composition.routes.ts');
  const js = ts.transpileModule(section(routeSrc, 'function readSavedComposition(', 'function loadComposition('), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  const routeState = { fs: { existsSync: () => true, readFileSync: () => routeState.raw }, compositionPath: () => 'composition.json', defaultComposition: () => ({ default: true }), normalizeCreativeComposition: (c) => ({ normalized: c }) };
  runInNewContext(js, routeState);
  for (const raw of ['null', '{"tracks":{}}', '{"tracks":[],"clips":{}}', '[]', 'not json']) {
    routeState.raw = raw;
    assert.deepEqual(JSON.parse(JSON.stringify(routeState.readSavedComposition('s'))), { composition: { default: true }, saved: false }, `checkpoint ${raw} must not count as saved`);
  }
  routeState.raw = '{"tracks":[],"clips":[]}';
  assert.equal(routeState.readSavedComposition('s').saved, true);
  console.log('[shared editor] route reports saved:true only for checkpoints with tracks[] and clips[]');
}

for (const bad of ['/etc/x.mp4', 'C:\\x.mp4', '../x.mp4', { toString: () => 'x.mp4' }]) {
  assert.throws(() => bridge.addClip({ lane: 'source-video', source: { kind: 'source-video', path: bad } }), /workspace-relative/);
}
assert.equal(snapshot(), before, 'rejected source paths must not add clips');
console.log('[shared editor] source-video clips require workspace-relative string paths');

// Clip edits and legacy audio coexist. Snapshotting must not destroy the live document.
const {snapshotEditorTimeline} = await import('../web-ui/src/components/creative/editor/preview/timelineAudio.js');
const scene = {durationMs:2500,elements:[{id:'voice',type:'audio',meta:{source:'voice.wav',startMs:800,endMs:2100,trimStartMs:200}}],captions:[{startMs:1000,endMs:1500,text:'test'}]};
const composition = {durationMs:1000,clips:[],audioTracks:[{source:'voice.wav'},{source:'music.wav'}]};
const mixed = snapshotEditorTimeline(composition,scene);
assert.deepEqual(mixed.audioTracks,[{source:'music.wav'}]);
assert.equal(mixed.meta.editorAudio[0].durationMs,1300);
assert.equal(mixed.meta.editorAudio[0].trimStartMs,200);
assert.equal(mixed.meta.editorScene.captions[0].text,'test');
assert.equal(mixed.durationMs,2500);
assert.equal(composition.audioTracks.length,2);

// Agent captions are first-class Captions-panel entries, including explicit zero time.
Object.assign(state,{creativeSceneDoc:{elements:[],captions:[]},creativeTimelineMs:800,getCreativeTimelineDurationMs:()=>2500,commitCreativeCommandDoc(doc){state.creativeSceneDoc=doc;}});
const sub = await command('timeline',{action:'caption',text:'Editor caption',startMs:0,clipDurationMs:900});
assert.equal(sub.startMs,0);
assert.equal(sub.endMs,900);
assert.equal(state.creativeSceneDoc.captions[0].id,sub.captionId);
assert.equal(state.creativeSceneDoc.elements.length,0);

// A mounted caption must still exist after its model turn refreshes the chat.
let mountedDoc = { elements: [], captions: [] };
state.window.prometheusCreativeEditor.getScene = () => mountedDoc;
state.window.prometheusCreativeEditor.applySceneEdit = (op, opts) => {
  assert.equal(op.op, 'set-scene');
  assert.equal(opts.refreshCaptions, true);
  mountedDoc = { ...mountedDoc, ...op.patch };
};
const mountedCaption = await command('timeline', { action:'caption', text:'Mounted caption', startMs:1000, clipDurationMs:2000 });
assert.equal(mountedDoc.captions[0].id, mountedCaption.captionId);
assert.equal(mountedDoc.captions[0].endMs, 3000);
const refreshScene = section(desktop, '    const hasLocalVideoEdit =', '    sess.creativeSelectedId = s.creativeSelectedId');
const afterRefresh = (sess, s) => { runInNewContext(refreshScene, { sess, s }); return sess.creativeSceneDoc; };
const emptyDoc = { elements: [], captions: [] };
const local = { creativeMode:'video', videoSceneIntentionallyEmpty:false, creativeSceneDoc:mountedDoc };
assert.equal(afterRefresh(local, {}), mountedDoc);
assert.equal(afterRefresh(local, { creativeSceneDoc:emptyDoc }), mountedDoc);
assert.equal(afterRefresh({ ...local, videoSceneIntentionallyEmpty:true, creativeSceneDoc:emptyDoc }, { creativeSceneDoc:mountedDoc }), emptyDoc);
assert.equal(afterRefresh({ creativeMode:'video' }, { creativeSceneDoc:emptyDoc }), emptyDoc);
assert.equal(afterRefresh({ ...local, creativeMode:'image' }, {}), null);
console.log('[shared editor] mounted caption invalidation and session-scoped refresh ownership passed');

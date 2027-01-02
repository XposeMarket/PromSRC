import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readPageSource(path.join(root, relative));
const sourcePages = read('web-ui/src/mobile/mobile-pages.js');
const sourcePageRuntime = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
const sourceRuntime = read('web-ui/src/mobile/mobile-chat-renderer-runtime.js');
const sourceMessageRenderer = read('web-ui/src/mobile/mobile-chat-message-renderer.js');
const generatedPageRuntime = read('generated/public-web-ui/static/mobile/mobile-chat-page-runtime.js');
const generatedRuntime = read('generated/public-web-ui/static/mobile/mobile-chat-renderer-runtime.js');
const generatedMessageRenderer = read('generated/public-web-ui/static/mobile/mobile-chat-message-renderer.js');
const manifest = JSON.parse(read('generated/public-web-ui/asset-manifest.json'));
const assets = new Map(manifest.assets.map((asset) => [asset.path, asset]));

// Compare the real files: the joined source hides broken imports between modules.
const raw = (relative) => fs.readFileSync(path.join(root, relative), 'utf8').replace(/\r\n/g, '\n');
const modules = (folder) => fs.readdirSync(path.join(root, folder), { recursive: true }).map((name) => name.split(path.sep).join('/')).filter((name) => name.endsWith('.js')).sort();
const chatModules = modules('web-ui/src/mobile/chat');
assert.ok(chatModules.length > 0, 'the mobile chat modules must exist');
assert.deepEqual(modules('generated/public-web-ui/static/mobile/chat'), chatModules, 'generated mobile chat modules must match source');
for (const name of ['mobile-pages.js', ...chatModules.map((name) => `chat/${name}`)]) {
  assert.equal(raw(`generated/public-web-ui/static/mobile/${name}`), raw(`web-ui/src/mobile/${name}`), `generated ${name} must mirror source`);
}
assert.equal(generatedPageRuntime, sourcePageRuntime, 'generated mobile-chat-page-runtime.js must mirror source');
assert.equal(generatedRuntime, sourceRuntime, 'generated mobile-chat-renderer-runtime.js must mirror source');
assert.equal(generatedMessageRenderer, sourceMessageRenderer, 'generated mobile-chat-message-renderer.js must mirror source');
assert.match(sourcePages, /import\('\.\/mobile-chat-renderer-runtime\.js'\)/, 'Chat must lazy-load its renderer runtime');
assert.doesNotMatch(sourcePages, /from ['"]\.\/mobile-chat-renderer-runtime\.js['"]/, 'Chat must not statically import its renderer runtime');
assert.match(sourcePageRuntime, /export async function renderChatPage/, 'Chat route must await renderer hydration');
assert.match(sourcePageRuntime, /await loadMobileChatRendererRuntime\(\)/, 'Chat route must hydrate before the first render');
assert.match(sourcePages, /function _renderChatMessageHtml\(\.\.\.args\) \{ return _mobileChatRendererInvoke\('_renderChatMessageHtml', args\); \}/, 'rich-message construction must be a renderer facade');
assert.match(sourcePages, /function _renderThread\(\.\.\.args\) \{ return _mobileChatRendererInvoke\('_renderThread', args\); \}/, 'transcript rendering must be a renderer facade');
assert.match(sourcePages, /function _applyMobileAgentStreamEvent\(\.\.\.args\) \{ return _mobileChatRendererInvoke\('_applyMobileAgentStreamEvent', args\); \}/, 'stream reduction must be a renderer facade');
assert.match(sourcePages, /function _renderMobileBackgroundSpawnDock\(\.\.\.args\) \{ return _mobileChatRendererInvoke\('_renderMobileBackgroundSpawnDock', args\); \}/, 'background-agent dock rendering must be a renderer facade');
assert.doesNotMatch(sourcePages, /function _renderChatMessageHtml\(m,\s*index\s*=\s*-1/, 'rich-message construction must not remain in mobile-pages');
assert.doesNotMatch(sourcePages, /function _renderThread\(threadEl,\s*sessionKey\s*=\s*''\)/, 'transcript rendering must not remain in mobile-pages');
assert.doesNotMatch(sourcePages, /const PM_VOICE_SETTINGS_KEY\s*=/, 'Voice configuration must not remain in mobile-pages');
assert.match(sourceMessageRenderer, /function _renderChatMessageHtml\s*\(/, 'renderer message module must own rich-message construction');
assert.match(sourceRuntime, /function _renderThread\s*\(/, 'renderer runtime must own transcript rendering');
assert.match(sourceRuntime, /function _applyMobileAgentStreamEvent\s*\(/, 'renderer runtime must own stream reduction');
assert.match(sourceRuntime, /function _renderMobileBackgroundSpawnDock\s*\(/, 'renderer runtime must own background-agent dock rendering');
assert.match(
  sourceMessageRenderer,
  /if \(!messageIsLive && canOwnMobileFileChanges\(m\)\) inner \+= _renderMobileFileChanges\(sheet\?\.agentId \? m\.fileChanges : transcriptFileChanges\(m\.fileChanges, __pmChat\.activeSessionId\), \{ expanded: Boolean\(sheet\?\.agentId\) \}\);/,
  'main file-change cards must wait for the terminal turn state',
);
assert.match(sourceRuntime, /if \(!streaming\) inner \+= _renderMobileFileChanges\(_mobileAgentMessageFileChanges\(turnPresentation\)\);/, 'background file-change cards must wait for the terminal turn state');

function outputFor(source) {
  const output = manifest.moduleOutputs[source];
  assert(output, `production manifest is missing ${source}`);
  return output;
}

function staticClosure(entryPath) {
  const seen = new Set();
  const queue = [entryPath];
  while (queue.length) {
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    for (const imported of assets.get(current)?.imports || []) {
      if (imported.kind === 'import-statement') queue.push(imported.path);
    }
  }
  return seen;
}

const chatOutput = outputFor('src/mobile/mobile-pages.js');
const rendererOutput = outputFor('src/mobile/mobile-chat-renderer-runtime.js');
const chatClosure = staticClosure(chatOutput);
assert(!chatClosure.has(rendererOutput), 'Chat renderer runtime leaked into the Chat static closure');
assert(
  manifest.assets.some((asset) => asset.imports?.some((entry) => entry.kind === 'dynamic-import' && entry.path === rendererOutput)),
  'production manifest must record the Chat renderer as a dynamic import',
);

const records = [...chatClosure].map((pathname) => assets.get(pathname)).filter(Boolean);
const measurements = {
  rawBytes: records.reduce((total, record) => total + record.bytes, 0),
  gzipBytes: records.reduce((total, record) => total + record.gzipBytes, 0),
  moduleCount: records.length,
};
// The mobile question stepper keeps prior answers in the chat-side draft map
// and animates the composer-owned handoff; keep the performance guard tight
// while allowing that intentional interaction state logic.
// Goal launches now prime the normal live-turn surface at lifecycle admission
// so the first tool frame has an owner; keep the budget tight while allowing
// that intentional goal-stream handoff. The background-agent side-chat
// disclosure, prompt replay, and recovery presentation add 559 gzip bytes over
// current main, and the question lifecycle facade adds 173 more bytes for the
// step-aware composer handoff. The mobile chat mode launcher adds the explicit
// voice/keyboard transition, native-keyboard focus, and gesture-gated scroll
// auto-hide; keep the ceiling at the refreshed measurement plus a small
// compression variance allowance so unrelated initial-load growth still fails
// loudly. The keyboard viewport repair adds a small intentional mobile-only
// positioning guard to this slice, and the deferred Voice runtime now receives
// its history persistence boundary explicitly. The connector-brand resolver is
// shared by the cold fallback and rich renderer, so allow its compact brand map
// while keeping the ceiling narrow enough to catch unrelated growth. The chat
// steer runtime-boundary repair adds a small local persistence/continuation
// helper so queued steering no longer depends on lazy Voice hydration. The
// full-screen drawer adds one local back control, which costs 39 gzip bytes.
// The recovery continuity merge and invalidated-session cache generation fence
// add a small, intentional client-state safety boundary to this slice. The
// page-instance fence and pre-clear snapshot add the next measured increment.
// Additive older-message pagination retains the existing tail while a page is
// prepended, adding the next measured increment. Keep the ceiling narrow.
// Durable thought/summary separation adds the next small measured increment.
// Live mobile vision previews add eager loading, paired-gateway URL
// normalization, and stable DOM-node reuse so screenshots remain visible while
// subsequent tool events patch the same turn. The drawer long-press fix (refresh
// only on a real gateway status flip, defer re-render under an active hold,
// re-find a detached row) adds 257 measured gzip bytes. The current main
// manifest measures 257257 gzip bytes; hold that reviewed ceiling against new growth.
// #522 chat cards (quiz/flashcards/poll/writing/calculator/convert renderers,
// live-data cards, card runtime + styles in web-ui/src/cards) render inside
// renderMd, so they ship in this slice: measured 277816. Lazy-loading the card
// renderers is the follow-up that should bring this back down.
// #750 mobile approval card rebuild (action sheet, slide-to-confirm gesture
// state machine, risk/expiry copy in mobile-approval-copy.js) renders inside
// the chat thread, so it ships here too: main measured 276891, #750 measures
// 278279 (+1388). Ceiling holds that measurement plus compression variance.
// #762 mobile terminal-row disclosure, small tappable trace thumbnails and
// delivery/recovery thread ordering (mobile-thread-order.js) render in the thread:
// measured 279412 (+1012 over the #750 ceiling).
// Reviewed: agent pets (+1480). Pet avatars replace the robot/emoji avatars in the
// mobile subagent/team pages and the voice target; measured 280892 vs #762's 279412.
// Merge train 2026-10-26: #774 delayed pending-status element, #780 bg-agent
// commentary/whitespace preservation, #770 async-race guards and #765 voice picker
// combined with pets measure 281375 (+295 over pets alone). Ceiling = measured + variance.
// #780 reviewed recovery-order and summary-slot fixes integrated with #775:
// measured 281598 (+38 bytes / 0.014% above prior ceiling). Retain <0.1% variance.
// #783 route identity and navigation guards combined with #780 measure 281802.
// Retain a bounded 0.1% compression-variance allowance; no runtime code is removed.
// #785 shared family grouping and catalog UI add 906 bytes: combined gzip282708.
// Keep the established bounded ~0.1% compression variance above the measured total.
// #798 per-chat route cache in mobile-model-badge + lastModel drawer logos (net of the
// reverted <details> summary branch) measure 283060 (+352 over #785). Same ~0.1% allowance.
// #823 adds default-off reference retention choice + partial-cleanup warning to the
// existing delete sheet: 283494 gzip (+187 vs base283307); retain ~0.1% variance.
// #826 mobile turn lifecycle (stream idle watchdog, single finalize path, drawer
// stale-run reconcile, mobile-turn-lifecycle.js placeholder allowlist) renders on the
// live chat path: 285860 gzip (+2366 vs #823's 283494). Same ~0.1% allowance.
// #828 question-host rows (_mobileQuestionHostRow eager copy, "Waiting for your answer"
// label, callId tool-name lookup) merged on #826+#827: 286166 gzip (+251 vs #826's
// 285915 measured). Same ~0.1% allowance.
// #820 integrated on #829: file-link marking plus authenticated canvas reads add
// 699 gzip bytes (main 286161 -> combined 286860), within the previously reviewed
// +713-byte feature increment. Keep the existing ~0.1% compression allowance.
// #821 protected saved access mounts the shared secure-access dock, composer secret
// guard and Add-secret host on the mobile chat page: main 286860 -> 287460 gzip (+600).
// Same ~0.1% compression allowance.
// fix/mobile-drawer-tabbar: tab bar haptic sensor settle loop + tab click fallback and
// rAF-batched drawer swipe with mid-page open exclusions: main 287541 -> 288107 gzip (+566).
// Same ~0.1% compression allowance.
// #849 shared focused carousel hydration + compact product/open gallery styling:
// measured main 288202 -> 290233 gzip (+2031). Retain ~0.1% compression allowance.
// #850 schema-aware raster attachment guard replaces serialized-body scanning:
// measured main 290233 -> 290661 gzip (+428), still 33 modules. Retain ~0.1% allowance.
// #861 phone OAuth pending-action handoff combined with #853 desktop chat polish:
// measured main+#861 291292 gzip (+631 over #850 ceiling base). Retain ~0.1% compression allowance.
// #862 content-aware approval media/caption previews in existing review cards:
// measured main+#862 293405 gzip (+1805 over #861 measure 291292, rebuilt on main 8b53470). Retain ~0.1% allowance.
// #891 live hotfixes: queued-prompt menu survives re-renders (signature skip + reopen) and
// media descriptor identity in keysFor (fixes 1,422-copy image freeze): measured 293808
// gzip on main 38a80bc (+403 over #862 measure 293405). Retain ~0.1% allowance.
// #899 connected agent harnesses: the new-chat Agent/Computer/Chat row, harness model
// choices in the existing model badge, upstream approval cards, and the drawer's harness
// filter and folder groups all render on the first mobile chat screen, so
// external-agent-{ui,mobile,models,sidebar,logos,empty-state}.js (46.5 KB raw) ship in this
// slice: measured 303143 gzip on main f8c3c9b45 (+9306 over main's 293837). This is the
// largest single step since #522. Loading the harness UI only once a harness is turned on
// is the follow-up that should bring it back down; the drawer and badge call these helpers
// synchronously today. Retain ~0.1% compression allowance.
// #903 Projects v2: the mobile project settings sheet (instructions plus the shared
// folder field with its Allow/Remove access notice) and folder-linked project groups in the
// drawer: measured 306022 gzip (+2879 over #899's 303143). Retain ~0.1% allowance.
// #907 OpenAI Dots: dot chats in the drawer, the contact placeholder and logo on the mobile
// chat page: measured 306575 gzip (+553 over #903's 306022). Retain ~0.1% allowance.
// Merge train 2026-11-19: #911 verified second-gateway save plus #912-#914 on top of #899/#903/#907:
// measured 307294 gzip on the combined tree. Retain ~0.1% allowance.
// Harness follow-ups: harness models grouped into families in the existing model sheet,
// the P1 landing (mark, title, quote) on every new mobile chat, and the empty-state
// override module removed: measured 307881 gzip (+587 over 307294). Retain ~0.1% allowance.
// #925 background follow-ups continue the original agent's thread on mobile: one lane per
// conversation, archived rounds rendered in the agent sheet, stale-round frames dropped and
// round-aware durable work (shared core round helpers + mobile thread rendering; the
// desktop-only thread-history builder lives in desktop-background-agent-work.js and is not
// in this slice): measured 309197 gzip vs main 88bd0577f's 308092 (+1105). Retain ~0.1% allowance.
// Merge train 2026-12-01: main measured 307292. Each PR alone fit the 309500 ceiling, but the
// combined tree measures 309879 (+2587). Per PR vs main: #1012 phone photo zoom/Save layout,
// gallery touch ownership and Canvas Markdown tables +1985; #1027 PC nicknames +320;
// #1022 shared Sources data/Git modules +144; #1019 steer user-row identity +134; #1017 +2.
// Lazy-loading the photo/Canvas viewer (gallery-touch, phone-photo-layout,
// mobile-canvas-markdown) is the follow-up that should win most of this back. Retain ~0.1% allowance.
// feat/schedule-editor-polish (Dec 2 2026): main measured 310129, branch 310395 (+266). No schedule
// code ships in this slice (editor, Repeat rules and model choices live in the schedule route chunk).
// +209 is esbuild splitting the shared chunk that held model-provider-credentials.js and the agent
// voice picker (2989 -> 2461 + 737), because the schedule route now needs the connected-provider
// filter for its "Runs on" picker; +57 is the schedule style-owner entry, the #mobile/schedule/new
// route and create-through-updateMobileSchedule. Retain ~0.1% allowance.
// fix/desktop-split-pane-fixes (Dec 8 2026): main measured 310702, branch 310721 (+19). The shared
// background-agent core now persists `seqEnd` for folded text deltas (one event per token run
// instead of per token), and mergeBackgroundReasoningSummary appends raw chunks. Retain the allowance.
// Writing cards media (Dec 11 2026, 434c5a566, landed from live in #1190): branch measured 311565
// (+825). The writing fence now renders attached images/videos/files inside the draft card on mobile.
// Retain ~0.1% allowance.
// feat/one-computer (Dec 30 2026): main measured 311536, branch 311714 (+178). A new chat picks the
// computer it works on from one list, and starts there or not at all. Two popovers nothing opened
// any more left with it. Retain ~0.03% allowance.
// Computer identity: shared gateway glyphs, refresh and drawer popover bring the slice
// to 313060 bytes (+1346 over one-computer). Keep the same ~0.03% headroom.
assert(measurements.gzipBytes <= 313150, `Chat renderer slice regressed to ${measurements.gzipBytes} gzip bytes`);
console.log(JSON.stringify({ buildId: manifest.buildId, measurements, rendererOutput }, null, 2));
console.log('Mobile Chat renderer ownership contract passed.');

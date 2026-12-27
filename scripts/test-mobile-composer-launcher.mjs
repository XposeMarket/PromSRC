import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveMobileKeyboardComposerTop } from '../web-ui/src/mobile/chat/composer/placement.js';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readPageSource(path.join(root, relative));

const sourcePagesFile = read('web-ui/src/mobile/mobile-pages.js');
const sourcePageRuntime = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
// The chat route spans the thin page facade and its extracted route runtime.
const sourcePages = `${sourcePagesFile}\n${sourcePageRuntime}`;
const sourceShell = read('web-ui/src/mobile/mobile-shell.js');
const sourceApi = read('web-ui/src/mobile/mobile-api.js');
const sourceModelBadge = read('web-ui/src/mobile/mobile-model-badge.js');
const sourceCssFile = read('web-ui/src/styles/mobile.css');
const sourceShellCss = read('web-ui/src/styles/mobile-shell.css');
const sourceCss = `${sourceCssFile}\n${sourceShellCss}`;
const sourceRouter = read('web-ui/src/mobile/mobile-router.js');
const generatedPages = read('generated/public-web-ui/static/mobile/mobile-pages.js');
const generatedPageRuntime = read('generated/public-web-ui/static/mobile/mobile-chat-page-runtime.js');
const generatedShell = read('generated/public-web-ui/static/mobile/mobile-shell.js');
const generatedCss = read('generated/public-web-ui/static/styles/mobile.css');
const generatedShellCss = read('generated/public-web-ui/static/styles/mobile-shell.css');

const keyboardGeometry = {
  layoutHeight: 844,
  visualHeight: 500,
  viewportMode: 'visual',
  visualBottomAnchor: 500,
  bottom: 8,
  composerHeight: 96,
};
assert.equal(resolveMobileKeyboardComposerTop({ ...keyboardGeometry, visualTop: 0 }), 396);
assert.equal(
  resolveMobileKeyboardComposerTop({ ...keyboardGeometry, visualTop: 140 }),
  536,
  'visual viewport page-panning must follow the live visual keyboard edge',
);
assert.equal(
  resolveMobileKeyboardComposerTop({ ...keyboardGeometry, visualTop: 140, composerHeight: 156 }),
  476,
  'attachment and multiline growth must preserve the live keyboard edge while moving the composer top',
);

assert.equal(generatedPages, sourcePagesFile, 'generated mobile-pages.js must mirror source');
assert.equal(generatedPageRuntime, sourcePageRuntime, 'generated mobile-chat-page-runtime.js must mirror source');
assert.equal(generatedShell, sourceShell, 'generated mobile-shell.js must mirror source');
assert.equal(generatedCss, sourceCssFile, 'generated mobile.css must mirror source');
assert.equal(generatedShellCss, sourceShellCss, 'generated mobile-shell.css must mirror source');

for (const id of ['pm-chat-mode-launcher', 'pm-chat-mode-voice', 'pm-chat-mode-keyboard']) {
  assert.match(sourcePages, new RegExp(`id="${id}"`), `chat markup must include ${id}`);
}
assert.match(sourceShell, /keyboard:\s*'<svg/, 'mobile shell must provide the keyboard icon');
assert.match(sourceApi, /chatModelRoute: s\?\.chatModelRoute/, 'mobile session summaries must retain per-chat model routing');
assert.match(sourceShell, /function _mobileSessionModelLogo\(session\)[\s\S]*?session\?\.chatModelRoute[\s\S]*?session\?\.lastModel/, 'drawer logos use that chat’s route or last answer, never another computer’s settings');
assert.match(sourceModelBadge, /sheet\.__pmReasoningGestureDispose\?\.\(\)/, 'reasoning haptic sensor must be removed with its sheet');
assert.match(sourcePages, /form class="pm-composer[\s\S]*pm-composer-mode-hidden[\s\S]*aria-hidden="true" inert/, 'chat composer must start behind the mode launcher');
assert.match(sourcePages, /function setChatComposerMode\(open,/, 'chat must have an explicit composer mode state transition');
assert.match(sourcePages, /const composerHasDraftContent = \(\) => !!\([\s\S]*_pmGetComposerValue\(input\)[\s\S]*getPendingAttachments\(\)\.length/, 'scroll dismissal must protect text and attachments');
assert.match(sourcePages, /if \(composerHasDraftContent\(\)[\s\S]*setChatComposerMode\(false, \{ reason: 'history-scroll' \}\)/, 'a history swipe may close only an empty composer');
assert.match(sourcePages, /pm-model-speed-icon[^>]*><svg viewBox="0 0 24 24"/, 'composer fast mode must use a vector lightning icon');
assert.match(sourceShell, /pm-model-speed-icon[^>]*><svg viewBox="0 0 24 24"/, 'header fast mode must use a vector lightning icon');
assert.match(sourcePages, /composerModelBadge\?\.addEventListener\('pointerdown'/, 'model picker must preserve composer focus');
assert.match(sourcePages, /holdComposerOpenForControl\('model', \{ restoreFocus: true \}\)/, 'model sheet must retain the expanded composer');
assert.match(sourceCss, /#pm-composer:not\(\.is-focused\) \.pm-composer-model-badge\s*\{\s*display: none;/, 'compact composer must hide its model control');
assert.doesNotMatch(sourceCss, /pm-chat-attachment-open::before/, 'attachment menu must not paint a full-screen dark layer');
assert.match(sourcePages, /const focusChatComposerInput = \(\) => \{[\s\S]*input\.focus\(\{ preventScroll: true \}\)/, 'keyboard mode must focus the composer without moving the scroll anchor');
assert.match(sourcePages, /reason: 'keyboard',[\s\S]{0,220}focusChatComposerInput\(\)/, 'keyboard launcher must open the native keyboard');
assert.match(sourcePages, /const lockedScrollTop = composerModeScrollLockTop/, 'composer mode transitions must preserve the exact scroll position');
assert.match(sourcePages, /!composerOwnsKeyboard && Math\.abs\(shift\) >= 2/, 'keyboard hand-off must not animate the transcript under the composer');
assert.match(sourcePages, /chatComposerShiftAnimation\?\.cancel\?\.\(\);[\s\S]*_pmKbApp\.style\.setProperty\('--pm-keyboard-offset'/, 'keyboard focus must cancel a competing transcript shift');
assert.match(sourcePages, /if \(keyboardViewportSettled && !_pmKbViewportMode\)/, 'keyboard viewport mode must be classified once after settling');
assert.match(sourcePages, /composer\.style\.getPropertyValue\(property\) !== value/, 'keyboard geometry writes must be idempotent across scroll frames');
assert.doesNotMatch(sourcePages, /_pmKbAnchorComposer\(visualBottom\)/, 'keyboard scrolling must not apply a second per-frame transform anchor');
assert.match(sourcePages, /const keyboardHeightOffset = vv[\s\S]*layoutHeight - visualHeight/, 'keyboard height must ignore visualViewport page-pan offsetTop');
assert.match(sourcePages, /if \(_pmKbFocusActive && _pmKbViewportMode\) \{[\s\S]*_pmKbScheduleComposerPositionRepair\(\);[\s\S]*return;/, 'locked keyboard mode must repair only large scroll displacement without re-running the flicker-prone anchor pass');
assert.match(sourcePages, /const _pmKbComposerViewportProperties = \[[^\]]*'top'/, 'keyboard-owned composer must clear its explicit top anchor during teardown');
assert.match(sourcePages, /const correctedTop = Math\.max\(0, Math\.round\(top \+ _pmKbTopCorrection\)\)[\s\S]{0,170}top: `\$\{correctedTop\}px`,\s*bottom: 'auto'/, 'keyboard-owned composer must include bounded position correction in its explicit top anchor');
assert.match(sourcePages, /const jumpToLatest = \(\) => \{[\s\S]*_scrollChat\(body\);[\s\S]*requestAnimationFrame\(\(\) => requestAnimationFrame\(\(\) => _scrollChat\(body\)\)\)/, 'latest-message control must force the shared bottom anchor after render and layout');
assert.match(sourcePages, /function _scrollChat\(bodyEl\) \{[\s\S]*forceBottom: true/, 'latest-message control must use the force-bottom scroll path');
assert.match(sourcePages, /reason: 'voice-close'/, 'exiting voice must restore the launcher mode');
assert.match(sourcePages, /_toggleChatVoiceMode\(\{ autoStart: true \}\)/, 'voice launcher must enter voice mode with auto-start');
assert.match(sourceCss, /\.pm-chat-mode-launcher\s*\{/, 'mobile CSS must define the launcher rail');
assert.match(sourceCss, /\.pm-chat-mode-launcher\s*\{[\s\S]*position: fixed;/, 'launcher must stay fixed to the viewport chrome while the page scrolls');
assert.match(sourceCss, /#pm-composer\.pm-composer-mode-hidden[\s\S]*clip-path: inset\(0 0 0 86%/, 'mobile CSS must morph the hidden composer from the keyboard side');
assert.match(sourceCss, /#pm-composer:not\(\.pm-composer-mode-hidden\):is\([\s\S]*clip-path: none;/, 'expanded composer must release the launcher clip and keep its card radius');
assert.match(sourceCss, /#pm-composer\.is-voice-active[\s\S]*clip-path: none !important/, 'voice mode must escape the collapsed composer clip');
assert.match(sourceCss, /\.pm-keyboard-open #pm-composer:not\(\.pm-composer-mode-hidden\)[\s\S]*transition: none !important[\s\S]*clip-path: none !important/, 'keyboard hand-off must finish the composer morph without flicker');
assert.doesNotMatch(sourceCss, /pm-chat-mode-launcher-active[\s\S]*pm-new-chat-context-dock/, 'launcher mode must not hide the new-chat selectors');
assert.match(sourceCss, /\.pm-chat-mode-button\s*\{[\s\S]*inset 0 1px \.7px rgba\(255,255,255,\.10\)/, 'launcher rims must use the subdued highlight');
assert.match(sourceCss, /\.pm-chat-mode-button svg\s*\{[\s\S]*width: 23px;[\s\S]*color: #fff;[\s\S]*stroke-width: 2\.25/, 'launcher icons must be larger and bold white');
assert.match(sourceCss, /\.pm-haptic-host\s*\{[\s\S]*pointer-events:\s*auto;/, 'haptic wrappers must remain interactive inside pointer-events-none rails');
assert.match(sourceCss, /\.pm-haptic-host > \.pm-haptic-switch-overlay\s*\{[\s\S]*pointer-events:\s*auto;/, 'haptic proxy must receive the launcher tap');
assert.match(sourceCss, /--pm-lg-glass-fill:\s*rgba\(156, 162, 173, \.035\)/, 'mobile glass surfaces must define a light neutral translucent gray tint');
assert.match(sourceCss, /--pm-lg-glass-blur:\s*2px/, 'resting mobile glass surfaces must keep the background legible through a shallow blur');
assert.match(sourceCss, /--pm-lg-glass-open-blur:\s*7px/, 'the opened composer must use a stronger blur than resting glass');
assert.match(sourceCss, /body\.pm-mobile-active \.pm-header \.pm-icon-btn,[\s\S]*body\.pm-mobile-active \.pm-chat-mode-button,[\s\S]*body\.pm-mobile-active \.pm-composer[\s\S]*backdrop-filter: blur\(var\(--pm-lg-glass-blur\)\)/, 'core glass surfaces must share the same blur material');
assert.match(sourceCss, /\.pm-chat-composer-mode-open #pm-composer:not\(\.pm-composer-mode-hidden\)[\s\S]*var\(--pm-lg-glass-fill-strong\)/, 'open composer must use the denser gray glass fill');
assert.match(sourceCss, /body\.pm-mobile-active \.pm-chat-mode-button \{[\s\S]*rgba\(170, 174, 184, \.08\) !important[\s\S]*backdrop-filter: blur\(var\(--pm-lg-glass-blur\)\)/, 'launcher buttons must keep a restrained gray veil and explicit blur');
assert.match(sourceCss, /body\.pm-mobile-active \.pm-msheet\.is-reasoning \.pm-reasoning-track[\s\S]*var\(--pm-lg-glass-fill\) !important[\s\S]*backdrop-filter: blur\(var\(--pm-lg-glass-blur\)\)/, 'reasoning slider must use the same translucent glass material');
assert.match(sourceCss, /body\.pm-mobile-active \.pm-composer \.pm-send,[\s\S]*body\.pm-mobile-active \.pm-composer \.pm-send::before[\s\S]*border-radius: 50% !important/, 'mobile send control must be circular like the voice control');
assert.match(sourceCss, /\.pm-send:not\(\.is-voice\):not\(\.is-abort\) svg[\s\S]*width: 18px !important[\s\S]*height: 18px !important/, 'mobile send arrow must be larger without changing voice or abort icons');
assert.match(sourceCss, /#pm-composer \.pm-composer-row > #pm-chat-mic-btn[\s\S]*width: 38px !important[\s\S]*height: 38px !important/, 'resting dictation control must match the resting send diameter');
assert.match(sourceCss, /#pm-composer:is\(\.is-focused, \.has-attachments\) \.pm-composer-row > #pm-chat-mic-btn[\s\S]*width: 40px !important[\s\S]*height: 40px !important/, 'expanded dictation control must match the expanded send diameter');
assert.match(sourceCss, /#pm-composer #pm-chat-mic-btn svg[\s\S]*width: 23px !important[\s\S]*height: 23px !important/, 'dictation glyph must be larger without changing its button');
assert.match(sourcePages, /const preserveComposerFocusOnPointer = \(button, kind\) => \{[\s\S]*holdComposerOpenForControl\(kind, \{ restoreFocus: keepComposerFocus \}\)[\s\S]*if \(keepComposerFocus\) event\.preventDefault\(\);[\s\S]*preserveComposerFocusOnPointer\(attachBtn, 'attach'\);[\s\S]*preserveComposerFocusOnPointer\(micBtn, 'dictation'\);/, 'attachment and dictation taps must preserve the focused composer');
assert.match(sourcePages, /const focused = document\.activeElement === input \|\| !!composerControlHold/, 'attachment and dictation taps must preserve the expanded composer layout through transient blur');
assert.match(sourcePages, /function clearComposerControlHold\(\)[\s\S]*composerControlHold = ''/, 'composer control focus hold must have an explicit release path');
assert.doesNotMatch(sourcePages, /attachMobileButtonHaptic\(micBtn/, 'dictation must not use a focus-stealing native-switch wrapper');
assert.match(sourceCss, /\.pm-composer:is\(\.is-focused, \.has-attachments\) \{[\s\S]*padding: 6px 10px 5px/, 'opened composer must use the compact two-row height');
assert.match(sourceCss, /\.pm-composer:is\(\.is-focused, \.has-attachments\) \.pm-composer-input \{[\s\S]*min-height: 30px;[\s\S]*padding: 2px 6px 4px/, 'opened composer input must keep the compact text row');
assert.match(sourceCss, /\.pm-file-changes-card \{[\s\S]*border-radius: 12px/, 'mobile end-of-turn file cards must use compact corners');
assert.match(sourceCss, /\.pm-file-change-row \{[\s\S]*min-height: 26px;[\s\S]*padding: 4px 8px/, 'mobile end-of-turn file rows must use compact vertical spacing');
assert.ok(sourcePages.includes('if (/[\\r\\n]/.test(query)) return null;'), 'skill autocomplete must keep spaces inside the query');
assert.ok(sourcePages.includes(".replace(/[-_]+/g, ' ')"), 'selected skill labels must display hyphenated ids with spaces');
assert.match(sourceCss, /pm-chat-voice-active \.pm-composer\.is-voice-active,[\s\S]*background-image: none !important;[\s\S]*clip-path: none !important;/, 'inline Voice must stay transparent after the shared glass finish');
assert.match(sourceRouter, /slot\.dataset\.mobileRouteState = 'loading'/, 'mobile router must expose a loading route state');
assert.match(sourceRouter, /slot\.dataset\.mobileRouteState = 'ready'/, 'mobile router must mark a route ready after its owner mounts');
assert.match(sourceRouter, /const missingRouteSurface = !routePending && !routeReady/, 'mobile boot recovery must repair an incomplete shell');
assert.match(sourceRouter, /slot\.dataset\.mobileRouteState === 'loading'\) safeRender\(\)/, 'a stalled lazy route must retry without a lifecycle event');
assert.match(sourceRouter, /pm-mobile-route-loading-spinner/, 'mobile shell hand-off must show a loading surface instead of a blank page');
assert.match(sourceCss, /\.pm-mobile-route-loading\s*\{/, 'mobile CSS must style the route loading surface');

console.log('[test-mobile-composer-launcher] passed: launcher, keyboard focus, boot recovery, scroll lock, and generated parity');

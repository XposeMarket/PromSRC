import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const src = (await readFile(new URL('../web-ui/src/mobile/mobile-chat-page-runtime.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const { resolveKeyboardBandTop } = await import('../web-ui/src/mobile/mobile-keyboard-band.js');
assert.match(src, /import \{[^}]*resolveKeyboardBandTop, settleLoop \} from '\.\/mobile-keyboard-band\.js'/);

// The keyboard height is remembered per width, so a focus goes straight to its edge.
{
  const { rememberKeyboardInset, rememberedKeyboardInset } = await import('../web-ui/src/mobile/mobile-keyboard-band.js');
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  assert.equal(rememberedKeyboardInset(390, 844, storage), 0, 'unknown until measured');
  rememberKeyboardInset(390, 336.4, storage);
  assert.equal(rememberedKeyboardInset(390, 844, storage), 336);
  assert.equal(rememberedKeyboardInset(844, 390, storage), 0, 'landscape keeps its own height');
  assert.equal(rememberedKeyboardInset(390, 400, storage), 0, 'a height that cannot fit is ignored');
  rememberKeyboardInset(390, 0, storage);
  assert.equal(rememberedKeyboardInset(390, 844, storage), 0, 'forgotten when no keyboard opens');
  data.set('pm_mobile_keyboard_inset_v1', 'broken');
  assert.equal(rememberedKeyboardInset(390, 844, storage), 0);
}
{
  const { rememberSteadyKeyboardInset, rememberedKeyboardInset } = await import('../web-ui/src/mobile/mobile-keyboard-band.js');
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  rememberSteadyKeyboardInset(390, 336, storage);
  await wait(350);
  rememberSteadyKeyboardInset(390, 180, storage);
  await wait(50);
  rememberSteadyKeyboardInset(390, 0, storage);
  await wait(350);
  assert.equal(rememberedKeyboardInset(390, 844, storage), 336, 'a step of the closing animation is not saved');
  rememberSteadyKeyboardInset(390, 220, storage);
  rememberSteadyKeyboardInset(844, 220, storage);
  await wait(350);
  assert.equal(rememberedKeyboardInset(844, 390, storage), 220, 'same height at a new width');
  assert.equal(rememberedKeyboardInset(390, 844, storage), 336, 'cancel the old width timer');

}
{
  const { isKeyboardMeasured } = await import('../web-ui/src/mobile/mobile-keyboard-band.js');
  const base = { expected: 336 };
  assert.equal(isKeyboardMeasured({ ...base, inset: 336 }), true);
  assert.equal(isKeyboardMeasured({ ...base, inset: 60 }), false, 'a URL bar is not a keyboard');
  assert.equal(isKeyboardMeasured({ ...base, inset: 180, held: true }), false, 'a closing step under the picker is not a new height');
  assert.equal(isKeyboardMeasured({ ...base, inset: 180, awaiting: true, sinceFocus: 200 }), false, 'still rising');
  assert.equal(isKeyboardMeasured({ ...base, inset: 260, awaiting: true, sinceFocus: 600 }), true, 'a shorter keyboard is accepted');
  assert.equal(isKeyboardMeasured({ ...base, inset: 260 }), true, 'an open keyboard may shrink');
}
// The native photo picker closes the keyboard for a moment. Nothing may drop the
// composer to the tab bar until the picker returns.
for (const guard of [
  /_pmKbPickerHold = !!restoreFocus && _pmKbFocusActive;/,
  /_onComposerBlurKb = \(\) => \{[\s\S]{0,500}if \(_pmKbPickerHold\) return;/,
  /_resetKeyboardControllerForLifecycle = \(\) => \{[\s\S]{0,160}if \(_pmKbPickerHold\) return;/,
]) assert.match(src, guard);
assert.doesNotMatch(src, /_pmKbSetComposerViewportStyles\(8\)/, 'focus must not drop the composer to the screen bottom first');

// Layout-relative rects (common iOS): band top is offsetTop, whatever the document scroll.
for (const scrollY of [0, 140]) {
  for (const off of [0, 60, 230]) {
    assert.equal(resolveKeyboardBandTop({ offsetTop: off, pageTop: scrollY + off, rootTop: -scrollY }), off, `layout space off=${off} scroll=${scrollY}`);
  }
}
// Visual-relative rects (some iOS builds / PWAs): the visible band starts at 0.
// Using offsetTop here is what pushed the composer behind the keyboard after scrolling down.
for (const scrollY of [0, 140]) {
  for (const off of [60, 230]) {
    assert.equal(resolveKeyboardBandTop({ offsetTop: off, pageTop: scrollY + off, rootTop: -(scrollY + off) }), 0, `visual space off=${off} scroll=${scrollY}`);
  }
}
assert.equal(resolveKeyboardBandTop({ offsetTop: 90 }), 90);
assert.equal(resolveKeyboardBandTop({}), 0);
assert.match(src, /_pmKbBandTop\(vv\) \+ vh - 4 - height/, 'composer target must use the measured band top');
assert.match(src, /const vTop = _pmKbBandTop\(vv\);/, 'placement verify must use the measured band top');
assert.match(src, /_pmKbSettleComposer\(\)/, 'scroll must keep re-measuring through momentum');

// Docks: fixed `bottom` may be layout- or visual-anchored; alignBottomAbove measures and corrects.
globalThis.window = { visualViewport: { height: 400, offsetTop: 0 }, innerHeight: 800 };
const { alignBottomAbove } = await import('../web-ui/src/mobile/mobile-runtime-chrome.js');
const mkEl = (bottomPx, anchorHeight) => {
  const style = new Map([['bottom', `${bottomPx}px`]]);
  return {
    hidden: false,
    style: { getPropertyValue: (k) => style.get(k) || '', setProperty: (k, v) => style.set(k, v) },
    getBoundingClientRect() { const b = anchorHeight - Number.parseFloat(style.get('bottom')); return { top: b - 30, bottom: b, height: 30 }; },
  };
};
// Composer top 330, keyboard edge 400. Desired dock bottom edge = 322.
const visual = mkEl(78, 400); alignBottomAbove(visual, 330); assert.equal(visual.getBoundingClientRect().bottom, 322);
// Layout-anchored: the same bottom:78 would sit at 722, behind the keyboard; must be corrected.
const layout = mkEl(78, 800); alignBottomAbove(layout, 330); assert.equal(layout.getBoundingClientRect().bottom, 322);
assert.match(src, /alignAbove\(backgroundSpawnDock,/, 'agent dock must be measured-aligned');

// Keyboard up: docks share the composer's fixed `top` space (no viewport math),
// so they cannot float 400px high (IMG_0217) or slide under it (IMG_0218).
const { pinRuntimeChrome, keyboardComposerTop } = await import('../web-ui/src/mobile/mobile-runtime-chrome.js');
const mkDock = (h) => {
  const s = new Map();
  return { hidden: false, classList: { contains: () => false }, style: { getPropertyValue: (k) => s.get(k) || '', setProperty: (k, v) => s.set(k, v), removeProperty: (k) => s.delete(k) }, getBoundingClientRect: () => ({ height: h }), s };
};
const composer = mkDock(120); composer.style.setProperty('position', 'fixed'); composer.style.setProperty('top', '450px');
composer.classList = { contains: () => false };
assert.equal(keyboardComposerTop(composer), 450);
const agent = mkDock(34), plan = mkDock(30), jump = mkDock(36); plan.hidden = true;
const page = { classList: { contains: () => false }, style: { getPropertyValue: () => '' }, querySelector: () => null };
const out = pinRuntimeChrome({ form: composer, page, planDock: plan, agentDock: agent, jumpButton: jump });
assert.deepEqual(out, { keyboardTop: 450 });
assert.equal(agent.s.get('top'), '408px', 'agent pill bottom edge sits 8px above the composer top');
assert.equal(agent.s.get('bottom'), 'auto');
assert.equal(jump.s.get('top'), '362px', 'jump button stacks 10px above the pill (bottom 398 < pill top 408)');
// Keyboard down (no fixed top on the composer): keyboard pins are dropped.
composer.style.removeProperty('top');
assert.equal(keyboardComposerTop(composer), null);
// Composer pill stack (IMG_0485 steer): paired pills share one row, hidden
// composer anchors on the launcher, and the arrow clears queued + agent cards.
const { runtimePillRow, runtimeChromeAnchor, runtimeStackBase, placeJumpAbove } = await import('../web-ui/src/mobile/mobile-runtime-chrome.js');
const cls = (...names) => ({ contains: (n) => names.includes(n) });
assert.equal(runtimePillRow({ classList: cls('pm-runtime-pills-paired') }), 'plan');
assert.equal(runtimePillRow({ classList: cls('pm-runtime-goal-agent-pills-paired') }), 'goal');
assert.equal(runtimePillRow({ classList: cls() }), '');
const launcherRect = { top: 535, bottom: 589, height: 54 };
const hiddenForm = { classList: cls('pm-composer-mode-hidden'), getBoundingClientRect: () => ({ top: 0, height: 0 }) };
const launcherPage = { querySelector: (s) => (s === '#pm-chat-mode-launcher' ? { hidden: false, getBoundingClientRect: () => launcherRect } : null) };
assert.deepEqual(runtimeChromeAnchor({ form: hiddenForm, page: launcherPage }), launcherRect, 'hidden composer anchors on the launcher');
const rectEl = (top, height) => ({ hidden: false, getBoundingClientRect: () => ({ top, bottom: top + height, height }) });
const stackPage = { classList: cls(), querySelector: (s) => (s === '#pm-mobile-queue-stack' ? rectEl(444, 76) : null) };
assert.equal(runtimeStackBase({ anchorRect: launcherRect, page: stackPage }), 444, 'plan/agent level starts at the queued card top');
const s2 = new Map([['bottom', '100px']]);
globalThis.window = { visualViewport: { height: 844, offsetTop: 0 }, innerHeight: 844 };
globalThis.getComputedStyle = () => ({ bottom: s2.get('bottom') });
const jumpEl = { hidden: false, style: { getPropertyValue: (k) => s2.get(k) || '', setProperty: (k, v) => s2.set(k, v) }, getBoundingClientRect() { const b = 844 - Number.parseFloat(s2.get('bottom')); return { top: b - 38, bottom: b, height: 38 }; } };
placeJumpAbove({ page: stackPage, base: 444, agentDock: rectEl(338, 128), jumpButton: jumpEl });
assert.equal(jumpEl.getBoundingClientRect().bottom, 328, 'arrow sits 10px above an expanded agent card');
console.log('[mobile keyboard band top] layout + visual rect spaces, settle loop, dock alignment, pill stack: ok');

import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readPageSource } from './lib/page-source.cjs';
const read = path => readPageSource(new URL(`../web-ui/src/${path}`, import.meta.url));
const mobile = read('mobile/mobile-pages.js');
const renderer = read('mobile/mobile-chat-message-renderer.js');
const desktop = read('pages/ChatPage.js');
const no = () => false;
const identity = x => x;
const context = vm.createContext({
  normalizeRecoveredTraceEntries: identity, normalizeProcessEntryForRender: identity,
  isHiddenRuntimeProcessEntry: no, isDesktopTraceThoughtType: no, isDesktopStartupStatusText: no,
  isVisionInjectionStatusText: no, isBareThinkingLiveTraceText: no, liveTraceTextLooksLikeFinalAnswer: no,
  processEntriesForMessage: () => [], _normalizeMobileRecoveredTraceEntry: identity,
  _isMobileTransientReasoningTraceEntry: no, _isMobileHiddenRuntimeProcessEntry: no,
  _isMobileTraceThoughtType: no, _isMobileStartupStatusText: no, _isMobileVisionInjectionStatusText: no,
  _isMobileBareThinkingTraceText: no, _mobileTraceTextLooksLikeFinalAnswer: no,
  _mobileTraceThoughtKind: () => '', _nowTime: () => '12:00',
  buildMobileVisionPreviewUrl: value => new URL(value, 'https://example.test').href,
});
function extract(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1);
  return vm.runInContext(`(${source.slice(start, source.indexOf('\n}', start) + 2)})`, context);
}
const phone = extract(mobile, '_mobileWorkflowTraceEntriesForMessage');
const pc = extract(desktop, 'desktopWorkflowTraceEntriesForMessage');
const image = dataUrl => ({ type: 'vision', text: 'Image preview', preview: { dataUrl } });
for (const prefix of ['/api/canvas/inline?path=' + 'folder%2F'.repeat(24), 'data:image/png;base64,' + 'A'.repeat(150)]) {
  const a = image(prefix + 'a'), b = image(prefix + 'b');
  for (const derive of [phone, pc]) {
    const output = derive({ liveTraceEntries: [a, b, structuredClone(a)] });
    assert.deepEqual(Array.from(output, entry => entry.preview.dataUrl), [prefix + 'a', prefix + 'b']);
  }
}
const relative = '/api/canvas/inline?path=one.png';
assert.equal(phone({ liveTraceEntries: [image(relative), image('https://example.test' + relative)] }).length, 1);
const start = renderer.indexOf('const traceFrozenForSteer =');
const frozen = vm.runInContext(`m => { ${renderer.slice(start, renderer.indexOf('const showLiveWorkflowTrace', start))} return traceFrozenForSteer; }`, context);
assert.equal(frozen({ _steerFrozenTrace: true }), true);
assert.equal(frozen({ workflowPart: 'before_interruption', workflowGroupId: 'chat_steer_1' }), true);
assert.equal(frozen({ workflowPart: 'before_interruption', workflowGroupId: 'other' }), false);
assert.equal(frozen({ workflowPart: 'continuation', workflowGroupId: 'chat_steer_1' }), false);
assert.equal(frozen({}), false);
console.log('Steer preview identity and recovered boundary checks passed');

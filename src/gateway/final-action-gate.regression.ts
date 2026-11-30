/**
 * Regression: final-action approval used to be optional at the interaction
 * handler. Omitting final_action_approval_id clicked "Post"/"Buy" directly
 * (audit 2026-10-14, B-H2). And a narrowed agent could spawn a worker with the
 * full main-chat tool surface (subagent privilege expansion).
 */
import assert from 'node:assert/strict';
import { enforceFinalActionGate, somLabelFromSourceNote, buildUiActionIntent } from './final-action-gate';
import { grantFinalActionApproval } from './final-action-approvals.js';
import {
  DENY_ALL_TOOLS,
  getSessionToolCeiling,
  intersectToolCeiling,
  recordSessionToolCeiling,
  clearSessionToolCeiling,
} from './agents-runtime/tool-ceiling';

let passed = 0;
function check(label: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${label}`);
}

const base = { sessionId: 's1', toolName: 'browser_click', surface: 'browser' as const, mode: 'enforce' as const };

check('omitted approval on a Post button fails closed', () => {
  const r = enforceFinalActionGate({ ...base, args: { ref: 12 }, intent: 'button "Post"' });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.actionKind, 'final_submit');
    assert.match(r.message, /request_final_action_approval/);
  }
});

check('purchase, delete and send targets are blocked without a grant', () => {
  for (const intent of ['button "Place order"', 'button "Delete account"', 'button "Send"', 'button "Buy now"']) {
    assert.equal(enforceFinalActionGate({ ...base, args: {}, intent }).ok, false, intent);
  }
});

check('ordinary navigation is allowed', () => {
  for (const intent of ['button "Continue"', 'link "Docs"', 'tab "Settings"', 'link "Bank of America"', '']) {
    assert.equal(enforceFinalActionGate({ ...base, args: {}, intent }).ok, true, intent || '(empty)');
  }
});

check('captcha is a hand-off, not an approvable action', () => {
  const r = enforceFinalActionGate({ ...base, args: {}, intent: 'checkbox "I\'m not a robot" recaptcha' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.message, /Hand this step to the user/);
});

check('a valid one-shot grant allows the exact call once', () => {
  grantFinalActionApproval('s1', 'fa-gate-1', {
    actionKind: 'post',
    targetLabel: 'Post',
    summary: 'Post the drafted reply',
    nextToolName: 'browser_click',
    nextToolArgs: { ref: 12 },
    expiresAt: Date.now() + 60_000,
  } as any);
  const first = enforceFinalActionGate({ ...base, args: { ref: 12, final_action_approval_id: 'fa-gate-1' }, intent: 'button "Post"' });
  assert.deepEqual(first, { ok: true, approved: true });
  const replay = enforceFinalActionGate({ ...base, args: { ref: 12, final_action_approval_id: 'fa-gate-1' }, intent: 'button "Post"' });
  assert.equal(replay.ok, false);
});

check('a grant cannot be retargeted to another element', () => {
  grantFinalActionApproval('s1', 'fa-gate-2', {
    actionKind: 'post', targetLabel: 'Post', summary: 'x',
    nextToolName: 'browser_click', nextToolArgs: { ref: 12 }, expiresAt: Date.now() + 60_000,
  } as any);
  const r = enforceFinalActionGate({ ...base, args: { ref: 99, final_action_approval_id: 'fa-gate-2' }, intent: 'button "Buy"' });
  assert.equal(r.ok, false);
});

check('owner off switch disables classification but not grant validation', () => {
  assert.equal(enforceFinalActionGate({ ...base, mode: 'off', args: {}, intent: 'button "Post"' }).ok, true);
  assert.equal(enforceFinalActionGate({ ...base, mode: 'off', args: { final_action_approval_id: 'bogus' }, intent: '' }).ok, false);
});

check('desktop SOM labels are extracted from runtime source notes only', () => {
  assert.equal(somLabelFromSourceNote('[SOM #4 button "Send" -> virtual (10, 20)]'), 'button "Send"');
  assert.equal(somLabelFromSourceNote('[window Gmail - Send (1, 2) -> virtual (3, 4)]'), '');
  const r = enforceFinalActionGate({ ...base, toolName: 'desktop_click', surface: 'desktop', args: {}, intent: somLabelFromSourceNote('[SOM #4 button "Send" -> virtual (10, 20)]') });
  assert.equal(r.ok, false);
  assert.equal(buildUiActionIntent([null, ' a ', '', 'b']), 'a | b');
});

// Harness bench 2026-11-30: a cart's coupon "Apply" button was gated as a
// purchase, and an approval named for the wrapper the model called
// (desktop_window) was rejected for the internal action it runs.
check('coupon/filter Apply and order navigation are not final actions', () => {
  for (const intent of ['button "Apply"', 'button "Apply filters"', 'link "Order history"', 'link "Track your order"', 'textbox "Postal code"', 'textbox "Confirm email"']) {
    assert.equal(enforceFinalActionGate({ ...base, args: {}, intent }).ok, true, intent);
  }
  for (const intent of ['button "Apply now"', 'button "Submit application"', 'button "Place order"', 'button "Confirm purchase"', 'button "Apply payment"', 'button "Confirm email"', 'button "Confirm email and place order"']) {
    assert.equal(enforceFinalActionGate({ ...base, args: {}, intent }).ok, false, intent);
  }
});

check('a grant named for the wrapper is valid for its internal action, never across surfaces', () => {
  grantFinalActionApproval('s1', 'fa-family-1', {
    actionKind: 'submit', targetLabel: 'Submit', summary: 'Submit form',
    nextToolName: 'desktop_window', expiresAt: Date.now() + 60_000,
  } as any);
  assert.deepEqual(enforceFinalActionGate({ ...base, toolName: 'desktop_window_click', surface: 'desktop', args: { final_action_approval_id: 'fa-family-1' }, intent: 'button "Submit"' }), { ok: true, approved: true });
  grantFinalActionApproval('s1', 'fa-family-2', {
    actionKind: 'purchase', targetLabel: 'Place order', summary: 'Buy',
    nextToolName: 'browser_click', nextToolArgs: { action: 'click', ref: 7 }, expiresAt: Date.now() + 60_000,
  } as any);
  assert.equal(enforceFinalActionGate({ ...base, toolName: 'desktop_click', surface: 'desktop', args: { final_action_approval_id: 'fa-family-2' }, intent: '' }).ok, false, 'browser grant cannot be spent on the desktop');
  grantFinalActionApproval('s1', 'fa-family-3', {
    actionKind: 'purchase', targetLabel: 'Place order', summary: 'Buy',
    nextToolName: 'browser_click', nextToolArgs: { action: 'click', ref: 7 }, expiresAt: Date.now() + 60_000,
  } as any);
  assert.deepEqual(enforceFinalActionGate({ ...base, toolName: 'browser_click', args: { ref: 7, final_action_approval_id: 'fa-family-3' }, intent: '' }), { ok: true, approved: true }, 'wrapper action key is implied');
  grantFinalActionApproval('s1', 'fa-family-6', {
    actionKind: 'purchase', targetLabel: 'Place order', summary: 'Buy',
    nextToolName: 'browser_click', nextToolArgs: { ref: 7 }, expiresAt: Date.now() + 60_000,
  } as any);
  assert.equal(enforceFinalActionGate({ ...base, toolName: 'browser_vision_click', args: { ref: 7, final_action_approval_id: 'fa-family-6' }, intent: '' }).ok, false, 'a DOM-ref click grant is not a vision click');
  grantFinalActionApproval('s1', 'fa-family-7', {
    actionKind: 'submit', targetLabel: 'Send', summary: 'Send',
    nextToolName: 'desktop_window', nextToolArgs: { action: 'press_key', window_handle: 123, key: 'Enter' }, expiresAt: Date.now() + 60_000,
  } as any);
  assert.equal(enforceFinalActionGate({ ...base, toolName: 'desktop_press_key', surface: 'desktop', args: { window_handle: 123, key: 'Enter', final_action_approval_id: 'fa-family-7' }, intent: '' }).ok, false, 'a window-scoped grant is not a global key press');
  grantFinalActionApproval('s1', 'fa-family-4', {
    actionKind: 'purchase', targetLabel: 'Place order', summary: 'Buy',
    nextToolName: 'browser_click', nextToolArgs: { ref: 7 }, expiresAt: Date.now() + 60_000,
  } as any);
  assert.equal(enforceFinalActionGate({ ...base, args: { ref: 8, final_action_approval_id: 'fa-family-4' }, intent: '' }).ok, false, 'target binding still holds');
  grantFinalActionApproval('s1', 'fa-family-5', {
    actionKind: 'purchase', targetLabel: 'Place order', summary: 'Buy',
    nextToolName: 'browser_click', nextToolArgs: { action: 'click', ref: 7 }, expiresAt: Date.now() + 60_000,
  } as any);
  assert.equal(enforceFinalActionGate({ ...base, toolName: 'browser_press_key', args: { ref: 7, key: 'Enter', final_action_approval_id: 'fa-family-5' }, intent: '' }).ok, false, 'a click grant cannot be spent on a key press');
});


check('worker ceiling: unrestricted parent keeps child request', () => {
  assert.equal(intersectToolCeiling(undefined, undefined), undefined);
  assert.deepEqual(intersectToolCeiling(['web_search'], undefined), ['web_search']);
});

check('worker ceiling: restricted parent caps an unrestricted child', () => {
  assert.deepEqual(intersectToolCeiling(undefined, ['web_search', 'web_fetch']), ['web_search', 'web_fetch']);
});

check('worker ceiling: intersection honours wildcards and never widens', () => {
  const r = intersectToolCeiling(['browser_click', 'workspace_run'], ['browser_*']);
  assert.deepEqual(r, ['browser_click']);
  assert.deepEqual(intersectToolCeiling(['workspace_run'], ['web_search']), [DENY_ALL_TOOLS]);
});

check('worker ceiling is recorded per session and propagates', () => {
  recordSessionToolCeiling('parent-1', ['web_search']);
  assert.deepEqual(getSessionToolCeiling('parent-1'), ['web_search']);
  recordSessionToolCeiling('parent-2', []);
  assert.equal(getSessionToolCeiling('parent-2'), undefined);
  clearSessionToolCeiling('parent-1');
  assert.equal(getSessionToolCeiling('parent-1'), undefined);
});

console.log(`final-action-gate regression: ${passed} passed`);

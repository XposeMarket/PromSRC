// Regression: foreground typing must not report success before its keystrokes
// land (the user's window is restored right after, and queued keys then go to
// it), and the Prom pointer must be drawable for typing, UI Automation actions
// and background targets that are visible but not in front.
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { typedTextLanded, typingDrainBudgetMs, typingPointFor, showAgentPointer } from './desktop-background-dispatch';

async function main() {
  const { waitForTypedText } = await import('./desktop/window-actions.js');
  const field = (automation_id: string, value: string) => ({ available: true, editable: true, automation_id, value });
  for (const text of ['first\nlast', 'url\n', 'a\tb\tc']) {
    let t = 0;
    const result = await waitForTypedText(field('1', ''), text, undefined,
      async () => text.includes('\t') ? (t < 700 ? field('2', 'b') : field('3', 'c')) : field('1', t < 700 ? 'first' : 'first\nlast'),
      async () => text === 'url\n' && t >= 900 ? 2 : 1, () => t, async ms => { t += ms; });
    assert.ok(result.waitedMs >= (text === 'url\n' ? 1100 : 900));
    assert.equal(result.landed, undefined);
    if (text.includes('\t')) assert.equal(result.after.automation_id, '3');
  }

  const typed = 'Hey Raul, this is Prom driving your desktop.\n\nLine two of the demo.\nLine three ends here.';
  // The Dec 15 demo: only the first 39-44 characters had arrived when focus was restored.
  assert.strictEqual(typedTextLanded('Hey Raul, this is Prom driving your desk', typed), false, 'partial delivery is not success');
  assert.strictEqual(typedTextLanded('Hey Raul, this is Prom driving your desktop.', typed), false, 'first line only is not success');
  // Apps rewrite line endings; whitespace must not matter.
  assert.strictEqual(typedTextLanded(typed.replace(/\n/g, '\r\n'), typed), true, 'CRLF rewrite still counts');
  assert.strictEqual(typedTextLanded(typed.replace(/\n/g, '\r'), typed), true, 'CR rewrite still counts');
  assert.strictEqual(typedTextLanded('existing text ' + typed + ' and more', typed), true, 'text inserted mid-document counts');
  assert.strictEqual(typedTextLanded('anything', '   \n '), undefined, 'whitespace-only text has nothing to compare');
  // Budgets stay bounded.
  assert.ok(typingDrainBudgetMs(10) >= 900);
  assert.strictEqual(typingDrainBudgetMs(100_000), 8_000);
  // Pointer placement sits on the first line of a big document, centred in a small field.
  assert.deepStrictEqual(typingPointFor({ x: 718, y: 287, width: 992, height: 910 }), { x: 766, y: 309 });
  assert.deepStrictEqual(typingPointFor({ x: 10, y: 10, width: 40, height: 20 }), { x: 30, y: 20 });
  assert.strictEqual(typingPointFor(undefined), null);
  assert.strictEqual(typingPointFor({ x: 0, y: 0, width: 0, height: 10 }), null);
  // Visual-only helper never throws, even with junk input or without a helper.
  await showAgentPointer(null);
  await showAgentPointer({ x: Number.NaN, y: 1 });

  // Native contract: the pointer is drawn where the target is visible, not only when it is the foreground window.
  const root = path.resolve(__dirname, '../..');
  const pointer = fs.readFileSync(path.join(root, 'native/desktop-helper-windows/cua-pointer.h'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'native/desktop-helper-windows/main.cpp'), 'utf8');
  const showOverlay = pointer.slice(pointer.indexOf('void show_overlay('));
  assert.ok(!/GetForegroundWindow\(\)\s*!=\s*root/.test(showOverlay), 'show_overlay must not require the target to be foreground');
  assert.match(showOverlay, /GetAncestor\(WindowFromPoint\(pt\), GA_ROOT\) != root/, 'show_overlay requires the target to be visible at the point');
  assert.ok(!/GetForegroundWindow\(\) != p\.root/.test(pointer), 'the painter must not hide a visible background target');
  assert.match(main, /expected\?expected!=root:root!=GetForegroundWindow\(\)/, 'receipts with a known target only need it visible');
  assert.match(main, /method == "show_cursor_overlay"[\s\S]{0,600}receipt\(/, 'show_cursor_overlay reports a cua receipt for Live View');
  assert.match(main, /method=="show_cursor_overlay" && number_field\(line,"clicked",0\)/, 'show_cursor_overlay can bloom like a click');

  // Typed text is injected as one batch so the user's own clicks cannot interleave and steal focus mid-text.
  const typeUnicode = main.slice(main.indexOf('void type_unicode('), main.indexOf('WORD virtual_key_for('));
  assert.match(typeUnicode, /SendInput\(static_cast<UINT>\(inputs\.size\(\)\), inputs\.data\(\)/, 'type_unicode batches its SendInput');
  assert.ok(!/send_keyboard\(/.test(typeUnicode), 'type_unicode no longer sends one event per call');

  // TS contract: typing shows the pointer and waits for the text before focus is restored.
  const actions = fs.readFileSync(path.join(root, 'src/gateway/desktop/window-actions.ts'), 'utf8');
  const typeFg = actions.slice(actions.indexOf('export async function desktopWindowTypeForeground'), actions.indexOf('export async function desktopWindowPressKey('));
  assert.match(typeFg, /showAgentPointer\(typingPointFor\(before\.bounds\)/);
  assert.match(typeFg, /waitForTypedText\(before, payload/);
  assert.ok(typeFg.includes('!/[\\r\\n\\t]/.test(payload)'), 'submit/tab focus transitions are not proof of failure');
  assert.match(typeFg, /drained\.landed === false[\s\S]{0,80}desktopFailure\(/, 'unconfirmed typing is reported as a failure, not "Typed N characters"');
  const accessibility = fs.readFileSync(path.join(root, 'src/gateway/desktop/accessibility.ts'), 'utf8');
  assert.match(accessibility, /showAgentPointer\(\{ x: node\.bounds\.x \+ node\.bounds\.width \/ 2/, 'UIA actions show the pointer on the element');
  console.log('PASS desktop agent pointer + foreground typing drain');
}

main().then(() => process.exit(0)).catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});

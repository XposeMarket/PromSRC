'use strict';

// Electron has no default right-click menu. Verify the template the main
// window builds for each context, and that clicks route to the right action.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildContextMenuTemplate, installContextMenu } = require('./context-menu');

const roles = (template) => template.filter((item) => item.role).map((item) => item.role);
const labels = (template) => template.filter((item) => item.label && !item.role).map((item) => item.label);

test('editable field gets undo/redo, cut/copy/paste and select all', () => {
  const template = buildContextMenuTemplate({ isEditable: true, selectionText: 'hi', editFlags: { canPaste: true, canCut: true, canCopy: true } });
  assert.deepEqual(roles(template), ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll']);
  assert.equal(template.find((item) => item.role === 'paste').enabled, true);
});

test('empty editable field still offers paste, but cut/copy are disabled', () => {
  const template = buildContextMenuTemplate({ isEditable: true, selectionText: '', editFlags: { canPaste: true } });
  assert.equal(template.find((item) => item.role === 'paste').enabled, true);
  assert.equal(template.find((item) => item.role === 'cut').enabled, false);
  assert.equal(template.find((item) => item.role === 'copy').enabled, false);
});

test('selected page text gets copy; plain page right-click shows nothing', () => {
  assert.deepEqual(roles(buildContextMenuTemplate({ selectionText: 'some text' })), ['copy', 'selectAll']);
  assert.deepEqual(buildContextMenuTemplate({}), []);
});

test('misspelled word lists suggestions first and offers add to dictionary', () => {
  const template = buildContextMenuTemplate({ isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the', 'ten'] });
  assert.deepEqual(labels(template).slice(0, 3), ['the', 'ten', 'Add to dictionary']);
  assert.equal(template[0].action, 'replaceMisspelling');
});

test('http links and images get copy items; non-http links are ignored', () => {
  const link = buildContextMenuTemplate({ linkURL: 'https://example.com/a' });
  assert.deepEqual(labels(link), ['Open link in browser', 'Copy link address']);
  assert.deepEqual(buildContextMenuTemplate({ linkURL: 'javascript:alert(1)' }), []);
  const image = buildContextMenuTemplate({ mediaType: 'image', srcURL: 'https://example.com/x.png', x: 4, y: 5 });
  assert.deepEqual(labels(image), ['Copy image', 'Copy image address']);
});

test('separators only between sections, never leading or trailing', () => {
  const template = buildContextMenuTemplate({ isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the'], linkURL: 'https://x.test' });
  assert.notEqual(template[0].type, 'separator');
  assert.notEqual(template.at(-1).type, 'separator');
  template.forEach((item, i) => { if (item.type === 'separator') assert.notEqual(template[i + 1]?.type, 'separator'); });
});

test('install wires context-menu, pops up on the window and routes clicks', () => {
  const handlers = {};
  const calls = [];
  const webContents = {
    on: (name, fn) => { handlers[name] = fn; },
    replaceMisspelling: (word) => calls.push(['replace', word]),
    copyImageAt: (x, y) => calls.push(['copyImage', x, y]),
    session: { addWordToSpellCheckerDictionary: (word) => calls.push(['dict', word]) },
  };
  let built = null;
  let popupArgs = null;
  const Menu = { buildFromTemplate: (template) => { built = template; return { popup: (args) => { popupArgs = args; } }; } };
  const clipboard = { writeText: (text) => calls.push(['clip', text]) };
  const shell = { openExternal: (url) => calls.push(['open', url]) };
  const window = { isDestroyed: () => false };
  assert.equal(installContextMenu(webContents, { Menu, clipboard, shell, getWindow: () => window }), true);

  handlers['context-menu']({}, { isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the'], linkURL: 'https://x.test/p' });
  assert.equal(popupArgs.window, window);
  built.find((item) => item.label === 'the').click();
  built.find((item) => item.label === 'Add to dictionary').click();
  built.find((item) => item.label === 'Copy link address').click();
  built.find((item) => item.label === 'Open link in browser').click();
  assert.deepEqual(calls, [['replace', 'the'], ['dict', 'teh'], ['clip', 'https://x.test/p'], ['open', 'https://x.test/p']]);
  assert.ok(built.every((item) => !('action' in item)), 'internal action fields never reach Electron');

  built = null;
  handlers['context-menu']({}, {});
  assert.equal(built, null, 'no menu when nothing applies');
});

'use strict';

// Electron ships no context menu: right-click does nothing unless the app
// builds one from the webContents 'context-menu' event. This gives the
// Prometheus renderer the standard edit menu (cut/copy/paste/select all),
// spelling suggestions, and link/image copy items. Pages that open their own
// menu call preventDefault() on the DOM contextmenu event, and Electron then
// does not emit 'context-menu', so custom app menus still win.
//
// Only install this on renderer windows people use directly. The in-app
// browser views receive synthetic right-clicks from agent automation, and a
// native popup there would cover the page the agent is driving.

const MAX_SPELLING_SUGGESTIONS = 5;

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || ''));
}

// Pure: turns Electron's context-menu params into a template description.
// Items use roles where Electron has one so platform behavior and labels match.
function buildContextMenuTemplate(params = {}) {
  const flags = params.editFlags || {};
  const editable = params.isEditable === true;
  const hasSelection = String(params.selectionText || '').trim().length > 0;
  const sections = [];

  const misspelled = String(params.misspelledWord || '').trim();
  if (editable && misspelled) {
    const suggestions = (Array.isArray(params.dictionarySuggestions) ? params.dictionarySuggestions : [])
      .slice(0, MAX_SPELLING_SUGGESTIONS)
      .map((word) => ({ label: word, action: 'replaceMisspelling', value: word }));
    sections.push(suggestions.length ? suggestions : [{ label: 'No spelling suggestions', enabled: false }]);
    sections.push([{ label: 'Add to dictionary', action: 'addToDictionary', value: misspelled }]);
  }

  if (isHttpUrl(params.linkURL)) {
    sections.push([
      { label: 'Open link in browser', action: 'openExternal', value: params.linkURL },
      { label: 'Copy link address', action: 'copyText', value: params.linkURL },
    ]);
  }

  if (params.mediaType === 'image' && params.srcURL) {
    sections.push([
      { label: 'Copy image', action: 'copyImageAt', value: { x: params.x, y: params.y } },
      ...(isHttpUrl(params.srcURL) ? [{ label: 'Copy image address', action: 'copyText', value: params.srcURL }] : []),
    ]);
  }

  if (editable) {
    sections.push([
      { role: 'undo', enabled: flags.canUndo !== false },
      { role: 'redo', enabled: flags.canRedo !== false },
    ]);
    sections.push([
      { role: 'cut', enabled: flags.canCut !== false && hasSelection },
      { role: 'copy', enabled: flags.canCopy !== false && hasSelection },
      { role: 'paste', enabled: flags.canPaste !== false },
      { role: 'pasteAndMatchStyle', label: 'Paste as plain text', enabled: flags.canPaste !== false },
      { role: 'delete', enabled: flags.canDelete !== false && hasSelection },
    ]);
    sections.push([{ role: 'selectAll', enabled: flags.canSelectAll !== false }]);
  } else if (hasSelection) {
    sections.push([{ role: 'copy', enabled: flags.canCopy !== false }]);
    sections.push([{ role: 'selectAll' }]);
  }

  const template = [];
  for (const section of sections) {
    if (!section.length) continue;
    if (template.length) template.push({ type: 'separator' });
    template.push(...section);
  }
  return template;
}

function installContextMenu(webContents, { Menu, clipboard, shell, getWindow, onError = () => {} } = {}) {
  if (!webContents || typeof webContents.on !== 'function' || !Menu) return false;
  webContents.on('context-menu', (_event, params) => {
    try {
      const described = buildContextMenuTemplate(params);
      if (!described.length) return;
      const template = described.map((item) => {
        if (!item.action) return item;
        const { action, value, ...rest } = item;
        return {
          ...rest,
          click: () => {
            try {
              if (action === 'replaceMisspelling') webContents.replaceMisspelling(value);
              else if (action === 'addToDictionary') webContents.session?.addWordToSpellCheckerDictionary?.(value);
              else if (action === 'copyText') clipboard?.writeText(String(value || ''));
              else if (action === 'copyImageAt') webContents.copyImageAt(value.x, value.y);
              else if (action === 'openExternal' && isHttpUrl(value)) shell?.openExternal(value);
            } catch (error) { onError(error); }
          },
        };
      });
      const window = typeof getWindow === 'function' ? getWindow() : undefined;
      Menu.buildFromTemplate(template).popup(window && !window.isDestroyed?.() ? { window } : {});
    } catch (error) {
      onError(error);
    }
  });
  return true;
}

module.exports = { buildContextMenuTemplate, installContextMenu };

'use strict';

// The main window runs without an application menu (Menu.setApplicationMenu
// (null)), which also removes Electron's default Reload accelerators, so F5 and
// Ctrl+R did nothing in the desktop app. Main handles F5, Ctrl+F5 and
// Ctrl/Cmd+Shift+R for the Prometheus renderer, so a reload works even when the
// page failed to boot. Plain Ctrl/Cmd+R is left to the page
// (web-ui/src/features/shell/desktop-ui-refresh.js), which skips it while the
// in-app terminal has focus.

function reloadActionForInput(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown' || input.isAutoRepeat || input.alt) return null;
  const key = String(input.key || '');
  if (key === 'F5') return (input.control || input.meta || input.shift) ? 'reload-ignoring-cache' : 'reload';
  const accel = platform === 'darwin' ? !!input.meta : !!input.control;
  if (accel && input.shift && key.toLowerCase() === 'r') return 'reload-ignoring-cache';
  return null;
}

function installReloadShortcuts(webContents, { platform = process.platform, onReload = () => {} } = {}) {
  if (!webContents || typeof webContents.on !== 'function') return false;
  webContents.on('before-input-event', (event, input) => {
    const action = reloadActionForInput(input, platform);
    if (!action) return;
    event.preventDefault();
    try { onReload(action); } catch {}
    if (action === 'reload-ignoring-cache') webContents.reloadIgnoringCache();
    else webContents.reload();
  });
  return true;
}

module.exports = { reloadActionForInput, installReloadShortcuts };

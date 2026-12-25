'use strict';

/**
 * "Start Prometheus when you sign in". The operating system's own login entry is
 * the only stored state, so the Settings switch always agrees with Task Manager
 * (Windows) and Login Items (macOS).
 */
const ENTRY_NAME = 'Prometheus';
// Electron writes `path` and `args` to the Windows Run key exactly as given, so a
// user folder with a space breaks the command unless the quotes are ours.
const quote = (value) => `"${value}"`;
const samePath = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

function createLoginStartup({ app, platform = process.platform, execPath = process.execPath, appRoot, isPackaged, isIsolated }) {
  const windowsEntry = {
    path: quote(execPath),
    // A source checkout runs electron.exe, which needs the app folder. The flag
    // stands in for the environment variable `prom` sets.
    args: isPackaged ? [] : [quote(appRoot), '--source-dev'],
  };

  function unsupportedReason() {
    if (isIsolated) return 'This is a separate Prometheus instance. Change this in your main Prometheus app.';
    if (platform === 'win32') return '';
    if (platform !== 'darwin') return 'Starting at sign-in is available on Windows and macOS.';
    return isPackaged ? '' : 'Starting at sign-in needs the installed Prometheus app on macOS.';
  }

  function status() {
    const reason = unsupportedReason();
    if (reason) return { supported: false, enabled: false, reason };
    if (platform === 'darwin') {
      const settings = app.getLoginItemSettings();
      const waiting = settings.status === 'requires-approval';
      return {
        supported: true,
        enabled: settings.openAtLogin === true && !waiting,
        reason: waiting ? 'Allow Prometheus in System Settings > General > Login Items to finish turning this on.' : '',
      };
    }
    // `openAtLogin` compares raw command lines and misses quoted paths. The parsed
    // items are reliable, and `enabled` is false when Task Manager turned it off.
    const items = app.getLoginItemSettings(windowsEntry).launchItems || [];
    const enabled = items.some((item) => item.name === ENTRY_NAME && item.enabled === true
      && samePath(item.path, execPath) && (isPackaged || samePath(item.args?.[0], appRoot)));
    return { supported: true, enabled, reason: '' };
  }

  function set(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Choose on or off for starting at sign-in.');
    const reason = unsupportedReason();
    if (reason) throw new Error(reason);
    app.setLoginItemSettings(platform === 'darwin'
      ? { openAtLogin: enabled }
      : { openAtLogin: enabled, enabled, name: ENTRY_NAME, ...windowsEntry });
    const next = status();
    if (next.enabled !== enabled && !next.reason) throw new Error('This computer did not accept the change. A device policy may control startup apps.');
    return next;
  }

  return { status, set };
}

module.exports = { createLoginStartup };

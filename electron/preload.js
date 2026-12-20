/**
 * Prometheus Desktop — Preload Script
 *
 * Runs in the renderer context (sandboxed) before the page loads.
 * Exposes a safe, narrow API to the web-ui via contextBridge.
 *
 * Only two surfaces are exposed:
 *   window.prometheusUpdater  — auto-update events + install trigger
 *   window.prometheusApp      — app metadata (version, platform)
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// ─── Auto-Updater Bridge ────────────────────────────────────────────────────
contextBridge.exposeInMainWorld('prometheusUpdater', {
  /** Returns the current updater state. */
  getState: () => ipcRenderer.invoke('updater:get-state'),
  /** Force a web update check now. */
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  /** Download an update found during a manual check. */
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  /** Enable/disable automatic release checks. Installation always needs confirmation. */
  setAutoUpdateEnabled: (enabled) => ipcRenderer.invoke('updater:set-auto-update', { enabled: enabled === true }),
  /** Persist the desktop release channel. Only Stable and Beta are accepted by main. */
  setUpdateChannel: (channel) => ipcRenderer.invoke('updater:set-channel', { channel: String(channel || '') }),
  /** Called whenever updater state changes. */
  onState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('updater-state', handler);
    return () => ipcRenderer.removeListener('updater-state', handler);
  },
  /** Called when a new version is available and has finished downloading. */
  onUpdateReady: (cb) => {
    ipcRenderer.on('update-ready', (_event, info) => cb(info));
  },
  /** Called with download progress (0–100). */
  onDownloadProgress: (cb) => {
    ipcRenderer.on('update-download-progress', (_event, progress) => cb(progress));
  },
  /** Called if the update check errors out — not shown to user, just for logging. */
  onUpdateError: (cb) => {
    ipcRenderer.on('update-error', (_event, message) => cb(message));
  },
  /** Confirm and start the protected drain/backup/install flow. */
  installUpdate: (confirmed = false) => ipcRenderer.invoke('updater:install', { confirm: confirmed === true }),
});

// ─── App Metadata ───────────────────────────────────────────────────────────
contextBridge.exposeInMainWorld('prometheusApp', {
  isElectron: true,
  platform: process.platform,
  shellZoom: action => ipcRenderer.invoke('window:shell-zoom', action),
  getVersion: () => ipcRenderer.invoke('get-app-version'),
  setTitleBarTheme: (theme = {}) => ipcRenderer.invoke('window:titlebar-theme', {
    color: String(theme?.color || ''),
    symbolColor: String(theme?.symbolColor || ''),
    palette: Array.isArray(theme?.palette) ? theme.palette.slice(0,6) : null,
  }),
});

// Explicit recovery for a desktop gateway that exhausted automatic retries.
// The main process validates the renderer sender before it can restart the
// managed backend, so this bridge never exposes process control to a child
// frame or to an external page.
contextBridge.exposeInMainWorld('prometheusGateway', {
  restart: (reason = '') => ipcRenderer.invoke('gateway:restart', {
    reason: String(reason || '').slice(0, 160),
  }),
  onState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listeners = [
      ['gateway-restarting', (_event, payload) => cb({ state: 'restarting', ...(payload || {}) })],
      ['gateway-degraded', (_event, payload) => cb({ state: 'degraded', ...(payload || {}) })],
      ['gateway-recovered', (_event, payload) => cb({ state: 'recovered', ...(payload || {}) })],
    ];
    listeners.forEach(([channel, handler]) => ipcRenderer.on(channel, handler));
    return () => listeners.forEach(([channel, handler]) => ipcRenderer.removeListener(channel, handler));
  },
});

// External links are an explicit escape hatch. Ordinary HTTP/HTTPS links are
// routed by the renderer into the Prometheus Browser; this bridge is only for
// a user-selected "Open externally" action or an intentional external flow.
contextBridge.exposeInMainWorld('prometheusExternalLinks', {
  open: (url) => ipcRenderer.invoke('external-link:open', { url: String(url || '') }),
  onPrometheusNavigation: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('prometheus-browser-navigation', handler);
    return () => ipcRenderer.removeListener('prometheus-browser-navigation', handler);
  },
});

// ─── Desktop-only Pairing Administration ──────────────────────────────────
// The gateway credential never enters renderer JavaScript. Main validates the
// sender, allowlists the route, and attaches a per-process authority token.
contextBridge.exposeInMainWorld('prometheusPairingAdmin', {
  request: (payload = {}) => ipcRenderer.invoke('pairing-admin:request', payload),
});

// PR821 I1: opens the native owner-approval window; returns a single-use header or {approved:false}.
contextBridge.exposeInMainWorld('prometheusOwnerConsent', {
  request: (payload = {}) => ipcRenderer.invoke('owner-consent:request', {
    method: String(payload?.method || 'POST'), path: String(payload?.path || ''),
    body: typeof payload?.body === 'string' ? payload.body : '', detail: String(payload?.detail || '').slice(0, 160),
  }),
  openInlinePluginKey: id => ipcRenderer.invoke('plugin-key:open', id, 'inline'),
  openPluginKey: id => ipcRenderer.invoke('plugin-key:open', id),
  status: () => ipcRenderer.invoke('owner-consent:status'),
});

// ─── Local File Selection Bridge ────────────────────────────────────────────
contextBridge.exposeInMainWorld('prometheusFiles', {
  selectCanvasFiles: () => ipcRenderer.invoke('select-canvas-paths', { mode: 'files' }),
  selectCanvasFolder: () => ipcRenderer.invoke('select-canvas-paths', { mode: 'folder' }),
  selectProjectFolder: () => ipcRenderer.invoke('select-canvas-paths', {
    mode: 'folder',
    title: 'Choose Project Directory',
  }),
  selectProjectPath: () => ipcRenderer.invoke('select-canvas-paths', {
    mode: 'any',
    title: 'Choose Project File or Directory',
  }),
  // Electron deliberately stopped exposing File.path to renderer code. Keep
  // this narrow bridge so Canvas drag/drop and browser-file inputs can retain
  // the selected local file rather than uploading a workspace copy.
  getCanvasFilePath: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
});

// Chrome profile import is intentionally a desktop-only, explicit opt-in
// bridge. The renderer receives profile labels and IDs, never cookie/password
// contents; main performs the validated copy into Prometheus-owned storage.
contextBridge.exposeInMainWorld('prometheusChromeProfiles', {
  detect: () => ipcRenderer.invoke('chrome-profiles:detect'),
  import: (profileId, options = {}) => ipcRenderer.invoke('chrome-profiles:import', {
    profileId: String(profileId || ''),
    refresh: options?.refresh === true,
  }),
});

// ─── Native In-App Browser Bridge ───────────────────────────────────────────
contextBridge.exposeInMainWorld('prometheusBrowserSurface', {
  available: () => ipcRenderer.invoke('native-browser:available'),
  attach: (options = {}) => ipcRenderer.invoke('native-browser:attach', options),
  detach: () => ipcRenderer.invoke('native-browser:detach'),
  setBounds: (bounds = {}) => ipcRenderer.invoke('native-browser:set-bounds', bounds),
  navigate: async (payload = {}) => {
    // A hidden canvas deliberately marks the native surface detached. Manual
    // address/history navigation is an explicit request to use that surface
    // again, so restore attachment before dispatching the navigation action.
    // Do not forward the navigation URL into attach: a blank detached view
    // would otherwise load it once during attach and again during navigate.
    await ipcRenderer.invoke('native-browser:attach', {
      sessionId: payload?.sessionId,
      tabId: payload?.tabId,
      profile: payload?.profile,
    });
    return ipcRenderer.invoke('native-browser:navigate', payload);
  },
  listTabs: (options = {}) => ipcRenderer.invoke('native-browser:list-tabs', options),
  selectTab: (options = {}) => ipcRenderer.invoke('native-browser:select-tab', options),
  newTab: (options = {}) => ipcRenderer.invoke('native-browser:new-tab', options),
  closeTab: (options = {}) => ipcRenderer.invoke('native-browser:close-tab', options),
  close: (options = {}) => ipcRenderer.invoke('native-browser:close', options),
  focus: () => ipcRenderer.invoke('native-browser:focus'),
  state: () => ipcRenderer.invoke('native-browser:state'),
  onState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('native-browser-state', handler);
    return () => ipcRenderer.removeListener('native-browser-state', handler);
  },
  // Teach-mode capture in the in-house view.
  setTeachCapture: (options = {}) => ipcRenderer.invoke('native-browser:teach-capture', options),
  setDesignMode: (options = {}) => ipcRenderer.invoke('native-browser:design-mode', options),
  onTeachClick: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-teach-click', handler);
    return () => ipcRenderer.removeListener('native-browser-teach-click', handler);
  },
  onTeachHover: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-teach-hover', handler);
    return () => ipcRenderer.removeListener('native-browser-teach-hover', handler);
  },
  onTeachFill: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-teach-fill', handler);
    return () => ipcRenderer.removeListener('native-browser-teach-fill', handler);
  },
  onTeachKey: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-teach-key', handler);
    return () => ipcRenderer.removeListener('native-browser-teach-key', handler);
  },
  onTeachScroll: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-teach-scroll', handler);
    return () => ipcRenderer.removeListener('native-browser-teach-scroll', handler);
  },
  onDesignHover: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-design-hover', handler);
    return () => ipcRenderer.removeListener('native-browser-design-hover', handler);
  },
  onDesignSelect: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-design-select', handler);
    return () => ipcRenderer.removeListener('native-browser-design-select', handler);
  },
  onDesignAction: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-design-action', handler);
    return () => ipcRenderer.removeListener('native-browser-design-action', handler);
  },
  onDesignChat: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native-browser-design-chat', handler);
    return () => ipcRenderer.removeListener('native-browser-design-chat', handler);
  },
});

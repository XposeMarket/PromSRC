/**
 * Prometheus Desktop - Electron Main Process
 *
 * Spawns the Prometheus gateway
 * then opens a BrowserWindow pointed at the selected local gateway port
 *
 * User data is stored in %APPDATA%\Prometheus\ (C:\Users\<n>\AppData\Roaming\Prometheus)
 * so it survives app updates and works correctly for any user on any machine.
 *
 * First-run dependency installation:
 *   On first launch (or after update), runs scripts/postinstall.js to ensure
 *   all document skill npm packages are present. Shows a setup splash screen
 *   during installation so users see progress rather than a blank window.
 */

const {
  app,
  BrowserWindow,
  BrowserView,
  WebContentsView,
  session,
  shell,
  Menu,
  dialog,
  ipcMain,
  nativeImage,
  safeStorage,
  clipboard,
} = require('electron');
const { spawn, execSync, execFile, execFileSync }  = require('child_process');
const { checkCompiledBuildFreshness } = require('./compiled-build-freshness');
const { createGatewayLog } = require('./gateway-log');
const { installReloadShortcuts } = require('./reload-shortcuts');
const { installContextMenu } = require('./context-menu');
const path       = require('path');
const http       = require('http');
const net        = require('net');
const fs         = require('fs');
const { pathToFileURL } = require('url');
const crypto     = require('crypto');
const os         = require('os');
const {
  isLocalGatewayUrl,
  isTrustedRendererUrl,
  normalizeEmbeddedBrowserUrl,
  normalizeExternalUrl,
  normalizePassthroughExternalUrl,
  parseWindowsListeningPids,
} = require('./security');
const { getNativeBrowserViewImplementations } = require('./native-browser-view');
const { normalizeSteps, runSteps, nativeKeyEventParams } = require('./native-browser-input');
const {
  nativeDeepTarget, buildNativeSnapshotScript, buildNativeLocateScript, collectNativeFrameElements,
  formatNativeSnapshot, locateNativeFrameElement, runInFrame,
} = require('./native-browser-frames');
const { DRAG_PROBE_ARM, DRAG_PROBE_READ, nativeDragEnd, dragWithCdp, describeNativeDrag } = require('./native-browser-drag');
const { READ_VIEWPORT_SCRIPT, planNativeViewport, applyNativeViewport, reapplyNativeViewport, describeNativeViewport } = require('./native-browser-viewport');
const {
  classifyNativePermission, nativePermissionKinds, webOrigin, createSitePermissionStore,
  createNativePermissionBroker, decideNativePermissionCheck,
} = require('./native-browser-permissions');
const {
  installNativeDialogHandling, armNativeDialog, takeUnreportedNativeDialogs, describeNativeDialogs,
  attestPromptBridge, nativeDialogDocument, sameDialogDocument, handlePromptBridgeIpc, PROMPT_BRIDGE_CHANNEL,
} = require('./native-browser-dialogs');
const { buildNativeFillScript, buildNativeReadbackScript, verifyTypedFill } = require('./native-browser-forms');
const { createNativeBrowserLeaseManager } = require('./native-browser-leases');
const { assertNativeTabUsable, withNativePageTimeout, loadNativeUrlWithBudget, describeRunJsCdpFallbackFailure } = require('./native-browser-errors');
const {
  NATIVE_SLEEP_SAFETY_SCRIPT, NATIVE_EDIT_TRACKER_SCRIPT, resolveNativeBrowserMemoryPolicy, nativeMemoryPressure,
  planNativeTabCloses, planNativeTabSleeps, describeNativeTabSleep, sumNativeBrowserPageBytes,
} = require('./native-browser-memory');
const { createNativeAdBlocker } = require('./native-browser-adblock');
const {
  DEFAULT_UPDATE_CHANNEL,
  UPDATE_CHANNELS,
  normalizeUpdateChannel,
  normalizeUpdaterSettings,
  isReleaseInChannel,
  applyUpdateChannelPreferences,
} = require('./update-channel');
const {
  getChromeProfileCatalog,
  getImportedChromeProfile,
  copyChromeProfile,
} = require('./chrome-profile');
const {
  getPosixListeningPids,
  killGatewayPortOwner,
  killGatewayProcessTree: killManagedGatewayProcessTree,
} = require('./gateway-process');
const {
  buildNativeBrowserProcessBreakdown,
  buildNativeBrowserResourceRecord,
  findNativeBrowserProcessMetric,
  getNativeBrowserOSProcessId,
  normalizeElectronProcessMetrics,
  resolveNativeBrowserIdleCloseMs,
  shouldLogNativeBrowserResource,
} = require('./native-browser-resource-policy');
// ─── Config ────────────────────────────────────────────────────────────────
const { desktopEdition, isolatePreviewEnvironment } = require('./desktop-edition.cjs');
const PACKAGE_JSON = require('../package.json');
const EDITION = desktopEdition({ packaged: app.isPackaged, metadata: PACKAGE_JSON, env: process.env, appData: app.getPath('appData') });
isolatePreviewEnvironment(EDITION, process.env);
function parseGatewayPort(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
}
const requestedGatewayPort = parseGatewayPort(
  process.env.PROMETHEUS_GATEWAY_PORT || process.env.GATEWAY_PORT,
);
// A caller can pin a port for a separately managed Electron instance. Normal
// desktop launches select an available port below and keep it stable in their
// own profile rather than depending on the historic 18789 default.
let gatewayPort = requestedGatewayPort;
let GATEWAY_URL = `http://127.0.0.1:${gatewayPort || 0}`;
const APP_ID       = EDITION.id;
const APP_ROOT     = path.join(__dirname, '..');
const ICON_PATH    = path.join(
  APP_ROOT,
  'assets',
  process.platform === 'darwin' ? 'Prometheus.png' : 'Prometheus.ico',
);
const ICON_IMAGE   = nativeImage.createFromPath(ICON_PATH);
// Readiness is a wall-clock deadline, not a probe count: the fast 50ms probe
// phase used to burn 160 of 200 retries in 8s, so a "60s" wait gave up after
// ~20s and a cold boot after a rebuild (~45s import+listen) was declared dead
// while it was still starting (2026-09-29 video-engine restart).
const GATEWAY_READY_TIMEOUT_MS = 150_000;
// Keep the renderer header and the native Windows/Linux caption controls on
// the same physical row. This value is also mirrored by --window-chrome-height
// in web-ui/src/styles/base.css.
const ELECTRON_TITLEBAR_HEIGHT = 30;
const DEFAULT_TITLEBAR_COLOR = '#1f1f1f';
const DEFAULT_TITLEBAR_SYMBOL_COLOR = '#d8c9a8';
const GATEWAY_HEALTH_TIMEOUT_MS = 5_000;
const GATEWAY_QUIT_GRACE_MS = 12_000;
const IS_PUBLIC_BUILD = (app.isPackaged && EDITION.isolated) || String(process.env.PROMETHEUS_PUBLIC_BUILD || PACKAGE_JSON.prometheusBuild || '').trim().toLowerCase() === 'public';
const IS_PACKAGED_RUNTIME = app.isPackaged;
// `--source-dev` is how the sign-in entry (login-startup.js) says the same thing.
const IS_SOURCE_ELECTRON_DEV = !IS_PACKAGED_RUNTIME
  && (process.env.PROMETHEUS_ELECTRON_DEV === '1' || process.argv.includes('--source-dev'));

// The source Electron launcher must never reuse the installed app's Chromium
// renderer cache. The gateway state stays shared below, but the renderer gets
// its own profile so a stale packaged instance cannot make current source UI
// look like an older release.
if (IS_SOURCE_ELECTRON_DEV) {
  app.commandLine.appendSwitch('disable-http-cache');
}

// Hidden browser automation parks tabs in an off-screen, non-focusable host
// that is shown inactive only during a bounded activity lease. Windows native
// occlusion tracking classifies that off-display host as occluded and stops
// its compositor, so a never-presented tab has no capture surface and drops
// trusted input ("Current display surface not available for capture").
// Verified with reviews/browser-perf-2026-10-02/foreground-host-probe.cjs:
// occlusion on => 0 clicks / no surface; off => 1280x800 frame + trusted input.
// Idle tabs are still throttled via backgroundThrottling and host.hide().
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

function getPackagedAppRoot() {
  // Public builds use app.asar, while the unsigned tester build intentionally
  // uses an unpacked Resources/app directory. Resolve the actual layout so
  // both distribution paths start the same compiled gateway entrypoint.
  const asarRoot = path.join(process.resourcesPath, 'app.asar');
  const unpackedRoot = path.join(process.resourcesPath, 'app');
  return fs.existsSync(asarRoot) ? asarRoot : unpackedRoot;
}

function getGatewayWorkingDirectory() {
  return IS_PACKAGED_RUNTIME
    ? process.resourcesPath
    : APP_ROOT;
}

// Packaged builds ship the exact Node runtime that compiled node_modules
// (scripts/prepare-bundled-node.js). Running the gateway on it instead of
// Electron's embedded Node (ELECTRON_RUN_AS_NODE) means source, `prom` and the
// installed app all run the gateway on the same Node ABI, so native addons such
// as better-sqlite3 load everywhere and no Electron-specific rebuild is needed.
function getBundledGatewayNodePath() {
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  return path.join(process.resourcesPath, 'node', name);
}

function resolvePackagedGatewayNode() {
  const bundled = getBundledGatewayNodePath();
  if (fs.existsSync(bundled)) return { command: bundled, electronRunAsNode: false };
  // Older installers predate the bundled runtime. Keep them bootable.
  return { command: process.execPath, electronRunAsNode: true };
}

function resolveSourceGatewayNode() {
  const configured = String(process.env.PROMETHEUS_NODE_EXECUTABLE || '').trim();
  if (configured && fs.existsSync(configured)) return configured;
  if (process.platform === 'win32') {
    // Same lookup where.exe does for `node` (PATH order, PATHEXT order), done
    // in-process: spawning where.exe cost ~90-125ms on every desktop launch.
    const pathExts = String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((ext) => ext.trim()).filter(Boolean);
    for (const dir of String(process.env.PATH || process.env.Path || '').split(';')) {
      const base = dir.trim().replace(/^"(.*)"$/, '$1');
      if (!base) continue;
      for (const ext of pathExts) {
        const candidate = path.join(base, `node${ext.toLowerCase()}`);
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
      }
    }
    try {
      const located = String(execFileSync('where.exe', ['node'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2_000,
      }) || '')
        .split(/\r?\n/)
        .map((value) => value.trim())
        .find((value) => value && fs.existsSync(value));
      if (located) return located;
    } catch {}
  }
  return 'node';
}

// ─── User Data Dir ─────────────────────────────────────────────────────────
const USER_DATA_DIR = EDITION.root;
// Keep the Electron profile aligned with the canonical Prometheus data root in
// source development too.  The vault master key is sealed through Electron's
// safeStorage, whose backing key is profile-scoped on Windows.  Using a
// source-only profile here made direct `electron .` launches unable to decrypt
// the key created by the installed desktop app, so the gateway silently fell
// back to the legacy plaintext key and all saved credentials appeared missing.
// The source renderer cache is still cleared below; the profile itself must be
// shared so installed and source runs use the same vault encryption context.
const ELECTRON_PROFILE_DIR = USER_DATA_DIR;
app.setAppUserModelId(APP_ID);
app.setName(EDITION.name);
if (!fs.existsSync(USER_DATA_DIR)) {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
}
app.setPath('userData', ELECTRON_PROFILE_DIR);
if (EDITION.isolated) app.setPath('sessionData', ELECTRON_PROFILE_DIR);

// ─── First-Run Stamp ───────────────────────────────────────────────────────
// Stores the last version that completed dependency setup.
// If the version changes (app update), re-runs the check automatically.
const SETUP_STAMP_FILE = path.join(USER_DATA_DIR, '.setup-complete');
const CURRENT_VERSION  = require('../package.json').version;
const UPDATER_SETTINGS_FILE = path.join(USER_DATA_DIR, 'updater-settings.json');
const LEGACY_RUNTIME_STATE_DIR = path.join(USER_DATA_DIR, '.prometheus');
const STORAGE_LAYOUT_V2_RUNTIME_DIR = path.join(USER_DATA_DIR, 'runtime');
const STORAGE_LAYOUT_V2_WORKSPACE_DIR = path.join(USER_DATA_DIR, 'workspace');
const STORAGE_LAYOUT_V2_COPY_MARKER = path.join(STORAGE_LAYOUT_V2_RUNTIME_DIR, 'migrations', 'storage-layout-v2-copy-verified.json');
const STORAGE_LAYOUT_V2_READY_FILE = path.join(STORAGE_LAYOUT_V2_RUNTIME_DIR, 'migrations', 'storage-layout-v2-ready.json');
let STORAGE_LAYOUT_V2_ACTIVE = false;
let RUNTIME_STATE_DIR = LEGACY_RUNTIME_STATE_DIR;
let RUNTIME_CONFIG_DIR = LEGACY_RUNTIME_STATE_DIR;
let RUNTIME_CONFIG_FILE = path.join(RUNTIME_CONFIG_DIR, 'config.json');
let CANONICAL_UPDATE_CONFIG_DIR = RUNTIME_STATE_DIR;
let GATEWAY_PORT_STATE_FILE = path.join(RUNTIME_STATE_DIR, 'electron-gateway-port.json');

function sameStoragePath(left, right) {
  const a = path.resolve(String(left || ''));
  const b = path.resolve(String(right || ''));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isStorageLayoutV2Ready() {
  try {
    const marker = JSON.parse(fs.readFileSync(STORAGE_LAYOUT_V2_READY_FILE, 'utf8'));
    return marker?.readyToActivate === true
      && Number(marker?.layoutVersion) === 2
      && sameStoragePath(marker?.targetRuntimeRoot, STORAGE_LAYOUT_V2_RUNTIME_DIR)
      && sameStoragePath(marker?.targetWorkspaceRoot, STORAGE_LAYOUT_V2_WORKSPACE_DIR);
  } catch {
    return false;
  }
}

function isStorageLayoutV2CopyVerified() {
  try {
    const marker = JSON.parse(fs.readFileSync(STORAGE_LAYOUT_V2_COPY_MARKER, 'utf8'));
    return marker?.copyVerified === true
      && Number(marker?.layoutVersion) === 2
      && sameStoragePath(marker?.targetRuntimeRoot, STORAGE_LAYOUT_V2_RUNTIME_DIR)
      && sameStoragePath(marker?.targetWorkspaceRoot, STORAGE_LAYOUT_V2_WORKSPACE_DIR);
  } catch {
    return false;
  }
}

function refreshStorageLayoutState() {
  STORAGE_LAYOUT_V2_ACTIVE = isStorageLayoutV2Ready();
  RUNTIME_STATE_DIR = STORAGE_LAYOUT_V2_ACTIVE ? STORAGE_LAYOUT_V2_RUNTIME_DIR : LEGACY_RUNTIME_STATE_DIR;
  RUNTIME_CONFIG_DIR = STORAGE_LAYOUT_V2_ACTIVE ? path.join(RUNTIME_STATE_DIR, 'config') : LEGACY_RUNTIME_STATE_DIR;
  RUNTIME_CONFIG_FILE = path.join(RUNTIME_CONFIG_DIR, 'config.json');
  CANONICAL_UPDATE_CONFIG_DIR = RUNTIME_STATE_DIR;
  GATEWAY_PORT_STATE_FILE = path.join(RUNTIME_STATE_DIR, 'electron-gateway-port.json');
}

function runStorageLayoutV2Migration() {
  if (isStorageLayoutV2Ready()) return true;
  // Layout v2 activation is intentionally not automatic yet: no production
  // path writes the ready-to-activate marker. Copying a large live profile at
  // every desktop boot only delays startup and can never switch readers. Keep
  // the verified migration available as an explicit maintenance operation.
  if (String(process.env.PROMETHEUS_STORAGE_MIGRATION_AUTO || '').trim() !== '1') return false;
  // Never skip on the marker alone (#259): legacy readers stay authoritative and
  // keep writing, so the CLI's --if-stale check compares the marker's source
  // fingerprint against the live legacy tree and refreshes the copy when it moved.
  try {
    const commonArgs = ['--execute', '--if-stale', '--app-data', USER_DATA_DIR, '--migration-id', 'desktop-auto-v2'];
    const env = { ...process.env, PROMETHEUS_DATA_DIR: USER_DATA_DIR };
    if (IS_PACKAGED_RUNTIME) {
      const migrationEntry = path.join(getPackagedAppRoot(), 'dist', 'runtime', 'storage-migration-cli.js');
      if (!fs.existsSync(migrationEntry)) throw new Error(`Storage migration entry is missing: ${migrationEntry}`);
      const migrationNode = resolvePackagedGatewayNode();
      execFileSync(migrationNode.command, [migrationEntry, ...commonArgs], {
        cwd: getGatewayWorkingDirectory(),
        env: { ...env, ...(migrationNode.electronRunAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
      });
    } else {
      const tsxCli = path.join(APP_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const migrationEntry = path.join(APP_ROOT, 'src', 'runtime', 'storage-migration-cli.ts');
      const sourceNode = resolveSourceGatewayNode();
      execFileSync(sourceNode, [tsxCli, migrationEntry, ...commonArgs], {
        cwd: APP_ROOT,
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
      });
    }
    if (isStorageLayoutV2Ready()) return true;
    if (isStorageLayoutV2CopyVerified()) {
      console.log('[StorageMigration] Canonical copy verified; live activation remains deferred and legacy readers remain active.');
      return false;
    }
    throw new Error('canonical copy-verification marker was not produced');
  } catch (error) {
    console.warn('[StorageMigration] Canonical copy verification failed; continuing on legacy state:', error?.message || error);
    return false;
  }
}

refreshStorageLayoutState();
const AUTO_GATEWAY_PORT_MIN = 20_000;
const AUTO_GATEWAY_PORT_MAX = 45_000;
const AUTO_GATEWAY_PORT_ATTEMPTS = 512;

// The shared updater protocol is compiled into dist for packaged builds. A
// missing module is a fail-safe condition: the app can run, but it cannot
// install an update or fall back to git/npm.
let canonicalUpdaterApi = null;
try {
  const canonicalPath = path.join(APP_ROOT, 'dist', 'update', 'canonical-updater.js');
  if (fs.existsSync(canonicalPath)) canonicalUpdaterApi = require(canonicalPath);
} catch (error) {
  console.error('[Updater] Canonical updater unavailable; updates disabled:', error && error.message ? error.message : error);
}

function readUpdaterSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(UPDATER_SETTINGS_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return normalizeUpdaterSettings();
    // Automatic updates are opt-out. Treat malformed/old settings as the
    // default so an interrupted write cannot silently disable updates.
    return normalizeUpdaterSettings(parsed);
  } catch {
    return normalizeUpdaterSettings();
  }
}

function persistUpdaterSettings() {
  const tempPath = `${UPDATER_SETTINGS_FILE}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify({ autoUpdateEnabled, updateChannel }, null, 2), 'utf8');
    fs.renameSync(tempPath, UPDATER_SETTINGS_FILE);
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    console.error('[Updater] Could not persist settings:', error.message);
  }
}

const initialUpdaterSettings = readUpdaterSettings();
let autoUpdateEnabled = !EDITION.isolated && initialUpdaterSettings.autoUpdateEnabled;
let updateChannel = initialUpdaterSettings.updateChannel;

function needsDependencySetup() {
  if (IS_PACKAGED_RUNTIME) return false;
  try {
    const stamp = fs.readFileSync(SETUP_STAMP_FILE, 'utf-8').trim();
    return stamp !== CURRENT_VERSION;
  } catch {
    return true; // no stamp = first run
  }
}

function markSetupComplete() {
  fs.writeFileSync(SETUP_STAMP_FILE, CURRENT_VERSION, 'utf-8');
}

// ─── Dep packages to verify ────────────────────────────────────────────────
const DOC_PACKAGES = ['mammoth', 'docx', 'pdf-parse', 'xlsx'];
const NM = path.join(APP_ROOT, 'node_modules');

function isInstalled(pkg) {
  try {
    require.resolve(path.join(NM, pkg, 'package.json'));
    return true;
  } catch {
    return false;
  }
}

function getMissingPackages() {
  return DOC_PACKAGES.filter(p => !isInstalled(p));
}

// ─── Auto-Updater ──────────────────────────────────────────────────────────
// Only active in packaged public builds — skip entirely in dev mode.
let autoUpdater = null;
if (IS_PACKAGED_RUNTIME && IS_PUBLIC_BUILD && !EDITION.isolated) {
  try {
    autoUpdater = require('electron-updater').autoUpdater;
    // Checks are allowed according to the preference, but downloads and
    // installation are never implicit. The canonical backup/drain flow below
    // is the only path allowed to call downloadUpdate or quitAndInstall.
    autoUpdater.autoDownload    = false;
    // Installation is never implicit. A user-confirmed request must pass the
    // canonical backup/drain flow below before quitAndInstall is called.
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.autoRunAppAfterInstall = true;
    // applyUpdaterPreferences below restores the persisted Stable/Beta choice.
    autoUpdater.allowDowngrade = false;
    // Public Windows packages are intentionally unsigned in this
    // distribution. The canonical updater still requires an explicit user
    // confirmation, a protected state backup, release validation, and a
    // matching SHA-512 digest before installation.
    autoUpdater.verifyUpdateCodeSignature = false;
    applyUpdaterPreferences();
    autoUpdater.setFeedURL?.({ provider: 'github', owner: 'XposeMarket', repo: 'prometheus-releases' });
    autoUpdater.logger          = null;   // suppress console noise; surface via events only
  } catch (e) {
    console.error('[Updater] electron-updater not available:', e.message);
  }
}

// ─── State ─────────────────────────────────────────────────────────────────
let mainWindow          = null;
let gatewayProcess      = null;
let nativeBrowserRpcServer = null;
let nativeBrowserRpcPort = 0;
let isQuitting          = false;
let desktopStartupComplete = false;
let gatewayShuttingDown = false;
let availableUpdate     = null;  // holds UpdateInfo before a download begins
let pendingUpdate       = null;  // holds UpdateInfo once a release is downloaded
let updaterStatus       = autoUpdater ? 'idle' : 'unsupported';
let updaterMessage      = autoUpdater ? '' : 'Updates are available only in packaged public builds.';
let updaterChecking     = false;
let updaterInstalling   = false;
let updaterProgress     = 0;
let canonicalUpdatePromise = null;
let canonicalUpdateWatcher = null;
let canonicalUpdateLock = null;
let canonicalUpdatePendingValidation = null;
let updaterReleaseValidated = false;
let updaterSha512Verified = false;
let updaterStateBackupCreated = false;
let updaterRestartValidated = false;
let updaterBackupId = '';
let updaterInstallerPath = '';
let isGatewayRestarting = false;
// Gateway asks for a full app relaunch (electron/ changed or supervisor-scope restart).
const GATEWAY_APP_RELAUNCH_EXIT_CODE = 43;
// Fallback app start stamp when process.getCreationTime() is unavailable.
const ELECTRON_MAIN_LOADED_AT = Date.now();
// Desktop launch timeline: milliseconds since the Electron process was
// created, written to gateway.log as `[main][startup]` lines so a slow launch
// can be split into Electron, supervisor, gateway and renderer phases.
const ELECTRON_PROCESS_CREATED_AT = Math.round(Number(process.getCreationTime?.()) || ELECTRON_MAIN_LOADED_AT);
const desktopStartupMarks = [];
function desktopStartupMark(label) {
  const atMs = Date.now() - ELECTRON_PROCESS_CREATED_AT;
  desktopStartupMarks.push({ label, atMs });
  try { writeGatewayLog(`[main][startup] +${atMs}ms ${label}\n`); } catch {}
}
const NATIVE_BROWSER_RPC_TOKEN = crypto.randomBytes(32).toString('hex');
const PAIRING_ADMIN_TOKEN = crypto.randomBytes(32).toString('hex');
// PR821 F3: owner proof for /api/secure-access mutations. Held only by the owner
// window session as an HttpOnly cookie; the gateway captures and scrubs it from
// env at boot (src/security/secure-access-owner.ts) so tool children never see it.
const SECURE_ACCESS_OWNER_TOKEN = crypto.randomBytes(32).toString('hex');
async function installSecureAccessOwnerCookie(win) {
  try {
    if (!win || win.isDestroyed()) return;
    require('./plugin-owner-transport').install(win, GATEWAY_URL, SECURE_ACCESS_OWNER_TOKEN);
    await win.webContents.session.cookies.set({
      url: GATEWAY_URL, name: 'prom_sa_owner', value: SECURE_ACCESS_OWNER_TOKEN,
      httpOnly: true, secure: false, sameSite: 'strict', path: '/api/secure-access',
    });
  } catch (err) {
    // Fail closed: without the cookie, protected card writes return OWNER_SURFACE_REQUIRED.
    try { writeGatewayLog(`[main] secure-access owner cookie not set: ${err && err.message ? err.message : err}\n`); } catch {}
  }
}
const NATIVE_BROWSER_EMPTY_BOUNDS = { x: 0, y: 0, width: 0, height: 0 };

function restoreMainWindow() {
  // Native browser automation can keep hidden host windows (and the gateway)
  // alive after the main window closes, so window-all-closed never fires.
  // Reopen only after startup has selected and readied this instance's gateway.
  if (!desktopStartupComplete || isQuitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// A desktop gateway owns the user-data directory, connector sessions, and
// runtime status snapshots. Starting a second Electron process against that
// same directory creates two gateways that overwrite each other's heartbeat
// files and compete for single-consumer integrations (for example Telegram),
// which presents as a reconnecting app and can leave orphaned child shells.
// Separate instances remain possible by setting a different
// PROMETHEUS_ELECTRON_DATA_DIR before launching the app.
const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', restoreMainWindow);
  app.on('activate', restoreMainWindow);
}

function normalizeTitlebarColor(value, fallback) {
  const color = String(value || '').trim();
  if (!color || color.length > 96 || /[;{}'"`]/.test(color)) return fallback;
  if (/^#[0-9a-f]{3,8}$/i.test(color)) return color;
  if (/^(?:rgba?|hsla?)\([0-9.%\s,+\-/]+\)$/i.test(color)) return color;
  return fallback;
}

function setElectronTitlebarTheme(options = {}) {
  if (process.platform === 'darwin' || !mainWindow || mainWindow.isDestroyed()) return false;
  if (typeof mainWindow.setTitleBarOverlay !== 'function') return false;
  try {
    mainWindow.setTitleBarOverlay({
      color: normalizeTitlebarColor(options?.color, DEFAULT_TITLEBAR_COLOR),
      symbolColor: normalizeTitlebarColor(options?.symbolColor, DEFAULT_TITLEBAR_SYMBOL_COLOR),
      height: ELECTRON_TITLEBAR_HEIGHT,
    });
    return true;
  } catch (error) {
    writeGatewayLog(`[main] Could not update titlebar theme: ${error && error.message ? error.message : error}\n`);
    return false;
  }
}

function getUpdaterState(extra = {}) {
  return {
    supported: !!autoUpdater && !!canonicalUpdaterApi && IS_PACKAGED_RUNTIME && IS_PUBLIC_BUILD,
    autoUpdateEnabled,
    updateChannel,
    desktopEdition: EDITION.channel,
    currentVersion: CURRENT_VERSION,
    status: updaterStatus,
    message: updaterStatus === 'error' && canonicalUpdaterApi?.sanitizeUpdateError
      ? canonicalUpdaterApi.sanitizeUpdateError(updaterMessage)
      : updaterMessage,
    progress: updaterProgress,
    version: (pendingUpdate || availableUpdate)?.version || '',
    releaseName: (pendingUpdate || availableUpdate)?.releaseName || '',
    releaseNotes: typeof (pendingUpdate || availableUpdate)?.releaseNotes === 'string'
      ? (pendingUpdate || availableUpdate).releaseNotes
      : '',
    ...extra,
  };
}

function updaterCanonicalPhase() {
  const allowed = new Set([
    'unsupported', 'idle', 'checking', 'available', 'downloading', 'ready',
    'preparing', 'installing', 'relaunching', 'validated', 'busy', 'error',
  ]);
  return allowed.has(updaterStatus) ? updaterStatus : 'error';
}

function writeCanonicalUpdaterStatus(extra = {}) {
  if (!canonicalUpdaterApi?.writeCanonicalUpdateStatus) return;
  const info = pendingUpdate || availableUpdate || {};
  try {
    canonicalUpdaterApi.writeCanonicalUpdateStatus(CANONICAL_UPDATE_CONFIG_DIR, {
      supported: !!autoUpdater && IS_PACKAGED_RUNTIME && IS_PUBLIC_BUILD,
      phase: updaterCanonicalPhase(),
      currentVersion: CURRENT_VERSION,
      targetVersion: String(extra.version || info.version || ''),
      message: canonicalUpdaterApi.sanitizeUpdateError
        ? canonicalUpdaterApi.sanitizeUpdateError(updaterMessage)
        : String(updaterMessage || '').slice(0, 500),
      progress: updaterProgress,
      requestId: String(extra.requestId || '').trim() || undefined,
      source: String(extra.source || '').trim() || undefined,
      backupId: updaterBackupId || undefined,
      recoveryAvailable: extra.recoveryAvailable === true || updaterStateBackupCreated,
      releaseValidated: updaterReleaseValidated,
      sha512Verified: updaterSha512Verified,
      stateBackupCreated: updaterStateBackupCreated,
      restartValidated: updaterRestartValidated,
      errorCode: String(extra.errorCode || '').trim() || undefined,
    });
  } catch (error) {
    writeGatewayLog(`[main] Could not write canonical updater status: ${error && error.message ? error.message : error}\n`);
  }
}

function validatePrometheusRelease(info) {
  if (!canonicalUpdaterApi?.validateReleaseInfo) {
    return { ok: false, message: 'The canonical release validator is unavailable; update is blocked.' };
  }
  if (!isReleaseInChannel(info, updateChannel)) {
    return { ok: false, message: 'This release is not available on the selected Stable channel.' };
  }
  return canonicalUpdaterApi.validateReleaseInfo(CURRENT_VERSION, info || {});
}

function getReleaseDigest(info) {
  return String(info?.sha512 || info?.files?.find?.((file) => file?.sha512)?.sha512 || '').trim();
}

async function verifyDownloadedRelease(info) {
  const digest = getReleaseDigest(info);
  if (!digest) throw new Error('Downloaded release has no SHA-512 digest.');
  const candidate = String(updaterInstallerPath || info?.downloadedFile || info?.path || '').trim();
  if (!candidate || !fs.existsSync(candidate) || !canonicalUpdaterApi?.verifyFileSha512) {
    throw new Error('Downloaded release path is unavailable for SHA-512 verification.');
  }
  const verified = await canonicalUpdaterApi.verifyFileSha512(candidate, digest);
  if (!verified) throw new Error('Downloaded release SHA-512 verification failed.');
  updaterSha512Verified = true;
  return true;
}

function isCanonicalPathWithin(parentPath, candidatePath) {
  const parent = path.resolve(parentPath);
  const candidate = path.resolve(candidatePath);
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function getCanonicalStateRoots(requestRoots = []) {
  if (!canonicalUpdaterApi?.collectUserStateRoots) return [];
  let config = {};
  try {
    const configPath = RUNTIME_CONFIG_FILE;
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object') config = parsed;
  } catch {}
  const standard = canonicalUpdaterApi.collectUserStateRoots(USER_DATA_DIR, config, []);
  const requested = Array.isArray(requestRoots) ? requestRoots : [];
  const roots = [...standard, ...requested];
  const seen = new Set();
  return roots.filter((root) => {
    const rawPath = String(root?.path || '').trim();
    if (!rawPath) return false;
    const candidate = path.resolve(rawPath);
    if (candidate === path.parse(candidate).root) return false;
    if (isCanonicalPathWithin(path.join(CANONICAL_UPDATE_CONFIG_DIR, 'updates'), candidate)) return false;
    const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((root) => ({
    label: String(root?.label || 'configured').slice(0, 80),
    path: path.resolve(String(root.path).trim()),
  }));
}

function encryptBackupManifest(plaintext) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('OS-backed encryption is unavailable; protected update backup cannot be created.');
  }
  return safeStorage.encryptString(String(plaintext || ''));
}

function protectBackupDirectory(backupDir) {
  const resolved = path.resolve(backupDir);
  if (process.platform === 'win32') {
    const username = String(process.env.USERNAME || '').trim();
    if (!username) throw new Error('The current Windows user could not be resolved for backup protection.');
    execFileSync('icacls.exe', [
      resolved,
      '/inheritance:r',
      '/grant:r', `${username}:(OI)(CI)F`,
      '/T',
      '/C',
    ], { stdio: 'ignore', windowsHide: true, timeout: 15_000 });
    return;
  }
  fs.chmodSync(resolved, 0o700);
}

function requestLocalJson(method, pathname, payload = null, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const body = payload == null ? '' : JSON.stringify(payload);
    const headers = { Connection: 'close' };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port: gatewayPort,
      path: pathname,
      method,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (raw.length < 100_000) raw += chunk; });
      res.on('end', () => {
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch {}
        if (Number(res.statusCode || 0) < 200 || Number(res.statusCode || 0) >= 300) {
          const error = new Error(String(parsed?.error || `Local Prometheus request failed (${res.statusCode || 0}).`));
          error.statusCode = res.statusCode;
          reject(error);
          return;
        }
        resolve(parsed);
      });
    });
    req.once('timeout', () => req.destroy(new Error('The Prometheus gateway did not respond in time.')));
    req.once('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function requestUpdateDrain() {
  const result = await requestLocalJson('POST', '/api/internal/update-drain', null, 10_000);
  if (!result?.ok || !result?.preflight?.ready) {
    const reasons = Array.isArray(result?.preflight?.reasons) ? result.preflight.reasons.join(', ') : 'pending work';
    throw new Error(`Update is blocked until Prometheus is idle and durable writes are drained (${reasons}).`);
  }
  return result;
}

function sendUpdaterState(extra = {}) {
  if (updaterStatus === 'error' && canonicalUpdaterApi?.sanitizeUpdateError) {
    updaterMessage = canonicalUpdaterApi.sanitizeUpdateError(updaterMessage);
  }
  const state = getUpdaterState(extra);
  writeCanonicalUpdaterStatus(extra);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('updater-state', state); } catch {}
  }
  return state;
}

function applyUpdaterPreferences() {
  if (!autoUpdater) return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  applyUpdateChannelPreferences(autoUpdater, updateChannel, CURRENT_VERSION);
}

function updateBusyState(source = 'manual') {
  updaterStatus = 'busy';
  updaterMessage = 'Another Prometheus update operation is already in progress.';
  return sendUpdaterState({ source, errorCode: 'busy' });
}

function runLocalCanonicalUpdateOperation(source, operation) {
  if (!autoUpdater || !canonicalUpdaterApi?.acquireUpdateLock) {
    return Promise.resolve().then(operation);
  }
  if (canonicalUpdatePromise || canonicalUpdateLock) {
    return Promise.resolve(updateBusyState(source));
  }
  const lock = canonicalUpdaterApi.acquireUpdateLock(CANONICAL_UPDATE_CONFIG_DIR, `electron-main-${source}`);
  if (!lock) return Promise.resolve(updateBusyState(source));
  canonicalUpdateLock = lock;
  canonicalUpdatePromise = Promise.resolve()
    .then(operation)
    .finally(() => {
      try { lock.release(); } catch {}
      if (canonicalUpdateLock === lock) canonicalUpdateLock = null;
      canonicalUpdatePromise = null;
    });
  return canonicalUpdatePromise;
}

async function downloadPrometheusUpdate(source = 'manual', lockHeld = false) {
  if (!autoUpdater) {
    updaterStatus = 'unsupported';
    updaterMessage = 'Updates are available only in packaged public builds.';
    return sendUpdaterState({ source });
  }
  if (updaterInstalling) return sendUpdaterState({ source });
  if (pendingUpdate) {
    updaterStatus = 'ready';
    updaterMessage = 'Update downloaded and ready for your explicit confirmation.';
    return sendUpdaterState({ source });
  }
  if (!availableUpdate) return checkForPrometheusUpdates(source, lockHeld);

  const releaseCheck = validatePrometheusRelease(availableUpdate);
  if (!releaseCheck.ok) {
    updaterStatus = 'error';
    updaterMessage = releaseCheck.message;
    return sendUpdaterState({ source, errorCode: 'release_validation_failed' });
  }
  updaterStatus = 'downloading';
  updaterMessage = `Downloading Prometheus ${availableUpdate.version || 'update'}...`;
  updaterProgress = 0;
  sendUpdaterState({ source });
  try {
    const downloaded = await autoUpdater.downloadUpdate();
    const paths = Array.isArray(downloaded) ? downloaded : [];
    updaterInstallerPath = paths.find((candidate) => typeof candidate === 'string' && fs.existsSync(candidate)) || updaterInstallerPath;
    // A channel can change while a download is in flight. Never promote that
    // old-channel artifact to ready; the next manual check uses the new feed.
    const downloadedRelease = pendingUpdate || availableUpdate;
    const downloadedCheck = validatePrometheusRelease(downloadedRelease);
    if (!downloadedCheck.ok) throw new Error(downloadedCheck.message);
    await verifyDownloadedRelease(downloadedRelease);
    pendingUpdate = pendingUpdate || availableUpdate;
    updaterStatus = 'ready';
    updaterMessage = 'Update downloaded and ready for your explicit confirmation.';
    updaterProgress = 100;
    if (mainWindow && !mainWindow.isDestroyed()) {
      const info = pendingUpdate || availableUpdate || {};
      mainWindow.webContents.send('update-ready', {
        version: info.version,
        releaseName: info.releaseName || `v${info.version}`,
        releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : '',
      });
    }
    return sendUpdaterState({ source });
  } catch (error) {
    updaterStatus = 'error';
    updaterMessage = canonicalUpdaterApi?.sanitizeUpdateError
      ? canonicalUpdaterApi.sanitizeUpdateError(error)
      : 'Update download failed.';
    console.error('[Updater] downloadUpdate failed:', updaterMessage);
    return sendUpdaterState({ source });
  }
}

async function setUpdateChannel(channel) {
  if (EDITION.isolated) throw new Error('Preview editions cannot switch public update feeds.');
  const requested = String(channel || '').trim().toLowerCase();
  if (!UPDATE_CHANNELS.has(requested)) {
    throw new Error('Update channel must be Stable or Beta.');
  }
  updateChannel = requested;
  persistUpdaterSettings();
  applyUpdaterPreferences();
  availableUpdate = null;
  pendingUpdate = null;
  updaterProgress = 0;
  updaterStatus = autoUpdater ? 'idle' : 'unsupported';
  updaterMessage = autoUpdater
    ? `Update channel set to ${updateChannel === 'beta' ? 'Beta' : 'Stable'}.`
    : 'Updates are available only in packaged public builds.';
  if (autoUpdater && autoUpdateEnabled) {
    return runLocalCanonicalUpdateOperation('channel-change', () => checkForPrometheusUpdates('settings', true));
  }
  return sendUpdaterState({ source: 'settings' });
}

async function setAutoUpdateEnabled(enabled) {
  if (EDITION.isolated) throw new Error('Preview editions are updated manually.');
  autoUpdateEnabled = enabled === true;
  persistUpdaterSettings();
  applyUpdaterPreferences();

  if (!autoUpdater) {
    updaterStatus = 'unsupported';
    updaterMessage = 'Updates are available only in packaged public builds.';
    return sendUpdaterState({ source: 'settings' });
  }

  if (!autoUpdateEnabled && !pendingUpdate && !availableUpdate && updaterStatus === 'idle') {
    updaterMessage = 'Automatic updates are off. Use Check for updates when you want to look.';
  }
  if (autoUpdateEnabled && !pendingUpdate) {
    return runLocalCanonicalUpdateOperation('settings-check', () => checkForPrometheusUpdates('settings', true));
  }
  return sendUpdaterState({ source: 'settings' });
}

async function checkForPrometheusUpdates(source = 'manual', lockHeld = false) {
  if (!autoUpdater) {
    updaterStatus = 'unsupported';
    updaterMessage = 'Updates are available only in packaged public builds.';
    return sendUpdaterState({ source });
  }
  if (updaterInstalling) return sendUpdaterState({ source });
  if (pendingUpdate) {
    updaterStatus = 'ready';
    updaterMessage = 'Update downloaded and ready for your explicit confirmation.';
    return sendUpdaterState({ source });
  }
  if (updaterChecking) return sendUpdaterState({ source });

  updaterChecking = true;
  updaterStatus = 'checking';
  updaterMessage = 'Checking for the latest Prometheus release...';
  updaterProgress = 0;
  sendUpdaterState({ source });

  try {
    const result = await autoUpdater.checkForUpdates();
    // electron-updater emits update-not-available/update-available for the
    // authoritative result. Only use the return value as a fallback when no
    // event changed the state (some provider versions return null in dev QA).
    if (!result || !result.updateInfo) {
      updaterStatus = 'idle';
      updaterMessage = 'Prometheus is up to date.';
      return sendUpdaterState({ source });
    }
    return sendUpdaterState({ source });
  } catch (e) {
    updaterStatus = 'error';
    updaterMessage = canonicalUpdaterApi?.sanitizeUpdateError
      ? canonicalUpdaterApi.sanitizeUpdateError(e)
      : 'Update check failed.';
    console.error('[Updater] checkForUpdates failed:', updaterMessage);
    return sendUpdaterState({ source });
  } finally {
    updaterChecking = false;
  }
}

// ─── Native in-house browser: profile/session/tab view registry ─────────────
// Each "profile" is an isolated, on-disk Electron session partition (its own
// cookies/logins), analogous to Prometheus' per-agent Chrome debug profiles.
//   - The main chat uses the "main" profile by default.
//   - Subagents/other owners can either share the main profile or get their own,
//     so two agents driving two accounts never clash over one logged-in session.
// Only ONE tab view is "presented" (positioned + visible) in the canvas at a
// time. Other tabs/profiles stay detached from the window but remain alive for
// background automation (DOM snapshot / run-js).
const NATIVE_BROWSER_DEFAULT_PROFILE = 'main';
const nativeBrowserViews = new Map();      // `${profileKey}::${tabId}` -> WebContentsView/BrowserView
const nativeBrowserSessionPartitions = new Map(); // sessionId -> partition
const nativeBrowserSessionTabs = new Map(); // `${sessionId}::${profileKey}` -> { partition, tabIds, activeTabId }
const nativeBrowserProfileSessions = new Map(); // imported profile id -> Electron Session
const nativeBrowserAutomationHosts = new Map(); // tab registry key -> hidden, non-focusable host
const nativeBrowserActiveInputs = new Map(); // tab key -> AbortController; reject concurrent input
const NATIVE_BROWSER_AUTOMATION_SIZE = { width: 1280, height: 800 };
// Hidden tabs lay out at the size of the user's browser panel (the last one
// shown), so a page an agent worked on looks the same when the user opens it.
// A panel narrower than this keeps the desktop default instead of forcing
// phone layouts on every agent tab; browser_session(action:"viewport") sets
// an exact size.
const NATIVE_BROWSER_PANEL_SYNC_MIN = { width: 800, height: 500 };
let nativeLastPanelSize = null;
const nativeBrowserViewportOverrides = new Map(); // tab key -> { metrics, zoom } (native-browser-viewport.js)
// Activity leases (native-browser-leases.js): a hidden tab renders while an
// action runs plus a warm grace period. Up to MAX tabs at once; more wait in
// a queue for LEASE_WAIT_MS instead of failing.
const NATIVE_BROWSER_LEASE_MS = 12000;
const NATIVE_BROWSER_MAX_LEASES = 4;
const NATIVE_BROWSER_LEASE_WAIT_MS = 8000;
// Page-bound work (scripts, input) reports a busy page after this long, well
// before the gateway's own RPC timeout, so the agent learns what went wrong.
const NATIVE_BROWSER_PAGE_TIMEOUT_MS = 10000;
// open/navigate return after this long with "still loading" instead of failing.
const NATIVE_BROWSER_LOAD_BUDGET_MS = 15000;
const nativeBrowserLeases = createNativeBrowserLeaseManager({
  max: NATIVE_BROWSER_MAX_LEASES,
  graceMs: NATIVE_BROWSER_LEASE_MS,
  waitMs: NATIVE_BROWSER_LEASE_WAIT_MS,
  keyOf: (view) => { const meta = nativeViewMeta(view); return nativeTabKey(meta.partition, meta.tabId); },
  activate: (view) => activateNativeBrowserLease(view),
  deactivate: (view) => deactivateNativeBrowserLease(view),
});
// Diagnostics are kept with the native WebContents rather than in the
// gateway. That makes screenshots/console/network reads survive a gateway
// restart or a lost in-memory session mapping.
const nativeBrowserNetworkSessions = new Map(); // partition -> { session, completed, error }
let nativeBrowserTabSequence = 0;
let presentedNativePartition = '';         // partition currently shown in the canvas
let presentedNativeTabId = '';             // tab currently shown in the canvas
const NATIVE_BROWSER_RESOURCE_SAMPLE_INTERVAL_MS = 10_000;
const NATIVE_BROWSER_RESOURCE_QUERY_TIMEOUT_MS = 750;
const NATIVE_BROWSER_RESOURCE_LOG_INTERVAL_MS = 60_000;
// Hidden tabs repeat an unchanged pressure line this often instead of every minute.
const NATIVE_BROWSER_RESOURCE_HIDDEN_LOG_INTERVAL_MS = 30 * 60_000;
// Hidden tabs untouched for this long are closed. PROMETHEUS_NATIVE_BROWSER_IDLE_CLOSE_HOURS=0 disables it.
const NATIVE_BROWSER_IDLE_CLOSE_MS = resolveNativeBrowserIdleCloseMs(process.env.PROMETHEUS_NATIVE_BROWSER_IDLE_CLOSE_HOURS);
// Memory guardrails (native-browser-memory.js): hidden tabs SLEEP (renderer
// freed; URL and title kept; reloaded when selected or used) when idle, over
// the awake-tab caps or under memory pressure. The gateway pushes the user's
// settings (awake tabs per chat, ad blocking) with /policy.
let nativeBrowserMemoryPolicy = resolveNativeBrowserMemoryPolicy({ closeAfterMs: NATIVE_BROWSER_IDLE_CLOSE_MS }, process.env, os.totalmem());
const nativeBrowserSleepingTabs = new Map(); // tab key -> { sessionId, partition, tabId, url, title, lastActivityAt, sleptAt, reason }
const nativeBrowserTabNotes = new Map();     // sessionId -> lines reported in that session's next RPC reply
const nativeAdBlocker = createNativeAdBlocker();
let nativeBrowserPolicyStamp = '';
// Site permissions (native-browser-permissions.js, plans/inapp-browser-permissions/PLAN.md):
// nothing sensitive is granted without the user's answer.
let nativeSitePermissionStore = null;
const nativeSitePermissions = () => (nativeSitePermissionStore ||= createSitePermissionStore(path.join(app.getPath('userData'), 'inapp-site-permissions.json')));
// Tracked by Session object, not profile name: a re-imported profile can get a
// new session under the same name, and it must get handlers too.
const nativePermissionSessions = new WeakSet();
let nativePermissionBrokerInstance = null;
// The tab is the one on screen in the browser panel (not a hidden/agent tab).
const nativeTabOnScreen = (meta) => !!(meta && meta.partition === presentedNativePartition && meta.tabId === presentedNativeTabId
  && nativeBrowserState.attached && nativeBrowserState.visible);
function nativePermissionBroker() {
  if (nativePermissionBrokerInstance) return nativePermissionBrokerInstance;
  nativePermissionBrokerInstance = createNativePermissionBroker({
    store: nativeSitePermissions(),
    onChange: ({ type, request }) => {
      if (type === 'pending') {
        noteNativeTab(request.sessionId, `${request.text}. The user has been asked (a bar above the page and a card in this chat). It stays blocked unless they allow it; agents cannot answer it.`);
      } else {
        const how = request.reason === 'timeout' ? 'blocked: no answer in time'
          : request.reason === 'tab-closed' ? 'blocked: the tab closed or left the page'
          : request.granted ? `allowed by the user${request.reason === 'user:allow-always' ? ' (remembered for this site)' : ' (this time)'}` : 'blocked by the user (remembered for this site)';
        noteNativeTab(request.sessionId, `Site permission: ${request.text}: ${how}.`);
      }
      if (request.partition === presentedNativePartition && request.tabId === presentedNativeTabId) broadcastNativeBrowserState();
    },
  });
  return nativePermissionBrokerInstance;
}
// Origin of who is asking: an http(s) origin, or for blob: (and other) URLs the origin they were made under; '' when opaque.
function requesterOrigin(url) {
  const direct = webOrigin(url);
  if (direct) return direct;
  try { return webOrigin(new URL(String(url || '')).origin); } catch { return ''; }
}


// Installed on each in-app session before its first page loads.
function ensureNativeBrowserPermissionHandlers(networkSession, partitionName) {
  if (!networkSession) return;
  if (nativePermissionSessions.has(networkSession)) return;
  nativePermissionSessions.add(networkSession);
  const partition = String(partitionName || '').trim() || 'default';
  try {
    networkSession.setPermissionRequestHandler((wc, permission, callback, details = {}) => {
      let settled = false;
      const reply = (granted) => { if (!settled) { settled = true; try { callback(granted === true); } catch {} } };
      try {
        const cls = classifyNativePermission(permission);
        if (cls !== 'ask') return reply(cls === 'allow');
        const target = getNativeViewByWebContentsId(wc?.id);
        let topUrl = '';
        try { topUrl = wc?.getURL?.() || ''; } catch {}
        const origin = webOrigin(topUrl);
        // Not an in-app tab, or not a web page (file:, data:, about:): fail closed.
        if (!target || !origin) return reply(false);
        const meta = nativeViewMeta(target);
        const requester = requesterOrigin(details.requestingUrl);
        // A child frame counts as a frame even when its URL is not http(s) (data:, about:srcdoc, sandboxed, blob:).
        const fromFrame = details.isMainFrame === false && requester !== origin ? (requester || 'an embedded frame') : '';
        const decision = nativePermissionBroker().request({
          partition, origin, kinds: nativePermissionKinds(permission, details),
          sessionId: String(meta.sessionId || ''), tabId: String(meta.tabId || ''),
          fromFrame,
          onScreen: nativeTabOnScreen(meta),
        }, reply);
        if (decision === 'deny-cap') noteNativeTab(meta.sessionId, 'Too many permission requests are waiting on this tab; a new one was denied.');
      } catch (error) {
        writeGatewayLog(`[main][site-permissions] request failed: ${error?.message || error}\n`);
        reply(false);
      }
    });
    // Checks (navigator.permissions.query) only report what was allowed; they never grant.
    networkSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details = {}) => {
      let topUrl = '';
      try { topUrl = wc?.getURL?.() || ''; } catch {}
      const origin = webOrigin(topUrl) || webOrigin(details.embeddingOrigin) || webOrigin(requestingOrigin);
      const target = wc ? getNativeViewByWebContentsId(wc.id) : null;
      // A frame of another site asking never reads the page's remembered allow.
      return decideNativePermissionCheck({ store: nativeSitePermissions(), partition, origin, permission, mediaType: details.mediaType,
        requestingOrigin, onScreen: target ? nativeTabOnScreen(nativeViewMeta(target)) : false });
    });
    // No device chooser exists: HID / serial / USB pick nothing and are never granted.
    networkSession.setDevicePermissionHandler?.(() => false);
    // No screen picker either: screen capture is refused explicitly, so a
    // future Electron default can never open it up.
    networkSession.setDisplayMediaRequestHandler?.((_request, cb) => { try { cb({}); } catch {} });
    for (const name of ['select-hid-device', 'select-serial-port', 'select-usb-device']) {
      networkSession.on(name, (event, _details, callback) => { event.preventDefault(); try { callback(); } catch {} });
    }
  } catch (error) {
    writeGatewayLog(`[main][site-permissions] could not install handlers for ${partition}: ${error?.message || error}\n`);
  }
}
let nativeBrowserMemoryCheckTimer = null;
let nativeBrowserMemoryEnforcing = false;
const NATIVE_BROWSER_RESOURCE_MAX_VIEWS_PER_SAMPLE = 16;
let nativeBrowserResourceTimer = null;
let nativeBrowserResourceSampleInFlight = false;
const nativeBrowserState = {
  available: false,
  attached: false,
  visible: false,
  sessionId: '',
  profile: '',
  profileLabel: 'Prometheus in-house browser',
  partition: '',
  activeTabId: '',
  tabs: [],
  url: 'about:blank',
  title: '',
  loading: false,
  bounds: { ...NATIVE_BROWSER_EMPTY_BOUNDS },
  lastError: '',
};

// ─── Setup Splash Screen ───────────────────────────────────────────────────
// Shown during first-run dependency installation.
// Supports live status updates via loadURL data: refresh.
function createSetupWindow() {
  const win = new BrowserWindow({
    width:           480,
    height:          340,
    frame:           false,
    resizable:       false,
    center:          true,
    icon:            ICON_IMAGE.isEmpty() ? ICON_PATH : ICON_IMAGE,
    backgroundColor: '#0a0a0a',
    webPreferences:  { nodeIntegration: false },
  });
  renderSetupWindow(win, 'Checking dependencies…', []);
  return win;
}

function renderSetupWindow(win, statusLine, lines) {
  const listItems = lines.map(l =>
    `<div class="line ${l.ok ? 'ok' : l.fail ? 'fail' : 'pending'}">${escHtml(l.text)}</div>`
  ).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    *{margin:0;padding:0;box-sizing:border-box}
    body{background:#0a0a0a;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
      display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;gap:16px;user-select:none}
    h1{font-size:22px;font-weight:700;letter-spacing:.08em;
      background:linear-gradient(135deg,#f97316,#facc15);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
    .status{font-size:12px;color:#64748b;min-height:16px}
    .lines{width:320px;display:flex;flex-direction:column;gap:4px;min-height:80px}
    .line{font-size:12px;padding:3px 0;color:#64748b}
    .line.ok::before{content:'✓  ';color:#4ade80}
    .line.fail::before{content:'✗  ';color:#f43f5e}
    .line.pending::before{content:'·  ';color:#f97316}
    .spinner{width:28px;height:28px;border:2px solid #1e293b;border-top-color:#f97316;border-radius:50%;animation:spin .7s linear infinite}
    @keyframes spin{to{transform:rotate(360deg)}}
  </style></head><body>
    <div class="spinner"></div>
    <h1>PROMETHEUS</h1>
    <p class="status">${escHtml(statusLine)}</p>
    <div class="lines">${listItems}</div>
  </body></html>`;

  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ─── Dependency Installation ────────────────────────────────────────────────
async function runDependencySetup(setupWin) {
  const missing = getMissingPackages();

  if (!missing.length) {
    renderSetupWindow(setupWin, 'All packages present.', DOC_PACKAGES.map(p => ({ text: p, ok: true })));
    await sleep(600);
    markSetupComplete();
    return true;
  }

  const lines = DOC_PACKAGES.map(p => ({
    text: p,
    ok: isInstalled(p),
    fail: false,
    pending: !isInstalled(p),
  }));

  renderSetupWindow(setupWin, `Installing ${missing.length} package(s)…`, lines);
  await sleep(400); // let the window render

  let anyFailed = false;

  for (const pkg of missing) {
    const idx = lines.findIndex(l => l.text === pkg);
    lines[idx].pending = true;
    renderSetupWindow(setupWin, `Installing ${pkg}…`, lines);

    const ok = await installPackage(pkg);
    lines[idx].ok      = ok;
    lines[idx].fail    = !ok;
    lines[idx].pending = false;
    if (!ok) anyFailed = true;

    renderSetupWindow(setupWin, ok ? `Installed ${pkg}` : `Failed: ${pkg}`, lines);
    await sleep(200);
  }

  const finalStatus = anyFailed
    ? 'Some packages failed — document skills may be limited'
    : 'Setup complete.';
  renderSetupWindow(setupWin, finalStatus, lines);
  await sleep(anyFailed ? 2500 : 800);

  markSetupComplete();
  return !anyFailed;
}

function installPackage(pkg) {
  return new Promise((resolve) => {
    try {
      execSync(`npm install ${pkg} --save --prefer-offline --no-audit --no-fund`, {
        cwd: APP_ROOT, stdio: 'pipe',
      });
      resolve(true);
    } catch {
      try {
        execSync(`npm install ${pkg} --save --no-audit --no-fund`, {
          cwd: APP_ROOT, stdio: 'pipe',
        });
        resolve(true);
      } catch {
        resolve(false);
      }
    }
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ─── Port selection ─────────────────────────────────────────────────────────
// Electron owns the public relay for its lifetime. The relay port is selected
// once per Electron profile, persisted, and deliberately kept across worker
// restarts; the child gateway uses a separate loopback backend port. A second
// Electron profile can set PROMETHEUS_ELECTRON_DATA_DIR and receive its own
// public relay port without clashing with this instance.
function probeGatewayPortOnHost(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    let settled = false;
    const done = (available) => {
      if (settled) return;
      settled = true;
      resolve(available);
    };
    probe.once('error', () => done(false));
    probe.listen({ port, host, exclusive: true }, () => {
      probe.close(() => done(true));
    });
  });
}

// The gateway may bind loopback (fresh-install default) or 0.0.0.0 (saved host
// or "Allow access from other devices"). On Windows a loopback-only probe can
// succeed while a wildcard listener still owns the port, so the port is only
// free when both probes succeed.
async function isGatewayPortAvailable(port) {
  if (!(await probeGatewayPortOnHost(port, '127.0.0.1'))) return false;
  return probeGatewayPortOnHost(port, '0.0.0.0');
}

function readPersistedGatewayPort() {
  try {
    const parsed = JSON.parse(fs.readFileSync(GATEWAY_PORT_STATE_FILE, 'utf8'));
    return parseGatewayPort(parsed?.port);
  } catch {
    return null;
  }
}

function persistGatewayPort(port) {
  try {
    fs.mkdirSync(path.dirname(GATEWAY_PORT_STATE_FILE), { recursive: true });
    const temporaryPath = `${GATEWAY_PORT_STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify({ port, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    fs.renameSync(temporaryPath, GATEWAY_PORT_STATE_FILE);
  } catch (error) {
    writeGatewayLog(`[main] Could not persist selected gateway relay port: ${error?.message || error}\n`);
  }
}

async function selectAvailableGatewayPort() {
  const persistedPort = readPersistedGatewayPort();
  if (persistedPort && await isGatewayPortAvailable(persistedPort)) {
    writeGatewayLog(`[main] Reusing persisted gateway relay port ${persistedPort}\n`);
    return persistedPort;
  }
  if (persistedPort) {
    writeGatewayLog(`[main] Persisted gateway relay port ${persistedPort} is unavailable; selecting a replacement\n`);
  }

  const span = AUTO_GATEWAY_PORT_MAX - AUTO_GATEWAY_PORT_MIN + 1;
  const startingOffset = crypto.randomInt(span);
  for (let attempt = 0; attempt < AUTO_GATEWAY_PORT_ATTEMPTS; attempt += 1) {
    const candidate = AUTO_GATEWAY_PORT_MIN + ((startingOffset + attempt) % span);
    if (await isGatewayPortAvailable(candidate)) return candidate;
  }
  throw new Error('Prometheus could not find an available local relay port. Set PROMETHEUS_GATEWAY_PORT to an unused port and restart.');
}

async function selectGatewayPort() {
  if (!gatewayPort) {
    gatewayPort = await selectAvailableGatewayPort();
    persistGatewayPort(gatewayPort);
    writeGatewayLog(`[main] Selected gateway relay port ${gatewayPort}\n`);
  }
  GATEWAY_URL = `http://127.0.0.1:${gatewayPort}`;
  gatewayPortVerifiedFreeAt = 0;
  if (!(await isGatewayPortAvailable(gatewayPort))) {
    assertGatewayPortAvailable(gatewayPort);
    throw new Error(
      `Prometheus cannot start because gateway port ${gatewayPort} is already in use. ` +
      'Close the existing Prometheus/gateway instance or launch this instance with a separate PROMETHEUS_ELECTRON_DATA_DIR.',
    );
  }
  gatewayPortVerifiedFreeAt = Date.now();
}
// When selectGatewayPort() last proved the port free (0 = not proven).
let gatewayPortVerifiedFreeAt = 0;

function getConfiguredTailscaleFunnel() {
  try {
    const configPath = RUNTIME_CONFIG_FILE;
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const remoteAccess = config?.gateway?.remoteAccess;
    if (!remoteAccess?.enabled || typeof remoteAccess.publicUrl !== 'string') return null;
    const publicUrl = new URL(remoteAccess.publicUrl.trim());
    if (publicUrl.protocol !== 'https:' || !publicUrl.hostname.endsWith('.ts.net')) return null;
    const httpsPort = Number(publicUrl.port || 443);
    if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65_535) return null;
    return { httpsPort, publicUrl: publicUrl.origin };
  } catch {
    return null;
  }
}

function getTailscaleCliPath() {
  const configured = String(process.env.PROMETHEUS_TAILSCALE_BIN || '').trim();
  const installedCandidates = process.platform === 'darwin'
    ? [
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      path.join(process.env.HOME || '', 'Applications/Tailscale.app/Contents/MacOS/Tailscale'),
    ]
    : process.platform === 'win32'
      ? [
        path.join(String(process.env.ProgramFiles || ''), 'Tailscale', 'tailscale.exe'),
        path.join(String(process.env.LOCALAPPDATA || ''), 'Tailscale', 'tailscale.exe'),
      ]
      : [];
  return [configured, ...installedCandidates].find((candidate) => candidate && fs.existsSync(candidate)) || 'tailscale';
}

// Funnel's public URL is stable; only its local target must follow the gateway
// port selected for this Electron profile. The retarget runs in the background
// while the gateway boots (requests before it listens fail either way).
let lastTailscaleFunnelTarget = '';
let tailscaleFunnelTargetInFlight = '';
function synchronizeTailscaleFunnelTarget() {
  // A preview must never repoint the machine-wide public URL at itself.
  if (EDITION.isolated) return;
  const funnel = getConfiguredTailscaleFunnel();
  if (!funnel) return;
  // The stable relay port does not change across gateway restarts. Re-running
  // a synchronous CLI call on the Electron main thread every restart only
  // delays the respawn.
  const target = `${funnel.httpsPort}->${gatewayPort}`;
  if (target === lastTailscaleFunnelTarget || target === tailscaleFunnelTargetInFlight) return;
  const tailscaleBin = getTailscaleCliPath();
  // Never block the gateway launch on the Tailscale CLI: right after a reboot
  // tailscaled can take seconds to answer (12s timeout), and the retarget is
  // idempotent. Funnel only needs the target once the gateway listens.
  tailscaleFunnelTargetInFlight = target;
  execFile(tailscaleBin, ['funnel', '--bg', `--https=${funnel.httpsPort}`, String(gatewayPort)], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 12_000,
  }, (error) => {
    if (tailscaleFunnelTargetInFlight === target) tailscaleFunnelTargetInFlight = '';
    if (error) {
      writeGatewayLog(`[main] Could not retarget Tailscale Funnel to ${gatewayPort} via ${tailscaleBin}: ${error?.message || error}\n`);
      return;
    }
    lastTailscaleFunnelTarget = target;
    writeGatewayLog(`[main] Tailscale Funnel ${funnel.publicUrl} now targets local relay ${gatewayPort}\n`);
  });
}

// Preserve the detailed Windows owner message for explicitly requested ports.
function assertGatewayPortAvailable(port) {
  if (process.platform !== 'win32') return;
  try {
    const output = execSync('netstat -ano -p tcp', {
      encoding: 'utf-8', stdio: 'pipe',
    });
    const owners = parseWindowsListeningPids(output, port).filter((pid) => pid !== process.pid);
    if (owners.length) {
      throw new Error(
        `Prometheus cannot start because port ${port} is already in use by PID ${owners.join(', ')}. ` +
        'Close that process and start Prometheus again.'
      );
    }
  } catch (error) {
    if (error && /already in use by PID/.test(String(error.message || ''))) throw error;
    writeGatewayLog(`[main] Port ownership check unavailable: ${error && error.message ? error.message : error}\n`);
  }
}

function getGatewayPortOwnerPids(port = gatewayPort) {
  if (process.platform !== 'win32') return getPosixListeningPids(port);
  try {
    const output = execSync('netstat -ano -p tcp', {
      encoding: 'utf-8', stdio: 'pipe', timeout: 5_000,
    });
    return parseWindowsListeningPids(output, port);
  } catch {
    return [];
  }
}

// Only clean listeners whose runtime status still identifies the gateway that
// Electron just owned. This prevents a restart race from killing an unrelated
// process that happened to claim the same port after the old child exited.
function forceCleanupOwnedGatewayPort(
  expectedPid,
  expectedRuntimePid = 0,
  port = gatewayPort,
) {
  const status = readGatewayRuntimeStatus();
  const statusPid = Number(status?.pid || 0);
  const runtimePid = Number(expectedRuntimePid || statusPid || 0);
  if (!runtimePid) return;
  if (expectedRuntimePid && statusPid && statusPid !== runtimePid) return;
  if (!expectedRuntimePid && statusPid !== Number(expectedPid || 0)) return;
  for (const pid of getGatewayPortOwnerPids(port)) {
    // Only terminate the listener identified by the gateway's own runtime
    // status. Never kill an unrelated process that claimed the port during a
    // restart race.
    if (!pid || pid === process.pid || pid !== runtimePid) continue;
    killGatewayPortOwner(pid);
  }
}

// ─── Gateway Log ───────────────────────────────────────────────────────────
// In packaged builds stdout/stderr have no terminal — write to a log file so
// crashes are diagnosable. Also keeps the last 200 lines in memory for the
// error dialog shown when the gateway fails to start.
// electron/gateway-log.js stamps every line with an ISO-8601 UTC time and
// rotates the file by size (20 MB, gateway.log.1-.3 kept by default). Appending
// across restarts is intentional: truncating at open erased the restart
// trigger before the replacement could report it.
const GATEWAY_LOG_PATH = path.join(USER_DATA_DIR, 'gateway.log');
const gatewayLogLines = [];   // rolling last-200-lines buffer for error dialog
const MAX_LOG_LINES = 200;
const gatewayLog = createGatewayLog({
  filePath: GATEWAY_LOG_PATH,
  onLine: (line) => {
    gatewayLogLines.push(line);
    if (gatewayLogLines.length > MAX_LOG_LINES) gatewayLogLines.shift();
  },
});

function openGatewayLog() {
  gatewayLog.open();
}

function safeWriteMainStdout(text) {
  try {
    if (!process.stdout || process.stdout.destroyed || !process.stdout.writable) return;
    process.stdout.write(text);
  } catch (err) {
    if (err?.code !== 'EPIPE') {
      try { console.warn('[Prometheus] Could not write gateway output to stdout:', err?.message || err); } catch {}
    }
  }
}

// source keeps chunked child output from different streams on separate lines.
function writeGatewayLog(data, source = 'main') {
  const text = String(data);
  try { gatewayLog.write(text, source); } catch {}
  // Also forward to main-process stdio (visible in dev / when run from terminal)
  safeWriteMainStdout(`[gateway] ${text}`);
}

function getLastGatewayOutput(maxLines = 30) {
  return gatewayLogLines.slice(-maxLines).join('\n');
}

async function openExternalSafely(rawUrl) {
  const externalUrl = normalizeExternalUrl(rawUrl);
  if (!externalUrl) {
    writeGatewayLog(`[main] Blocked unsafe external URL: ${String(rawUrl || '').slice(0, 300)}\n`);
    throw new Error('Only credential-free HTTP and HTTPS URLs may open externally.');
  }
  await shell.openExternal(externalUrl);
  return { ok: true, url: externalUrl };
}

async function openPassthroughExternalSafely(rawUrl) {
  const passthroughUrl = normalizePassthroughExternalUrl(rawUrl);
  if (!passthroughUrl) {
    writeGatewayLog(`[main] Blocked unsafe passthrough URL: ${String(rawUrl || '').slice(0, 300)}\n`);
    throw new Error('This URL scheme is not allowed from the Prometheus window.');
  }
  await shell.openExternal(passthroughUrl);
  return { ok: true, url: passthroughUrl };
}

function requestPrometheusBrowserNavigation(rawUrl) {
  let browserUrl;
  try {
    browserUrl = normalizeEmbeddedBrowserUrl(rawUrl);
  } catch (error) {
    writeGatewayLog(`[main] Blocked in-app browser URL: ${error && error.message ? error.message : error}\n`);
    return false;
  }
  if (!browserUrl || browserUrl === 'about:blank' || !mainWindow || mainWindow.isDestroyed()) return false;
  try {
    mainWindow.webContents.send('prometheus-browser-navigation', {
      url: browserUrl,
      source: 'electron-main-window',
      timestamp: Date.now(),
    });
    return true;
  } catch (error) {
    writeGatewayLog(`[main] Could not dispatch in-app browser navigation: ${error && error.message ? error.message : error}\n`);
    return false;
  }
}

// ─── Vault master key ────────────────────────────────────────────────────────
// The gateway runs as a child process and cannot use safeStorage (main-process
// only). So we own the master key here: keep it OS-sealed at rest (vault.key.enc)
// and hand the plaintext key to the child over stdin. Returns a 64-char hex string,
// or null if protection is unavailable (child then falls back to its key file).
function resolveVaultMasterKey() {
  try {
    if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text')) {
      writeGatewayLog('[main] safeStorage unavailable — vault key will use file fallback\n');
      return null;
    }
    const vaultDir = path.join(RUNTIME_STATE_DIR, 'vault');
    if (!fs.existsSync(vaultDir)) fs.mkdirSync(vaultDir, { recursive: true });
    const sealedPath = path.join(vaultDir, 'vault.key.enc');
    const legacyPath = path.join(vaultDir, 'vault.key');

    // Already sealed → unseal and use.
    if (fs.existsSync(sealedPath)) {
      const hex = safeStorage.decryptString(fs.readFileSync(sealedPath)).trim();
      return /^[0-9a-fA-F]{64}$/.test(hex) ? hex.toLowerCase() : null;
    }

    // Migration: an existing plaintext key must be preserved (vault.enc was
    // encrypted with it), so re-seal the SAME bytes, then delete the plaintext.
    if (fs.existsSync(legacyPath)) {
      const hex = fs.readFileSync(legacyPath, 'utf-8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(hex)) {
        fs.writeFileSync(sealedPath, safeStorage.encryptString(hex.toLowerCase()));
        try { fs.rmSync(legacyPath); } catch {}
        writeGatewayLog('[main] Migrated vault.key → OS-sealed vault.key.enc\n');
        return hex.toLowerCase();
      }
    }

    // First run: generate a fresh key and seal it.
    const hex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(sealedPath, safeStorage.encryptString(hex));
    writeGatewayLog('[main] Created OS-sealed vault master key\n');
    return hex;
  } catch (err) {
    writeGatewayLog(`[main] Vault key sealing failed: ${err && err.message ? err.message : err}\n`);
    return null;
  }
}

// ─── Gateway ───────────────────────────────────────────────────────────────
function readGatewayRuntimeStatus() {
  try {
    const statusPath = path.join(RUNTIME_STATE_DIR, 'gateway-runtime-status.json');
    if (!fs.existsSync(statusPath)) return null;
    return JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
  } catch {
    return null;
  }
}

// Electron can still be torn down by a renderer crash, an OS close request,
// or an explicit process exit before the async before-quit handshake finishes.
// Make the final process boundary synchronous so a managed gateway cannot be
// left behind holding the desktop port.
process.on('exit', () => {
  if (!gatewayProcess || !gatewayProcess.pid) return;
  if (gatewayProcess.exitCode != null || gatewayProcess.signalCode != null) return;
  killManagedGatewayProcessTree(gatewayProcess);
});

function waitForGatewayProcessExit(child, timeoutMs = 10_000) {
  if (!child || child.exitCode != null || child.signalCode != null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once('exit', done);
  });
}

function waitForGatewayProcessExitStrict(child, timeoutMs = 30_000) {
  if (!child || child.exitCode != null || child.signalCode != null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      if (error) reject(error);
      else resolve();
    };
    const onExit = () => done();
    const timer = setTimeout(() => done(new Error('Prometheus gateway did not shut down gracefully; update was not installed.')), timeoutMs);
    child.once('exit', onExit);
  });
}

async function shutdownGatewayForSafeUpdate() {
  const target = gatewayProcess;
  if (!target) return;
  gatewayShuttingDown = true;
  try {
    await requestLocalJson('POST', '/api/internal/shutdown', null, 5_000);
    await waitForGatewayProcessExitStrict(target, 30_000);
    if (target.exitCode == null && target.signalCode == null) {
      throw new Error('Prometheus gateway remained alive after graceful shutdown.');
    }
    if (gatewayProcess === target) gatewayProcess = null;
  } catch (error) {
    gatewayShuttingDown = false;
    throw error;
  }
}

async function recoverGatewayAfterUpdateFailure() {
  if (gatewayProcess || isQuitting) return;
  gatewayShuttingDown = false;
  try {
    await startGateway();
    await waitForGateway();
    writeGatewayLog('[main] Gateway recovered after a blocked update attempt\n');
  } catch (error) {
    writeGatewayLog(`[main] Gateway recovery after update failure failed: ${error && error.message ? error.message : error}\n`);
  }
}

async function runSafeCanonicalApply(request = {}) {
  if (canonicalUpdatePromise) return canonicalUpdatePromise;
  canonicalUpdatePromise = (async () => {
    const source = String(request?.source || 'electron').slice(0, 64);
    const requestId = String(request?.requestId || '').trim() || undefined;
    let installStarted = false;
    let gatewayWasStopped = false;
    if (request?.confirmed !== true) {
      updaterStatus = 'error';
      updaterMessage = 'Explicit confirmation is required before installing a Prometheus update.';
      return sendUpdaterState({ source, requestId, errorCode: 'confirmation_required' });
    }
    if (!autoUpdater || !canonicalUpdaterApi) {
      updaterStatus = 'unsupported';
      updaterMessage = 'Safe updates are available only in a packaged public Prometheus build.';
      return sendUpdaterState({ source, requestId, errorCode: 'unsupported' });
    }
    const lock = canonicalUpdaterApi.acquireUpdateLock(CANONICAL_UPDATE_CONFIG_DIR, 'electron-main');
    if (!lock) {
      updaterStatus = 'busy';
      updaterMessage = 'Another Prometheus update operation is already in progress.';
      return sendUpdaterState({ source, requestId, errorCode: 'busy' });
    }
    canonicalUpdateLock = lock;
    try {
      updaterStatus = 'preparing';
      updaterMessage = 'Preparing the safe Prometheus update...';
      updaterStateBackupCreated = false;
      updaterRestartValidated = false;
      updaterBackupId = '';
      sendUpdaterState({ source, requestId });

      if (!pendingUpdate) {
        await checkForPrometheusUpdates(source, true);
        if (!pendingUpdate && availableUpdate) await downloadPrometheusUpdate(source, true);
      }
      if (!pendingUpdate) {
        return sendUpdaterState({ source, requestId });
      }

      const releaseCheck = validatePrometheusRelease(pendingUpdate);
      if (!releaseCheck.ok) throw new Error(releaseCheck.message);
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('OS-backed encryption is unavailable; Prometheus will not create an unprotected update backup.');
      }
      // Re-verify immediately before any drain, backup, or installer launch.
      // This closes the race where electron-updater emits update-downloaded
      // before its download promise has returned the final installer path.
      await verifyDownloadedRelease(pendingUpdate);
      if (updaterSha512Verified !== true) throw new Error('Downloaded release was not SHA-512 verified.');

      await requestUpdateDrain();
      updaterStatus = 'preparing';
      updaterMessage = 'Durable writes are drained. Creating a protected user-state backup...';
      sendUpdaterState({ source, requestId });

      const paths = canonicalUpdaterApi.getUpdatePaths(CANONICAL_UPDATE_CONFIG_DIR);
      const backup = canonicalUpdaterApi.createVersionedStateBackup({
        stateRoot: USER_DATA_DIR,
        updateDir: paths.updateDir,
        backupsDir: paths.backupsDir,
        currentVersion: CURRENT_VERSION,
        targetVersion: String(pendingUpdate.version || ''),
        stateRoots: getCanonicalStateRoots(request?.stateRoots),
        encryptManifest: encryptBackupManifest,
        protectBackup: protectBackupDirectory,
      });
      updaterBackupId = backup.backupId;
      updaterStateBackupCreated = true;
      canonicalUpdatePendingValidation = {
        backupId: backup.backupId,
        backupDir: backup.backupDir,
        targetVersion: String(pendingUpdate.version || ''),
        statePaths: backup.manifest.entries.filter((entry) => entry.exists).map((entry) => entry.sourcePath),
        source,
        requestId,
      };
      canonicalUpdaterApi.writePendingValidation(CANONICAL_UPDATE_CONFIG_DIR, canonicalUpdatePendingValidation);

      updaterStatus = 'installing';
      updaterMessage = 'Backup complete. Closing Prometheus to install the verified release...';
      updaterInstalling = true;
      sendUpdaterState({ source, requestId, recoveryAvailable: true });
      isQuitting = true;
      await shutdownGatewayForSafeUpdate();
      gatewayWasStopped = true;
      updaterStatus = 'relaunching';
      updaterMessage = 'Installing the verified release and reopening Prometheus...';
      sendUpdaterState({ source, requestId, recoveryAvailable: true });
      // electron-updater performs the signed installer launch and returns to
      // this process only during shutdown. No force-kill fallback is allowed.
      autoUpdater.quitAndInstall(false, true);
      installStarted = true;
      return getUpdaterState({ source, requestId });
    } catch (error) {
      const message = canonicalUpdaterApi.sanitizeUpdateError
        ? canonicalUpdaterApi.sanitizeUpdateError(error)
        : String(error?.message || error || 'Safe update failed.');
      updaterStatus = 'error';
      updaterMessage = message;
      updaterInstalling = false;
      isQuitting = false;
      if (gatewayWasStopped || gatewayShuttingDown) await recoverGatewayAfterUpdateFailure();
      return sendUpdaterState({
        source,
        requestId,
        errorCode: 'safe_update_failed',
        recoveryAvailable: updaterStateBackupCreated,
      });
    } finally {
      if (!installStarted) {
        updaterInstalling = false;
        try { lock.release(); } catch {}
        if (canonicalUpdateLock === lock) canonicalUpdateLock = null;
      }
    }
  })().finally(() => {
    canonicalUpdatePromise = null;
  });
  return canonicalUpdatePromise;
}

async function processCanonicalUpdateRequest() {
  if (!canonicalUpdaterApi || !canonicalUpdaterApi.consumeCanonicalUpdateRequest) return;
  if (canonicalUpdatePromise || updaterInstalling || isQuitting) return;
  const request = canonicalUpdaterApi.consumeCanonicalUpdateRequest(CANONICAL_UPDATE_CONFIG_DIR);
  if (!request) return;
  if (!autoUpdater) {
    updaterStatus = 'unsupported';
    updaterMessage = 'Safe updates are unavailable because the packaged public updater is not installed.';
    sendUpdaterState({ source: request.source, requestId: request.requestId, errorCode: 'updater_unavailable' });
    return;
  }
  if (request.action === 'apply') {
    await runSafeCanonicalApply(request);
    return;
  }
  const lock = canonicalUpdaterApi.acquireUpdateLock(CANONICAL_UPDATE_CONFIG_DIR, 'electron-main-check');
  if (!lock) {
    updaterStatus = 'busy';
    updaterMessage = 'Another Prometheus update operation is already in progress.';
    sendUpdaterState({ source: request.source, requestId: request.requestId, errorCode: 'busy' });
    return;
  }
  canonicalUpdatePromise = (async () => {
    try {
      await checkForPrometheusUpdates(request.source, true);
      sendUpdaterState({ source: request.source, requestId: request.requestId });
    } finally {
      try { lock.release(); } catch {}
      if (canonicalUpdateLock === lock) canonicalUpdateLock = null;
    }
  })().finally(() => { canonicalUpdatePromise = null; });
  await canonicalUpdatePromise;
}

function startCanonicalUpdateWatcher() {
  if (canonicalUpdateWatcher || !canonicalUpdaterApi) return;
  canonicalUpdateWatcher = setInterval(() => {
    processCanonicalUpdateRequest().catch((error) => {
      updaterStatus = 'error';
      updaterMessage = canonicalUpdaterApi.sanitizeUpdateError
        ? canonicalUpdaterApi.sanitizeUpdateError(error)
        : 'Safe update request failed.';
      sendUpdaterState({ source: 'canonical-watcher', errorCode: 'request_processing_failed' });
    });
  }, 500);
  canonicalUpdateWatcher.unref?.();
}

async function completePendingCanonicalValidation() {
  if (!canonicalUpdaterApi?.readPendingValidation) return;
  const pending = canonicalUpdaterApi.readPendingValidation(CANONICAL_UPDATE_CONFIG_DIR);
  if (!pending) return;
  canonicalUpdatePendingValidation = pending;
  updaterBackupId = String(pending.backupId || '');
  updaterStateBackupCreated = true;
  const updatePaths = canonicalUpdaterApi.getUpdatePaths(CANONICAL_UPDATE_CONFIG_DIR);
  const backupId = String(pending.backupId || '').trim();
  const backupDir = path.resolve(String(pending.backupDir || ''));
  const expectedBackupDir = path.resolve(path.join(updatePaths.backupsDir, backupId));
  const targetVersion = String(pending.targetVersion || '');
  const backupLocationValid = /^[A-Za-z0-9._-]+$/.test(backupId)
    && isCanonicalPathWithin(updatePaths.backupsDir, backupDir)
    && backupDir === expectedBackupDir;
  let manifestValid = false;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      const plaintext = safeStorage.decryptString(fs.readFileSync(path.join(backupDir, 'manifest.enc')));
      const manifest = JSON.parse(plaintext);
      const entriesValid = Array.isArray(manifest?.entries) && manifest.entries.every((entry) => {
        const relative = String(entry?.backupPath || '').trim();
        if (!relative || path.isAbsolute(relative)) return false;
        const backupEntry = path.resolve(backupDir, relative);
        return isCanonicalPathWithin(backupDir, backupEntry)
          && (!entry.exists || fs.existsSync(backupEntry));
      });
      manifestValid = manifest?.schemaVersion === 1
        && manifest?.protection === 'encrypted-manifest'
        && manifest?.backupId === backupId
        && entriesValid;
      if (manifestValid) {
        pending._validatedStatePaths = manifest.entries
          .filter((entry) => entry.exists)
          .map((entry) => String(entry.sourcePath || '').trim())
          .filter(Boolean);
      }
    }
  } catch {}
  const statePaths = Array.isArray(pending._validatedStatePaths) ? pending._validatedStatePaths : [];
  const valid = targetVersion === CURRENT_VERSION
    && backupLocationValid
    && !!backupDir
    && fs.existsSync(backupDir)
    && fs.existsSync(path.join(backupDir, 'manifest.enc'))
    && manifestValid
    && statePaths.every((candidate) => fs.existsSync(path.resolve(String(candidate || ''))));
  if (!valid) {
    updaterStatus = 'error';
    updaterMessage = 'The previous update could not validate its protected backup and user state. The backup was retained for recovery.';
    updaterRestartValidated = false;
    sendUpdaterState({ source: pending.source || 'restart-validation', requestId: pending.requestId, errorCode: 'restart_validation_failed', recoveryAvailable: true });
    return;
  }
  updaterStatus = 'validated';
  updaterMessage = `Prometheus ${CURRENT_VERSION} reopened and validated its protected user-state backup.`;
  updaterRestartValidated = true;
  sendUpdaterState({ source: pending.source || 'restart-validation', requestId: pending.requestId, recoveryAvailable: true });
  try { fs.unlinkSync(canonicalUpdaterApi.getUpdatePaths(CANONICAL_UPDATE_CONFIG_DIR).pendingValidationFile); } catch {}
  canonicalUpdatePendingValidation = null;
}

// Electron no longer supervises the gateway itself. It starts the exact
// launcher a terminal user gets from `prom gateway start` (the CLI supervisor
// in src/cli/index.ts) and is just a window around it. The CLI supervisor owns
// health checks, stall recovery, warm handoff, restart exit codes and
// supervisor replacement; Electron only:
//   - hands the OS-sealed vault key to the supervisor on stdin,
//   - waits for the gateway to answer before showing the window,
//   - relaunches the whole app when the supervisor exits with code 43,
//   - restarts the supervisor if the supervisor process itself dies.
const GATEWAY_SUPERVISOR_MAX_RESTARTS = 3;
const GATEWAY_SUPERVISOR_RESTART_WINDOW_MS = 10 * 60_000;
const gatewaySupervisorRestarts = [];

function getGatewayCliEntryPath() {
  return IS_PACKAGED_RUNTIME
    ? path.join(getPackagedAppRoot(), 'dist', 'cli', 'index.js')
    : path.join(APP_ROOT, 'src', 'cli', 'index.ts');
}

function resolveGatewayLauncherCommand() {
  const cliEntry = getGatewayCliEntryPath();
  const cliArgs = ['gateway', 'start', '--port', String(gatewayPort)];
  if (IS_PACKAGED_RUNTIME) {
    const node = resolvePackagedGatewayNode();
    return { command: node.command, args: [cliEntry, ...cliArgs], electronRunAsNode: node.electronRunAsNode, cliEntry };
  }
  // A source checkout starts the compiled launcher when dist/ holds a completed
  // build of the current source tree: no tsx transpile-cache work for the CLI
  // supervisor, the gateway or its workers (gateway spawn -> health measured
  // 7.3-11.5s via tsx vs 4.0s from dist/). The CLI re-checks on every gateway
  // relaunch, so editing src/ and restarting without a build runs the edit via
  // tsx. PROMETHEUS_GATEWAY_USE_SOURCE=1 forces tsx.
  const forcedSource = String(process.env.PROMETHEUS_GATEWAY_USE_SOURCE || '') === '1';
  const freshness = forcedSource
    ? { fresh: false, reason: 'PROMETHEUS_GATEWAY_USE_SOURCE=1', checkMs: 0 }
    : checkCompiledBuildFreshness(APP_ROOT);
  writeGatewayLog(`[main] Gateway launcher: ${freshness.fresh ? 'compiled dist/' : 'src/ via tsx'} (${freshness.reason}; checked in ${freshness.checkMs}ms)\n`);
  if (freshness.fresh) {
    const compiledCliEntry = path.join(APP_ROOT, 'dist', 'cli', 'index.js');
    // The supervisor's first gateway launch reuses this check instead of
    // walking src/ again (~150ms); every relaunch still re-checks.
    const env = { PROMETHEUS_GATEWAY_COMPILED_PRECHECK: String(Date.now()) };
    return { command: resolveSourceGatewayNode(), args: [compiledCliEntry, ...cliArgs], electronRunAsNode: false, cliEntry: compiledCliEntry, env };
  }
  // Source runs load tsx as a loader in the CLI process. The CLI forwards its
  // execArgv to the gateway child, so the child gets the same loader.
  const tsxPreflight = path.join(APP_ROOT, 'node_modules', 'tsx', 'dist', 'preflight.cjs');
  const tsxLoader = path.join(APP_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  if (!fs.existsSync(tsxPreflight) || !fs.existsSync(tsxLoader)) {
    throw new Error(`The local tsx runtime is missing under ${path.join(APP_ROOT, 'node_modules', 'tsx')}. Run npm install.`);
  }
  return {
    command: resolveSourceGatewayNode(),
    args: ['--require', tsxPreflight, '--import', pathToFileURL(tsxLoader).href, cliEntry, ...cliArgs],
    electronRunAsNode: false,
    cliEntry,
  };
}

function buildGatewayEnvironment() {
  const bundledSkillsDir = require('./bundled-skills-path').resolveSkillBundle(IS_PACKAGED_RUNTIME, APP_ROOT, process.resourcesPath);
  const env = {
    ...process.env,
    FORCE_COLOR:                   '0',
    PROMETHEUS_DATA_DIR:           USER_DATA_DIR,
    PROMETHEUS_APP_DATA_DIR:       USER_DATA_DIR,
    PROMETHEUS_APP_ROOT:           APP_ROOT,
    PROMETHEUS_WORKSPACE_DIR:      STORAGE_LAYOUT_V2_WORKSPACE_DIR,
    ...(STORAGE_LAYOUT_V2_ACTIVE ? {
      PROMETHEUS_STORAGE_LAYOUT:   'canonical',
      PROMETHEUS_RUNTIME_DIR:      RUNTIME_STATE_DIR,
    } : {}),
    PROMETHEUS_GATEWAY_PORT:        String(gatewayPort),
    PROMETHEUS_GATEWAY_PUBLIC_PORT: String(gatewayPort),
    PROMETHEUS_VERSION:             CURRENT_VERSION,
    PROMETHEUS_BUNDLED_SKILLS_DIR:  bundledSkillsDir,
    // Same supervisor `prom gateway start` uses, with confirmed-stall restart on.
    PROMETHEUS_SUPERVISOR:          '1',
    PROMETHEUS_SUPERVISOR_RESTART:  '1',
    PROMETHEUS_DISABLE_UPDATE_CHECK: '1',
    PROMETHEUS_ELECTRON_MANAGED:    '1',
    PROMETHEUS_VAULT_OS_PROTECTED: safeStorage.isEncryptionAvailable() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') ? '1' : '0',
    PROMETHEUS_ELECTRON_PID:        String(process.pid),
    // Lets the gateway tell whether a queued app relaunch already happened (any OS).
    PROMETHEUS_ELECTRON_STARTED_AT: String(Math.round(Number(process.getCreationTime?.()) || ELECTRON_MAIN_LOADED_AT)),
    // Lets the gateway know exit 43 (full app relaunch) is understood here.
    PROMETHEUS_ELECTRON_SUPPORTS_RELAUNCH: '1',
    PROMETHEUS_GATEWAY_STALL_AUTORESTART: process.env.PROMETHEUS_GATEWAY_STALL_AUTORESTART ?? '1',
    PROMETHEUS_PAIRING_ADMIN_TOKEN: PAIRING_ADMIN_TOKEN,
    PROMETHEUS_SECURE_ACCESS_OWNER_TOKEN: SECURE_ACCESS_OWNER_TOKEN,
    PROMETHEUS_ELECTRON_BROWSER_RPC_URL: nativeBrowserRpcPort ? `http://127.0.0.1:${nativeBrowserRpcPort}` : '',
    PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN: nativeBrowserRpcPort ? NATIVE_BROWSER_RPC_TOKEN : '',
    ...(IS_PACKAGED_RUNTIME ? {
      PLAYWRIGHT_BROWSERS_PATH: path.join(process.resourcesPath, 'playwright-browsers'),
    } : {}),
    // Source checkouts: the CLI supervisor picks dist/ or src/ per gateway launch
    // (electron/compiled-build-freshness.js). A PROMETHEUS_GATEWAY_USE_SOURCE=1
    // already in this environment still forces src/ and passes through above.
    ...(IS_PACKAGED_RUNTIME && process.platform === 'darwin' ? {
      PROMETHEUS_DESKTOP_HELPER_PATH: path.join(process.resourcesPath, 'prometheus-desktop-helper'),
    } : {}),
    ...(IS_PUBLIC_BUILD ? { PROMETHEUS_PUBLIC_BUILD: '1' } : {}),
  };
  // Older Electron builds moved the listener behind a private relay port.
  delete env.PROMETHEUS_GATEWAY_INTERNAL_PORT;
  delete env.PROMETHEUS_GATEWAY_INTERNAL_HOST;
  delete env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD;
  delete env.PROMETHEUS_HOT_RESTART;
  delete env.PROMETHEUS_AUTO_INSTANCE;
  delete env.PROMETHEUS_NEW_INSTANCE;
  return env;
}

async function startGateway() {
  console.log('[Prometheus] Starting gateway...');
  runStorageLayoutV2Migration();
  refreshStorageLayoutState();
  console.log(`[Prometheus] User data: ${USER_DATA_DIR}`);
  console.log(`[Prometheus] Storage layout: ${STORAGE_LAYOUT_V2_ACTIVE ? 'v2' : 'legacy'}`);
  console.log(`[Prometheus] Packaged runtime: ${IS_PACKAGED_RUNTIME ? 'yes' : 'no'}`);

  openGatewayLog();
  writeGatewayLog(`[main] Gateway starting via the CLI supervisor (prom gateway start)\n`);
  writeGatewayLog(`[main] Data dir: ${USER_DATA_DIR}\n`);
  writeGatewayLog(`[main] Packaged: ${IS_PACKAGED_RUNTIME}\n`);

  await selectGatewayPort();
  synchronizeTailscaleFunnelTarget();
  writeGatewayLog(`[main] Gateway port ${gatewayPort} (${GATEWAY_URL})\n`);

  // Unseal the vault master key (or null if OS protection is unavailable). The
  // supervisor blocks on one stdin line, so always write one: a hex key or an
  // empty sentinel for the file-fallback path. It forwards the key to every
  // gateway child it launches.
  const vaultKeyHex = resolveVaultMasterKey();
  const launcher = resolveGatewayLauncherCommand();
  writeGatewayLog(`[main] Launcher: ${launcher.command} ${launcher.cliEntry}${launcher.electronRunAsNode ? ' (ELECTRON_RUN_AS_NODE fallback: bundled Node runtime missing)' : ''}\n`);

  const supervisor = spawn(launcher.command, launcher.args, {
    cwd: getGatewayWorkingDirectory(),
    env: {
      ...buildGatewayEnvironment(),
      // selectGatewayPort() proved the port free moments ago: the supervisor's
      // first launch skips its port-owner scan (a netstat run) on the strength
      // of it. It consumes this once; relaunches always scan.
      PROMETHEUS_GATEWAY_PORT_PRECHECK: String(gatewayPortVerifiedFreeAt || 0),
      ...(launcher.env || {}),
      ...(launcher.electronRunAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  gatewayProcess = supervisor;
  writeGatewayLog(`[main] Gateway supervisor spawned (pid=${supervisor.pid})\n`);
  if (!desktopStartupComplete) desktopStartupMark('gateway supervisor spawned');

  try {
    supervisor.stdin?.write((vaultKeyHex || '') + '\n');
  } catch (err) {
    writeGatewayLog(`[main] Vault key handoff write failed: ${err && err.message ? err.message : err}\n`);
  }

  const supervisorStdout = `supervisor-${supervisor.pid}-stdout`;
  const supervisorStderr = `supervisor-${supervisor.pid}-stderr`;
  supervisor.stdout?.on('data', (d) => writeGatewayLog(d, supervisorStdout));
  supervisor.stderr?.on('data', (d) => writeGatewayLog(d, supervisorStderr));
  supervisor.on('close', () => {
    gatewayLog.flush(supervisorStdout);
    gatewayLog.flush(supervisorStderr);
  });

  supervisor.on('error', (err) => {
    writeGatewayLog(`[main] Spawn error: ${err.message}\n`);
    if (!isQuitting) {
      dialog.showErrorBox(
        'Prometheus — Gateway Error',
        `Failed to start the Prometheus gateway:\n\n${err.message}\n\nLog: ${GATEWAY_LOG_PATH}`
      );
      app.quit();
    }
  });

  supervisor.on('exit', (code, signal) => {
    writeGatewayLog(`[main] Gateway supervisor exited (code=${code}, signal=${signal})\n`);
    if (gatewayProcess === supervisor) gatewayProcess = null;
    if (isQuitting || gatewayShuttingDown || isGatewayRestarting) return;
    if (code === GATEWAY_APP_RELAUNCH_EXIT_CODE) {
      // The gateway already wrote its restart context and shut down; the
      // relaunched app starts a fresh supervisor that resumes from it.
      writeGatewayLog('[main] Gateway requested full app relaunch (code 43)\n');
      isQuitting = true;
      // Dev launches are `electron .`; a relative "." only works if the new
      // process inherits the same cwd, so pass the absolute app path instead.
      const relaunchArgs = process.argv.slice(1).map((arg) => (arg === '.' ? app.getAppPath() : arg));
      writeGatewayLog(`[main] app.relaunch exec=${process.execPath} args=${JSON.stringify(relaunchArgs)}\n`);
      app.relaunch({ execPath: process.execPath, args: relaunchArgs });
      app.quit();
      return;
    }
    // The supervisor itself died (it normally outlives every gateway child).
    void restartGatewayAfterSupervisorExit(`gateway supervisor exited unexpectedly (code=${code}, signal=${signal})`);
  });
}

// Recovery for the rare case where the supervisor process itself dies. Gateway
// crashes and stalls never reach here; the supervisor handles those.
async function restartGatewayAfterSupervisorExit(reason) {
  const now = Date.now();
  while (gatewaySupervisorRestarts.length && now - gatewaySupervisorRestarts[0] >= GATEWAY_SUPERVISOR_RESTART_WINDOW_MS) {
    gatewaySupervisorRestarts.shift();
  }
  if (gatewaySupervisorRestarts.length >= GATEWAY_SUPERVISOR_MAX_RESTARTS) {
    writeGatewayLog(`[main] Gateway supervisor restart budget exhausted: ${reason}\n`);
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('gateway-degraded', {
          reason: String(reason).slice(0, 240),
          retryAfterMs: GATEWAY_SUPERVISOR_RESTART_WINDOW_MS,
        });
      }
    } catch {}
    return false;
  }
  gatewaySupervisorRestarts.push(now);
  await sleep(1_000 * gatewaySupervisorRestarts.length);
  if (isQuitting || gatewayProcess) return false;
  return restartGatewayFromElectron({ terminateExisting: false, automaticRecovery: true, reason });
}

async function restartGatewayFromElectron(options = {}) {
  if (isGatewayRestarting) return false;
  isGatewayRestarting = true;
  const reason = String(options.reason || 'gateway requested restart');
  writeGatewayLog(`[main] Gateway restart requested: ${reason}\n`);
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('gateway-restarting');
  } catch {}
  try {
    const stale = gatewayProcess;
    if (stale && stale.exitCode == null && stale.signalCode == null) {
      if (options.terminateExisting === false) {
        writeGatewayLog('[main] Gateway supervisor is still running; leaving it in place\n');
        return true;
      }
      writeGatewayLog(`[main] Terminating gateway supervisor tree (pid=${stale.pid || 'unknown'})\n`);
      killManagedGatewayProcessTree(stale);
      await waitForGatewayProcessExit(stale);
      forceCleanupOwnedGatewayPort(stale.pid || 0, Number(readGatewayRuntimeStatus()?.pid || 0));
    }
    gatewayProcess = null;
    const deadline = Date.now() + 10_000;
    while (!(await isGatewayPortAvailable(gatewayPort)) && Date.now() < deadline) await sleep(100);
    await startGateway();
    await waitForGateway();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.once('did-finish-load', () => {
        if (!mainWindow.isDestroyed()) mainWindow.webContents.send('gateway-recovered', { reason });
      });
      await installSecureAccessOwnerCookie(mainWindow);
      mainWindow.loadURL(GATEWAY_URL);
    }
    writeGatewayLog('[main] Gateway restart complete\n');
    return true;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    writeGatewayLog(`[main] Gateway restart failed: ${message}\n`);
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('gateway-degraded', { reason: message.slice(0, 240), retryAfterMs: GATEWAY_SUPERVISOR_RESTART_WINDOW_MS });
      }
    } catch {}
    if (options.automaticRecovery === false && !isQuitting) {
      dialog.showErrorBox(
        'Prometheus - Gateway Restart Failed',
        `Prometheus could not restart the gateway:\n\n${message}\n\nLog: ${GATEWAY_LOG_PATH}`
      );
    }
    return false;
  } finally {
    isGatewayRestarting = false;
  }
}

function checkGatewayHealth(timeoutMs = GATEWAY_HEALTH_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (!gatewayPort) return resolve(false);
    let settled = false;
    const done = (healthy) => { if (!settled) { settled = true; resolve(healthy); } };
    const req = http.request({
      hostname: '127.0.0.1', port: gatewayPort, path: '/api/health', method: 'GET',
      headers: { Connection: 'close' },
    }, (res) => {
      res.resume();
      res.once('end', () => done(res.statusCode === 200));
      res.once('error', () => done(false));
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); done(false); });
    req.once('error', () => done(false));
    req.end();
  });
}

function waitForGateway() {
  // Probe fast for the first 8s (a warm gateway listens in ~2.5s), then fall
  // back to a slower cadence for cold/dev boots. Readiness is a wall-clock
  // deadline; the supervisor keeps retrying a crashing child meanwhile.
  const waitStartedAt = Date.now();
  const expectedProcess = gatewayProcess;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn) => { if (!settled) { settled = true; expectedProcess?.removeListener('exit', onProcessExit); fn(); } };
    const onProcessExit = (code, signal) => {
      done(() => reject(new Error(
        `Gateway supervisor exited before the gateway became ready (code=${code}, signal=${signal}).\n` +
        'Check that all dependencies are installed (npm install).'
      )));
    };
    expectedProcess?.once('exit', onProcessExit);
    const attempt = async () => {
      if (settled) return;
      if (await checkGatewayHealth(2_000)) return done(resolve);
      if (Date.now() - waitStartedAt >= GATEWAY_READY_TIMEOUT_MS) {
        return done(() => reject(new Error(`Gateway did not become ready at ${GATEWAY_URL} after ${Math.round((Date.now() - waitStartedAt) / 1000)}s`)));
      }
      setTimeout(attempt, Date.now() - waitStartedAt < 8_000 ? 50 : 300);
    };
    attempt();
  });
}

// ─── Native In-App Browser Surface (profile-keyed multi-view) ────────────────
// Build a clean Chrome user-agent so the embedded browser is indistinguishable
// from regular Chrome. The default Electron UA leaks "Electron/x.y" and the app
// name ("prometheus/1.0.5"), which sites like X use to flag/limit automation.
// We reuse the real bundled Chromium version so the UA stays internally consistent.
function buildNativeBrowserUserAgent() {
  const chrome = String(process.versions.chrome || '').trim() || '130.0.0.0';
  const platform = process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : (process.platform === 'linux' ? 'X11; Linux x86_64' : 'Windows NT 10.0; Win64; x64');
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}

// Client Hints: Electron reports brands ["Not?A_Brand","Chromium"] with no
// "Google Chrome" entry. Real Chrome always includes it and Google sign-in
// checks for it ("This browser or app may not be secure"). Chromium's own
// Emulation.setUserAgentOverride sets Sec-CH-UA headers AND
// navigator.userAgentData natively (no page-visible JS patching).
function buildNativeBrowserUserAgentMetadata() {
  const full = String(process.versions.chrome || '').trim() || '130.0.0.0';
  const major = full.split('.')[0] || '130';
  const platform = process.platform === 'darwin' ? 'macOS' : (process.platform === 'linux' ? 'Linux' : 'Windows');
  const platformVersion = process.platform === 'win32' ? '15.0.0' : (process.platform === 'darwin' ? '14.0.0' : '6.0.0');
  const brands = [
    { brand: 'Google Chrome', version: major },
    { brand: 'Chromium', version: major },
    { brand: 'Not?A_Brand', version: '99' },
  ];
  return {
    brands,
    fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.brand === 'Not?A_Brand' ? '99.0.0.0' : full })),
    fullVersion: full,
    platform,
    platformVersion,
    architecture: process.arch === 'arm64' ? 'arm' : 'x86',
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false,
  };
}

function applyNativeBrowserClientHints(view) {
  try {
    const wc = view?.webContents;
    if (!wc || wc.isDestroyed?.()) return;
    const dbg = wc.debugger;
    if (!dbg) return;
    const send = () => {
      try {
        if (!dbg.isAttached()) dbg.attach('1.3');
        return dbg.sendCommand('Emulation.setUserAgentOverride', {
          userAgent: buildNativeBrowserUserAgent(),
          acceptLanguage: 'en-US,en;q=0.9',
          platform: process.platform === 'win32' ? 'Win32' : (process.platform === 'darwin' ? 'MacIntel' : 'Linux x86_64'),
          userAgentMetadata: buildNativeBrowserUserAgentMetadata(),
        }).catch((error) => writeGatewayLog(`[main] client hints override failed: ${error?.message || error}\n`));
      } catch (error) {
        writeGatewayLog(`[main] client hints attach failed: ${error?.message || error}\n`);
      }
      return undefined;
    };
    send();
    // The override is per-target; re-apply if something detaches the session.
    dbg.on('detach', () => { setTimeout(() => { try { if (!wc.isDestroyed()) send(); } catch {} }, 250); });
  } catch {}
}

function applyNativeBrowserUserAgent(view) {
  try {
    const ua = buildNativeBrowserUserAgent();
    view.webContents.setUserAgent(ua);
    // Cover sub-resource / fetch requests in this partition too.
    if (view.webContents.session && typeof view.webContents.session.setUserAgent === 'function') {
      view.webContents.session.setUserAgent(ua);
    }
  } catch {}
  applyNativeBrowserClientHints(view);
}

function slugifyNativeProfile(value) {
  const raw = String(value || '').trim().toLowerCase();
  const slug = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return slug || NATIVE_BROWSER_DEFAULT_PROFILE;
}

function partitionForNativeProfile(profileId) {
  return `persist:prometheus-inhouse-${slugifyNativeProfile(profileId)}`;
}

function nativeProfileFromPartition(partition) {
  const value = String(partition || '').trim();
  if (value.startsWith('imported:')) return value.slice('imported:'.length) || NATIVE_BROWSER_DEFAULT_PROFILE;
  return value.replace(/^persist:prometheus-inhouse-/, '') || NATIVE_BROWSER_DEFAULT_PROFILE;
}

function nativeImportedProfileId(profileId) {
  const value = String(profileId || '').trim();
  if (value.startsWith('imported:')) return value.slice('imported:'.length).trim();
  return value.startsWith('imported-') ? value : '';
}

function resolveNativeProfileDescriptor(profileId = '') {
  const importedId = nativeImportedProfileId(profileId);
  if (importedId) {
    const imported = getImportedChromeProfile(USER_DATA_DIR, importedId);
    if (imported?.importedPath) {
      let importedSession = nativeBrowserProfileSessions.get(imported.id);
      if (!importedSession) {
        importedSession = session.fromPath(path.resolve(imported.importedPath));
        nativeBrowserProfileSessions.set(imported.id, importedSession);
      }
      return {
        key: `imported:${imported.id}`,
        profileId: imported.id,
        session: importedSession,
        label: `Imported Chrome · ${imported.name || imported.directory || imported.id}`,
      };
    }
  }
  const normalized = String(profileId || '').trim();
  const key = partitionForNativeProfile(normalized || NATIVE_BROWSER_DEFAULT_PROFILE);
  return {
    key,
    profileId: nativeProfileFromPartition(key),
    session: null,
    label: 'Prometheus in-house browser',
  };
}

function resolveNativePartition(sessionId, profileId) {
  if (profileId) return resolveNativeProfileDescriptor(profileId).key;
  const sid = String(sessionId || '').trim();
  if (sid && nativeBrowserSessionPartitions.has(sid)) return nativeBrowserSessionPartitions.get(sid);
  return partitionForNativeProfile(NATIVE_BROWSER_DEFAULT_PROFILE);
}

function nativeSessionKey(sessionId, partition) {
  const sid = String(sessionId || '').trim();
  return sid ? `${sid}::${partition}` : `partition:${partition}`;
}

function nativeTabKey(partition, tabId) {
  return `${partition}::${String(tabId || '').trim()}`;
}

function createNativeBrowserTabId() {
  nativeBrowserTabSequence += 1;
  return `native-tab-${Date.now().toString(36)}-${nativeBrowserTabSequence.toString(36)}`;
}

function getNativeTabRegistry(sessionId, partition, create = false) {
  const key = nativeSessionKey(sessionId, partition);
  let registry = nativeBrowserSessionTabs.get(key);
  if (!registry && create) {
    registry = { sessionId: String(sessionId || '').trim(), partition, tabIds: [], activeTabId: '' };
    nativeBrowserSessionTabs.set(key, registry);
  }
  return registry || null;
}

function nativeViewMeta(view) {
  if (!view.__promMeta) view.__promMeta = {
    url: 'about:blank',
    title: '',
    loading: false,
    lastError: '',
    designMode: false,
    sessionId: '',
    tabId: '',
    attached: false,
    presented: false,
    visible: false,
    backgroundThrottling: true,
    lastResourceMetrics: null,
    lastResourceLogAt: 0,
    lastResourcePressure: 'normal',
    lastActivityAt: Date.now(),
    consoleEntries: [],
    networkEntries: [],
    networkCapture: false,
    networkUrlFilter: '',
    networkCaptureLimit: 200,
  };
  return view.__promMeta;
}

function nativeBrowserViewImplementations() {
  return getNativeBrowserViewImplementations({ mainWindow, WebContentsView, BrowserView });
}

function refreshNativeBrowserAvailability() {
  nativeBrowserState.available = nativeBrowserViewImplementations().length > 0;
  return nativeBrowserState.available;
}

function attachNativeBrowserView(view) {
  if (!view) throw new Error('Native browser view is missing.');
  const meta = nativeViewMeta(view);
  if (meta.attached === true) return;
  unparkNativeBrowserView(view);
  const kind = view.__prometheusNativeBrowserViewKind;
  if (kind === 'web-contents') {
    if (!mainWindow?.contentView?.addChildView) throw new Error('Electron WebContentsView attachment is unavailable.');
    mainWindow.contentView.addChildView(view);
  } else if (kind === 'browser') {
    if (typeof mainWindow?.addBrowserView === 'function') mainWindow.addBrowserView(view);
    else if (typeof mainWindow?.setBrowserView === 'function') mainWindow.setBrowserView(view);
    else throw new Error('Electron BrowserView attachment is unavailable.');
  } else {
    throw new Error('Unknown native browser view implementation.');
  }
  meta.attached = true;
}

function detachNativeBrowserView(view) {
  if (!view) return;
  const meta = nativeViewMeta(view);
  if (meta.attached !== true) return;
  const kind = view.__prometheusNativeBrowserViewKind;
  try {
    if (kind === 'web-contents') {
      if (mainWindow?.contentView?.removeChildView) mainWindow.contentView.removeChildView(view);
      else throw new Error('Electron WebContentsView removal is unavailable.');
    } else if (kind === 'browser') {
      if (typeof mainWindow?.removeBrowserView === 'function') mainWindow.removeBrowserView(view);
      else if (typeof mainWindow?.setBrowserView === 'function') mainWindow.setBrowserView(null);
      else throw new Error('Electron BrowserView removal is unavailable.');
    } else {
      throw new Error('Unknown native browser view implementation.');
    }
    meta.attached = false;
  } catch (error) {
    writeGatewayLog(`[main] Failed to detach native browser view: ${error?.message || error}\n`);
  }
}

// Park tabs in non-focusable, off-screen hosts. On Windows a show:false host
// does not supply a reliable compositor; showInactive only during a bounded
// activity lease, then hide again. Presentation reparents the same view.
function nativeAutomationSize(view) {
  const meta = nativeViewMeta(view);
  const last = meta.automationSize || nativeLastPanelSize || NATIVE_BROWSER_AUTOMATION_SIZE;
  return { width: Math.max(320, Math.min(1920, last.width || 1280)), height: Math.max(240, Math.min(1080, last.height || 800)) };
}
function parkNativeBrowserView(view) {
  if (!view?.webContents || view.webContents.isDestroyed?.()) return;
  const meta = nativeViewMeta(view);
  const key = nativeTabKey(meta.partition, meta.tabId);
  const size = nativeAutomationSize(view);
  let host = nativeBrowserAutomationHosts.get(key);
  if (!host || host.isDestroyed()) {
    meta.automationHostNeedsPaint = true;
    host = new BrowserWindow({ show: false, paintWhenInitiallyHidden: true,
      focusable: false, skipTaskbar: true, x: -9000, y: -9000,
      width: size.width, height: size.height,
      webPreferences: { backgroundThrottling: true } });
    nativeBrowserAutomationHosts.set(key, host);
    host.on('closed', () => { if (nativeBrowserAutomationHosts.get(key) === host) nativeBrowserAutomationHosts.delete(key); });
  }
  if (meta.automationHost === host) {
    try { view.setBounds({ x: 0, y: 0, ...size }); } catch {}
    applyNativeBrowserVisibilityPolicy(view, false);
    return;
  }
  detachNativeBrowserView(view);
  if (view.__prometheusNativeBrowserViewKind === 'web-contents') host.contentView.addChildView(view);
  else host.addBrowserView(view);
  meta.automationHost = host;
  meta.automationHostNeedsPaint = true;
  try { host.setContentSize(size.width, size.height); view.setBounds({ x: 0, y: 0, ...size }); } catch {}
  applyNativeBrowserVisibilityPolicy(view, false);
}
function unparkNativeBrowserView(view) {
  const meta = nativeViewMeta(view);
  const host = meta.automationHost;
  if (!host || host.isDestroyed?.()) { meta.automationHost = null; return; }
  try {
    if (view.__prometheusNativeBrowserViewKind === 'web-contents') host.contentView.removeChildView(view);
    else host.removeBrowserView(view);
  } catch {}
  meta.automationHost = null;
  meta.automationHostNeedsPaint = false;
  nativeBrowserAutomationHosts.delete(nativeTabKey(meta.partition, meta.tabId));
  try { host.destroy(); } catch {}
  if (!view.webContents?.isDestroyed?.()) applyNativeBrowserVisibilityPolicy(view, meta.presented);
}
// Lease bookkeeping (who holds a slot, the wait queue, the warm grace period)
// lives in native-browser-leases.js; these callbacks show and hide the host.
function activateNativeBrowserLease(view) {
  const meta = nativeViewMeta(view);
  meta.lastActivityAt = Date.now();
  if (!view?.webContents || view.webContents.isDestroyed?.()) return;
  // showInactive creates a compositor without focus or an on-screen surface.
  const host = meta.automationHost;
  applyNativeBrowserVisibilityPolicy(view, meta.presented);
  if (host && !host.isDestroyed()) {
    // Activate rendering before showing the host, then explicitly expose the
    // child View. A visible window does not imply a visible child compositor.
    view.setVisible?.(true);
    if (!host.isVisible()) host.showInactive();
  }
}
function deactivateNativeBrowserLease(view) {
  const meta = nativeViewMeta(view);
  const key = nativeTabKey(meta.partition, meta.tabId);
  nativeBrowserActiveInputs.get(key)?.abort();
  nativeBrowserActiveInputs.delete(key);
  try { if (meta.automationHost && !meta.automationHost.isDestroyed()) meta.automationHost.hide(); } catch {}
  if (view?.webContents && !view.webContents.isDestroyed?.()) applyNativeBrowserVisibilityPolicy(view, meta.presented);
}
function releaseNativeBrowserLease(view) {
  nativeBrowserLeases.forget(view);
  deactivateNativeBrowserLease(view);
}
function nativeBrowserLeaseHeld(meta) {
  return nativeBrowserLeases.has(nativeTabKey(meta.partition, meta.tabId));
}
// Waits for a free slot (FIFO, NATIVE_BROWSER_LEASE_WAIT_MS) instead of failing.
async function leaseNativeBrowserActivity(view) {
  await nativeBrowserLeases.acquire(view);
  const expiresAt = Date.now() + NATIVE_BROWSER_LEASE_MS;
  nativeViewMeta(view).activityLeaseExpiresAt = expiresAt;
  return expiresAt;
}

function getNativeViewByPartition(partition, tabId = '') {
  const requestedTabId = String(tabId || '').trim();
  const candidates = [];
  for (const [key, view] of nativeBrowserViews) {
    const meta = nativeViewMeta(view);
    if (meta.partition === partition || key.startsWith(`${partition}::`)) candidates.push([key, view, meta]);
  }
  const selected = requestedTabId
    ? candidates.find(([, , meta]) => meta.tabId === requestedTabId)
    : (partition === presentedNativePartition && presentedNativeTabId
      ? candidates.find(([, , meta]) => meta.tabId === presentedNativeTabId)
      : candidates[0]);
  if (!selected) return null;
  const [key, view] = selected;
  if (view && !view.webContents?.isDestroyed()) return view;
  if (view) nativeBrowserViews.delete(key);
  return null;
}

function getNativeViewByWebContentsId(webContentsId) {
  const id = Number(webContentsId);
  if (!Number.isFinite(id)) return null;
  for (const [, view] of nativeBrowserViews) {
    const wc = view?.webContents;
    if (wc && !wc.isDestroyed?.() && Number(wc.id) === id) return view;
  }
  return null;
}

function appendNativeDiagnosticEntry(meta, entry, limit = 1000) {
  if (!meta) return;
  const target = Array.isArray(meta.consoleEntries) ? meta.consoleEntries : (meta.consoleEntries = []);
  target.push({
    source: String(entry?.source || 'electron'),
    level: String(entry?.level || 'log'),
    message: String(entry?.message || '').slice(0, 8000),
    ts: Number(entry?.ts || Date.now()),
    url: String(entry?.url || meta.url || '').slice(0, 1000),
    location: entry?.location || undefined,
  });
  if (target.length > limit) target.splice(0, target.length - limit);
}

function appendNativeNetworkEntry(meta, entry) {
  if (!meta?.networkCapture) return;
  const url = String(entry?.url || '').trim();
  if (meta.networkUrlFilter && !url.includes(meta.networkUrlFilter)) return;
  const target = Array.isArray(meta.networkEntries) ? meta.networkEntries : (meta.networkEntries = []);
  target.push({
    url: url.slice(0, 4000),
    method: String(entry?.method || 'GET').slice(0, 32),
    status: Number(entry?.status || 0),
    contentType: String(entry?.contentType || '').slice(0, 200),
    error: String(entry?.error || '').slice(0, 500) || undefined,
    ts: Number(entry?.ts || Date.now()),
  });
  const limit = Math.max(1, Math.min(2000, Number(meta.networkCaptureLimit || 200)));
  if (target.length > limit) target.splice(0, target.length - limit);
}

function ensureNativeBrowserNetworkObserver(view, partition) {
  const key = String(partition || '').trim();
  const wc = view?.webContents;
  const networkSession = wc?.session;
  ensureNativeBrowserPermissionHandlers(networkSession, key);
  if (!key || !networkSession?.webRequest || nativeBrowserNetworkSessions.has(key)) return;
  const completed = (details = {}) => {
    const target = getNativeViewByWebContentsId(details.webContentsId);
    if (!target) return;
    const meta = nativeViewMeta(target);
    const headers = details.responseHeaders || {};
    const contentType = Object.entries(headers).find(([name]) => String(name).toLowerCase() === 'content-type')?.[1];
    appendNativeNetworkEntry(meta, {
      url: details.url,
      method: details.method,
      status: details.statusCode,
      contentType: Array.isArray(contentType) ? contentType[0] : contentType,
      ts: Date.now(),
    });
  };
  const error = (details = {}) => {
    const target = getNativeViewByWebContentsId(details.webContentsId);
    if (!target) return;
    appendNativeNetworkEntry(nativeViewMeta(target), {
      url: details.url,
      method: details.method,
      status: 0,
      error: details.error || 'network request failed',
      ts: Date.now(),
    });
  };
  // Ad/tracker blocking (native-browser-adblock.js): third-party requests to
  // listed ad/tracking hosts are cancelled unless the tab's site is allowed.
  const beforeRequest = (details = {}, callback) => {
    let cancel = false;
    try {
      const target = getNativeViewByWebContentsId(details.webContentsId);
      // The committed page URL (meta.url can still be the previous page while
      // a new one loads its first resources).
      let topUrl = '';
      try { topUrl = target && !target.webContents.isDestroyed() ? target.webContents.getURL() : ''; } catch {}
      if (!topUrl && target) topUrl = String(nativeViewMeta(target).url || '');
      cancel = nativeAdBlocker.decide({ url: details.url, topUrl, resourceType: details.resourceType }).block === true;
      if (cancel && target) {
        const meta = nativeViewMeta(target);
        meta.blockedRequests = (meta.blockedRequests || 0) + 1;
      }
    } catch {}
    callback({ cancel });
  };
  try {
    networkSession.webRequest.onCompleted(completed);
    networkSession.webRequest.onErrorOccurred(error);
    networkSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, beforeRequest);
    nativeBrowserNetworkSessions.set(key, { session: networkSession, completed, error, beforeRequest });
  } catch (err) {
    writeGatewayLog(`[main] Failed to attach native browser network observer for ${key}: ${err?.message || err}\n`);
  }
}

function normalizeNativeBrowserBounds(bounds = {}) {
  return {
    x: Math.max(0, Math.round(Number(bounds.x || 0))),
    y: Math.max(0, Math.round(Number(bounds.y || 0))),
    width: Math.max(0, Math.round(Number(bounds.width || 0))),
    height: Math.max(0, Math.round(Number(bounds.height || 0))),
  };
}

function clampNativeBrowserBoundsToContent(bounds = {}) {
  const next = normalizeNativeBrowserBounds(bounds);
  const size = mainWindow?.getContentSize?.();
  const contentWidth = Number(size?.[0] || 0);
  const contentHeight = Number(size?.[1] || 0);
  if (!contentWidth || !contentHeight) return next;
  const x = Math.min(next.x, contentWidth);
  const y = Math.min(next.y, contentHeight);
  return {
    x,
    y,
    width: Math.max(0, Math.min(next.width, contentWidth - x)),
    height: Math.max(0, Math.min(next.height, contentHeight - y)),
  };
}

function normalizeBrowserUrlForLoad(url) {
  return normalizeEmbeddedBrowserUrl(url);
}

function refreshNativeViewMeta(view) {
  if (!view) return { url: 'about:blank', title: '', loading: false, lastError: '', tabId: '', sessionId: '' };
  if (!view.webContents || view.webContents.isDestroyed()) return nativeViewMeta(view);
  const meta = nativeViewMeta(view);
  const wc = view.webContents;
  meta.url = wc.getURL() || meta.url || 'about:blank';
  meta.title = wc.getTitle() || meta.title || '';
  meta.loading = wc.isLoading();
  return meta;
}

function buildNativeBrowserResourcePageScript() {
  return `(() => {
    try {
      const memory = typeof performance !== 'undefined' && performance.memory ? performance.memory : null;
      return {
        visibilityState: String(document.visibilityState || ''),
        hidden: document.hidden === true,
        readyState: String(document.readyState || ''),
        canvasCount: document.querySelectorAll('canvas').length,
        devicePixelRatio: Number(window.devicePixelRatio || 0),
        usedJSHeapBytes: memory ? Number(memory.usedJSHeapSize || 0) : null,
        totalJSHeapBytes: memory ? Number(memory.totalJSHeapSize || 0) : null,
        jsHeapLimitBytes: memory ? Number(memory.jsHeapSizeLimit || 0) : null,
      };
    } catch {
      return { unavailable: true };
    }
  })()`;
}

async function readNativeBrowserPageResourceMetrics(wc) {
  if (!wc || wc.isDestroyed?.()) return { unavailable: true };
  let timeoutId = null;
  try {
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve({ timedOut: true }), NATIVE_BROWSER_RESOURCE_QUERY_TIMEOUT_MS);
    });
    const query = Promise.resolve()
      .then(() => wc.executeJavaScript(buildNativeBrowserResourcePageScript(), true))
      .catch(() => ({ unavailable: true }));
    return await Promise.race([query, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function readNativeBrowserProcessMetrics() {
  try {
    return typeof app.getAppMetrics === 'function'
      ? normalizeElectronProcessMetrics(app.getAppMetrics())
      : [];
  } catch {
    return [];
  }
}

function readNativeBrowserGpuDiagnostics() {
  let hardwareAccelerationEnabled = null;
  let gpuFeatureStatus = null;
  try {
    if (typeof app.isHardwareAccelerationEnabled === 'function') {
      hardwareAccelerationEnabled = app.isHardwareAccelerationEnabled() === true;
    }
  } catch {}
  try {
    if (typeof app.getGPUFeatureStatus === 'function') {
      const status = app.getGPUFeatureStatus();
      if (status && typeof status === 'object') gpuFeatureStatus = { ...status };
    }
  } catch {}
  return { hardwareAccelerationEnabled, gpuFeatureStatus };
}

async function collectNativeBrowserResourceMetrics(
  view,
  processMetrics = readNativeBrowserProcessMetrics(),
  gpu = readNativeBrowserGpuDiagnostics(),
) {
  if (!view || view.webContents?.isDestroyed?.()) return null;
  const wc = view.webContents;
  const meta = nativeViewMeta(view);
  const processId = getNativeBrowserOSProcessId(wc);
  const processMetric = findNativeBrowserProcessMetric(processMetrics, processId);
  let processMemory = null;
  if ((!processMetric?.memory || processMetric.memory.privateBytes == null)
    && typeof wc.getProcessMemoryInfo === 'function') {
    try {
      const memory = await Promise.race([
        wc.getProcessMemoryInfo(),
        new Promise((resolve) => setTimeout(() => resolve(null), NATIVE_BROWSER_RESOURCE_QUERY_TIMEOUT_MS)),
      ]);
      if (memory) {
        processMemory = {
          privateBytes: Number(memory.private || 0) * 1024,
          workingSetBytes: Number(memory.residentSet || 0) * 1024,
        };
      }
    } catch {}
  }
  const page = await readNativeBrowserPageResourceMetrics(wc);
  const processBreakdown = buildNativeBrowserProcessBreakdown(processMetrics, processId);
  const record = buildNativeBrowserResourceRecord({
    sampledAt: Date.now(),
    sessionId: meta.sessionId,
    tabId: meta.tabId,
    presented: meta.presented,
    visible: meta.visible,
    attached: meta.attached,
    backgroundThrottling: meta.backgroundThrottling,
    processId,
    processMetric,
    processMemory,
    processBreakdown,
    gpu,
    page,
  });
  meta.lastResourceMetrics = record;
  const now = Date.now();
  const processPressure = record.processBreakdown?.pressure || { level: 'normal', reasons: [] };
  const pressureKey = `${record.pressure.level}:${processPressure.level}`;
  if (shouldLogNativeBrowserResource({
    presented: record.presented === true,
    pressureLevel: record.pressure.level,
    processPressureLevel: processPressure.level,
    lastPressureKey: meta.lastResourcePressure,
    lastLogAt: meta.lastResourceLogAt,
    now,
    visibleIntervalMs: NATIVE_BROWSER_RESOURCE_LOG_INTERVAL_MS,
    hiddenIntervalMs: NATIVE_BROWSER_RESOURCE_HIDDEN_LOG_INTERVAL_MS,
  })) {
    writeGatewayLog(`[main][native-browser-resource] ${JSON.stringify({
      sessionId: record.sessionId,
      tabId: record.tabId,
      presented: record.presented,
      visible: record.visible,
      attached: record.attached,
      backgroundThrottling: record.backgroundThrottling,
      processId: record.processId,
      cpuPercent: record.cpuPercent,
      privateBytes: record.memory.privateBytes,
      electronCpuPercent: record.processBreakdown?.total?.cpuPercent,
      gpuCpuPercent: record.processBreakdown?.gpu?.cpuPercent,
      hardwareAccelerationEnabled: record.gpu?.hardwareAccelerationEnabled,
      processPressure,
      jsHeapRatio: record.page.jsHeapRatio,
      canvasCount: record.page.canvasCount,
      pressure: record.pressure,
    })}\n`);
    meta.lastResourceLogAt = now;
  }
  meta.lastResourcePressure = pressureKey;
  return record;
}

function nativeTabPresented(meta) {
  return meta.presented === true
    || (presentedNativePartition === meta.partition && presentedNativeTabId === meta.tabId);
}

function noteNativeTab(sessionId, line) {
  const sid = String(sessionId || '').trim();
  if (!sid || !line) return;
  const lines = nativeBrowserTabNotes.get(sid) || [];
  lines.push(String(line).slice(0, 300));
  nativeBrowserTabNotes.set(sid, lines.slice(-8));
}

function takeNativeTabNotes(sessionId) {
  const sid = String(sessionId || '').trim();
  const lines = nativeBrowserTabNotes.get(sid) || [];
  nativeBrowserTabNotes.delete(sid);
  return lines;
}

function forgetNativeTabFromRegistry(sessionId, partition, tabId) {
  const sid = String(sessionId || '').trim();
  const registry = getNativeTabRegistry(sid, partition, false);
  if (!registry) return;
  registry.tabIds = registry.tabIds.filter((id) => id !== tabId);
  if (registry.activeTabId === tabId) registry.activeTabId = registry.tabIds[0] || '';
  if (!registry.tabIds.length) nativeBrowserSessionTabs.delete(nativeSessionKey(sid, partition));
}

// Closes one tab (awake or asleep) and removes it from its chat's tab list.
function closeNativeTabByKey(key, reason = '') {
  nativeBrowserViewportOverrides.delete(key);
  const asleep = nativeBrowserSleepingTabs.get(key);
  let sid = '';
  let tabId = '';
  let title = '';
  if (asleep) {
    nativeBrowserSleepingTabs.delete(key);
    forgetNativeTabFromRegistry(asleep.sessionId, asleep.partition, asleep.tabId);
    ({ sessionId: sid, tabId, title } = asleep);
  } else {
    const view = nativeBrowserViews.get(key);
    if (!view) return false;
    const meta = nativeViewMeta(view);
    try {
      destroyNativeBrowserView(meta.partition, meta.tabId, view);
    } catch (error) {
      writeGatewayLog(`[main][native-browser-close] failed tab=${meta.tabId}: ${error?.message || error}\n`);
      return false;
    }
    forgetNativeTabFromRegistry(meta.sessionId, meta.partition, meta.tabId);
    sid = String(meta.sessionId || '');
    tabId = meta.tabId;
    title = meta.title || meta.url || '';
  }
  if (reason === 'tab-limit') {
    noteNativeTab(sid, `Closed the oldest tab "${String(title).slice(0, 80)}" (this chat reached ${nativeBrowserMemoryPolicy.maxTabsPerSession} tabs).`);
  }
  writeGatewayLog(`[main][native-browser-close] ${JSON.stringify({ sessionId: sid, tabId, reason, asleep: !!asleep })}\n`);
  return true;
}

// Frees a hidden tab's renderer but keeps the tab (URL + title) in its chat's
// tab list. The next select/use reloads it (wakeSleepingNativeTab).
function sleepNativeBrowserView(view, reason) {
  const meta = nativeViewMeta(view);
  if (meta.closing || nativeTabPresented(meta) || nativeBrowserLeaseHeld(meta)) return false;
  const wc = view.webContents;
  const url = (wc && !wc.isDestroyed() ? wc.getURL() : '') || meta.url || 'about:blank';
  const entry = {
    sessionId: String(meta.sessionId || ''),
    partition: meta.partition,
    tabId: meta.tabId,
    url,
    title: (wc && !wc.isDestroyed() ? wc.getTitle() : '') || meta.title || '',
    openerTabId: meta.openerTabId || '',
    lastActivityAt: meta.lastActivityAt || Date.now(),
    sleptAt: Date.now(),
    reason,
  };
  try {
    destroyNativeBrowserView(meta.partition, meta.tabId, view);
  } catch (error) {
    writeGatewayLog(`[main][native-browser-sleep] failed tab=${meta.tabId}: ${error?.message || error}\n`);
    return false;
  }
  nativeBrowserSleepingTabs.set(nativeTabKey(entry.partition, entry.tabId), entry);
  noteNativeTab(entry.sessionId, describeNativeTabSleep(entry));
  writeGatewayLog(`[main][native-browser-sleep] ${JSON.stringify({ sessionId: entry.sessionId, tabId: entry.tabId, reason })}\n`);
  return true;
}

// A freshly created view for a sleeping tab reloads its page, unless the
// caller is about to load a different URL anyway (replaceUrl).
function wakeSleepingNativeTab(view, partition, tabId, options = {}) {
  const key = nativeTabKey(partition, tabId);
  const asleep = nativeBrowserSleepingTabs.get(key);
  if (!asleep) return;
  nativeBrowserSleepingTabs.delete(key);
  const meta = nativeViewMeta(view);
  meta.url = asleep.url;
  meta.title = asleep.title;
  if (!meta.openerTabId) meta.openerTabId = asleep.openerTabId || '';
  // A woken tab is a new webContents: give it back its viewport override.
  const viewport = nativeBrowserViewportOverrides.get(key);
  if (viewport) reapplyNativeViewport(view.webContents, viewport).catch(() => {});
  if (options.replaceUrl === true || !asleep.url || asleep.url === 'about:blank') return;
  noteNativeTab(asleep.sessionId, `Woke "${String(asleep.title || asleep.url).slice(0, 80)}": it was asleep to save memory, so the page reloaded.`);
  meta.waking = loadNativeUrlWithBudget(view.webContents, asleep.url, NATIVE_BROWSER_LOAD_BUDGET_MS)
    .catch((error) => { meta.lastError = String(error?.message || error); return null; })
    .finally(() => { meta.waking = null; });
}

// Pages with edited fields, a non-empty editor or audible media never sleep
// (NATIVE_SLEEP_SAFETY_SCRIPT). A crashed or gone renderer has nothing to lose.
async function nativeTabSafeToSleep(view) {
  const meta = nativeViewMeta(view);
  const wc = view.webContents;
  if (!wc || wc.isDestroyed() || meta.crashed) return true;
  try {
    const result = await withNativePageTimeout(wc.executeJavaScript(NATIVE_SLEEP_SAFETY_SCRIPT, true), 1500, meta, 'the sleep check');
    return result?.safe === true;
  } catch {
    return false;
  }
}

function nativeBrowserUiProcessIds() {
  const pids = [];
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      const pid = win.webContents?.getOSProcessId?.();
      if (pid) pids.push(pid);
    } catch {}
  }
  return pids;
}

function nativeBrowserMemoryTabs(now) {
  const tabs = [];
  for (const [key, view] of nativeBrowserViews) {
    const meta = nativeViewMeta(view);
    if (meta.closing) continue;
    tabs.push({
      key,
      sessionId: String(meta.sessionId || ''),
      presented: nativeTabPresented(meta),
      leased: nativeBrowserLeaseHeld(meta),
      protected: Number(meta.keepAwakeUntil || 0) > now || !!meta.waking,
      asleep: false,
      lastActivityAt: meta.lastActivityAt,
    });
  }
  for (const [key, entry] of nativeBrowserSleepingTabs) {
    tabs.push({ key, sessionId: entry.sessionId, presented: false, leased: false, asleep: true, lastActivityAt: entry.lastActivityAt });
  }
  return tabs;
}

// Runs every resource sample (10 s) and shortly after a tab opens: closes tabs
// past the idle limit or the per-chat tab ceiling, then puts hidden tabs to
// sleep when idle, over the awake caps, or when memory is short.
async function enforceNativeBrowserMemoryPolicy(now = Date.now(), { processMetrics = null } = {}) {
  if (nativeBrowserMemoryEnforcing) return { closed: 0, slept: 0, pressure: null };
  nativeBrowserMemoryEnforcing = true;
  try {
    const policy = nativeBrowserMemoryPolicy;
    let closed = 0;
    let slept = 0;
    for (const { key, reason } of planNativeTabCloses(nativeBrowserMemoryTabs(now), { now, policy })) {
      if (closeNativeTabByKey(key, reason)) closed += 1;
    }
    const metrics = processMetrics || readNativeBrowserProcessMetrics();
    const pressure = nativeMemoryPressure({
      freeBytes: os.freemem(),
      totalBytes: os.totalmem(),
      browserBytes: sumNativeBrowserPageBytes(metrics, nativeBrowserUiProcessIds()),
      policy,
    });
    // A page found unsafe to sleep stays awake for a minute and the planner
    // picks the next least recently used tab instead.
    for (let round = 0; round < 3; round += 1) {
      const plan = planNativeTabSleeps(nativeBrowserMemoryTabs(now), { now, policy, pressure });
      if (!plan.length) break;
      let skipped = false;
      for (const { key, reason } of plan) {
        const view = nativeBrowserViews.get(key);
        if (!view) continue;
        if (!(await nativeTabSafeToSleep(view))) {
          nativeViewMeta(view).keepAwakeUntil = now + 60_000;
          skipped = true;
          continue;
        }
        if (sleepNativeBrowserView(view, reason)) slept += 1;
      }
      if (!skipped) break;
    }
    if (closed || slept) {
      try { broadcastNativeBrowserState(); } catch {}
      stopNativeBrowserResourceSamplerIfIdle();
    }
    return { closed, slept, pressure };
  } finally {
    nativeBrowserMemoryEnforcing = false;
  }
}

function scheduleNativeBrowserMemoryCheck() {
  if (nativeBrowserMemoryCheckTimer) return;
  nativeBrowserMemoryCheckTimer = setTimeout(() => {
    nativeBrowserMemoryCheckTimer = null;
    void enforceNativeBrowserMemoryPolicy().catch((error) => {
      writeGatewayLog(`[main][native-browser-memory] check failed: ${error?.message || error}\n`);
    });
  }, 250);
  nativeBrowserMemoryCheckTimer.unref?.();
}

// Settings pushed by the gateway (Settings > In-app browser): awake tabs per
// chat and ad/tracker blocking with per-site exceptions.
function applyNativeBrowserPolicy(policy = {}) {
  const adBlocking = nativeAdBlocker.configure({
    enabled: policy.blockAds !== false,
    allowSites: Array.isArray(policy.adAllowSites) ? policy.adAllowSites : [],
  });
  nativeBrowserMemoryPolicy = resolveNativeBrowserMemoryPolicy({
    maxLiveTabsPerSession: policy.maxLiveTabsPerChat,
    closeAfterMs: NATIVE_BROWSER_IDLE_CLOSE_MS,
  }, process.env, os.totalmem());
  nativeBrowserPolicyStamp = String(policy.stamp || '');
  scheduleNativeBrowserMemoryCheck();
  return describeNativeBrowserMemory({ adBlocking });
}

function describeNativeBrowserMemory(extra = {}) {
  const policy = nativeBrowserMemoryPolicy;
  let awake = 0;
  for (const view of nativeBrowserViews.values()) if (!nativeViewMeta(view).closing) awake += 1;
  return {
    stamp: nativeBrowserPolicyStamp,
    awakeTabs: awake,
    asleepTabs: nativeBrowserSleepingTabs.size,
    policy: {
      maxLiveTabsPerChat: policy.maxLiveTabsPerSession,
      maxLiveTabsTotal: policy.maxLiveTabsTotal,
      maxTabsPerChat: policy.maxTabsPerSession,
      sleepAfterMinutes: Math.round(policy.sleepAfterMs / 60_000),
      closeAfterHours: Math.round(policy.closeAfterMs / 360_000) / 10,
      browserBudgetMb: Math.round(policy.browserBudgetBytes / (1024 * 1024)),
    },
    adBlocking: nativeAdBlocker.snapshot(),
    timestamp: Date.now(),
    ...extra,
  };
}

async function sampleNativeBrowserResources() {
  if (nativeBrowserResourceSampleInFlight || !nativeBrowserViews.size) return;
  nativeBrowserResourceSampleInFlight = true;
  try {
    const processMetrics = readNativeBrowserProcessMetrics();
    await enforceNativeBrowserMemoryPolicy(Date.now(), { processMetrics });
    if (!nativeBrowserViews.size) return;
    const gpu = readNativeBrowserGpuDiagnostics();
    const views = Array.from(nativeBrowserViews.values()).slice(0, NATIVE_BROWSER_RESOURCE_MAX_VIEWS_PER_SAMPLE);
    await Promise.allSettled(views.map((view) => collectNativeBrowserResourceMetrics(view, processMetrics, gpu)));
  } finally {
    nativeBrowserResourceSampleInFlight = false;
  }
}

function startNativeBrowserResourceSampler() {
  if (nativeBrowserResourceTimer) return;
  nativeBrowserResourceTimer = setInterval(() => { void sampleNativeBrowserResources(); }, NATIVE_BROWSER_RESOURCE_SAMPLE_INTERVAL_MS);
  nativeBrowserResourceTimer.unref?.();
}

function stopNativeBrowserResourceSamplerIfIdle() {
  if (nativeBrowserViews.size || !nativeBrowserResourceTimer) return;
  clearInterval(nativeBrowserResourceTimer);
  nativeBrowserResourceTimer = null;
}

function applyNativeBrowserVisibilityPolicy(view, presented = false) {
  if (!view) return;
  const meta = nativeViewMeta(view);
  meta.presented = presented === true;
  meta.visible = meta.presented && nativeBrowserState.attached === true && nativeBrowserState.visible === true;
  const wc = view.webContents;
  if (!wc || wc.isDestroyed?.()) return;
  try {
    // Idle tabs throttle; bounded activity leases temporarily enable rendering.
    const leased = nativeBrowserLeaseHeld(meta);
    const throttled = !leased;
    wc.setBackgroundThrottling(throttled);
    const hostWC = meta.automationHost?.webContents;
    if (hostWC && !hostWC.isDestroyed()) hostWC.setBackgroundThrottling(throttled);
    meta.backgroundThrottling = wc.backgroundThrottling !== false;
    if (!leased) meta.activityLeaseExpiresAt = 0;
  } catch {
    meta.backgroundThrottling = true;
  }
}

async function getNativeBrowserResourceMetrics({ sessionId = '', tabId = '' } = {}) {
  const sid = String(sessionId || '').trim();
  const partition = resolveNativePartition(sid, '');
  const registry = getNativeTabRegistry(sid, partition, false);
  const resolvedTabId = String(tabId || registry?.activeTabId || '').trim();
  const view = resolvedTabId ? getNativeViewByPartition(partition, resolvedTabId) : null;
  if (!view) {
    return {
      sessionId: sid,
      tabId: resolvedTabId,
      available: nativeBrowserState.available,
      metrics: null,
      timestamp: Date.now(),
    };
  }
  const metrics = await collectNativeBrowserResourceMetrics(
    view,
    readNativeBrowserProcessMetrics(),
    readNativeBrowserGpuDiagnostics(),
  );
  return { sessionId: sid, tabId: resolvedTabId, available: true, metrics, timestamp: Date.now() };
}

function nativeTabsForSession(sessionId, partition, activeTabId = '') {
  const registry = getNativeTabRegistry(sessionId, partition, false);
  const activeId = String(activeTabId || registry?.activeTabId || '').trim();
  // Sleeping tabs (no renderer) stay in the list; selecting one wakes it.
  const liveTabIds = (registry?.tabIds || []).filter((tabId) => !!getNativeViewByPartition(partition, tabId)
    || nativeBrowserSleepingTabs.has(nativeTabKey(partition, tabId)));
  if (registry && liveTabIds.length !== registry.tabIds.length) {
    registry.tabIds = liveTabIds;
    if (!liveTabIds.includes(registry.activeTabId)) registry.activeTabId = liveTabIds[0] || '';
    if (!liveTabIds.length) nativeBrowserSessionTabs.delete(nativeSessionKey(sessionId, partition));
  }
  return liveTabIds.map((tabId, index) => {
    const view = getNativeViewByPartition(partition, tabId);
    const asleep = view ? null : nativeBrowserSleepingTabs.get(nativeTabKey(partition, tabId));
    const meta = view ? refreshNativeViewMeta(view) : { url: asleep?.url || 'about:blank', title: asleep?.title || '', loading: false, lastError: '' };
    const wc = view?.webContents;
    return {
      id: tabId,
      index,
      asleep: !!asleep,
      title: meta.title || 'New Tab',
      url: meta.url || 'about:blank',
      loading: meta.loading === true,
      active: tabId === activeId,
      canGoBack: !!(wc && !wc.isDestroyed() && wc.canGoBack?.()),
      canGoForward: !!(wc && !wc.isDestroyed() && wc.canGoForward?.()),
    };
  });
}

// Broadcasts the PRESENTED (canvas-visible) view's state to the renderer.
function broadcastNativeBrowserState(extra = {}) {
  const partition = presentedNativePartition;
  const tabId = presentedNativeTabId;
  const view = partition ? getNativeViewByPartition(partition, tabId) : null;
  if (view) {
    const meta = refreshNativeViewMeta(view);
    nativeBrowserState.url = meta.url;
    nativeBrowserState.title = meta.title;
    nativeBrowserState.loading = meta.loading;
    nativeBrowserState.lastError = meta.lastError || '';
    nativeBrowserState.sessionId = String(meta.sessionId || nativeBrowserState.sessionId || '').trim();
  }
  nativeBrowserState.activeTabId = tabId || '';
  nativeBrowserState.tabs = nativeTabsForSession(nativeBrowserState.sessionId, partition, tabId);
  nativeBrowserState.profile = partition ? nativeProfileFromPartition(partition) : nativeBrowserState.profile;
  nativeBrowserState.profileLabel = partition
    ? resolveNativeProfileDescriptor(nativeBrowserState.profile).label
    : nativeBrowserState.profileLabel;
  nativeBrowserState.partition = partition || nativeBrowserState.partition;
  cuaPresenter.check();
  // The tab on screen's waiting site-permission requests (the bar above the page).
  const permissionPrompts = partition && tabId && nativePermissionBrokerInstance ? nativePermissionBrokerInstance.pendingForTab(partition, tabId) : [];
  const payload = { ...nativeBrowserState, permissionPrompts, ...extra, timestamp: Date.now() };
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('native-browser-state', payload); } catch {}
  }
  return payload;
}

// Per-session state payload (used by RPC results so each owner/profile gets its
// OWN url/title/loading rather than whatever happens to be presented).
function nativeSessionStatePayload(sessionId, view, partition, extra = {}) {
  const meta = view ? refreshNativeViewMeta(view) : { url: 'about:blank', title: '', loading: false, lastError: '', tabId: '' };
  const registry = getNativeTabRegistry(sessionId, partition, false);
  const activeTabId = String(registry?.activeTabId || meta.tabId || '').trim();
  const profile = nativeProfileFromPartition(partition);
  const profileDescriptor = resolveNativeProfileDescriptor(profile);
  return {
    sessionId: String(sessionId || ''),
    profile,
    profileLabel: profileDescriptor.label,
    partition,
    attached: extra.attached !== undefined ? extra.attached : true,
    url: meta.url || 'about:blank',
    title: meta.title || '',
    loading: meta.loading === true,
    lastError: meta.lastError || '',
    activeTabId,
    tabs: nativeTabsForSession(sessionId, partition, activeTabId),
    presented: partition === presentedNativePartition && activeTabId === presentedNativeTabId,
    timestamp: Date.now(),
    ...extra,
  };
}

// Emits a session state payload and, when that session's view is the presented
// one, refreshes the canvas-facing broadcast too.
function emitNativeSessionState(sessionId, view, partition, extra = {}) {
  const payload = nativeSessionStatePayload(sessionId, view, partition, extra);
  const meta = view ? nativeViewMeta(view) : null;
  if (partition === presentedNativePartition && (!meta || meta.tabId === presentedNativeTabId)) broadcastNativeBrowserState();
  return payload;
}

const cuaPresenter = require('./cua-pointer-window').createPointerPresenter(BrowserWindow, () => mainWindow, view => {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused() || !mainWindow.isVisible() || view.webContents.isDestroyed()) return null;
  const meta = nativeViewMeta(view);
  if (!nativeBrowserState.visible || !nativeBrowserState.attached || meta.partition !== presentedNativePartition || meta.tabId !== presentedNativeTabId) return null;
  const b = view.getBounds(), host = mainWindow.getContentBounds(), scale = view.webContents.getZoomFactor();
  if (!b.width || !b.height) return null;
  const rect = { x:host.x+b.x, y:host.y+b.y, width:b.width, height:b.height };
  // Geometry only: a navigation is handled by cuaPresenter.changed() with a short
  // linger, so a click that opens a link still shows where it landed.
  return { rect, scale, key:[rect.x,rect.y,b.width,b.height,scale].join(':') };
});
const CUA_NAV_LINGER_MS = 1500;
function showCuaAction(view, payload, point, doc, clicked = false) {
  if (!payload.opId) return null;
  // The doc-scoped cue (mobile live view) is only for the same document, but the
  // desktop pointer still paints a click that started a navigation, briefly.
  const sameDoc = nativeViewMeta(view).cuaDoc === doc;
  cuaPresenter.show(view,point.x,point.y,lastActivityPalette.split(' '),clicked, sameDoc ? 0 : CUA_NAV_LINGER_MS);
  if (!sameDoc) return null;
  return {x:point.x,y:point.y,clicked,doc:`${view.webContents.id}:${doc||0}`};
}

// Loading a page in an attached view can take keyboard focus from the app UI
// (the chat composer mid-sentence). Hand it back unless the user clicked or
// typed in the page. Agent input is tagged so it never counts as the user's.
let appUiBlurAt = 0;
function ensureAppUiFocusTracker() {
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.__promFocusTracked) return;
  win.__promFocusTracked = true;
  win.webContents.on('blur', () => { appUiBlurAt = Date.now(); });
}
function markNativeAgentInput(wc, ms = 1500) {
  try { wc.__promAgentInputUntil = Math.max(Number(wc.__promAgentInputUntil || 0), Date.now() + ms); } catch {}
}
function shouldReturnFocusToAppUi({ now, appUiBlurAt: blurAt, userInputAt, attached, windowFocused }) {
  if (!attached || !windowFocused) return false;
  if (now - Number(userInputAt || 0) < 1500) return false;
  return Math.abs(now - Number(blurAt || 0)) < 400;
}
function wireNativeFocusGuard(view) {
  const wc = view.webContents;
  const meta = nativeViewMeta(view);
  ensureAppUiFocusTracker();
  wc.on('input-event', (_event, input = {}) => {
    if (!/^(mouseDown|rawKeyDown|keyDown|char|touchStart|gestureTap|gestureTapDown)$/.test(String(input.type || ''))) return;
    if (Date.now() <= Number(wc.__promAgentInputUntil || 0)) return;
    meta.userInputAt = Date.now();
  });
  wc.on('focus', () => {
    // The app UI's blur can arrive just after the view's focus.
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || wc.isDestroyed()) return;
      if (!shouldReturnFocusToAppUi({ now: Date.now(), appUiBlurAt, userInputAt: meta.userInputAt,
        attached: meta.attached === true, windowFocused: mainWindow.isFocused() })) return;
      try { mainWindow.webContents.focus(); } catch {}
    }, 30);
  });
}
function wireNativeViewEvents(view, partition, sessionId, tabId) {
  const wc = view.webContents;
  const meta = nativeViewMeta(view);
  wireNativeFocusGuard(view);
  const onUpdate = () => {
    if (partition === presentedNativePartition && tabId === presentedNativeTabId) broadcastNativeBrowserState();
  };
  // Keep a bounded console history with the WebContents. The gateway can read
  // this directly even after its own session map has been rebuilt.
  wc.on('console-message', (_e, level, message) => {
    const levelNames = ['verbose', 'info', 'warning', 'error'];
    const levelName = typeof level === 'number' ? (levelNames[level] || 'log') : String(level || 'log');
    appendNativeDiagnosticEntry(meta, {
      source: 'electron_console',
      level: levelName,
      message,
      ts: Date.now(),
      url: wc.getURL?.() || meta.url,
    });
    if (String(message || '').includes('[inhouse-preload]')) writeGatewayLog(`[main][inhouse-view] ${message}\n`);
  });
  wc.on('preload-error', (_e, preloadPath, error) => {
    writeGatewayLog(`[main][inhouse-preload-error] ${preloadPath}: ${error && error.message ? error.message : error}\n`);
  });
  // Web Bluetooth: there is no device chooser, so no device is ever picked for the page.
  wc.on('select-bluetooth-device', (event, _list, callback) => { event.preventDefault(); try { callback(''); } catch {} });
  // alert/confirm/prompt/beforeunload: answered at once and reported to the
  // next tool result instead of wedging the hidden tab (native-browser-dialogs.js).
  installNativeDialogHandling(wc, meta, {
    log: (line) => writeGatewayLog(`[main][native-dialog] ${line}\n`),
    onRecord: (entry) => {
      appendNativeDiagnosticEntry(meta, { source: 'dialog', level: 'info', message: describeNativeDialogs([entry])[0], ts: entry.ts, url: entry.url });
      onUpdate();
    },
  });
  // Remembers typing on the page so the sleep check never unloads an edited editor.
  wc.on('dom-ready', () => { wc.executeJavaScript(NATIVE_EDIT_TRACKER_SCRIPT, true).catch(() => {}); });
  // Chromium's hang monitor: lets a timed-out action say "the page is not responding".
  wc.on('unresponsive', () => { if (!meta.unresponsiveSince) meta.unresponsiveSince = Date.now(); onUpdate(); });
  wc.on('responsive', () => { meta.unresponsiveSince = 0; onUpdate(); });
  wc.once('destroyed', () => {
    releaseNativeBrowserLease(view);
    const host = nativeBrowserAutomationHosts.get(nativeTabKey(partition, tabId));
    nativeBrowserAutomationHosts.delete(nativeTabKey(partition, tabId));
    try { if (host && !host.isDestroyed()) host.destroy(); } catch {}
    nativeBrowserViews.delete(nativeTabKey(partition, tabId));
    // A page closed itself (window.close() in an OAuth popup). Prometheus-initiated
    // closes set meta.closing and update the registry themselves.
    if (!meta.closing) forgetSelfClosedNativeTab(sessionId, partition, tabId, meta.openerTabId);
    stopNativeBrowserResourceSamplerIfIdle();
  });
  wc.setWindowOpenHandler(({ url }) => {
    try {
      const targetUrl = normalizeBrowserUrlForLoad(url);
      // OAuth and payment popups answer through window.opener/postMessage, so
      // Chromium creates the popup (keeping the opener link) and Prometheus
      // adopts its WebContents as a new in-app tab.
      if (canAdoptNativePopup()) {
        return {
          action: 'allow',
          createWindow: (options) => {
            const created = ensureNativeBrowserView(sessionId, '', '', {
              forceNew: true, adoptWebContents: options.webContents, openerTabId: tabId,
            });
            presentNativeView(created.partition, created.tabId, sessionId);
            return created.wc;
          },
        };
      }
      Promise.resolve().then(async () => {
        const created = ensureNativeBrowserView(sessionId, '', '', { forceNew: true });
        presentNativeView(partition, created.tabId, sessionId);
        if (targetUrl !== 'about:blank') await created.view.webContents.loadURL(targetUrl);
      }).catch((err) => { meta.lastError = err?.message || String(err); onUpdate(); });
    } catch (err) {
      meta.lastError = err?.message || String(err);
      onUpdate();
    }
    return { action: 'deny' };
  });
  wc.on('did-start-loading', () => { meta.loading = true; onUpdate(); });
  wc.on('did-stop-loading', () => { meta.loading = false; onUpdate(); });
  wc.on('did-finish-load', () => {
    if (meta.designMode === true) {
      try { wc.send('prometheus-design-mode', { enabled: true }); } catch {}
    }
  });
  wc.on('did-navigate', (_event, url) => { meta.lastError = ''; meta.crashed = null; meta.unresponsiveSince = 0; meta.url = url || wc.getURL() || meta.url; meta.title = wc.getTitle() || meta.title || ''; onUpdate(); });
  // A page that navigated away can no longer use an answer it was waiting for.
  wc.on('did-start-navigation', (details) => {
    if (details?.isMainFrame !== false) { meta.cuaDoc=(meta.cuaDoc||0)+1; cuaPresenter.changed(view, CUA_NAV_LINGER_MS); }
    if (details?.isMainFrame && !details?.isSameDocument && nativePermissionBrokerInstance) nativePermissionBrokerInstance.dropTab(meta.partition, meta.tabId);
  });
  wc.on('did-navigate-in-page', (_event, url) => { meta.lastError = ''; meta.url = url || wc.getURL() || meta.url; meta.title = wc.getTitle() || meta.title || ''; onUpdate(); });
  wc.on('page-title-updated', (_event, title) => { meta.title = title || wc.getTitle() || ''; onUpdate(); });
  // Sub-frame (ad iframe) failures and replaced navigations (-3) are not tab errors.
  wc.on('did-fail-load', (_event, code, description, validatedURL, isMainFrame) => {
    if (isMainFrame === false || code === -3) return;
    meta.lastError = description || 'Native browser load failed.';
    meta.url = validatedURL || wc.getURL() || meta.url;
    onUpdate();
  });
  wc.on('render-process-gone', (_event, details = {}) => {
    meta.crashed = { reason: details.reason || '', exitCode: details.exitCode, at: Date.now() };
    // A crashed tab must not keep a render slot that other tabs are waiting for.
    nativeBrowserLeases.forget(view);
    appendNativeDiagnosticEntry(meta, {
      source: 'render_process',
      level: 'error',
      message: `Renderer exited${details.reason ? ` (${details.reason})` : ''}${details.exitCode != null ? ` with code ${details.exitCode}` : ''}.`,
      ts: Date.now(),
      url: wc.getURL?.() || meta.url,
    });
    meta.lastError = `Native browser renderer exited${details.reason ? `: ${details.reason}` : '.'}`;
    onUpdate();
  });
}

// Ensures a view exists for the resolved profile partition and tab, and maps
// the session to it. Returns { view, partition, tabId }.
function ensureNativeBrowserView(sessionId = '', profileId = '', requestedTabId = '', options = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Prometheus window is not ready.');
  if (!refreshNativeBrowserAvailability()) throw new Error('Electron native browser surface is unavailable in this runtime.');
  const partition = resolveNativePartition(sessionId, profileId);
  const sid = String(sessionId || '').trim();
  if (sid) nativeBrowserSessionPartitions.set(sid, partition);
  const registry = getNativeTabRegistry(sid, partition, true);
  let tabId = String(requestedTabId || '').trim();
  if (!tabId && options.forceNew !== true) tabId = String(registry.activeTabId || registry.tabIds[0] || '').trim();
  if (!tabId) tabId = createNativeBrowserTabId();
  if (!registry.tabIds.includes(tabId)) registry.tabIds.push(tabId);
  registry.activeTabId = tabId;

  let view = getNativeViewByPartition(partition, tabId);
  if (view) {
    // Any open/navigate/automation call resolves its view here, so this is the idle clock.
    nativeViewMeta(view).lastActivityAt = Date.now();
    return { view, wc: view.webContents, partition, tabId };
  }

  const profileDescriptor = resolveNativeProfileDescriptor(partition);
  const webPreferences = {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    // Idle tabs throttle; only a bounded activity lease disables throttling.
    backgroundThrottling: true,
    preload: path.join(__dirname, 'inhouse-browser-preload.js'),
  };
  if (profileDescriptor.session) webPreferences.session = profileDescriptor.session;
  else webPreferences.partition = partition;
  let creationError = null;
  // window.open popups arrive as a WebContents Chromium already created (and
  // linked to its opener); only WebContentsView can adopt one.
  const adopt = options.adoptWebContents || null;
  for (const implementation of nativeBrowserViewImplementations()) {
    if (adopt && implementation.kind !== 'web-contents') continue;
    let candidate = null;
    try {
      candidate = new implementation.Constructor(adopt ? { webContents: adopt } : { webPreferences });
      candidate.__prometheusNativeBrowserViewKind = implementation.kind;
      // Start in the automation host below. Attaching a never-rendered view to
      // the main window first couples its initial compositor to UI presentation.
      view = candidate;
      break;
    } catch (error) {
      creationError = error;
      writeGatewayLog(`[main] Failed to create ${implementation.kind} native browser view: ${error?.message || error}\n`);
      try { detachNativeBrowserView(candidate); } catch {}
      try {
        if (candidate?.webContents && !candidate.webContents.isDestroyed()) candidate.webContents.destroy?.();
      } catch {}
    }
  }
  if (!view) throw creationError || new Error('Electron native browser surface could not be created.');

  view.setBounds({ x: 0, y: 0, ...(nativeLastPanelSize || NATIVE_BROWSER_AUTOMATION_SIZE) });
  applyNativeBrowserUserAgent(view);
  const meta = nativeViewMeta(view);
  meta.sessionId = sid;
  meta.partition = partition;
  meta.tabId = tabId;
  meta.openerTabId = String(options.openerTabId || '');
  wireNativeViewEvents(view, partition, sid, tabId);
  nativeBrowserViews.set(nativeTabKey(partition, tabId), view);
  parkNativeBrowserView(view);
  ensureNativeBrowserNetworkObserver(view, partition);
  applyNativeBrowserVisibilityPolicy(view, false);
  startNativeBrowserResourceSampler();
  wakeSleepingNativeTab(view, partition, tabId, options);
  scheduleNativeBrowserMemoryCheck();
  // Callers such as newNativeBrowserTab destructure `wc`; returning only the view
  // made every new-tab-with-URL fail with "reading 'loadURL'" of undefined.
  return { view, wc: view.webContents, partition, tabId };
}

function canAdoptNativePopup() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return nativeBrowserViewImplementations().some((implementation) => implementation.kind === 'web-contents');
}

// A tab whose page closed itself: drop it from the registry and show its
// opener (or the last tab) so the panel never points at a dead tab.
function forgetSelfClosedNativeTab(sessionId, partition, tabId, openerTabId = '') {
  const sid = String(sessionId || '').trim();
  const registry = getNativeTabRegistry(sid, partition, false);
  if (!registry || !registry.tabIds.includes(tabId)) return;
  registry.tabIds = registry.tabIds.filter((id) => id !== tabId);
  if (!registry.tabIds.length) {
    nativeBrowserSessionTabs.delete(nativeSessionKey(sid, partition));
    if (presentedNativePartition === partition && presentedNativeTabId === tabId) {
      presentedNativePartition = '';
      presentedNativeTabId = '';
      nativeBrowserState.attached = false;
      nativeBrowserState.visible = false;
      nativeBrowserState.bounds = { ...NATIVE_BROWSER_EMPTY_BOUNDS };
      nativeBrowserState.activeTabId = '';
      nativeBrowserState.tabs = [];
      broadcastNativeBrowserState({ attached: false, visible: false, activeTabId: '', tabs: [] });
    }
    return;
  }
  if (registry.activeTabId !== tabId) return;
  registry.activeTabId = registry.tabIds.includes(openerTabId) ? openerTabId : registry.tabIds[registry.tabIds.length - 1];
  if (presentedNativePartition === partition && presentedNativeTabId === tabId) {
    setImmediate(() => {
      try { presentNativeView(partition, registry.activeTabId, sid); broadcastNativeBrowserState(); } catch {}
    });
  }
}

function requireNativeViewForSession(sessionId, profileId = '', tabId = '') {
  const { view, partition, tabId: resolvedTabId } = ensureNativeBrowserView(sessionId, profileId, tabId);
  const wc = view.webContents;
  if (!wc || wc.isDestroyed()) throw new Error('Native browser view is not available.');
  return { view, wc, partition, tabId: resolvedTabId };
}

// Makes one profile's view the canvas-visible one. Detached inactive views keep
// their WebContents alive for automation, while avoiding multiple attached
// WebContentsViews (which can report incorrect visibility on macOS).
function presentNativeView(partition, tabId = '', sessionId = '') {
  const sid = String(sessionId || nativeBrowserState.sessionId || '').trim();
  const registry = getNativeTabRegistry(sid, partition, true);
  const selectedTabId = String(tabId || registry.activeTabId || registry.tabIds[0] || '').trim();
  if (selectedTabId) registry.activeTabId = selectedTabId;
  presentedNativePartition = partition;
  presentedNativeTabId = selectedTabId;
  if (sid) nativeBrowserState.sessionId = sid;
  nativeBrowserState.activeTabId = selectedTabId;
  nativeBrowserState.partition = partition;
  nativeBrowserState.profile = nativeProfileFromPartition(partition);
  for (const [, v] of nativeBrowserViews) {
    const meta = nativeViewMeta(v);
    const isSelected = meta.partition === partition && meta.tabId === selectedTabId;
    applyNativeBrowserVisibilityPolicy(v, isSelected);
    if (isSelected && nativeBrowserState.attached && nativeBrowserState.visible) attachNativeBrowserView(v);
    else parkNativeBrowserView(v);
  }
}

function setNativeBrowserBounds(bounds = {}, sessionId = '', tabId = '') {
  const sid = String(sessionId || nativeBrowserState.sessionId || '').trim();
  const partition = resolveNativePartition(sid, '');
  if (!nativeBrowserState.attached) {
    nativeBrowserState.visible = false;
    nativeBrowserState.bounds = { ...NATIVE_BROWSER_EMPTY_BOUNDS };
    for (const view of nativeBrowserViews.values()) parkNativeBrowserView(view);
    return broadcastNativeBrowserState({ visible: false });
  }
  if (tabId) {
    const registry = getNativeTabRegistry(sid, partition, false);
    if (registry?.tabIds.includes(String(tabId).trim())) registry.activeTabId = String(tabId).trim();
  }
  presentNativeView(partition);
  const next = clampNativeBrowserBoundsToContent(bounds);
  nativeBrowserState.bounds = next;
  nativeBrowserState.visible = nativeBrowserState.attached && next.width > 8 && next.height > 8;
  const view = getNativeViewByPartition(partition, presentedNativeTabId);
  if (view) {
    if (nativeBrowserState.visible) attachNativeBrowserView(view);
    nativeViewMeta(view).visible = nativeBrowserState.visible;
    try {
      if (nativeBrowserState.visible) {
        nativeViewMeta(view).automationSize = { width: next.width, height: next.height };
        if (next.width >= NATIVE_BROWSER_PANEL_SYNC_MIN.width && next.height >= NATIVE_BROWSER_PANEL_SYNC_MIN.height) {
          nativeLastPanelSize = { width: next.width, height: next.height };
        }
        view.setBounds(next);
      } else parkNativeBrowserView(view);
    } catch (err) {
      nativeViewMeta(view).lastError = err?.message || String(err);
    }
  }
  return broadcastNativeBrowserState();
}

function hideNativeBrowserSurface(reason = '') {
  nativeBrowserState.attached = false;
  nativeBrowserState.visible = false;
  nativeBrowserState.bounds = { ...NATIVE_BROWSER_EMPTY_BOUNDS };
  for (const [, view] of nativeBrowserViews) {
    applyNativeBrowserVisibilityPolicy(view, false);
    parkNativeBrowserView(view);
  }
  return broadcastNativeBrowserState({ reason, attached: false, visible: false });
}

async function openNativeBrowserSurface({ sessionId = '', url = '', profile = '', tabId = '', useDesktopProfile = false, loadBudgetMs = 0 } = {}) {
  if (!profile && useDesktopProfile === true && !nativeBrowserSessionPartitions.has(sessionId)) {
    profile = await require('./selected-browser-profile.cjs').readSelectedBrowserProfile(
      mainWindow, GATEWAY_URL, (id) => getImportedChromeProfile(USER_DATA_DIR, id),
    );
  }
  const { view, wc, partition, tabId: resolvedTabId } = requireNativeViewForSession(sessionId, profile, tabId);
  presentNativeView(partition, resolvedTabId, sessionId);
  nativeBrowserState.attached = true;
  if (sessionId) nativeBrowserState.sessionId = String(sessionId);
  const meta = nativeViewMeta(view);
  meta.lastError = '';
  const targetUrl = normalizeBrowserUrlForLoad(url || meta.url || 'about:blank');
  let loadNote = '';
  if (targetUrl && targetUrl !== 'about:blank') {
    loadNote = (await loadNativeUrlWithBudget(wc, targetUrl, nativeLoadBudgetMs(loadBudgetMs))).note || '';
  }
  meta.url = wc.getURL() || targetUrl;
  meta.title = wc.getTitle() || '';
  return emitNativeSessionState(sessionId, view, partition, loadNote ? { operationNote: loadNote } : {});
}

function nativeLoadBudgetMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.max(1000, Math.min(60000, ms)) : NATIVE_BROWSER_LOAD_BUDGET_MS;
}

// Idempotent attach used by the renderer to (re)mount + present the view without
// forcing a navigation. It only loads the requested URL when the view has no real
// page yet, which prevents the render → attach → reload → broadcast → render echo
// loop. Explicit navigation goes through openNativeBrowserSurface / navigate.
async function attachNativeBrowserSurface({ sessionId = '', url = '', profile = '', tabId = '' } = {}) {
  const { view, wc, partition, tabId: resolvedTabId } = requireNativeViewForSession(sessionId, profile, tabId);
  presentNativeView(partition, resolvedTabId, sessionId);
  nativeBrowserState.attached = true;
  if (sessionId) nativeBrowserState.sessionId = String(sessionId);
  const meta = nativeViewMeta(view);
  meta.lastError = '';
  const currentUrl = String(wc.getURL() || '').trim();
  const hasRealPage = currentUrl && currentUrl !== 'about:blank';
  if (!hasRealPage) {
    const targetUrl = normalizeBrowserUrlForLoad(url || meta.url || 'about:blank');
    if (targetUrl && targetUrl !== 'about:blank') await loadNativeUrlWithBudget(wc, targetUrl, NATIVE_BROWSER_LOAD_BUDGET_MS);
  }
  meta.url = wc.getURL() || meta.url || 'about:blank';
  meta.title = wc.getTitle() || meta.title || '';
  return broadcastNativeBrowserState();
}

async function navigateNativeBrowserSurface({ action = '', url = '', sessionId = '', tabId = '', loadBudgetMs = 0 } = {}) {
  const { view, wc, partition, tabId: resolvedTabId } = requireNativeViewForSession(sessionId, '', tabId);
  presentNativeView(partition, resolvedTabId, sessionId);
  const normalized = String(action || '').trim().toLowerCase();
  nativeViewMeta(view).lastError = '';
  let loadNote = '';
  if (normalized === 'back') {
    if (wc.canGoBack()) wc.goBack();
  } else if (normalized === 'forward') {
    if (wc.canGoForward()) wc.goForward();
  } else if (normalized === 'reload') {
    wc.reload();
  } else if (normalized === 'open') {
    loadNote = (await loadNativeUrlWithBudget(wc, normalizeBrowserUrlForLoad(url), nativeLoadBudgetMs(loadBudgetMs))).note || '';
  } else {
    throw new Error(`Unsupported native browser navigation action "${normalized || 'unknown'}".`);
  }
  return emitNativeSessionState(sessionId, view, partition, loadNote ? { operationNote: loadNote } : {});
}

function listNativeBrowserTabs({ sessionId = '', profile = '' } = {}) {
  const sid = String(sessionId || '').trim();
  const partition = resolveNativePartition(sid, profile);
  const registry = getNativeTabRegistry(sid, partition, false);
  return {
    sessionId: sid,
    profile: nativeProfileFromPartition(partition),
    partition,
    activeTabId: String(registry?.activeTabId || '').trim(),
    tabs: nativeTabsForSession(sid, partition, registry?.activeTabId || ''),
    attached: !!(registry && registry.tabIds.length),
    presented: partition === presentedNativePartition,
    timestamp: Date.now(),
  };
}

function selectNativeBrowserTab({ sessionId = '', tabId = '', index = null } = {}) {
  const sid = String(sessionId || '').trim();
  const partition = resolveNativePartition(sid, '');
  const registry = getNativeTabRegistry(sid, partition, false);
  if (!registry || !registry.tabIds.length) throw new Error('No native browser tabs are open.');
  const requested = String(tabId || '').trim();
  const selectedTabId = requested || registry.tabIds[Math.max(0, Math.min(registry.tabIds.length - 1, Number(index) || 0))];
  if (!registry.tabIds.includes(selectedTabId)) throw new Error('No native browser tab "' + selectedTabId + '".');
  let view = getNativeViewByPartition(partition, selectedTabId);
  // A sleeping tab gets a new renderer and reloads its page.
  if (!view && nativeBrowserSleepingTabs.has(nativeTabKey(partition, selectedTabId))) {
    view = ensureNativeBrowserView(sid, '', selectedTabId).view;
  }
  if (!view) throw new Error('The requested native browser tab is no longer available.');
  registry.activeTabId = selectedTabId;
  presentNativeView(partition, selectedTabId, sid);
  nativeBrowserState.attached = true;
  nativeBrowserState.sessionId = sid;
  return emitNativeSessionState(sid, view, partition);
}

async function newNativeBrowserTab({ sessionId = '', url = '', profile = '', loadBudgetMs = 0 } = {}) {
  const sid = String(sessionId || '').trim();
  const { view, wc, partition, tabId } = ensureNativeBrowserView(sid, profile, '', { forceNew: true });
  presentNativeView(partition, tabId, sid);
  nativeBrowserState.attached = true;
  nativeBrowserState.sessionId = sid;
  const meta = nativeViewMeta(view);
  meta.lastError = '';
  const targetUrl = normalizeBrowserUrlForLoad(url || 'about:blank');
  // Creating the view/tab is the durable operation. Navigation can fail or be
  // interrupted by a redirect/race after Chromium has already registered the
  // tab; do not turn that successful tab creation into an RPC 500.
  let navigationWarning = '';
  let loadNote = '';
  if (targetUrl && targetUrl !== 'about:blank') {
    try {
      loadNote = (await loadNativeUrlWithBudget(wc, targetUrl, nativeLoadBudgetMs(loadBudgetMs))).note || '';
    } catch (err) {
      navigationWarning = String(err?.message || err);
      meta.lastError = navigationWarning;
      appendNativeDiagnosticEntry(meta, {
        source: 'navigation',
        level: 'warning',
        message: `New tab navigation did not complete: ${navigationWarning}`,
        ts: Date.now(),
        url: targetUrl,
      });
    }
  }
  refreshNativeViewMeta(view);
  return emitNativeSessionState(sid, view, partition, navigationWarning ? {
    operationWarning: `Tab created, but navigation did not complete: ${navigationWarning}`,
  } : (loadNote ? { operationNote: loadNote } : {}));
}

function destroyNativeBrowserView(partition, tabId, view) {
  const key = nativeTabKey(partition, tabId);
  nativeViewMeta(view).closing = true;
  if (nativePermissionBrokerInstance) nativePermissionBrokerInstance.dropTab(partition, tabId);
  releaseNativeBrowserLease(view);
  unparkNativeBrowserView(view);
  detachNativeBrowserView(view);
  const host = nativeBrowserAutomationHosts.get(key);
  nativeBrowserAutomationHosts.delete(key);
  try { if (host && !host.isDestroyed()) host.destroy(); } catch {}
  try {
    if (view?.webContents && !view.webContents.isDestroyed()) view.webContents.destroy?.();
  } catch {}
  nativeBrowserViews.delete(key);
  stopNativeBrowserResourceSamplerIfIdle();
}

function closeNativeBrowserTab({ sessionId = '', tabId = '', index = null } = {}) {
  const sid = String(sessionId || '').trim();
  const partition = resolveNativePartition(sid, '');
  const registry = getNativeTabRegistry(sid, partition, false);
  if (!registry || !registry.tabIds.length) throw new Error('No native browser tabs are open.');
  const requested = String(tabId || '').trim();
  const activeIndex = registry.tabIds.indexOf(registry.activeTabId);
  const tabIndex = requested
    ? registry.tabIds.indexOf(requested)
    : (index == null
      ? Math.max(0, activeIndex)
      : Math.max(0, Math.min(registry.tabIds.length - 1, Number(index) || 0)));
  if (tabIndex < 0) throw new Error('No native browser tab "' + requested + '".');
  const closingTabId = registry.tabIds[tabIndex];
  const view = getNativeViewByPartition(partition, closingTabId);
  if (view) destroyNativeBrowserView(partition, closingTabId, view);
  nativeBrowserSleepingTabs.delete(nativeTabKey(partition, closingTabId));
  registry.tabIds.splice(tabIndex, 1);
  if (!registry.tabIds.length) {
    nativeBrowserSessionTabs.delete(nativeSessionKey(sid, partition));
    if (presentedNativePartition === partition) {
      presentedNativePartition = '';
      presentedNativeTabId = '';
      nativeBrowserState.attached = false;
      nativeBrowserState.visible = false;
      nativeBrowserState.bounds = { ...NATIVE_BROWSER_EMPTY_BOUNDS };
      nativeBrowserState.activeTabId = '';
      nativeBrowserState.tabs = [];
      broadcastNativeBrowserState({ attached: false, visible: false, activeTabId: '', tabs: [] });
    }
    return {
      sessionId: sid,
      profile: nativeProfileFromPartition(partition),
      partition,
      attached: false,
      activeTabId: '',
      tabs: [],
      presented: false,
      timestamp: Date.now(),
    };
  }
  const nextIndex = Math.min(tabIndex, registry.tabIds.length - 1);
  registry.activeTabId = registry.tabIds[nextIndex];
  const nextView = getNativeViewByPartition(partition, registry.activeTabId);
  presentNativeView(partition, registry.activeTabId, sid);
  nativeBrowserState.attached = true;
  nativeBrowserState.sessionId = sid;
  return emitNativeSessionState(sid, nextView, partition);
}

// Close is deliberately stronger than hide/detach: it removes every native
// tab owned by the chat session and clears the native registry. This makes a
// subsequent browser_open deterministic and prevents stale tabs from
// surviving a test-session teardown. keepPresented (a finished agent/task run):
// close the run's hidden and sleeping tabs but keep the one the user is
// looking at (closeHiddenNativeTabsForSession returns null when none of the
// session's tabs is presented, so the full close runs).
function closeHiddenNativeTabsForSession(sid) {
  const ownsPresented = [...nativeBrowserSessionTabs.values()].some((registry) => registry.sessionId === sid
    && registry.partition === presentedNativePartition && registry.tabIds.includes(presentedNativeTabId));
  if (!ownsPresented) return null;
  const presentedKey = nativeTabKey(presentedNativePartition, presentedNativeTabId);
  const keys = new Set();
  for (const registry of nativeBrowserSessionTabs.values()) {
    if (registry.sessionId !== sid) continue;
    for (const tabId of registry.tabIds) keys.add(nativeTabKey(registry.partition, tabId));
  }
  for (const view of nativeBrowserViews.values()) {
    const meta = nativeViewMeta(view);
    if (meta.sessionId === sid) keys.add(nativeTabKey(meta.partition, meta.tabId));
  }
  for (const [key, entry] of nativeBrowserSleepingTabs) if (entry.sessionId === sid) keys.add(key);
  keys.delete(presentedKey);
  let closed = 0;
  for (const key of keys) if (closeNativeTabByKey(key, 'run-end')) closed += 1;
  try { broadcastNativeBrowserState(); } catch {}
  return { sessionId: sid, keptPresented: true, closedTabs: closed, timestamp: Date.now() };
}

function closeNativeBrowserSession({ sessionId = '', keepPresented = false } = {}) {
  const sid = String(sessionId || '').trim();
  if (keepPresented === true && sid) {
    const partial = closeHiddenNativeTabsForSession(sid);
    if (partial) return partial;
  }
  for (const [key, entry] of [...nativeBrowserSleepingTabs]) {
    if (entry.sessionId === sid) nativeBrowserSleepingTabs.delete(key);
  }
  const registries = [];
  for (const [key, registry] of nativeBrowserSessionTabs) {
    if (registry?.sessionId === sid || (sid && key.startsWith(`${sid}::`))) {
      registries.push(registry);
      nativeBrowserSessionTabs.delete(key);
    }
  }
  const closingTabKeys = new Set();
  for (const registry of registries) {
    for (const tabId of registry.tabIds || []) {
      closingTabKeys.add(nativeTabKey(registry.partition, tabId));
      const view = getNativeViewByPartition(registry.partition, tabId);
      if (view) destroyNativeBrowserView(registry.partition, tabId, view);
    }
  }
  // Also reclaim orphaned views if the registry was lost or partially pruned
  // before teardown (the exact stale-state case this endpoint is meant to fix).
  for (const [, view] of [...nativeBrowserViews]) {
    const meta = nativeViewMeta(view);
    if (meta.sessionId !== sid) continue;
    const key = nativeTabKey(meta.partition, meta.tabId);
    if (closingTabKeys.has(key)) continue;
    closingTabKeys.add(key);
    destroyNativeBrowserView(meta.partition, meta.tabId, view);
  }
  const wasPresented = closingTabKeys.has(nativeTabKey(presentedNativePartition, presentedNativeTabId));
  nativeBrowserSessionPartitions.delete(sid);
  if (wasPresented || nativeBrowserState.sessionId === sid) {
    presentedNativePartition = '';
    presentedNativeTabId = '';
    nativeBrowserState.attached = false;
    nativeBrowserState.visible = false;
    nativeBrowserState.bounds = { ...NATIVE_BROWSER_EMPTY_BOUNDS };
    nativeBrowserState.sessionId = wasPresented || nativeBrowserState.sessionId === sid ? '' : nativeBrowserState.sessionId;
    nativeBrowserState.activeTabId = '';
    nativeBrowserState.tabs = [];
    broadcastNativeBrowserState({ attached: false, visible: false, activeTabId: '', tabs: [] });
  }
  return {
    sessionId: sid,
    attached: false,
    closedTabs: closingTabKeys.size,
    tabs: [],
    timestamp: Date.now(),
  };
}

// Toggle Teach-mode click capture inside the in-house view's preload. When on,
// the user's clicks are intercepted (not performed) and reported back so the
// renderer can stage a Teach step.
function setNativeBrowserTeachCapture({ sessionId = '', enabled = false } = {}) {
  const { wc } = requireNativeViewForSession(sessionId);
  wc.send('prometheus-teach-capture', !!enabled);
  writeGatewayLog(`[main] teach-capture set enabled=${!!enabled} sessionId=${sessionId}\n`);
  return { ok: true, enabled: !!enabled };
}

function setNativeBrowserDesignMode({ sessionId = '', enabled = false } = {}) {
  const { view, wc } = requireNativeViewForSession(sessionId);
  nativeViewMeta(view).designMode = enabled === true;
  wc.send('prometheus-design-mode', { enabled: !!enabled });
  writeGatewayLog(`[main] design-mode set enabled=${!!enabled} sessionId=${sessionId}\n`);
  return { ok: true, enabled: !!enabled };
}

function stateNativeBrowserSurface({ sessionId = '' } = {}) {
  // The RPC server starts before the renderer, so refresh this lazily as well
  // as during window creation. That lets browserDoctor/browser tools recognize
  // the in-app surface before the user has opened the canvas once.
  refreshNativeBrowserAvailability();
  const sid = String(sessionId || '').trim();
  if (sid) {
    if (nativeBrowserSessionPartitions.has(sid)) {
      const partition = nativeBrowserSessionPartitions.get(sid);
      const registry = getNativeTabRegistry(sid, partition, false);
      const view = getNativeViewByPartition(partition, registry?.activeTabId || '');
      if (view) return nativeSessionStatePayload(sid, view, partition);
      if (registry) return nativeSessionStatePayload(sid, null, partition, { attached: false });
    }
    // Never return the globally presented view for a session that has no native
    // registry yet. That view may belong to another chat and would leak its
    // tabs/URL into browserDoctor or a newly opened session.
    return {
      ...nativeSessionStatePayload(sid, null, partitionForNativeProfile(NATIVE_BROWSER_DEFAULT_PROFILE), { attached: false }),
      available: nativeBrowserState.available,
      visible: false,
      presented: false,
    };
  }
  return broadcastNativeBrowserState();
}

// Resolves once no scroll event has fired for 120 ms (capture phase, so inner
// scrollers count too), or after maxMs. Cheap: no layout walks per tick.
async function waitForNativeScrollSettle(wc, maxMs = 900) {
  try {
    await wc.executeJavaScript(`new Promise((resolve) => {
      let last = Date.now(); const start = last;
      const on = () => { last = Date.now(); };
      document.addEventListener('scroll', on, true);
      const tick = () => {
        if (Date.now() - last > 120 || Date.now() - start > ${Number(maxMs) || 900}) { document.removeEventListener('scroll', on, true); resolve(true); }
        else setTimeout(tick, 40);
      };
      setTimeout(tick, 60);
    })`, true);
  } catch {}
}

async function executeNativeBrowserJavaScript(code, sessionId = '', timeoutMs = NATIVE_BROWSER_PAGE_TIMEOUT_MS) {
  const { view, wc } = requireNativeViewForSession(sessionId);
  const meta = nativeViewMeta(view);
  assertNativeTabUsable(meta);
  const result = await withNativePageTimeout(wc.executeJavaScript(code, true), timeoutMs, meta, 'the script');
  // Pages whose CSP forbids 'unsafe-eval' (chatgpt.com, GitHub, banks) reject
  // the run_js envelope's new Function(). CDP Runtime.evaluate is not subject
  // to page CSP, so re-run the user's code there and wrap it the same way.
  const blocked = result && typeof result === 'object' && result.ok === false
    && /unsafe-eval|Content Security Policy|EvalError/i.test(String(result.error || ''));
  const userCode = blocked ? extractRunJsUserSource(code) : null;
  if (userCode == null) return result;
  try {
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    const evaluate = (expression) => withNativePageTimeout(
      dbg.sendCommand('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, timeout: timeoutMs }),
      timeoutMs + 1000, meta, 'the script');
    let r = await evaluate(`(async () => (${userCode.replace(/;\s*$/, '')}))()`);
    let mode = 'cdp-expression';
    if (r?.exceptionDetails && /SyntaxError/.test(String(r.exceptionDetails?.exception?.description || r.exceptionDetails.text || ''))) {
      r = await evaluate(`(async () => {\n${userCode}\n})()`);
      mode = 'cdp-function-body';
    }
    if (r?.exceptionDetails) {
      return { ok: false, mode, error: String(r.exceptionDetails?.exception?.description || r.exceptionDetails.text || 'JS execution failed') };
    }
    const value = r?.result?.value;
    if (value === undefined) return { ok: true, mode, valueType: r?.result?.type || 'undefined', isUndefined: true, text: 'undefined' };
    return { ok: true, mode, valueType: Array.isArray(value) ? 'array' : typeof value, isUndefined: false, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) };
  } catch (error) {
    return describeRunJsCdpFallbackFailure(result, error);
  }
}

// The gateway wraps user code as `const source = "<json string>";` in its envelope.
function extractRunJsUserSource(envelope) {
  const m = String(envelope || '').match(/const source = ("(?:[^"\\]|\\.)*");/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

// Snapshot = the page's controls, including open shadow roots and iframes
// (same- and cross-origin; native-browser-frames.js). Frame elements are
// numbered after the page's own and remembered in meta.frameRefs.
async function snapshotNativeBrowserSurface(sessionId = '') {
  const { view, wc, partition } = requireNativeViewForSession(sessionId);
  const meta = nativeViewMeta(view);
  assertNativeTabUsable(meta);
  // userGesture false: reading the page must never give it user activation.
  const result = await withNativePageTimeout(wc.executeJavaScript(buildNativeSnapshotScript(), false), NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, 'the snapshot');
  let framed = { elements: [], refs: new Map(), scanned: 0 };
  let frameScanFailed = false;
  try { framed = await collectNativeFrameElements(wc, result); } catch (error) {
    // A failed scan is unknown coverage, not zero frames: report null so callers never read it as complete.
    frameScanFailed = true;
    writeGatewayLog(`[main][native-browser-snapshot] frame scan failed: ${error?.message || error}\n`);
  }
  meta.frameRefs = framed.refs;
  meta.url = String(result?.url || meta.url || '');
  meta.title = String(result?.title || meta.title || '');
  if (partition === presentedNativePartition) broadcastNativeBrowserState();
  const { frames: _frames, ...rest } = result || {};
  return { ...rest, elements: [...(result?.elements || []), ...framed.elements], framesScanned: frameScanFailed ? null : framed.scanned, frameScanFailed, snapshot: formatNativeSnapshot(result, framed.elements), tabId: String(meta.tabId || '') };
}

// Kept for main-frame scripts (fill helpers): a ref or selector, searched
// through open shadow roots.
function nativeTargetSelector(payload = {}) {
  return nativeDeepTarget(payload);
}

// Locate an element, scroll it into view, and return its viewport-center click
// point plus metadata, so clicks/fills dispatch REAL input (isTrusted=true) at
// the correct pixel. An element inside an iframe gets top-level coordinates.
// Returns { located, run, target }: run(code) executes in the element's frame
// and target is the element expression valid there.
async function locateNativeTarget(payload = {}, sessionId = '', { scroll = 'center' } = {}) {
  const { view, wc } = requireNativeViewForSession(sessionId);
  const meta = nativeViewMeta(view);
  const entry = !payload.selector && Number(payload.ref) > 0 ? meta.frameRefs?.get(Number(payload.ref)) : null;
  if (entry) {
    const { located, frame } = await locateNativeFrameElement(wc, entry, { scroll, timeoutMs: NATIVE_BROWSER_PAGE_TIMEOUT_MS });
    const run = (code, ms = NATIVE_BROWSER_PAGE_TIMEOUT_MS) => runInFrame(frame, code, ms);
    return { located, run, target: nativeDeepTarget({ ref: entry.localRef }) };
  }
  const target = nativeDeepTarget(payload);
  const run = (code) => executeNativeBrowserJavaScript(code, sessionId);
  return { located: await run(buildNativeLocateScript(target, { scroll })), run, target };
}

async function locateNativeElement(payload = {}, sessionId = '') {
  return (await locateNativeTarget(payload, sessionId)).located;
}


async function sendNativeMouseClick(wc, x, y, button = 'left', movePointer = true, beforeDispatch = null, activate = null) {
  // Tag agent input so the focus guard never mistakes it for the user's (inline:
  // tests extract this function on its own).
  try { wc.__promAgentInputUntil = Math.max(Number(wc.__promAgentInputUntil || 0), Date.now() + 1500); } catch {}
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  let pressed = false;
  try {
    // Last refusal check, right before the first trusted event: if it throws, nothing is sent.
    if (beforeDispatch) beforeDispatch();
    // Hidden hosts may need a pointer update for the first hit test after
    // parking, but awaiting CDP mouseMoved stalls until their next paint (~1s).
    // Electron queues mouseMove synchronously ahead of the trusted CDP press.
    if (movePointer) await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    else wc.sendInputEvent({ type: 'mouseMove', x, y });
    // The move was awaited, so the tab or the download waiter may have changed meanwhile: refuse again before the press.
    if (beforeDispatch) beforeDispatch();
    // One-shot dialog activation at the press boundary: synchronous, nothing awaited before the press. It only sets the main-side grant (nothing goes into the page) and throws, before any press, when the document changed.
    if (activate) activate();
    pressed = true;
    // `buttons` is the held-button bitmask (1 left, 2 right); without it some
    // pages treat the press as a plain move and never see contextmenu.
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'right' ? 2 : 1, clickCount: 1 });
  } finally {
    try {
      if (pressed) await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 });
    } finally {
      await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    }
  }
}

// A real compositor frame is required before trusted input on a freshly parked
// WebContentsView. capturePage(rect, opts) needs stayHidden in the SECOND argument;
// passing it as rect causes "Current display surface not available for capture".
// If native capture is unavailable, CDP can independently capture the actual
// compositor frame without showing or focusing the hidden host.
async function captureNativeBrowserFrame(wc, timeoutMs = 1200) {
  const within = async (promise, source) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${source} timed out`)), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  };
  let captureError;
  try {
    const image = await within(wc.capturePage(undefined, { stayHidden: true }), 'Native capture');
    const size = image?.getSize?.();
    if (size?.width > 0 && size?.height > 0) return image;
    captureError = new Error('Native capture returned a zero-size frame.');
  } catch (error) { captureError = error; }
  try {
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    const shot = await within(dbg.sendCommand('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: false,
    }), 'Compositor capture');
    const image = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
    const size = image.getSize();
    if (size.width > 0 && size.height > 0) return image;
    throw new Error('Compositor capture returned a zero-size frame.');
  } catch (error) {
    throw new Error(`surface_not_rendered: ${captureError?.message || captureError}; compositor: ${error?.message || error}`);
  }
}

// Only a freshly parked hidden host requires the first-frame readiness gate.
// Never retry the click or infer readiness from DOM layout alone.
async function ensureNativeHiddenSurfacePaint(view) {
  const meta = nativeViewMeta(view);
  if (meta.visible || !meta.automationHostNeedsPaint) return;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await captureNativeBrowserFrame(view.webContents);
      meta.automationHostNeedsPaint = false;
      return;
    } catch (error) { lastError = error; }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 80));
  }
  const host = meta.automationHost;
  const surface = { tabId: meta.tabId, presented: meta.presented, visible: meta.visible,
    bounds: view.getBounds?.(), viewVisible: view.getVisible?.(), viewKind: view.__prometheusNativeBrowserViewKind,
    hostContentBounds: host && !host.isDestroyed() ? host.getContentBounds() : null,
    hostRootBounds: host && !host.isDestroyed() ? host.contentView?.getBounds?.() : null,
    hostRootVisible: host && !host.isDestroyed() ? host.contentView?.getVisible?.() : null,
    hostThrottled: host && !host.isDestroyed() ? host.webContents.backgroundThrottling : null,
    hostMinimized: host && !host.isDestroyed() ? host.isMinimized() : null,
    hostPresent: !!host, hostDestroyed: host?.isDestroyed?.(),
    hostVisible: host && !host.isDestroyed() ? host.isVisible() : false,
    hostBounds: host && !host.isDestroyed() ? host.getBounds() : null,
    attached: host && !host.isDestroyed() ? (host.contentView?.children?.includes(view) ?? host.getBrowserViews?.().includes(view)) : false,
    backgroundThrottling: view.webContents.backgroundThrottling, leaseExpiresAt: meta.activityLeaseExpiresAt,
    now: Date.now() };
  throw new Error(`surface_not_rendered: hidden browser input deferred until first paint (${lastError?.message || lastError}); surface=${JSON.stringify(surface)}`);
}

// Right-clicks are checked: the result says whether the page got contextmenu.
const CONTEXT_MENU_PROBE_ARM = `(() => {
  try {
    if (window.__promCtxProbe) removeEventListener('contextmenu', window.__promCtxProbe, true);
    window.__promCtxSeen = 0;
    window.__promCtxProbe = () => { window.__promCtxSeen += 1; };
    addEventListener('contextmenu', window.__promCtxProbe, true);
    return true;
  } catch { return false; }
})()`;
const CONTEXT_MENU_PROBE_READ = `(() => {
  const seen = Number(window.__promCtxSeen || 0);
  try { if (window.__promCtxProbe) removeEventListener('contextmenu', window.__promCtxProbe, true); } catch {}
  window.__promCtxProbe = null;
  return seen;
})()`;

// probeRun runs the contextmenu probe in the frame that holds the target.
async function clickNativeAt(view, wc, x, y, button, probeRun = null, beforeDispatch = null, track = null, activate = null) {
  const meta = nativeViewMeta(view);
  const right = button === 'right';
  const probe = (code, what) => (probeRun ? probeRun(code) : withNativePageTimeout(wc.executeJavaScript(code, true), NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, what));
  if (right) await probe(CONTEXT_MENU_PROBE_ARM, 'the right-click').catch(() => null);
  // Track the RAW gesture as it starts, not the timeout race around it: the race can settle while focus, press or release still run, and the operation must wait for them.
  const deadline = Date.now() + NATIVE_BROWSER_PAGE_TIMEOUT_MS;
  const dispatchGuard = () => {
    if (beforeDispatch) beforeDispatch();
    // Click-specific deadline: a click that reaches its first event after its own timeout never sends, even while the download waiter is still active.
    if (Date.now() >= deadline) throw new Error('The click timed out before it was sent.');
  };
  const gesture = sendNativeMouseClick(wc, x, y, right ? 'right' : 'left', meta.visible, dispatchGuard, activate);
  if (track) track(gesture);
  await withNativePageTimeout(gesture, NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, 'the click');
  if (!right) return {};
  const seen = await probe(CONTEXT_MENU_PROBE_READ, 'the right-click check').catch(() => null);
  if (Number(seen) > 0) return { contextMenu: true };
  return { contextMenu: false, warning: 'The right-click was sent, but the page did not receive a contextmenu event.' };
}

// Final-action gate binding (payload.expect). Every ref click/drag carries the
// element the gateway bound it to: { url, generation, tabId, targets: [{ ref,
// role, name, isInput, frame }] }. Right before input (after lease, paint and
// probe setup) the tab and document must still be the bound ones, the
// re-snapshot must still name each ref the same, and the element actually
// under each click/drop point (hit-tested in its frame) must be the bound
// role and name. A missing or incomplete binding, or any change, refuses.
const NATIVE_HIT_SELECTOR = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"],summary';
const nativeDispatchGenerations = new WeakMap(); // webContents -> newest generation dispatched

// Pure check: '' = dispatch, otherwise why not. at = facts read right before input.
function nativeDispatchTargetError(expect, refs, at = {}) {
  // A ref action's refs must all be whole numbers: anything else (including an
  // explicit "") refuses, never a skip. Only an omitted ref (or the documented 0) means "no ref".
  const given = (refs || []).filter((r) => r !== undefined && r !== null && r !== 0);
  if (given.some((r) => typeof r !== 'number' || !Number.isSafeInteger(r) || r <= 0)) {
    return 'a ref is not a whole number (use a whole-number ref from the latest snapshot)';
  }
  const wanted = given;
  if (!wanted.length) return '';
  const e = expect && typeof expect === 'object' ? expect : {};
  const complete = (t) => !!t && Number.isInteger(t.ref) && t.ref > 0 && typeof t.role === 'string' && t.role !== ''
    && typeof t.name === 'string' && typeof t.isInput === 'boolean' && typeof t.frame === 'string';
  const targets = wanted.map((r) => (Array.isArray(e.targets) ? e.targets : []).find((t) => complete(t) && t.ref === r));
  if (typeof e.url !== 'string' || !e.url || !Number.isSafeInteger(e.generation) || e.generation <= 0
    || typeof e.tabId !== 'string' || !e.tabId || targets.some((t) => !t)) return 'the action carried no complete target binding';
  if (at.tabId !== e.tabId || at.sameTab !== true) return 'the tab changed';
  if (Number(at.seenGeneration || 0) > e.generation) return 'a newer snapshot already drove this tab';
  const fresh = at.fresh;
  if (!fresh || !Array.isArray(fresh.elements)) return 'the page could not be re-read right before input';
  if (String(fresh.url || '') !== e.url || String(at.url || '') !== String(at.urlAtSnapshot || '')) return 'the page navigated';
  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i];
    const label = `${t.role} "${t.name.slice(0, 60)}"`;
    const el = fresh.elements.find((x) => Number(x?.ref) === t.ref);
    if (!el || String(el.role || '') !== t.role || String(el.name || '') !== t.name
      || (el.isInput === true) !== t.isInput || String(el.frame || '') !== t.frame) return `@${t.ref} is no longer ${label}`;
    const hit = (at.hits || [])[i];
    if (!hit || String(hit.role || '') !== t.role || String(hit.name || '') !== t.name || (hit.isInput === true) !== t.isInput) {
      return `the element under the point for @${t.ref} is not ${label}`;
    }
  }
  return '';
}

// In one frame: the iframe `frameIdx` must be what is under (x, y) (returns its
// content-box offset), or (no frameIdx) the nearest snapshot-style control
// under (x, y), described as the snapshot describes it.
function nativeHitScript(x, y, frameIdx = null) {
  const { FRAME_ATTR } = require('./native-browser-frames');
  return `(() => {
    let el = document.elementFromPoint(${Number(x)}, ${Number(y)});
    while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(${Number(x)}, ${Number(y)}); if (!inner || inner === el) break; el = inner; }
    ${frameIdx != null ? `if (!el || el.getAttribute('${FRAME_ATTR}') !== ${JSON.stringify(String(frameIdx))}) return { ok: false };
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return { ok: true, x: Math.round(r.left + el.clientLeft + (parseFloat(cs.paddingLeft) || 0)), y: Math.round(r.top + el.clientTop + (parseFloat(cs.paddingTop) || 0)) };` : `
    const up = (n) => n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
    while (el && !(el.matches && el.matches(${JSON.stringify(NATIVE_HIT_SELECTOR)}))) el = up(el);
    if (!el) return { ok: true, hit: null };
    const textOf = (el) => String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || ((el.type === 'password' || /password|one-time-code/i.test(el.autocomplete || '') || el.hasAttribute('data-prom-secret')) ? '' : el.value) || el.href || el.tagName || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
    const roleOf = (el) => String(el.getAttribute('role') || el.tagName || '').toLowerCase();
    const tag = String(el.tagName || '').toLowerCase();
    const role = roleOf(el);
    const isInput = ['input','textarea','select'].includes(tag) || el.isContentEditable || ['textbox','searchbox','combobox'].includes(role);
    return { ok: true, hit: { role, name: textOf(el), isInput: !!isInput } };`}
  })()`;
}

// Hit-test a top-level point inside the frame chain of a frame ref (main page when entry is empty).
async function nativeHitTest(wc, entry, x, y) {
  const { findFrameByKey } = require('./native-browser-frames');
  let frame = wc.mainFrame;
  let px = x;
  let py = y;
  for (const link of entry?.chain || []) {
    const hop = await runInFrame(frame, nativeHitScript(px, py, link.idx));
    const next = findFrameByKey(wc, link.key);
    if (!hop?.ok || !next) return null;
    frame = next;
    px -= hop.x;
    py -= hop.y;
  }
  const result = await runInFrame(frame, nativeHitScript(px, py));
  return result?.ok ? result.hit : null;
}

// ctx: { sessionId, view, wc, startWC, fresh, urlAtSnapshot, points: [{ ref, x, y }] }.
async function assertNativeDispatchTarget(expect, ctx) {
  const points = (ctx.points || []).filter((p) => p && p.ref !== undefined && p.ref !== null && p.ref !== 0);
  if (!points.length) return;
  const now = requireNativeViewForSession(ctx.sessionId);
  const frameRefs = nativeViewMeta(ctx.view).frameRefs;
  const hits = [];
  for (const p of points) hits.push(await nativeHitTest(ctx.wc, frameRefs?.get(Number(p.ref)), p.x, p.y).catch(() => null));
  const why = nativeDispatchTargetError(expect, points.map((p) => p.ref), {
    tabId: now.tabId, sameTab: now.wc === ctx.wc && ctx.wc === ctx.startWC && !ctx.wc.isDestroyed(),
    seenGeneration: nativeDispatchGenerations.get(ctx.wc) || 0, fresh: ctx.fresh,
    url: ctx.wc.getURL(), urlAtSnapshot: ctx.urlAtSnapshot, hits,
  });
  if (why) throw new Error(`target_changed: ${why}. No input was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`);
  nativeDispatchGenerations.set(ctx.wc, expect.generation);
}

// Side-effect free (safe inside the synchronous dispatch guards): the session's
// active tab is still exactly the tab this input was pinned to, and still open.
// requireNativeViewForSession is not used here: it can create or select a tab.
function nativePinnedTabActive(sessionId, wc, meta) {
  if (!wc || wc.isDestroyed?.() || !meta) return false;
  const sid = String(sessionId || '').trim();
  const registry = getNativeTabRegistry(sid, resolveNativePartition(sid, ''), false);
  if (!registry || registry.activeTabId !== meta.tabId || !registry.tabIds.includes(meta.tabId)) return false;
  const view = getNativeViewByPartition(meta.partition, meta.tabId);
  return !!view && view.webContents === wc;
}
const NATIVE_PINNED_TAB_REFUSAL = 'target_changed: the tab changed before the input was sent. No input was sent. Take browser_observe(action:"snapshot") and retry.';

async function clickNativeBrowserSurface(payload = {}, expectedWC = null, active = () => true, track = null) {
  const sessionId = payload.sessionId || '';
  const startWC = requireNativeViewForSession(sessionId).wc;
  const fresh = await snapshotNativeBrowserSurface(sessionId).catch(() => null);
  const { view, wc } = requireNativeViewForSession(sessionId);
  const urlAtSnapshot = wc.getURL();
  const { located, run } = await locateNativeTarget(payload, sessionId);
  if (!located?.ok) throw new Error(located?.error || 'Target element not found.');
  await leaseNativeBrowserActivity(view);
  await ensureNativeHiddenSurfacePaint(view);
  if (expectedWC && (!active() || wc !== expectedWC || requireNativeViewForSession(sessionId).wc !== wc)) {
    throw new Error('Download tab changed before the click.');
  }
  await assertNativeDispatchTarget(payload.expect, { sessionId, view, wc, startWC, fresh, urlAtSnapshot,
    points: [{ ref: payload.ref, x: located.x, y: located.y }] });
  // The download waiter can time out during the awaited checks above: re-check
  // after them. This is the last refusal check; the operation itself stays
  // running until this click settles (trackNativeOperationInput).
  const downloadTabChanged = () => !!expectedWC && (!active() || wc !== expectedWC || requireNativeViewForSession(sessionId).wc !== wc);
  if (downloadTabChanged()) throw new Error('Download tab changed before the click.');
  // The dialog answer is only provisioned here (bound to this document, bridge attested); it is activated synchronously at the press boundary, after the final refusal checks.
  const dialog = await prepareNativeOperationDialog(payload);
  // Provisioning awaited the page: the guards again before any input.
  if (downloadTabChanged() || requireNativeViewForSession(sessionId).wc !== wc) throw new Error('target_changed: the tab changed while the click was prepared. No input was sent. Take browser_observe(action:"snapshot") and retry.');
  // Real trusted click at the element's center — matches how Playwright clicks
  // Chrome (coordinate-based, isTrusted=true) so sites like X accept it.
  // The arm awaits the page, so the download waiter can settle meanwhile: re-check at the dispatch itself.
  const cuaDoc = nativeViewMeta(view).cuaDoc;
  const checked = await clickNativeAt(view, wc, located.x, located.y, payload.button === 'right' ? 'right' : 'left', located.inFrame ? run : null,
    // The pinned tab must also still be the session's active tab right before the move and the press.
    () => { if (downloadTabChanged()) throw new Error('Download tab changed before the click.');
      if (!nativePinnedTabActive(sessionId, wc, nativeViewMeta(view))) throw new Error(NATIVE_PINNED_TAB_REFUSAL); }, track, dialog.activate);
  return { ...located, ...checked, cue:showCuaAction(view,payload,located,cuaDoc,true) };
}

// Fill = set + read back. <select>, checkboxes and date/range/color inputs are
// set natively (no click, so no native picker opens); text fields and rich
// editors are typed as trusted input. A fill that did not take is an error.
async function fillNativeBrowserSurface(payload = {}, track = null) {
  const sessionId = payload.sessionId || '';
  await snapshotNativeBrowserSurface(sessionId).catch(() => null);
  const text = String(payload.text ?? '');
  const { view, wc } = requireNativeViewForSession(sessionId);
  // run/target point at the element's own frame (an iframe field works too).
  const { located, run, target } = await locateNativeTarget(payload, sessionId);
  if (!located?.ok) throw new Error(located?.error || 'Target element not found.');
  await leaseNativeBrowserActivity(view);
  const prepared = await run(buildNativeFillScript(target, text));
  if (!prepared || prepared.ok === false) throw new Error(prepared?.error || 'Could not fill the field.');
  const base = { ok: true, role: located.role, name: located.name, bounds: located.bounds, kind: prepared.kind };
  if (prepared.mode === 'native') {
    return { ...base, verified: true, method: 'native', value: String(prepared.label || prepared.after || ''), ...(prepared.warning ? { warning: prepared.warning } : {}) };
  }
  await ensureNativeHiddenSurfacePaint(view);
  // Focus the field with a real click, select any existing content, then type
  // the value as TRUSTED input. This is required for rich editors like X's
  // Draft.js composer (a contenteditable) that ignore programmatic textContent,
  // and it keeps isTrusted=true so anti-bot checks accept it.
  const cuaDoc = nativeViewMeta(view).cuaDoc;
  await clickNativeAt(view, wc, located.x, located.y, 'left', null,
    () => { if (!nativePinnedTabActive(sessionId, wc, nativeViewMeta(view))) throw new Error(NATIVE_PINNED_TAB_REFUSAL); }, track);
  const cue=showCuaAction(view,payload,located,cuaDoc);
  await run(`(() => {
    const el = ${target};
    if (!el) return false;
    el.focus?.();
    try {
      if (typeof el.select === 'function') el.select();
      else if (typeof el.setSelectionRange === 'function') el.setSelectionRange(0, String(el.value || '').length);
      else { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
    } catch {}
    return true;
  })()`);
  // Replace the selection with the new text via the real input pipeline.
  if (text) {
    await withNativePageTimeout(Promise.resolve(wc.insertText(text)), NATIVE_BROWSER_PAGE_TIMEOUT_MS, nativeViewMeta(view), 'typing');
  } else {
    // Empty value = clear the field.
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Delete' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Delete' });
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  // For plain input/textarea, also fire change so frameworks that only listen on
  // blur/change settle their state.
  await run(`(() => {
    const el = ${target};
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`).catch(() => null);
  const readback = await run(buildNativeReadbackScript(target)).catch(() => null);
  const check = verifyTypedFill({ requested: text, prepared, readback }); // throws when the fill had no effect
  return {
    ...base, cue,
    verified: check.verified === true,
    method: 'typed',
    ...(readback && readback.ok !== false && !readback.secret ? { value: String(readback.value || '').slice(0, 200) } : {}),
    ...(check.warning ? { warning: check.warning } : {}),
  };
}

async function inputNativeBrowserSurface(payload = {}) {
  const sid = String(payload.sessionId || '').trim();
  const partition = resolveNativePartition(sid, '');
  const requestedTab = String(payload.tabId || '').trim();
  const registry = getNativeTabRegistry(sid, partition, false);
  if (requestedTab && !registry?.tabIds.includes(requestedTab)) throw new Error('Browser tab does not belong to this session.');
  const { view, wc, tabId } = requireNativeViewForSession(sid, '', requestedTab);
  const meta = nativeViewMeta(view);
  assertNativeTabUsable(meta);
  const pageEval = (code, what) => withNativePageTimeout(wc.executeJavaScript(code, true), NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, what);
  const action = String(payload.action || '').trim().toLowerCase();
  // Key sequences may run up to ~10.5s; the rest settle well within 2s.
  markNativeAgentInput(wc, action === 'key' || action === 'sequence' || payload.sequence !== undefined ? 11000 : 2000);
  if (action === 'text') {
    await armNativeOperationDialog(payload);
    await leaseNativeBrowserActivity(view);
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    try { await withNativePageTimeout(dbg.sendCommand('Input.insertText', { text: String(payload.text || '') }), NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, 'typing'); }
    finally { await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {}); }
  } else if (action === 'key' || action === 'sequence' || payload.sequence !== undefined) {
    const steps = normalizeSteps(payload);
    const inputKey = nativeTabKey(resolveNativePartition(sid, ''), tabId);
    if (nativeBrowserActiveInputs.has(inputKey)) throw new Error('Browser tab already has an active input sequence.');
    const expiresAt = await leaseNativeBrowserActivity(view);
    const controller = new AbortController();
    nativeBrowserActiveInputs.set(inputKey, controller);
    const abort = () => controller.abort();
    wc.once('did-start-navigation', abort);
    wc.once('destroyed', abort);
    let timeout;
    try {
      // Dialog answer: armed only after the key op's last refusal check above.
      await armNativeOperationDialog(payload);
      // CDP delivers to this specific renderer without activating another OS window.
      // The same debugger is already used for client-hints; never detach it here.
      const dbg = wc.debugger;
      if (!dbg?.isAttached?.()) dbg.attach('1.3');
      await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      timeout = setTimeout(abort, 10500);
      timeout.unref?.();
      // Modifiers follow the keys held in the chord, so Ctrl+A or Ctrl+Shift+K
      // reach the page as shortcuts (no typed text).
      const count = await runSteps(steps, (type, key, held) => dbg.sendCommand('Input.dispatchKeyEvent',
        nativeKeyEventParams(type, key, held)), controller.signal);
      // Page/Home/End keys start a smooth scroll; wait for it to settle so the
      // next screenshot shows the final position instead of a mid-animation frame.
      if (steps.some((s) => !s.holdMs && s.keys.some((k) => ['PageUp', 'PageDown', 'Home', 'End'].includes(k.key)))) {
        await waitForNativeScrollSettle(wc);
      }
      return { ok: true, acknowledged: true, delivered: null, tabId, steps: count, leaseExpiresAt: expiresAt };
    } finally {
      if (nativeBrowserActiveInputs.get(inputKey) === controller) nativeBrowserActiveInputs.delete(inputKey);
      clearTimeout(timeout);
      wc.removeListener('did-start-navigation', abort);
      wc.removeListener('destroyed', abort);
      try { if (!wc.isDestroyed?.() && wc.debugger?.isAttached?.()) await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }); } catch {}
    }
  } else if (action === 'wheel') {
    await leaseNativeBrowserActivity(view);
    // Callers pass DOM-convention deltas (positive deltaY = scroll down).
    // Electron's mouseWheel uses wheel-tick convention (negative = down), so
    // negate. Then VERIFY movement and fall back to a DOM scroll of the main
    // scroller, so "Scrolled down" is never reported for a page that did not move.
    const deltaX = Number(payload.deltaX || 0);
    const deltaY = Number(payload.deltaY || 0);
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) throw new Error('Invalid wheel delta.');
    await armNativeOperationDialog(payload);
    const readScroll = `(() => { const s = document.scrollingElement || document.documentElement; return { y: Math.round(s.scrollTop || window.scrollY || 0), x: Math.round(s.scrollLeft || window.scrollX || 0), w: innerWidth, h: innerHeight }; })()`;
    let before = await pageEval(readScroll, 'the scroll').catch(() => null);
    // Default to the viewport centre: a fixed (60,180) point lands on sidebars
    // and nav rails (e.g. chatgpt.com) and scrolls the wrong element.
    const wheelX = Math.max(0, Math.round(payload.x == null ? (Number(before?.w) || 800) / 2 : Number(payload.x)));
    const wheelY = Math.max(0, Math.round(payload.y == null ? (Number(before?.h) || 600) / 2 : Number(payload.y)));
    // Hidden CDP mouseWheel ACK can stall behind a 1 Hz compositor frame.
    // Electron queues the wheel synchronously; movement verification below
    // retains the existing DOM fallback if the hidden surface ignores it.
    const wheelDoc = meta.cuaDoc;
    wc.sendInputEvent({ type: 'mouseWheel', x: wheelX, y: wheelY,
      deltaX: -deltaX, deltaY: -deltaY, canScroll: true });
    let after = await pageEval(readScroll, 'the scroll').catch(() => null);
    if (before && after && before.x === after.x && before.y === after.y) {
      // A smooth wheel scroll can take a few hundred ms to start moving. Wait for
      // it to settle before deciding it failed: a DOM fallback on top of a wheel
      // that was only slow scrolled the page twice (and left it far past target).
      await waitForNativeScrollSettle(wc, 700);
      after = await pageEval(readScroll, 'the scroll').catch(() => after);
    }
    let method = 'wheel';
    if (before && after && before.y === after.y && before.x === after.x && (deltaY || deltaX)) {
      // Wheel did not move the document: scroll the largest scrollable element
      // (feeds/apps often scroll an inner container), else the window.
      const fallback = await pageEval(`(() => {
        const dy = ${JSON.stringify(deltaY)}, dx = ${JSON.stringify(deltaX)};
        const root = document.scrollingElement || document.documentElement;
        let target = root;
        const hit = document.elementFromPoint(${wheelX}, ${wheelY});
        for (let el = hit; el && el !== document.body && el !== root; el = el.parentElement) {
          const cs = getComputedStyle(el);
          if (/(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 2) { target = el; break; }
        }
        if (target === root && root.scrollHeight <= root.clientHeight + 2) {
          let best = null, bestArea = 0;
          for (const el of document.querySelectorAll('*')) {
            const cs = getComputedStyle(el);
            if (!/(auto|scroll|overlay)/.test(cs.overflowY) || el.scrollHeight <= el.clientHeight + 2) continue;
            const area = el.clientWidth * el.clientHeight;
            if (area > bestArea) { best = el; bestArea = area; }
          }
          if (best) target = best;
        }
        const beforeY = Math.round(target.scrollTop || 0), beforeX = Math.round(target.scrollLeft || 0);
        target.scrollBy({ top: dy, left: dx, behavior: 'instant' });
        return { beforeY, beforeX, y: Math.round(target.scrollTop || 0), x: Math.round(target.scrollLeft || 0), container: target !== root };
      })()`, 'the scroll').catch(() => null);
      if (fallback) {
        // Report the container's own before/after so column-reverse chat
        // scrollers (negative scrollTop) do not read as "0 -> -3200".
        before = { y: fallback.beforeY, x: fallback.beforeX };
        after = { y: fallback.y, x: fallback.x, container: fallback.container };
      }
      method = 'dom_fallback';
    }
    const moved = !!(before && after && (before.y !== after.y || before.x !== after.x));
    const cue = showCuaAction(view, payload, { x: wheelX, y: wheelY }, wheelDoc);
    return { ok: true, moved, method, before, after, cue };
  } else if (action === 'click') {
    // Paint refusal first; the dialog answer is armed only after it passed.
    await leaseNativeBrowserActivity(view);
    await ensureNativeHiddenSurfacePaint(view);
    const dialog = await prepareNativeOperationDialog(payload);
    // Provisioning awaited the page: the tab must still be the one this click is for.
    if (requireNativeViewForSession(sid, '', requestedTab).wc !== wc) throw new Error('target_changed: the tab changed while the click was prepared. No input was sent. Take browser_observe(action:"snapshot") and retry.');
    const x = Math.max(0, Math.round(Number(payload.x || 0)));
    const y = Math.max(0, Math.round(Number(payload.y || 0)));
    const cuaDoc=meta.cuaDoc;
    const checked = await clickNativeAt(view, wc, x, y, payload.button === 'right' ? 'right' : 'left', null,
      () => { if (!nativePinnedTabActive(sid, wc, meta)) throw new Error(NATIVE_PINNED_TAB_REFUSAL); },
      p => trackNativeOperationInput(payload, p), dialog.activate);
    if(!payload.opId) cuaPresenter.changed(view, 0);
    return { ok:true, ...checked, cue:showCuaAction(view,payload,{x,y},cuaDoc,true) };
  } else {
    throw new Error(`Unsupported native browser input action "${action || 'unknown'}".`);
  }
  return { ok: true };
}

// Drag (browser_act action:"drag"): each end is a ref, a selector or x/y in
// page pixels. Both ends are found before any input, the start is re-read
// without scrolling, then one trusted press-move-release gesture runs
// (HTML5 drag-and-drop is completed through CDP drag interception).
async function dragNativeBrowserSurface(payload = {}) {
  const sessionId = payload.sessionId || '';
  const fromSpec = nativeDragEnd(payload.from, 'start');
  const toSpec = nativeDragEnd(payload.to, 'end');
  const startWC = requireNativeViewForSession(sessionId).wc;
  const fresh = (fromSpec.ref || fromSpec.selector || toSpec.ref || toSpec.selector) ? await snapshotNativeBrowserSurface(sessionId).catch(() => null) : null;
  const { view, wc } = requireNativeViewForSession(sessionId);
  const urlAtSnapshot = wc.getURL();
  const meta = nativeViewMeta(view);
  assertNativeTabUsable(meta);
  const point = async (spec, scroll) => {
    if (spec.x !== undefined) return { x: spec.x, y: spec.y, label: `(${spec.x}, ${spec.y})` };
    const { located } = await locateNativeTarget(spec, sessionId, { scroll });
    if (!located?.ok) throw new Error(`${located?.error || 'Target element not found.'} (${spec.ref ? `@${spec.ref}` : spec.selector})`);
    return { x: located.x, y: located.y, label: spec.ref ? `@${spec.ref}` : spec.selector, name: located.name };
  };
  await point(fromSpec, 'nearest');
  const to = await point(toSpec, 'nearest');
  const from = await point(fromSpec, 'none');
  const cuaDoc=nativeViewMeta(view).cuaDoc;
  await leaseNativeBrowserActivity(view);
  await ensureNativeHiddenSurfacePaint(view);
  await withNativePageTimeout(wc.executeJavaScript(DRAG_PROBE_ARM, true), NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, 'the drag').catch(() => null);
  // Both the press (source) point and the drop point are hit-tested.
  await assertNativeDispatchTarget(payload.expect, { sessionId, view, wc, startWC, fresh, urlAtSnapshot,
    points: [{ ref: fromSpec.ref, x: from.x, y: from.y }, { ref: toSpec.ref, x: to.x, y: to.y }] });
  // The dialog answer is only provisioned here; it is activated synchronously right before the press, after the pre-press guard.
  const dialog = await prepareNativeOperationDialog(payload);
  if (!nativePinnedTabActive(sessionId, wc, meta)) throw new Error(NATIVE_PINNED_TAB_REFUSAL);
  // Drag-specific deadline, set before the timeout race starts: a gesture still running after the race failed never presses or drops.
  const deadline = Date.now() + NATIVE_BROWSER_PAGE_TIMEOUT_MS;
  let abandoned = false;
  const guard = (step) => {
    if (abandoned || Date.now() >= deadline) throw new Error(`The drag timed out before the ${step} was sent.`);
    if (!nativePinnedTabActive(sessionId, wc, meta)) throw new Error(NATIVE_PINNED_TAB_REFUSAL);
  };
  const dbg = wc.debugger;
  // The RAW gesture (focus, press, moves, drop or cancel, release, focus off) is tracked, not the timeout race: the operation and its dialog answer stay alive until cleanup finished.
  const raw = (async () => {
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    try {
      return await dragWithCdp(dbg, from, to, { steps: payload.steps,
        // Deadline/tab only before the initial hover: no dialog activation there.
        beforeHover: () => guard('hover'),
        beforePress: () => { guard('press'); dialog.activate(); },
        beforeDrop: () => guard('drop') });
    } finally {
      await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    }
  })();
  trackNativeOperationInput(payload, raw);
  let gesture;
  try {
    gesture = await withNativePageTimeout(raw, NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, 'the drag');
  } catch (error) {
    abandoned = true;
    throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  // The probe sees the main page only; a drag inside an iframe reports no check.
  const probe = await withNativePageTimeout(wc.executeJavaScript(DRAG_PROBE_READ, true), NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, 'the drag check').catch(() => null);
  return { ok: true, from, to, cue:showCuaAction(view,payload,to,cuaDoc), ...describeNativeDrag(gesture.method, probe) };
}

// Page size / phone emulation / zoom for the session's tab
// (browser_session action:"viewport"). With no size or zoom it only reports.
async function viewportNativeBrowserSurface(payload = {}) {
  const sessionId = payload.sessionId || '';
  const { view, wc, tabId } = requireNativeViewForSession(sessionId);
  const meta = nativeViewMeta(view);
  assertNativeTabUsable(meta);
  if (loginPhoneViews.has(wc.id)) throw new Error('This tab is showing the phone sign-in view. Finish or cancel the sign-in first.');
  const key = nativeTabKey(meta.partition, meta.tabId);
  const plan = planNativeViewport(payload, nativeBrowserViewportOverrides.get(key) || null);
  if (plan.change) {
    await applyNativeViewport(wc, plan);
    if (plan.state) nativeBrowserViewportOverrides.set(key, plan.state);
    else nativeBrowserViewportOverrides.delete(key);
  }
  const page = await withNativePageTimeout(wc.executeJavaScript(READ_VIEWPORT_SCRIPT, true), NATIVE_BROWSER_PAGE_TIMEOUT_MS, meta, 'the viewport check').catch(() => null);
  const shown = meta.presented && nativeBrowserState.visible && nativeBrowserState.bounds?.width;
  const panel = shown ? { width: nativeBrowserState.bounds.width, height: nativeBrowserState.bounds.height } : null;
  const hiddenSize = shown ? null : nativeAutomationSize(view);
  const state = nativeBrowserViewportOverrides.get(key) || null;
  const zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() : 1;
  return { ok: true, tabId, page, panel, hiddenSize, override: state, zoom,
    summary: describeNativeViewport({ page, panel, hiddenSize, state, zoom }) };
}

// webContents ids currently in login phone mode (sharp CDP frames).
const loginPhoneViews = new Set();

// Login handoff: phone-sized layout while the user logs in from the phone
// viewer. Only viewport metrics + touch change; the UA/Client Hints stay the
// desktop Chrome ones so the fingerprint stays consistent for Google.
async function loginViewNativeBrowserSurface({ sessionId = '', mode = 'phone', width = 390, height = 760 } = {}) {
  const { wc } = requireNativeViewForSession(sessionId);
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  if (String(mode) === 'off') {
    loginPhoneViews.delete(wc.id);
    await dbg.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {});
    await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
    return { mode: 'off' };
  }
  const w = Math.max(320, Math.min(520, Math.round(Number(width) || 390)));
  const h = Math.max(480, Math.min(1100, Math.round(Number(height) || 760)));
  await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 3, mobile: true });
  loginPhoneViews.add(wc.id);
  await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }).catch(() => {});
  return { mode: 'phone', width: w, height: h };
}

// Editable field rects (CSS px) so the phone viewer can open the real iOS
// keyboard when a field is tapped, plus the focused field's type.
async function loginStateNativeBrowserSurface({ sessionId = '' } = {}) {
  const { wc } = requireNativeViewForSession(sessionId);
  let page = { editables: [], focus: null };
  try {
    page = await wc.executeJavaScript(`(() => {
      const ok = (el) => { const t = (el.getAttribute('type') || 'text').toLowerCase(); return el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['button','submit','checkbox','radio','hidden','image','reset','file','range','color'].includes(t)); };
      const out = [];
      for (const el of document.querySelectorAll('input,textarea,[contenteditable=""],[contenteditable="true"]')) {
        if (!ok(el)) continue; const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight) continue;
        out.push({ x: r.left, y: r.top, w: r.width, h: r.height, type: (el.getAttribute('type') || el.tagName).toLowerCase(), mode: el.getAttribute('inputmode') || '', ac: el.getAttribute('autocomplete') || '' });
        if (out.length >= 40) break;
      }
      const a = document.activeElement; const focus = a && ok(a) ? { type: (a.getAttribute('type') || a.tagName).toLowerCase(), ac: a.getAttribute('autocomplete') || '' } : null;
      return { editables: out, focus };
    })()`, true);
  } catch {}
  return { ...page, url: String(wc.getURL?.() || ''), canGoBack: !!wc.canGoBack?.(), canGoForward: !!wc.canGoForward?.(), loading: !!wc.isLoading?.() };
}

// Import cookies (from the user's real Chrome via the paired extension) into
// this chat's browser partition. Values never reach the model.
async function importCookiesNativeBrowserSurface({ sessionId = '', cookies = [] } = {}) {
  const { wc } = requireNativeViewForSession(sessionId);
  const ses = wc.session;
  let imported = 0; let failedCount = 0; const failed = []; const byDomain = {};
  for (const ck of Array.isArray(cookies) ? cookies.slice(0, 3000) : []) {
    try {
      const host = String(ck.domain || '').replace(/^\./, '');
      if (!host || !ck.name) continue;
      const details = {
        url: `${ck.secure === false ? 'http' : 'https'}://${host}${ck.path || '/'}`,
        name: String(ck.name), value: String(ck.value ?? ''), path: ck.path || '/',
        secure: ck.secure !== false, httpOnly: !!ck.httpOnly,
        sameSite: ck.sameSite === 'strict' ? 'strict' : ck.sameSite === 'lax' ? 'lax' : ck.sameSite === 'no_restriction' ? 'no_restriction' : 'unspecified',
      };
      if (!ck.hostOnly && String(ck.domain || '').startsWith('.')) details.domain = ck.domain;
      if (!ck.session && Number(ck.expirationDate) > 0) details.expirationDate = Number(ck.expirationDate);
      if (String(ck.name).startsWith('__Host-')) { delete details.domain; details.path = '/'; details.secure = true; }
      await ses.cookies.set(details);
      imported += 1;
      byDomain[host] = (byDomain[host] || 0) + 1;
    } catch (err) { failedCount += 1; if (failed.length < 5) failed.push(`${ck?.name}@${ck?.domain}: ${err?.message || err}`); }
  }
  try { await ses.cookies.flushStore(); } catch {}
  return { imported, failedCount, failed, byDomain, url: String(wc.getURL?.() || '') };
}

async function screenshotNativeBrowserSurface(sessionId = '') {
  const { view, wc, partition } = requireNativeViewForSession(sessionId);
  const captureDoc=`${wc.id}:${nativeViewMeta(view).cuaDoc||0}`;
  const sameDoc=()=>captureDoc===`${wc.id}:${nativeViewMeta(view).cuaDoc||0}`?captureDoc:null;
  assertNativeTabUsable(nativeViewMeta(view));
  await leaseNativeBrowserActivity(view);
  // Login phone mode: capturePage ignores the emulated 3x device scale and
  // returns CSS-pixel frames (371px wide), which look blurry on a 3x iPhone.
  // CDP's captureScreenshot honours the emulated scale, so frames are sharp.
  if (loginPhoneViews.has(wc.id) && wc.debugger.isAttached()) {
    try {
      const shot = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 88, captureBeyondViewport: false, optimizeForSpeed: true });
      const vp = await wc.executeJavaScript('({ width: window.innerWidth, height: window.innerHeight })', true).catch(() => null);
      const meta = nativeViewMeta(view);
      if (shot?.data && vp?.width) {
        return {
          base64: shot.data, cueDoc:sameDoc(),
          width: Math.round(vp.width * 3), height: Math.round(vp.height * 3),
          viewportWidth: vp.width, viewportHeight: vp.height,
          mimeType: 'image/jpeg', url: meta.url, title: meta.title,
          profile: nativeProfileFromPartition(partition),
        };
      }
    } catch {}
  }
  // A fixed viewport (browser_session action:"viewport") renders at its own
  // size, which the view's own capture does not show; CDP captures the page.
  const sized = nativeBrowserViewportOverrides.get(nativeTabKey(nativeViewMeta(view).partition, nativeViewMeta(view).tabId));
  if (sized?.metrics && wc.debugger.isAttached()) {
    try {
      const shot = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const image = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
      const vp = await wc.executeJavaScript('({ width: window.innerWidth, height: window.innerHeight })', true).catch(() => null);
      const size = image.getSize();
      const meta = nativeViewMeta(view);
      if (size.width > 0 && vp?.width) {
        return { base64: shot.data, cueDoc:sameDoc(), width: size.width, height: size.height, viewportWidth: vp.width, viewportHeight: vp.height,
          mimeType: 'image/png', url: meta.url, title: meta.title, profile: nativeProfileFromPartition(partition) };
      }
    } catch {}
  }
  // Capture the actual hidden view compositor, not the host's blank webContents.
  // The same bounded real-frame probe gates cold trusted input above.
  const image = await captureNativeBrowserFrame(wc, 1500);
  const size = image.getSize();
  const meta = nativeViewMeta(view);
  // capturePage returns PHYSICAL pixels (size scaled by devicePixelRatio), but
  // native input events use CSS pixels. Report the CSS viewport so the gateway can
  // scale vision-click coordinates back from image space to CSS space.
  let viewport = { width: size.width, height: size.height };
  try {
    viewport = await wc.executeJavaScript('({ width: window.innerWidth, height: window.innerHeight })', true);
  } catch {}
  return {
    base64: image.toPNG().toString('base64'), cueDoc:sameDoc(),
    width: size.width,
    height: size.height,
    viewportWidth: Number(viewport?.width || size.width) || size.width,
    viewportHeight: Number(viewport?.height || size.height) || size.height,
    mimeType: 'image/png',
    url: meta.url,
    title: meta.title,
    profile: nativeProfileFromPartition(partition),
  };
}

function existingNativeBrowserViewForSession(sessionId = '') {
  const sid = String(sessionId || '').trim();
  const partition = resolveNativePartition(sid, '');
  const registry = getNativeTabRegistry(sid, partition, false);
  const tabId = String(registry?.activeTabId || registry?.tabIds?.[0] || '').trim();
  const view = tabId ? getNativeViewByPartition(partition, tabId) : null;
  if (!view || !view.webContents || view.webContents.isDestroyed()) {
    throw new Error('No native browser session is attached for this chat session.');
  }
  return { view, wc: view.webContents, partition, tabId };
}

function nativeBrowserConsole(payload = {}) {
  const { view, wc } = existingNativeBrowserViewForSession(payload.sessionId || '');
  const meta = nativeViewMeta(view);
  const action = String(payload.action || 'read').trim().toLowerCase() === 'clear' ? 'clear' : 'read';
  if (action === 'clear') {
    meta.consoleEntries = [];
    return {
      cleared: true,
      url: wc.getURL?.() || meta.url || 'about:blank',
      title: wc.getTitle?.() || meta.title || '',
      controller_entries: 0,
      in_page_entries: 0,
      entries: [],
    };
  }
  const currentUrl = String(wc.getURL?.() || meta.url || '').trim();
  const sinceTs = Math.max(0, Number(payload.sinceTs || 0));
  const urlFilter = String(payload.urlFilter || '').trim();
  const pageOnly = payload.pageOnly !== false;
  const maxEntries = Math.max(1, Math.min(500, Math.floor(Number(payload.maxEntries || 100))));
  const maxMessageChars = Math.max(80, Math.min(4000, Math.floor(Number(payload.maxMessageChars || 500))));
  const allEntries = (Array.isArray(meta.consoleEntries) ? meta.consoleEntries : [])
    .filter((entry) => entry && String(entry.message || '').trim())
    .filter((entry) => !sinceTs || Number(entry.ts || 0) >= sinceTs)
    .filter((entry) => !urlFilter || String(entry.url || '').includes(urlFilter))
    .filter((entry) => !pageOnly || !entry.url || String(entry.url) === currentUrl)
    .sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  const entries = allEntries.slice(-maxEntries).map((entry) => ({
    ts: entry.ts ? new Date(Number(entry.ts)).toISOString() : undefined,
    source: entry.source,
    level: entry.level,
    message: String(entry.message || '').slice(0, maxMessageChars),
    url: String(entry.url || '').slice(0, 500),
    location: entry.location,
  }));
  const counts = entries.reduce((acc, entry) => {
    const key = String(entry.level || 'log');
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  return {
    url: currentUrl,
    title: wc.getTitle?.() || meta.title || '',
    count: allEntries.length,
    returned: entries.length,
    controller_entries: allEntries.length,
    in_page_entries: 0,
    counts,
    entries,
    scope: { since_ts: sinceTs || null, page_only: pageOnly, url_filter: urlFilter || null },
    note: 'Native console history is retained per tab. Renderer page-error events are included when Chromium emits them as console messages.',
  };
}

function nativeBrowserNetwork(payload = {}) {
  const { view, wc } = existingNativeBrowserViewForSession(payload.sessionId || '');
  const meta = nativeViewMeta(view);
  const action = String(payload.action || 'read').trim().toLowerCase();
  if (!['start', 'stop', 'read', 'clear'].includes(action)) throw new Error('action must be "start", "stop", "read", or "clear".');
  if (action === 'start') {
    meta.networkCapture = true;
    meta.networkUrlFilter = String(payload.urlFilter || '').trim();
    meta.networkCaptureLimit = Math.max(1, Math.min(2000, Math.floor(Number(payload.maxEntries || 200))));
    meta.networkEntries = [];
    return {
      action,
      active: true,
      captured: 0,
      limit: meta.networkCaptureLimit,
      urlFilter: meta.networkUrlFilter || null,
      bodies: 'unavailable',
      note: 'Native Electron capture records completed/error requests. Response bodies are not retained.',
    };
  }
  if (action === 'stop') {
    meta.networkCapture = false;
    return { action, active: false, captured: Array.isArray(meta.networkEntries) ? meta.networkEntries.length : 0 };
  }
  if (action === 'clear') {
    meta.networkEntries = [];
    return { action, active: meta.networkCapture === true, captured: 0 };
  }
  const statusMin = Math.max(0, Number(payload.statusMin ?? 0));
  const statusMax = Math.min(999, Number(payload.statusMax ?? 999));
  const urlFilter = String(payload.urlFilter || '').trim();
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(payload.maxEntries || 50))));
  const allMatching = (Array.isArray(meta.networkEntries) ? meta.networkEntries : [])
    .filter((entry) => (!urlFilter || String(entry.url || '').includes(urlFilter))
      && Number(entry.status || 0) >= statusMin
      && Number(entry.status || 0) <= statusMax);
  return {
    action,
    active: meta.networkCapture === true,
    url: wc.getURL?.() || meta.url || 'about:blank',
    returned: allMatching.slice(-safeLimit),
    total: allMatching.length,
    captured: Array.isArray(meta.networkEntries) ? meta.networkEntries.length : 0,
    filter: { url: urlFilter || null, statusMin, statusMax },
    bodies: 'unavailable',
    note: meta.networkCapture ? 'Capture is active for this native tab.' : 'Capture is stopped; read returns retained entries only.',
  };
}

async function inspectNativeBrowserPoint(payload = {}) {
  const sessionId = payload.sessionId || '';
  const point = { x: Math.max(0, Math.round(Number(payload.x || 0))), y: Math.max(0, Math.round(Number(payload.y || 0))) };
  return executeNativeBrowserJavaScript(`((point) => {
    const el = document.elementFromPoint(point.x, point.y);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const selector = el.id ? '#' + CSS.escape(el.id) : (el.getAttribute('data-prometheus-native-ref') ? '[data-prometheus-native-ref="' + el.getAttribute('data-prometheus-native-ref') + '"]' : el.tagName.toLowerCase());
    return {
      selector,
      tagName: String(el.tagName || '').toLowerCase(),
      role: String(el.getAttribute('role') || '').toLowerCase(),
      id: String(el.id || ''),
      text: String(el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180),
      bounds: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
      viewport: { width: innerWidth, height: innerHeight }
    };
  })(${JSON.stringify(point)})`, sessionId);
}

const protectedAccess = require('./protected-access').createProtectedAccess({ BrowserWindow, session, app,
  transferCookies: async (sessionId, origin, cookies) => {
    await openNativeBrowserSurface({ sessionId, url: origin });
    const { wc } = requireNativeViewForSession(sessionId);
    for (const cookie of cookies) {
      await wc.session.cookies.set({ url: origin, name: cookie.name, value: cookie.value, path: cookie.path || '/', secure: true, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite, ...(cookie.expirationDate ? { expirationDate: cookie.expirationDate } : {}) });
    }
    await wc.loadURL(origin);
  }
});

const loginStartup = require('./login-startup').createLoginStartup({
  app, appRoot: APP_ROOT, isPackaged: IS_PACKAGED_RUNTIME, isIsolated: EDITION.customProfile,
});

async function startNativeBrowserRpcServer() {
  if (nativeBrowserRpcServer) return nativeBrowserRpcPort;
  nativeBrowserRpcServer = http.createServer((req, res) => {
    const respond = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body || {}));
    };
    if (req.method !== 'POST') return respond(405, { error: 'Method not allowed.' });
    if (req.headers.authorization !== `Bearer ${NATIVE_BROWSER_RPC_TOKEN}`) {
      return respond(401, { error: 'Unauthorized.' });
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 2_000_000) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = raw ? JSON.parse(raw) : {}; } catch { return respond(400, { error: 'Invalid JSON.' }); }
      let pathName = '';
      // Dialogs the session's pages opened (since the last reply) ride along on
      // every reply, success or error, so the gateway can tell the agent.
      const withDialogs = (body) => {
        let dialogs = [];
        let tabNotes = [];
        try { dialogs = takeNativeDialogNotes(payload.sessionId); } catch {}
        try { tabNotes = takeNativeTabNotes(payload.sessionId); } catch {}
        const out = dialogs.length ? { ...body, dialogs } : body;
        const withNotes = tabNotes.length ? { ...out, tabNotes } : out;
        // The session's waiting site-permission requests, so the gateway can post a card.
        let permissionRequests = [];
        try { permissionRequests = payload.sessionId && nativePermissionBrokerInstance ? nativePermissionBrokerInstance.pendingForSession(payload.sessionId) : []; } catch {}
        return permissionRequests.length ? { ...withNotes, permissionRequests } : withNotes;
      };
      try {
        pathName = new URL(req.url || '/', 'http://127.0.0.1').pathname;
        // Leases taken while this request runs are released when it settles.
        const result = await nativeBrowserLeases.runScoped(() => runNativeOperation(pathName, payload, () => routeNativeBrowserRpc(pathName, payload)));
        if (result === NATIVE_RPC_UNKNOWN_ROUTE) return respond(404, { error: 'Unknown native browser RPC route.' });
        return respond(200, withDialogs({ ok: true, result }));
      } catch (err) {
        // Always return the concrete reason (e.g. "Target element not found.")
        // so tools can report it instead of an opaque "RPC failed (500)".
        const message = String(err?.message || err || '').trim() || `Native browser ${pathName || 'request'} failed.`;
        nativeBrowserState.lastError = message;
        try { broadcastNativeBrowserState(); } catch {}
        return respond(500, withDialogs({ error: message }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    nativeBrowserRpcServer.once('error', reject);
    nativeBrowserRpcServer.listen(0, '127.0.0.1', () => {
      nativeBrowserRpcServer.off('error', reject);
      nativeBrowserRpcPort = nativeBrowserRpcServer.address().port;
      resolve();
    });
  });
  writeGatewayLog(`[main] Native browser RPC listening on 127.0.0.1:${nativeBrowserRpcPort}\n`);
  return nativeBrowserRpcPort;
}

const NATIVE_RPC_UNKNOWN_ROUTE = Symbol('unknown-native-rpc-route');

function takeNativeDialogNotes(sessionId) {
  const sid = String(sessionId || '').trim();
  const metas = [];
  for (const view of nativeBrowserViews.values()) {
    const meta = nativeViewMeta(view);
    if (meta.sessionId === sid) metas.push(meta);
  }
  return describeNativeDialogs(takeUnreportedNativeDialogs(metas));
}

function nativeRunJsTimeoutMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.max(1000, Math.min(120000, ms)) : NATIVE_BROWSER_PAGE_TIMEOUT_MS;
}

// Routes that never wake a sleeping tab (they list, close, configure or do
// their own tab resolution).
const NATIVE_RPC_NO_WAKE = new Set([
  '/protected-status', '/protected-prepare', '/protected-submit', '/protected-cancel', '/state', '/metrics',
  '/tabs', '/select-tab', '/new-tab', '/close-tab', '/close', '/hide', '/leases', '/policy', '/memory', '/bounds',
  '/permissions', '/permission-answer', '/permission-forget', '/capabilities', '/op-status',
]);

// Before a page action on a sleeping tab, give it a renderer and wait for its
// page to reload (bounded by the load budget). open/navigate to a NEW url skip
// the old page.
async function wakeNativeTabForRequest(pathName, payload = {}) {
  if (NATIVE_RPC_NO_WAKE.has(pathName)) return;
  const sid = String(payload.sessionId || '').trim();
  const partition = resolveNativePartition(sid, '');
  const registry = getNativeTabRegistry(sid, partition, false);
  const tabId = String(payload.tabId || registry?.activeTabId || '').trim();
  if (!tabId) return;
  let view = getNativeViewByPartition(partition, tabId);
  if (!view && nativeBrowserSleepingTabs.has(nativeTabKey(partition, tabId))) {
    const replaceUrl = (pathName === '/open' && !!payload.url)
      || (pathName === '/navigate' && String(payload.action || '').toLowerCase() === 'open');
    view = ensureNativeBrowserView(sid, '', tabId, { replaceUrl }).view;
  }
  const waking = view ? nativeViewMeta(view).waking : null;
  if (waking) await waking;
}

// --- Final-action delivery capability (gateway handshake, PR A) ---------------
// Advertised on /capabilities. This build enforces strict refs at the RPC
// boundary, accepts each input operation id at most once, reports operation
// status, and scopes a dialog answer to one operation. It does NOT advertise
// `identity` (node-identity delivery), so the gateway keeps protected in-app
// clicks manual-only. A gateway that sees no capability sends nothing approved.
const NATIVE_FINAL_ACTION_CAPABILITY = Object.freeze({ version: 1, strictRefs: true, opOnce: true, opStatus: true, scopedDialogs: true, identity: false });
const NATIVE_INPUT_ROUTES = new Set(['/click', '/click-download', '/fill', '/input', '/drag', '/upload-file']);

// Self-contained (regressions extract it from this file): op id -> state.
// Ids are op_<sequence>-<uuid>; the gateway's sequence is a monotonic
// millisecond count. Bounded memory: finished/fenced ids are evicted oldest
// first, and the eviction watermark (highest evicted sequence) keeps refusing
// every id at or below it, so an evicted id can never be accepted again.
function createNativeOperationGate({ now = () => Date.now(), max = 2000 } = {}) {
  const ops = new Map();
  let watermark = 0;
  const seqOf = (id) => {
    const m = typeof id === 'string' ? /^op_(\d{1,16})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.exec(id) : null;
    return m && Number.isSafeInteger(Number(m[1])) ? Number(m[1]) : null;
  };
  const prune = () => {
    if (ops.size <= max) return;
    for (const [id, entry] of ops) {
      if (entry.state === 'running') continue;
      ops.delete(id);
      if (entry.seq > watermark) watermark = entry.seq;
      if (ops.size <= max) break;
    }
  };
  return {
    // Accept an op id once. Reuse, a fenced or evicted id, or a malformed id refuses before any input.
    begin(opId) {
      const seq = seqOf(opId);
      if (seq === null) throw new Error('op_refused: the operation id is malformed. No input was sent.');
      if (ops.has(opId) || seq <= watermark) throw new Error('op_refused: this operation id was already used. No input was sent.');
      ops.set(opId, { state: 'running', seq, at: now() });
      prune();
    },
    end(opId) {
      const entry = ops.get(opId);
      if (entry && entry.state === 'running') { entry.state = 'done'; entry.at = now(); }
    },
    // 'running' | 'done' | 'unseen'. An unseen id is fenced so a late arrival is
    // refused; an id at or below the watermark is already fenced for good.
    status(opId) {
      const seq = seqOf(opId);
      if (seq === null) return { state: 'invalid' };
      const entry = ops.get(opId);
      if (!entry) {
        if (seq > watermark) { ops.set(opId, { state: 'fenced', seq, at: now() }); prune(); }
        return { state: 'unseen' };
      }
      return { state: entry.state === 'fenced' ? 'unseen' : entry.state };
    },
    watermark: () => watermark,
  };
}
const nativeOperationGate = createNativeOperationGate();

// Refs at the RPC boundary: whole numbers only (0 or absent = no ref).
function nativeInputRefError(payload = {}) {
  const refs = [payload.ref, payload.from && payload.from.ref, payload.to && payload.to.ref];
  const bad = refs.find((r) => r !== undefined && r !== null && r !== 0 && !(typeof r === 'number' && Number.isSafeInteger(r) && r > 0));
  return bad === undefined ? '' : `ref_refused: ref ${JSON.stringify(bad)} is not a whole number. No input was sent. Use a whole-number ref from the latest snapshot.`;
}

// Self-contained (regressions extract it from this file): page-dialog answers
// owned by one operation. reserve() takes the tab's single dialog slot before
// any input (a second dialog-bearing operation on that tab refuses) but arms
// nothing. provision() (async, before the press) binds the answer to the
// current document and, for an accept answer, attests through CDP that the
// prompt bridge is ready, then re-checks owner, tab and document; it refuses
// (no input, no answer text in the error) when any of that fails. activate()
// is the synchronous one-shot arm at the press boundary: it re-checks the
// document and sets the main-side grant (#1116: nothing is copied into the
// page). clear() removes only its own grant (by operation identity) and frees
// the slot. resolveTab(payload) -> { wc, meta } | null;
// attest(wc, meta) -> document | null; documentOf(wc, meta) -> document;
// sameDocument(a, b) -> boolean.
function createNativeOperationDialogs({ resolveTab, attest, documentOf, sameDocument, ttlMs = 60_000, now = () => Date.now() } = {}) {
  const refuse = (why) => new Error(`op_refused: ${why} No input was sent. Take browser_observe(action:"snapshot") and retry.`);
  const owns = (scope) => !!scope && scope.meta.dialogOwner === scope.opId;
  const sameTab = (scope) => { const tab = resolveTab(scope.payload); return !!tab && tab.wc === scope.wc && tab.meta === scope.meta; };
  return {
    reserve(payload) {
      const d = payload && payload.dialog;
      if (!d || typeof d !== 'object' || payload.opId == null) return null;
      // No tab (closed, asleep): the dialog keeps its default answer; the action reports it.
      const tab = resolveTab(payload);
      if (!tab || !tab.meta) return null;
      if (tab.meta.dialogOwner && tab.meta.dialogOwner !== payload.opId) {
        throw new Error('op_refused: another action on this tab still holds a page-dialog answer. No input was sent. Wait for it to finish, then retry.');
      }
      tab.meta.dialogOwner = payload.opId;
      return { opId: payload.opId, payload, wc: tab.wc, meta: tab.meta, answer: { accept: d.accept === true, text: d.text == null ? undefined : String(d.text).slice(0, 4000) }, doc: null, armed: null };
    },
    async provision(scope) {
      if (!scope) return;
      if (!owns(scope)) throw refuse('this action no longer holds the page-dialog answer slot.');
      let doc = documentOf(scope.wc, scope.meta);
      if (scope.answer.accept) {
        doc = await attest(scope.wc, scope.meta);
        if (!doc) throw refuse('the page\'s dialog answer channel could not be confirmed ready, so the requested dialog answer cannot be applied.');
      }
      // Guards again after the awaited provisioning: same owner, same tab, same document.
      if (!owns(scope) || !sameTab(scope)) throw refuse('the tab changed while the dialog answer was prepared.');
      if (!sameDocument(doc, documentOf(scope.wc, scope.meta))) throw refuse('the page changed while the dialog answer was prepared.');
      scope.doc = doc;
    },
    // Synchronous one-shot activation at the press boundary; throws (before any press) when the document changed.
    activate(scope) {
      if (!scope || scope.armed || !owns(scope)) return false;
      if (!scope.doc) throw refuse('the dialog answer was not prepared.');
      if (!sameDocument(scope.doc, documentOf(scope.wc, scope.meta))) throw refuse('the page changed before the press.');
      const armed = { opId: scope.opId, accept: scope.answer.accept, text: scope.answer.text, expiresAt: now() + ttlMs, doc: scope.doc };
      scope.armed = armed;
      scope.meta.dialogArm = armed;
      return true;
    },
    async arm(scope) {
      if (!scope) return;
      await this.provision(scope);
      this.activate(scope);
    },
    async clear(scope) {
      if (!scope) return;
      const arm = scope.meta.dialogArm;
      // Only this operation's own grant: a later manual arm or another op's answer stays.
      if (scope.armed && arm === scope.armed && arm.opId === scope.opId) scope.meta.dialogArm = null;
      if (scope.meta.dialogOwner === scope.opId) scope.meta.dialogOwner = null;
    },
  };
}
const nativeOperationDialogs = createNativeOperationDialogs({
  resolveTab: (payload) => {
    try {
      const { view, wc } = requireNativeViewForSession(String(payload.sessionId || ''), '', String(payload.tabId || ''));
      return { wc, meta: nativeViewMeta(view) };
    } catch { return null; }
  },
  attest: (wc, meta) => attestPromptBridge(wc, meta),
  documentOf: (wc, meta) => nativeDialogDocument(wc, meta),
  sameDocument: (a, b) => sameDialogDocument(a, b),
});
// The payload object of a running operation -> its dialog scope.
const nativeOperationDialogScopes = new WeakMap();
// Routes that arm the answer themselves, after their last refusal check
// (armNativeOperationDialog): click, click-download and drag right after
// assertNativeDispatchTarget (and the download re-check); /input after its
// tab and active-sequence checks. Never before.
const NATIVE_SELF_ARMING_ROUTES = new Set(['/click', '/click-download', '/drag', '/input']);

// Arm this operation's dialog answer (no-op without one). Self-arming routes
// call it after their last refusal check; other input routes right before they run.
async function armNativeOperationDialog(payload = {}) {
  await nativeOperationDialogs.arm(nativeOperationDialogScopes.get(payload));
}

// Provisioning (awaited, before the press) binds and attests this operation's answer; nothing is armed yet. activate() arms it synchronously at the press boundary, after the last refusal check.
async function prepareNativeOperationDialog(payload = {}) {
  const scope = nativeOperationDialogScopes.get(payload);
  await nativeOperationDialogs.provision(scope);
  return { activate: () => {
    if (!scope) return false;
    if (nativeOperationDialogs.activate(scope)) return true;
    // A required answer that can no longer be activated (its owner slot was lost meanwhile) refuses before the press instead of pressing without it.
    if (!scope.armed) throw new Error('op_refused: this action no longer holds the page-dialog answer slot. No input was sent. Take browser_observe(action:"snapshot") and retry.');
    return true;
  } };
}

async function clearNativeOperationDialog(scope) {
  await nativeOperationDialogs.clear(scope);
}


// Input a route started that can outlive the route's own promise (the
// click-and-download click: the download waiter may settle first). The op is
// not done until every tracked input resolved or was cancelled.
const nativeOperationInputs = new WeakMap();
function trackNativeOperationInput(payload, input) {
  const list = nativeOperationInputs.get(payload);
  if (list) list.push(input); else nativeOperationInputs.set(payload, [input]);
  return input;
}
async function settleNativeOperationInputs(payload) {
  // Drain until none is pending: an input can be tracked while an earlier one settles.
  for (let seen = 0; ;) {
    const list = nativeOperationInputs.get(payload) || [];
    if (seen >= list.length) break;
    await Promise.resolve(list[seen]).catch(() => {});
    seen += 1;
  }
  nativeOperationInputs.delete(payload);
}

// Every input route: strict refs first; an op id is accepted once and marked
// done when the route AND any input it started settled, after its dialog
// answer (if any) is cleared.
async function runNativeOperation(pathName, payload, run) {
  if (!NATIVE_INPUT_ROUTES.has(pathName)) return run();
  const refError = nativeInputRefError(payload || {});
  if (refError) throw new Error(refError);
  if (payload?.opId == null) return run();
  nativeOperationGate.begin(payload.opId);
  let dialogScope = null;
  try {
    dialogScope = nativeOperationDialogs.reserve(payload);
    if (dialogScope) {
      nativeOperationDialogScopes.set(payload, dialogScope);
      if (!NATIVE_SELF_ARMING_ROUTES.has(pathName)) await armNativeOperationDialog(payload);
    }
    return await run();
  } finally {
    await settleNativeOperationInputs(payload);
    try { await clearNativeOperationDialog(dialogScope); } finally { nativeOperationGate.end(payload.opId); }
  }
}

async function routeNativeBrowserRpc(pathName, payload) {
  // Not tab operations: never wake, select, or navigate the user's active view.
  if (pathName === '/login-startup') return payload?.enabled === undefined ? loginStartup.status() : loginStartup.set(payload.enabled);
  if (pathName === '/billing-snapshot') return require('./billing-snapshot').readBilling(
    payload?.provider, WebContentsView, partitionForNativeProfile(NATIVE_BROWSER_DEFAULT_PROFILE));
  // Open-type calls carry the user's browser settings; apply when changed.
  if (payload?.policy && typeof payload.policy === 'object' && String(payload.policy.stamp || '') !== nativeBrowserPolicyStamp) {
    applyNativeBrowserPolicy(payload.policy);
  }
  await wakeNativeTabForRequest(pathName, payload || {});
  switch (pathName) {
    case '/policy': return applyNativeBrowserPolicy(payload);
    case '/capabilities': return { finalAction: NATIVE_FINAL_ACTION_CAPABILITY };
    case '/op-status': return nativeOperationGate.status(payload.opId);
    case '/memory': return describeNativeBrowserMemory();
    case '/protected-status': return { supported: protectedAccess.supported() };
    case '/protected-prepare': return protectedAccess.prepare(payload);
    case '/protected-submit': return protectedAccess.submit(payload);
    case '/protected-cancel': return protectedAccess.cancel(payload);
    case '/state': return stateNativeBrowserSurface(payload);
    case '/metrics': return getNativeBrowserResourceMetrics(payload);
    case '/tabs': return listNativeBrowserTabs(payload);
    case '/select-tab': return selectNativeBrowserTab(payload);
    case '/new-tab': return newNativeBrowserTab(payload);
    case '/close-tab': return closeNativeBrowserTab(payload);
    case '/close': return closeNativeBrowserSession(payload);
    case '/attach': return attachNativeBrowserSurface(payload);
    case '/bounds': return setNativeBrowserBounds(payload.bounds || payload, payload.sessionId, payload.tabId);
    case '/hide': return hideNativeBrowserSurface('rpc hide');
    case '/open': return openNativeBrowserSurface(payload);
    case '/navigate': return navigateNativeBrowserSurface(payload);
    case '/snapshot': return snapshotNativeBrowserSurface(payload.sessionId);
    case '/click': return clickNativeBrowserSurface(payload, null, undefined, p => trackNativeOperationInput(payload, p));
    case '/click-download': {
      const { wc } = requireNativeViewForSession(payload.sessionId);
      return require('./browser-download.cjs').captureClickedDownload(wc, payload,
        active => trackNativeOperationInput(payload, clickNativeBrowserSurface(payload, wc, active, p => trackNativeOperationInput(payload, p))));
    }
    case '/fill': return fillNativeBrowserSurface(payload, p => trackNativeOperationInput(payload, p));
    case '/upload-file': {
      const { wc } = requireNativeViewForSession(payload.sessionId || '');
      return require('./browser-upload.cjs').uploadNativeFiles(wc, payload);
    }
    case '/input': return inputNativeBrowserSurface(payload);
    case '/drag': return dragNativeBrowserSurface(payload);
    case '/viewport': return viewportNativeBrowserSurface(payload);
    case '/screenshot': return screenshotNativeBrowserSurface(payload.sessionId);
    case '/console': return nativeBrowserConsole(payload);
    case '/network': return nativeBrowserNetwork(payload);
    case '/inspect': return inspectNativeBrowserPoint(payload);
    case '/login-view': return loginViewNativeBrowserSurface(payload);
    case '/login-state': return loginStateNativeBrowserSurface(payload);
    case '/import-cookies': return importCookiesNativeBrowserSurface(payload);
    case '/run-js': return executeNativeBrowserJavaScript(String(payload.code || ''), payload.sessionId, nativeRunJsTimeoutMs(payload.timeoutMs));
    // Answer the next alert/confirm/prompt on the session's active tab
    // (browser_act ... dialog:"accept"|"dismiss", dialog_text).
    case '/dialog-arm': {
      const { view, wc } = requireNativeViewForSession(payload.sessionId || '');
      return armNativeDialog(wc, nativeViewMeta(view), { accept: payload.accept === true, text: payload.text });
    }
    case '/leases': return nativeBrowserLeases.snapshot();
    // Site permissions: waiting requests + remembered answers; the user's answer; forget.
    case '/permissions': return { pending: nativePermissionBroker().all(), remembered: nativeSitePermissions().list() };
    case '/permission-answer': {
      const settled = nativePermissionBroker().answer(payload.id, String(payload.decision || ''));
      if (!settled) throw new Error('That permission request is no longer waiting (answered, timed out, or its tab closed).');
      return settled;
    }
    case '/permission-forget': {
      const origin = webOrigin(payload.origin);
      if (!origin) throw new Error('origin must be an http(s) origin.');
      return { removed: nativeSitePermissions().forget(String(payload.partition || ''), origin, String(payload.kind || '')) };
    }
    default: return NATIVE_RPC_UNKNOWN_ROUTE;
  }
}

// ─── Loading Screen ────────────────────────────────────────────────────────
function createLoadingWindow() {
  const loader = new BrowserWindow({
    width:           420,
    height:          300,
    frame:           false,
    resizable:       false,
    center:          true,
    icon:            ICON_IMAGE.isEmpty() ? ICON_PATH : ICON_IMAGE,
    backgroundColor: '#0a0a0a',
    webPreferences:  { nodeIntegration: false },
  });

  loader.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`
<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    background: #0a0a0a; color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    display: flex; flex-direction: column; align-items: center;
    justify-content: center; height: 100vh; gap: 20px; user-select: none;
  }
  h1 {
    font-size: 24px; font-weight: 700; letter-spacing: 0.08em;
    background: linear-gradient(135deg, #f97316, #facc15);
    -webkit-background-clip: text; -webkit-text-fill-color: transparent;
  }
  p { font-size: 13px; color: #666; }
  .spinner {
    width: 36px; height: 36px; border: 3px solid #1a1a1a;
    border-top-color: #f97316; border-radius: 50%;
    animation: spin 0.75s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
  <div class="spinner"></div>
  <h1>PROMETHEUS</h1>
  <p>Starting gateway…</p>
</body>
</html>
  `)}`);

  return loader;
}

// ─── IPC Handlers ──────────────────────────────────────────────────────────
const PAIRING_ADMIN_ROUTES = [
  ['POST', /^\/api\/pairing\/qr$/],
  ['GET', /^\/api\/pairing\/pending$/],
  ['POST', /^\/api\/pairing\/(?:approve|deny)$/],
  ['GET', /^\/api\/pairing\/devices$/],
  ['PATCH', /^\/api\/pairing\/devices\/[^/?#]+$/],
  ['DELETE', /^\/api\/pairing\/devices\/[^/?#]+$/],
  ['POST', /^\/api\/pairing\/devices\/[^/?#]+\/owner-approval$/],
  ['DELETE', /^\/api\/pairing\/devices\/[^/?#]+\/owner-approval$/],
  ['GET', /^\/api\/pairing\/remote-access$/],
  ['PUT', /^\/api\/pairing\/remote-access$/],
  ['GET', /^\/api\/pairing\/tailscale\/status$/],
  ['GET', /^\/api\/pairing\/tailscale\/funnel\/status$/],
  ['POST', /^\/api\/pairing\/tailscale\/funnel\/(?:enable|disable)$/],
];

function requireTrustedMainFrame(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('This desktop operation is available only from the Prometheus window.');
  }
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Desktop operations are not available to child frames.');
  }
  if (!isTrustedRendererUrl(event.senderFrame.url, GATEWAY_URL)) {
    throw new Error('Untrusted desktop operation sender.');
  }
}

function handleTrustedMain(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    requireTrustedMainFrame(event);
    return handler(event, ...args);
  });
}

function requireTrustedNativeMainFrame(event) {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Teach capture events are accepted only from an embedded browser main frame.');
  }
  const partition = presentedNativePartition;
  const view = partition ? getNativeViewByPartition(partition, presentedNativeTabId) : null;
  if (!view || view.webContents !== event.sender) {
    throw new Error('Teach capture events are accepted only from the presented browser surface.');
  }
  const sessionId = String(nativeBrowserState.sessionId || '').trim();
  if (!sessionId || nativeBrowserSessionPartitions.get(sessionId) !== partition) {
    throw new Error('Teach capture has no validated owning session.');
  }
  return sessionId;
}

function relayTeachEvent(event, channel, payload = {}) {
  let sessionId;
  try {
    sessionId = requireTrustedNativeMainFrame(event);
  } catch (error) {
    writeGatewayLog(`[main] Rejected ${channel}: ${error && error.message ? error.message : error}\n`);
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send(channel, { ...payload, sessionId }); } catch {}
  }
}

// PR821 I1: per-action human consent. The owner cookie authenticates the window;
// this native, capture-protected approval proves a human approved this request.
const ownerConsent = require('./owner-consent').createOwnerConsent({
  BrowserWindow, app, ipcMain, ownerToken: SECURE_ACCESS_OWNER_TOKEN,
  getGatewayUrl: () => GATEWAY_URL, getParent: () => mainWindow,
  log: (line) => { try { writeGatewayLog(line); } catch {} },
});
require('./plugin-key-entry').install({ipcMain,BrowserWindow,getParent:()=>mainWindow,getGatewayUrl:()=>GATEWAY_URL,ownerToken:SECURE_ACCESS_OWNER_TOKEN,ownerConsent,handleTrustedMain});
// Renderer passes the exact JSON body string it will send; the header binds its SHA-256.
handleTrustedMain('owner-consent:request', async (_event, payload = {}) => {
  const method = String(payload?.method || 'POST').toUpperCase();
  const routePath = String(payload?.path || '');
  const body = typeof payload?.body === 'string' ? payload.body : '';
  if (Buffer.byteLength(body, 'utf8') > 32 * 1024) throw new Error('Approval request is too large.');
  // Pairing uses its separate native IPC. Do not expand this bridge to other owner operations.
  if (!routePath.startsWith('/api/secure-access/') && !require('./plugin-owner-transport').pluginOwnerRoute(method, routePath)) throw new Error('This action does not use owner approval.');
  // request() also requires an exact native consent action before opening any window.
  // Brain decisions: the native window derives its text from the signed body and a
  // version-bound gateway preview, so renderer-supplied detail is not forwarded.
  const detail = routePath === '/api/secure-access/brain' ? '' : String(payload?.detail || '');
  const header = await ownerConsent.request({ method, path: routePath, body, detail });
  return header ? { approved: true, header } : { approved: false };
});
handleTrustedMain('owner-consent:status', () => ({ supported: ownerConsent.supported() }));

handleTrustedMain('pairing-admin:request', async (_event, payload = {}) => {
  const method = String(payload?.method || 'GET').trim().toUpperCase();
  const requestPath = String(payload?.path || '').trim();
  let parsed;
  try {
    parsed = new URL(requestPath, GATEWAY_URL);
  } catch {
    throw new Error('Invalid pairing administration path.');
  }
  if (parsed.origin !== new URL(GATEWAY_URL).origin || parsed.search || parsed.hash) {
    throw new Error('Invalid pairing administration path.');
  }
  const allowed = PAIRING_ADMIN_ROUTES.some(([allowedMethod, pattern]) => (
    allowedMethod === method && pattern.test(parsed.pathname)
  ));
  if (!allowed) throw new Error('Pairing administration route is not allowed.');

  const body = payload?.body === undefined ? undefined : JSON.stringify(payload.body);
  if (body && Buffer.byteLength(body, 'utf8') > 64 * 1024) {
    throw new Error('Pairing administration request is too large.');
  }
  // Allowing a paired phone to approve protected access needs native owner consent (PR821 I2).
  let consentHeader = '';
  if (method === 'POST' && /^\/api\/pairing\/devices\/[^/]+\/owner-approval$/.test(parsed.pathname)) {
    consentHeader = await ownerConsent.request({ method, path: parsed.pathname, body: body || '', detail: 'The phone can then save, change and approve protected access without this computer.' });
    if (!consentHeader) throw new Error('Owner approval was cancelled.');
  }
  const response = await fetch(parsed.href, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Prometheus-Pairing-Admin': PAIRING_ADMIN_TOKEN,
      ...(consentHeader ? { 'X-Prom-Owner-Consent': consentHeader } : {}),
    },
    body: method === 'GET' || method === 'HEAD' ? undefined : body,
  });
  const responseText = await response.text();
  let data = {};
  try { data = responseText ? JSON.parse(responseText) : {}; }
  catch { throw new Error(`Pairing administration returned an invalid response (${response.status}).`); }
  if (!response.ok) throw new Error(String(data?.error || `Pairing administration failed (${response.status}).`));
  return data;
});

handleTrustedMain('get-app-version', () => CURRENT_VERSION);

const { shellZoom, scaleBounds } = require('./shell-zoom');
const applyShellZoom = shellZoom(USER_DATA_DIR);
handleTrustedMain('window:shell-zoom', (event, action) => applyShellZoom(event.sender, action));


let lastActivityPalette = '';
handleTrustedMain('window:titlebar-theme', (_event, payload = {}) => {
  const colors = payload.palette;
  if (process.platform === 'win32' && Array.isArray(colors) && colors.length === 6 && colors.every(c => typeof c === 'string' && /^#[\da-f]{6}$/i.test(c))) {
    const value = colors.join(' ');
    if (value !== lastActivityPalette) try {
      const file = path.join(USER_DATA_DIR, 'desktop-activity.palette');
      fs.writeFileSync(file + '.tmp', value); fs.renameSync(file + '.tmp', file); lastActivityPalette = value;
    } catch { /* A missing pilot must not affect native caption controls. */ }
  }
  return setElectronTitlebarTheme(payload);
});

// A failed health-recovery budget must not strand the desktop window forever.
// The renderer exposes this only as an explicit Retry action, and the trusted
// sender check above prevents arbitrary child frames from restarting the
// gateway process.
handleTrustedMain('gateway:restart', async (_event, payload = {}) => {
  if (isQuitting) return { ok: false, error: 'Prometheus is shutting down.' };
  if (isGatewayRestarting) return { ok: true, restarting: true };
  const reason = String(payload?.reason || 'User requested desktop gateway recovery').trim().slice(0, 160);
  const ok = await restartGatewayFromElectron({
    terminateExisting: true,
    automaticRecovery: false,
    reason: reason || 'User requested desktop gateway recovery',
  });
  return {
    ok: ok === true,
    restarting: ok !== true,
  };
});

handleTrustedMain('external-link:open', async (_event, payload = {}) => {
  return openExternalSafely(String(payload?.url || '').trim());
});

handleTrustedMain('select-canvas-paths', async (_event, options = {}) => {
  const mode = options && options.mode === 'folder'
    ? 'folder'
    : options && options.mode === 'any'
      ? 'any'
      : 'files';
  const requestedTitle = typeof options?.title === 'string' ? options.title.trim() : '';
  const result = await dialog.showOpenDialog(mainWindow, {
    title: requestedTitle || (mode === 'folder' ? 'Add Folder to Canvas' : mode === 'any' ? 'Choose File or Folder' : 'Add Files to Canvas'),
    properties: mode === 'folder'
      ? ['openDirectory']
      : mode === 'any'
        ? ['openFile', 'openDirectory']
      : ['openFile', 'multiSelections'],
  });
  if (result.canceled) return [];
  return Array.isArray(result.filePaths) ? result.filePaths : [];
});

handleTrustedMain('native-browser:available', () => refreshNativeBrowserAvailability());
handleTrustedMain('chrome-profiles:detect', () => getChromeProfileCatalog(USER_DATA_DIR));
handleTrustedMain('chrome-profiles:import', async (_event, options = {}) => {
  const profileId = String(options?.profileId || '').trim();
  if (!profileId) throw new Error('Choose a Chrome profile to import.');
  return copyChromeProfile(USER_DATA_DIR, profileId, { refresh: options?.refresh === true });
});
handleTrustedMain('native-browser:attach', async (_event, options = {}) => attachNativeBrowserSurface(options));
handleTrustedMain('native-browser:detach', async () => hideNativeBrowserSurface('detached'));
handleTrustedMain('native-browser:set-bounds', async (event, bounds = {}) => setNativeBrowserBounds(scaleBounds(bounds, event.sender.getZoomFactor()), bounds && bounds.sessionId, bounds && bounds.tabId));
handleTrustedMain('native-browser:navigate', async (_event, payload = {}) => navigateNativeBrowserSurface(payload));
handleTrustedMain('native-browser:list-tabs', async (_event, payload = {}) => listNativeBrowserTabs(payload));
handleTrustedMain('native-browser:select-tab', async (_event, payload = {}) => selectNativeBrowserTab(payload));
handleTrustedMain('native-browser:new-tab', async (_event, payload = {}) => newNativeBrowserTab(payload));
handleTrustedMain('native-browser:close-tab', async (_event, payload = {}) => closeNativeBrowserTab(payload));
handleTrustedMain('native-browser:close', async (_event, payload = {}) => closeNativeBrowserSession(payload));
handleTrustedMain('native-browser:focus', async () => {
  const sid = String(nativeBrowserState.sessionId || '').trim();
  try { requireNativeViewForSession(sid).wc.focus(); } catch {}
  return broadcastNativeBrowserState();
});
handleTrustedMain('native-browser:state', async () => broadcastNativeBrowserState());
handleTrustedMain('native-browser:teach-capture', async (_event, options = {}) => setNativeBrowserTeachCapture(options));
handleTrustedMain('native-browser:design-mode', async (_event, options = {}) => setNativeBrowserDesignMode(options));

// Relay Teach capture events from the in-house view's preload to the Prometheus
// renderer, tagged with the presented session so the right Teach session records.
// prompt() in an in-app tab (#1116): answered synchronously from the main-side grant; the handler validates the sender tab, frame and document.
ipcMain.on(PROMPT_BRIDGE_CHANNEL, (event, payload) => handlePromptBridgeIpc(event, payload));
ipcMain.on('prometheus-teach-click', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-teach-click', payload);
});
ipcMain.on('prometheus-teach-hover', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-teach-hover', payload);
});
ipcMain.on('prometheus-teach-fill', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-teach-fill', payload);
});
ipcMain.on('prometheus-teach-key', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-teach-key', payload);
});
ipcMain.on('prometheus-teach-scroll', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-teach-scroll', payload);
});
ipcMain.on('prometheus-design-hover', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-design-hover', payload);
});
ipcMain.on('prometheus-design-select', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-design-select', payload);
});
ipcMain.on('prometheus-design-action', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-design-action', payload);
});
ipcMain.on('prometheus-design-chat', (event, payload = {}) => {
  relayTeachEvent(event, 'native-browser-design-chat', payload);
});

handleTrustedMain('updater:get-state', () => getUpdaterState());

handleTrustedMain('updater:check', async () => (
  runLocalCanonicalUpdateOperation('manual-check', () => checkForPrometheusUpdates('manual', true))
));

handleTrustedMain('updater:download', async () => (
  runLocalCanonicalUpdateOperation('manual-download', () => downloadPrometheusUpdate('manual', true))
));

handleTrustedMain('updater:set-auto-update', async (_event, payload = {}) => (
  setAutoUpdateEnabled(payload?.enabled === true)
));

handleTrustedMain('updater:set-channel', async (_event, payload = {}) => (
  setUpdateChannel(payload?.channel)
));

handleTrustedMain('updater:install', async (_event, payload = {}) => {
  if (payload?.confirm !== true) {
    updaterStatus = 'error';
    updaterMessage = 'Explicit confirmation is required before installing a Prometheus update.';
    return sendUpdaterState({ source: 'desktop-settings', errorCode: 'confirmation_required' });
  }
  if (!autoUpdater || !canonicalUpdaterApi) {
    updaterStatus = 'unsupported';
    updaterMessage = 'Safe updates are available only in packaged public builds.';
    return sendUpdaterState({ source: 'desktop-settings', errorCode: 'unsupported' });
  }
  return runSafeCanonicalApply({ source: 'desktop-settings', confirmed: true });
});

// ─── Main Window ───────────────────────────────────────────────────────────
// deferLoad: create the window (renderer process + preload) without loading
// the app yet. Startup creates it while the gateway boots, then calls
// loadMainWindow() once the gateway answers, so window/renderer creation is
// off the critical path.
function createWindow(options = {}) {
  mainWindow = new BrowserWindow({
    width:           1440,
    height:          920,
    minWidth:        960,
    minHeight:       640,
    // Let the renderer own the title-bar surface while Electron keeps the
    // platform-native window buttons. This is the same overlay model used by
    // modern desktop apps: the app header can occupy the title-bar area, but
    // minimize/maximize/close remain OS-managed and continue to work with
    // keyboard shortcuts, double-click, and accessibility tooling.
    frame:           false,
    titleBarStyle:   process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    // Keep the Windows/Linux native controls inside the same dark surface as
    // the renderer header. `transparent` looks like a white rectangle on
    // Windows when the frameless overlay is composited by DWM.
    titleBarOverlay: process.platform === 'darwin'
      ? false
      : {
          color:       DEFAULT_TITLEBAR_COLOR,
          symbolColor: DEFAULT_TITLEBAR_SYMBOL_COLOR,
          height:      ELECTRON_TITLEBAR_HEIGHT,
        },
    trafficLightPosition: process.platform === 'darwin'
      ? { x: 12, y: 8 }
      : undefined,
    thickFrame:      true,
    icon:            ICON_IMAGE.isEmpty() ? ICON_PATH : ICON_IMAGE,
    title:           EDITION.name,
    backgroundColor: '#0a0a0a',
    show:            false,
    webPreferences: {
      preload:          path.join(__dirname, 'preload.js'),
      nodeIntegration:  false,
      contextIsolation: true,
      sandbox:          true,
    },
    autoHideMenuBar: true,
  });
  refreshNativeBrowserAvailability();

  Menu.setApplicationMenu(null);
  if (!options.deferLoad) loadMainWindow();

  mainWindow.once('ready-to-show', () => {
    if (!desktopStartupComplete || !mainWindowShownOnce) desktopStartupMark('main window ready-to-show');
    mainWindowShownOnce = true;
    mainWindow.show();
    mainWindow.focus();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isTrustedRendererUrl(url, GATEWAY_URL) || isLocalGatewayUrl(url, GATEWAY_URL)) {
      mainWindow.loadURL(url);
    } else if (!requestPrometheusBrowserNavigation(url)) {
      const passthrough = normalizePassthroughExternalUrl(url);
      if (passthrough) {
        openPassthroughExternalSafely(passthrough).catch((error) => {
          writeGatewayLog(`[main] Failed to open passthrough URL: ${error && error.message ? error.message : error}\n`);
        });
      } else {
        openExternalSafely(url).catch((error) => {
          writeGatewayLog(`[main] Failed to open external URL: ${error && error.message ? error.message : error}\n`);
        });
      }
    }
    return { action: 'deny' };
  });

  const guardMainNavigation = (event, url) => {
    if (isTrustedRendererUrl(url, GATEWAY_URL) || isLocalGatewayUrl(url, GATEWAY_URL)) return;
    event.preventDefault();
    if (!requestPrometheusBrowserNavigation(url)) {
      const passthrough = normalizePassthroughExternalUrl(url);
      if (passthrough) {
        openPassthroughExternalSafely(passthrough).catch((error) => {
          writeGatewayLog(`[main] Failed to open passthrough URL: ${error && error.message ? error.message : error}\n`);
        });
      } else {
        openExternalSafely(url).catch((error) => {
          writeGatewayLog(`[main] Failed to open external URL: ${error && error.message ? error.message : error}\n`);
        });
      }
    }
  };
  mainWindow.webContents.on('will-navigate', guardMainNavigation);
  mainWindow.webContents.on('will-redirect', guardMainNavigation);
  // No application menu means no default Reload accelerators (F5, Ctrl+R).
  installReloadShortcuts(mainWindow.webContents, {
    onReload: (action) => writeGatewayLog(`[main] Renderer ${action} from keyboard\n`),
  });
  // Electron has no built-in right-click menu; give the app cut/copy/paste,
  // spelling and link items. The in-app browser views are left alone.
  installContextMenu(mainWindow.webContents, {
    Menu,
    clipboard,
    // Same safe external-open path as window.open, never a raw shell call.
    shell: { openExternal: (url) => openExternalSafely(url).catch(() => {}) },
    getWindow: () => mainWindow,
    onError: (error) => writeGatewayLog(`[main] Context menu failed: ${error && error.message ? error.message : error}\n`),
  });

  // The native browser is a separate view layered ABOVE the renderer. When the
  // renderer reloads (gateway restart reconnect, refresh, crash recovery) the
  // page forgets the browser canvas is open, but the native view stays
  // attached and paints over the reloading app. Detach it on every top-level
  // renderer navigation; the page re-attaches it if it restores a browser tab.
  mainWindow.webContents.on('did-start-navigation', (details, legacyUrl, legacyIsInPlace, legacyIsMainFrame) => {
    const isMainFrame = typeof details === 'object' && details ? details.isMainFrame : legacyIsMainFrame;
    const isSameDocument = typeof details === 'object' && details ? details.isSameDocument : legacyIsInPlace;
    if (!isMainFrame || isSameDocument) return;
    try { hideNativeBrowserSurface('main renderer navigation'); } catch {}
  });
  mainWindow.webContents.on('render-process-gone', () => {
    try { hideNativeBrowserSurface('main renderer gone'); } catch {}
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    nativeBrowserState.available = false;
  });
}

let mainWindowShownOnce = false;

// Install the owner cookie, then load the gateway UI into the main window.
function loadMainWindow() {
  const ownerWindow = mainWindow;
  if (!ownerWindow || ownerWindow.isDestroyed()) return;
  if (!desktopStartupComplete) {
    ownerWindow.webContents.once('did-finish-load', () => desktopStartupMark('main window did-finish-load'));
  }
  installSecureAccessOwnerCookie(ownerWindow).finally(() => {
    if (ownerWindow && !ownerWindow.isDestroyed()) ownerWindow.loadURL(GATEWAY_URL);
  });
}

// ─── Auto-Update Events ────────────────────────────────────────────────────
// Wire after createWindow() has been called so mainWindow exists.
function setupAutoUpdater() {
  if (!autoUpdater) return;

  autoUpdater.on('checking-for-update', () => {
    updaterStatus = 'checking';
    updaterMessage = 'Checking for the latest Prometheus release...';
    updaterProgress = 0;
    sendUpdaterState();
  });

  autoUpdater.on('update-available', (info) => {
    console.log(`[Updater] Update available: v${info.version}`);
    const releaseCheck = validatePrometheusRelease(info);
    if (!releaseCheck.ok) {
      availableUpdate = null;
      pendingUpdate = null;
      updaterReleaseValidated = false;
      updaterSha512Verified = false;
      updaterStatus = 'error';
      updaterMessage = releaseCheck.message;
      sendUpdaterState({ errorCode: 'release_validation_failed' });
      return;
    }
    availableUpdate = info;
    pendingUpdate = null;
    updaterReleaseValidated = true;
    updaterSha512Verified = false;
    updaterStatus = 'available';
    updaterMessage = `Prometheus ${info.version || 'update'} is available. Choose Download, then confirm installation.`;
    updaterProgress = 0;
    sendUpdaterState({
      version: info.version || '',
      releaseName: info.releaseName || (info.version ? `v${info.version}` : ''),
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : '',
    });
    // Downloads are always explicit. The preference controls checks only.
  });

  autoUpdater.on('update-not-available', () => {
    availableUpdate = null;
    pendingUpdate = null;
    updaterReleaseValidated = false;
    updaterSha512Verified = false;
    updaterStateBackupCreated = false;
    updaterBackupId = '';
    updaterStatus = 'idle';
    updaterMessage = 'Prometheus is up to date.';
    updaterProgress = 0;
    sendUpdaterState();
  });

  autoUpdater.on('download-progress', (progress) => {
    updaterStatus = 'downloading';
    updaterMessage = 'Downloading update...';
    updaterProgress = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-download-progress', updaterProgress);
    }
    sendUpdaterState();
  });

  autoUpdater.on('update-downloaded', (info) => {
    console.log(`[Updater] Update downloaded: v${info.version} — awaiting SHA-512 verification`);
    const releaseCheck = validatePrometheusRelease(info);
    if (!releaseCheck.ok) {
      availableUpdate = null;
      pendingUpdate = null;
      updaterReleaseValidated = false;
      updaterSha512Verified = false;
      updaterStatus = 'error';
      updaterMessage = releaseCheck.message;
      sendUpdaterState({ errorCode: 'release_validation_failed' });
      return;
    }
    availableUpdate = info;
    pendingUpdate = info;
    updaterReleaseValidated = true;
    updaterSha512Verified = false;
    updaterStatus = 'downloading';
    updaterMessage = 'Download complete. Verifying the release SHA-512 before it can be installed...';
    updaterProgress = 99;
    // The ready event is emitted only by downloadPrometheusUpdate after the
    // returned installer path has passed SHA-512 verification.
    sendUpdaterState();
  });

  autoUpdater.on('error', (err) => {
    const safeMessage = canonicalUpdaterApi?.sanitizeUpdateError
      ? canonicalUpdaterApi.sanitizeUpdateError(err)
      : 'Update operation failed.';
    updaterStatus = 'error';
    updaterMessage = safeMessage;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-error', updaterMessage);
    }
    sendUpdaterState();
  });

  // Delay the first check so it doesn't race with gateway startup.
  setTimeout(() => {
    runLocalCanonicalUpdateOperation('startup-check', () => checkForPrometheusUpdates('startup', true)).catch((e) => {
      console.error('[Updater] startup check failed:', e.message);
    });
  }, 10_000); // 10s after app is ready
}

async function prepareSourceElectronRenderer() {
  if (!IS_SOURCE_ELECTRON_DEV) return;
  try {
    await session.defaultSession.clearCache();
    await session.defaultSession.clearStorageData({
      storages: ['serviceworkers', 'cachestorage'],
    });
    writeGatewayLog(`[main] Source Electron renderer cache reset (${ELECTRON_PROFILE_DIR})\n`);
  } catch (error) {
    writeGatewayLog(`[main] Source Electron renderer cache reset failed: ${error && error.message ? error.message : error}\n`);
  }
}

// ─── App Lifecycle ─────────────────────────────────────────────────────────
app.whenReady().then(async () => {
  if (!singleInstanceLock) return;
  desktopStartupMark('app ready');

  // ── Step 1: First-run / post-update dependency check ──────────────────
  if (!IS_PACKAGED_RUNTIME) {
    if (getMissingPackages().length > 0) {
      const setupWin = createSetupWindow();
      await runDependencySetup(setupWin);
      setupWin.close();
    } else if (needsDependencySetup()) {
      // A fresh profile is not a missing dependency. Do not create Chromium
      // just to display “all packages present” before the real app starts.
      markSetupComplete();
    }
  }

  // ── Step 2: Show loading splash + start gateway ────────────────────────
  const loader = createLoadingWindow();
  // Closing the splash cancels boot (the hidden pre-created main window would
  // otherwise keep the app alive); quitting runs before-quit's gateway drain.
  let bootCancelled = false;
  loader.once('closed', () => {
    if (desktopStartupComplete || isQuitting) return;
    bootCancelled = isQuitting = true;
    app.quit();
  });
  const closeLoader = () => { if (!loader.isDestroyed()) loader.close(); };
  try {
    // safeStorage is available only after Electron is ready. Validate the
    // previous release's retained backup before starting normal app traffic.
    await completePendingCanonicalValidation();
  } catch (error) {
    writeGatewayLog(`[main] Pending update validation failed closed: ${error && error.message ? error.message : error}\n`);
  }
  try {
    await startNativeBrowserRpcServer();
  } catch (err) {
    writeGatewayLog(`[main] Native browser RPC unavailable: ${err && err.message ? err.message : err}\n`);
  }
  // The splash may have been closed during the awaits above: before-quit has
  // then already run with no gateway, so never spawn one now.
  if (bootCancelled) return;
  try {
    await startGateway();
    if (bootCancelled) {
      // Closed while the gateway was spawning: quit again so before-quit now
      // drains the gateway that did start.
      app.quit();
      return;
    }
    // Reset the dev renderer cache while the gateway boots instead of after it is ready.
    const rendererPrepared = prepareSourceElectronRenderer();
    // Create the hidden main window (renderer process + preload) while the
    // gateway boots; it loads the UI as soon as the gateway answers.
    createWindow({ deferLoad: true });
    desktopStartupMark('main window created (deferred load)');
    await waitForGateway();
    desktopStartupMark('gateway healthy');
    await rendererPrepared;
    if (bootCancelled) return;
    loadMainWindow();
    desktopStartupComplete = true;
    closeLoader();
    setupAutoUpdater();
    startCanonicalUpdateWatcher();
  } catch (err) {
    if (bootCancelled) return;
    isQuitting = true; // closing the loader below must not quit before the dialog
    closeLoader();
    const lastOutput = getLastGatewayOutput();
    dialog.showErrorBox(
      'Prometheus — Startup Failed',
      `The Prometheus gateway did not start in time.\n\n${err.message}\n\nLast gateway output:\n${lastOutput || '(none — check log file)'}\n\nFull log: ${GATEWAY_LOG_PATH}`
    );
    app.quit();
  }
});

app.on('window-all-closed', () => {
  isQuitting = true;
  app.quit();
});

app.on('before-quit', (event) => {
  isQuitting = true;

  // A safe update has already completed this handshake and cleared
  // gatewayProcess before quitAndInstall. For a normal quit, give the gateway
  // a bounded graceful-drain window, then terminate only this Electron-owned
  // process tree so closing the app cannot strand a listener or child worker.
  if (!gatewayProcess || gatewayProcess.killed || gatewayProcess.exitCode != null || gatewayProcess.signalCode != null) return;
  if (gatewayShuttingDown) {
    event.preventDefault();
    return;
  }

  const target = gatewayProcess;
  const targetRuntimePid = Number(readGatewayRuntimeStatus()?.pid || 0);
  gatewayShuttingDown = true;
  event.preventDefault();

  let settled = false;
  let shutdownTimer;
  let shutdownRequest;
  const finishQuit = (message, forceKill = false) => {
    if (settled) return;
    settled = true;
    clearTimeout(shutdownTimer);
    try { shutdownRequest?.destroy(); } catch {}
    target.removeListener('exit', onExit);
    if (forceKill) {
      killManagedGatewayProcessTree(target);
      forceCleanupOwnedGatewayPort(target.pid || 0, targetRuntimePid);
    }
    if (gatewayProcess === target) gatewayProcess = null;
    gatewayShuttingDown = false;
    writeGatewayLog(`[main] ${forceKill ? 'Forced' : 'Graceful'} quit complete: ${message}\n`);
    app.quit();
  };
  const onExit = () => {
    if (settled) return;
    settled = true;
    clearTimeout(shutdownTimer);
    if (gatewayProcess === target) gatewayProcess = null;
    app.quit();
  };
  target.once('exit', onExit);
  shutdownTimer = setTimeout(() => {
    finishQuit(`The Prometheus gateway did not shut down gracefully within ${GATEWAY_QUIT_GRACE_MS / 1000} seconds.`, true);
  }, GATEWAY_QUIT_GRACE_MS);

  shutdownRequest = http.request(
    { hostname: '127.0.0.1', port: gatewayPort, path: '/api/internal/shutdown', method: 'POST', timeout: 5_000 },
    (res) => { res.resume(); },
  );
  shutdownRequest.on('timeout', () => {
    writeGatewayLog('[main] Graceful quit request timed out; waiting for bounded process cleanup\n');
    shutdownRequest.destroy();
  });
  shutdownRequest.on('error', (error) => {
    writeGatewayLog(`[main] Graceful quit request failed: ${error?.message || error}\n`);
  });
  shutdownRequest.end();
});

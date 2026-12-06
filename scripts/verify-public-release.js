'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const asar = require('@electron/asar');

const ROOT = path.join(__dirname, '..');
const RELEASE_DIR = path.join(ROOT, 'release-public');
const RESOURCES_DIR = path.join(ROOT, 'release-public', 'win-unpacked', 'resources');
const ASAR_PATH = path.join(RESOURCES_DIR, 'app.asar');
// asar:false layout: the bundled gateway Node cannot read inside app.asar.
const APP_DIR = path.join(RESOURCES_DIR, 'app');
const USE_APP_DIR = !fs.existsSync(ASAR_PATH) && fs.existsSync(APP_DIR);
// Native/unpacked modules live under app.asar.unpacked (asar) or app (dir).
const UNPACKED_ROOT = USE_APP_DIR ? 'app' : 'app.asar.unpacked';
const MANIFEST_PATH = path.join(ROOT, 'runtime-dependencies.public.json');
const PACKAGE_PATH = path.join(ROOT, 'package.json');

const BANNED_PATTERNS = [
  /^workspace(?:\/|$)/,
  /^\.prometheus(?:\/|$)/,
  /^teams(?:\/|$)/,
  /^src(?:\/|$)/,
  /^web-ui(?:\/|$)/,
  /^scripts(?:\/|$)/,
  /^bin(?:\/|$)/,
  /^\.git(?:\/|$)/,
  /^\.claude(?:\/|$)/,
  /^\.cursor(?:\/|$)/,
  /^\.vscode(?:\/|$)/,
  /^\.pip-cache(?:\/|$)/,
  /^\.pip-tmp(?:\/|$)/,
  /^\.tmp-py(?:\/|$)/,
  /^release(?:\/|$)/,
  /^release-public(?:\/|$)/,
  /^output(?:\/|$)/,
  /^tmp(?:\/|$)/,
  /(?:^|\/)downloads(?:\/|$)/,
  /(?:^|\/)uploads(?:\/|$)/,
  /^node_modules\/(?:electron|electron-builder|eslint|tsx)(?:\/|$)/,
  /^node_modules\/(?:@electron|@electron-builder|@types|@typescript-eslint)(?:\/|$)/,
  /^node_modules\/(?:app-builder-bin|app-builder-lib|builder-util|builder-util-runtime)(?:\/|$)/,
  /\.(?:log|docx|zip|mp4)$/i,
  /(?:^|\/)eng\.traineddata$/i,
  /^(?:CIS|Context|PROPOSALS_ANALYSIS|Prometheus_CIS_Plan|Prometheus_Teams_CIS_Master_Plan|prometheus_browser_intelligence)(?:\.md|\.docx)?$/i,
  /(?:^|\/)(?:apply-local-llm-patch|b5-server-v2|write-chat-helpers|patch-server-v2|rebrand-html|rebrand-src|test-ollama|check-build|start-gateway)\.(?:js|mjs|bat)$/i,
];

const BANNED_PUBLIC_SKILLS = [
  'ai-surface-smoke-research',
  'dev-debugging',
  'file-surgery',
  'json-and-config-surgery',
  'prometheus-team-design',
  'src-edit-proposal-rigor',
  'subagent-system-prompt-design',
  'voice-browser-desktop-smoke-test',
  'windows-shell-playbook',
];

const TEXT_EXTENSIONS = new Set([
  '.cjs',
  '.css',
  '.html',
  '.js',
  '.json',
  '.md',
  '.mjs',
  '.ts',
  '.txt',
  '.yaml',
  '.yml',
]);

const BANNED_PUBLIC_SKILL_CONTENT = [
  /\bRaul\b/i,
  /\bXpose Market\b/i,
  /\bFrederick Roof Repair\b/i,
  /\bTelegram\b/i,
  /\bdesktop_send_to_telegram\b/i,
  /\bbrowser_send_to_telegram\b/i,
  /D:\\Prometheus/i,
  /C:\\Users\\rafel/i,
  /\bPromSRC\b/i,
  /\bworkspace\/self\b/i,
  /\bread_dev_sources\b/i,
  /\bapply_dev_source_patchset\b/i,
  /\brequest_dev_source_edit\b/i,
  /\bupdate_dev_source_edit\b/i,
  /\bawait_dev_source_edit_approval\b/i,
  /\bprom_apply_dev_changes\b/i,
  /\bsrc_edit\b/i,
];

// App code is the public open-source repo, so author names in comments and
// test fixtures are not leaks. Guard only personal paths and client data.
// (This scan silently never ran before: asar reads used '/' on Windows.)
const BANNED_PUBLIC_APP_CONTENT = [
  /\bXpose Market\b/i,
  /\bFrederick Roof Repair\b/i,
  /C:\\Users\\rafel/i,
  // PromSRC is the public open-source repository name, not private content.
];

function normalizeEntry(entry) {
  return String(entry).replace(/\\/g, '/').replace(/^\/+/, '');
}

function walk(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walk(fullPath, rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

function isBanned(entry) {
  const normalized = normalizeEntry(entry);
  if (BANNED_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  return BANNED_PUBLIC_SKILLS.some((skillId) => (
    normalized === `bundled-skills/${skillId}` ||
    normalized.startsWith(`bundled-skills/${skillId}/`)
  ));
}

function hasEntry(entries, relPath) {
  const normalized = normalizeEntry(relPath);
  return entries.includes(normalized) || entries.includes(`/${normalized}`);
}

function readAsarText(entry) {
  if (USE_APP_DIR) {
    const fullPath = path.join(APP_DIR, normalizeEntry(entry));
    return fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf-8') : null;
  }
  try {
    // @electron/asar resolves entries with the host separator; a forward-slash
    // path silently misses on Windows and made every text read return null.
    return asar.extractFile(ASAR_PATH, normalizeEntry(entry).split('/').join(path.sep)).toString('utf-8');
  } catch {
    return null;
  }
}

function readResourceText(entry) {
  const fullPath = path.join(RESOURCES_DIR, entry);
  if (!fs.existsSync(fullPath)) return null;
  return fs.readFileSync(fullPath, 'utf-8');
}

function findBannedSkillContent(appEntries, resourceEntries) {
  const hits = [];
  for (const entry of appEntries) {
    if (!entry.startsWith('bundled-skills/')) continue;
    if (!TEXT_EXTENSIONS.has(path.extname(entry).toLowerCase())) continue;
    const text = readAsarText(entry);
    if (!text) continue;
    const pattern = BANNED_PUBLIC_SKILL_CONTENT.find((candidate) => candidate.test(text));
    if (pattern) hits.push(`app.asar:${entry} (${pattern})`);
  }
  for (const entry of resourceEntries) {
    if (!entry.startsWith('bundled-skills/')) continue;
    if (!TEXT_EXTENSIONS.has(path.extname(entry).toLowerCase())) continue;
    const text = readResourceText(entry);
    if (!text) continue;
    const pattern = BANNED_PUBLIC_SKILL_CONTENT.find((candidate) => candidate.test(text));
    if (pattern) hits.push(`resources:${entry} (${pattern})`);
  }
  return hits;
}

function findBannedAppContent(appEntries, resourceEntries) {
  const hits = [];
  for (const entry of appEntries) {
    // Third-party packages carry their own AUTHORS/CHANGELOG text; only scan
    // Prometheus-authored files for leaked personal content.
    if (entry.startsWith('node_modules/') || entry.includes('/node_modules/')) continue;
    if (!TEXT_EXTENSIONS.has(path.extname(entry).toLowerCase())) continue;
    const text = readAsarText(entry);
    if (!text) continue;
    const pattern = BANNED_PUBLIC_APP_CONTENT.find((candidate) => candidate.test(text));
    if (pattern) hits.push(`app.asar:${entry} (${pattern})`);
  }
  for (const entry of resourceEntries) {
    if (!TEXT_EXTENSIONS.has(path.extname(entry).toLowerCase())) continue;
    const text = readResourceText(entry);
    if (!text) continue;
    const pattern = BANNED_PUBLIC_APP_CONTENT.find((candidate) => candidate.test(text));
    if (pattern) hits.push(`resources:${entry} (${pattern})`);
  }
  return hits;
}

function assertAsarEntry(appEntries, relPath) {
  if (!hasEntry(appEntries, relPath)) {
    throw new Error(`Missing required app.asar entry: ${relPath}`);
  }
}

function assertResourcePath(relPath) {
  const fullPath = path.join(RESOURCES_DIR, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing required resource path: ${relPath}`);
  }
  return fullPath;
}

function findFirstExisting(root, names) {
  if (!fs.existsSync(root)) return null;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (names.includes(entry.name)) return full;
    }
  }
  return null;
}

function runVersionCheck(binaryPath, label) {
  const childProcess = require('child_process');
  const result = childProcess.spawnSync(binaryPath, ['-version'], {
    encoding: 'utf-8',
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${label} failed version check: ${result.error?.message || result.stderr || `exit ${result.status}`}`);
  }
}

function readLatestYml() {
  const latestPath = path.join(RELEASE_DIR, 'latest.yml');
  if (!fs.existsSync(latestPath)) {
    throw new Error('Missing release-public/latest.yml. The updater feed was not generated.');
  }

  const latest = {};
  for (const line of fs.readFileSync(latestPath, 'utf-8').split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match) latest[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    const fileSizeMatch = line.match(/^\s+size:\s*(\d+)\s*$/);
    if (fileSizeMatch && !latest.fileSize) latest.fileSize = fileSizeMatch[1];
  }
  return latest;
}

function fileSha512Base64(filePath) {
  return crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('base64');
}

function verifyUpdaterMetadata() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf-8'));
  const latest = readLatestYml();
  const expectedInstaller = `Prometheus-Setup-${pkg.version}.exe`;
  const installerPath = path.join(RELEASE_DIR, expectedInstaller);
  const blockmapPath = `${installerPath}.blockmap`;

  if (!fs.existsSync(installerPath)) {
    throw new Error(`Missing installer artifact: release-public/${expectedInstaller}`);
  }
  if (!fs.existsSync(blockmapPath)) {
    throw new Error(`Missing installer blockmap: release-public/${expectedInstaller}.blockmap`);
  }
  if (latest.version !== pkg.version) {
    throw new Error(`latest.yml version ${latest.version || '(missing)'} does not match package.json version ${pkg.version}.`);
  }
  if (latest.path !== expectedInstaller) {
    throw new Error(`latest.yml path ${latest.path || '(missing)'} does not match expected installer ${expectedInstaller}.`);
  }
  if (latest.sha512 !== fileSha512Base64(installerPath)) {
    throw new Error(`latest.yml sha512 does not match release-public/${expectedInstaller}.`);
  }

  const publisher = process.env.WINDOWS_SIGNING_PUBLISHER;
  const updateConfig = require('js-yaml').load(fs.readFileSync(path.join(RESOURCES_DIR, 'app-update.yml'), 'utf8'));
  const publisherNames = [updateConfig?.publisherName].flat();
  if (!publisher || publisherNames.length !== 1 || publisherNames[0] !== publisher) {
    throw new Error('Packaged updater publisher does not match WINDOWS_SIGNING_PUBLISHER.');
  }
  for (const file of [installerPath, path.join(RESOURCES_DIR, '..', 'Prometheus.exe'), path.join(RESOURCES_DIR, 'prometheus-desktop-helper.exe')]) {
    require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
      path.join(__dirname, 'windows-release-signature.ps1'), '-FilePath', file, '-VerifyOnly'], { stdio: 'inherit' });
  }

  const actualSize = fs.statSync(installerPath).size;
  const metadataSize = Number(latest.size || latest.fileSize);
  if (!Number.isFinite(metadataSize) || metadataSize !== actualSize) {
    throw new Error(`latest.yml size ${latest.size || latest.fileSize || '(missing)'} does not match installer size ${actualSize}.`);
  }
}

function verifyRuntimeDependencies(appEntries) {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf-8'));
  for (const packageName of manifest.requiredNpmPackages || []) {
    assertAsarEntry(appEntries, `node_modules/${packageName}/package.json`);
  }
  for (const assetPath of manifest.requiredPublicWebAssets || []) {
    assertAsarEntry(appEntries, `generated/public-web-ui/${assetPath}`);
  }
  const webAssetManifestText = readAsarText('generated/public-web-ui/asset-manifest.json');
  if (!webAssetManifestText) throw new Error('Public Web UI asset manifest is unreadable in app.asar.');
  const webAssetManifest = JSON.parse(webAssetManifestText);
  for (const asset of webAssetManifest.assets || []) {
    assertAsarEntry(appEntries, `generated/public-web-ui/${String(asset.path || '').replace(/^\/+/, '')}`);
  }
  assertAsarEntry(appEntries, 'runtime-dependencies.public.json');
  // The desktop app spawns exactly this entry; an incremental tsc that skipped
  // emit once shipped a dist/ without it and every install failed on boot.
  assertAsarEntry(appEntries, 'dist/gateway/server-v2.js');
  assertAsarEntry(appEntries, 'dist/cli/index.js');

  const unpackedNodeModules = path.join(RESOURCES_DIR, UNPACKED_ROOT, 'node_modules');
  const ffmpegRoot = assertResourcePath(path.join(UNPACKED_ROOT, 'node_modules', '@ffmpeg-installer'));
  const ffprobeRoot = assertResourcePath(path.join(UNPACKED_ROOT, 'node_modules', '@ffprobe-installer'));
  const playwrightBrowsers = assertResourcePath('playwright-browsers');

  const ffmpeg = findFirstExisting(ffmpegRoot, process.platform === 'win32' ? ['ffmpeg.exe'] : ['ffmpeg']);
  const ffprobe = findFirstExisting(ffprobeRoot, process.platform === 'win32' ? ['ffprobe.exe'] : ['ffprobe']);
  const chromium = findFirstExisting(playwrightBrowsers, process.platform === 'win32'
    ? ['chrome.exe', 'chrome-headless-shell.exe']
    : process.platform === 'darwin'
      ? ['Chromium']
      : ['chrome', 'chrome-headless-shell']);
  if (!ffmpeg) throw new Error('Bundled ffmpeg executable was not found in app.asar.unpacked.');
  if (!ffprobe) throw new Error('Bundled ffprobe executable was not found in app.asar.unpacked.');
  if (!chromium) throw new Error('Bundled Playwright Chromium executable was not found in app.asar.unpacked.');
  runVersionCheck(ffmpeg, 'ffmpeg');
  runVersionCheck(ffprobe, 'ffprobe');

  for (const rel of [
    path.join('better-sqlite3'),
    path.join('node-pty'),
    path.join('onnxruntime-node'),
  ]) {
    assertResourcePath(path.join(UNPACKED_ROOT, 'node_modules', rel));
  }

  if (!fs.existsSync(unpackedNodeModules)) {
    throw new Error(`${UNPACKED_ROOT}/node_modules is missing.`);
  }

  // The gateway runs on the bundled Node; its native addons must load on it.
  const nodeBin = assertResourcePath(path.join('node', process.platform === 'win32' ? 'node.exe' : 'node'));
  const childProcess = require('child_process');
  const probe = childProcess.spawnSync(nodeBin, ['-e', [
    "const D=require(process.argv[1]);",
    "new D(':memory:').prepare('select 1 as x').get();",
    "console.log(process.versions.node+' abi '+process.versions.modules);",
  ].join(''), path.join(unpackedNodeModules, 'better-sqlite3')], {
    encoding: 'utf-8', windowsHide: true, timeout: 20_000,
  });
  if (probe.status !== 0) {
    throw new Error(`Bundled Node cannot load better-sqlite3: ${(probe.stderr || probe.error?.message || '').slice(0, 400)}`);
  }
  console.log(`[verify-public-release] Bundled gateway Node ${probe.stdout.trim()} loads better-sqlite3`);
}

function main() {
  if (!USE_APP_DIR && !fs.existsSync(ASAR_PATH)) {
    throw new Error(`Public release app not found: neither ${APP_DIR} nor ${ASAR_PATH} exists`);
  }

  const appEntries = USE_APP_DIR
    ? walk(APP_DIR).map(normalizeEntry)
    : asar.listPackage(ASAR_PATH).map(normalizeEntry);
  const resourceEntries = walk(RESOURCES_DIR)
    .map(normalizeEntry)
    .filter((entry) => entry !== 'app.asar' && !entry.startsWith('app/'));

  const bannedAppEntries = appEntries.filter(isBanned);
  const bannedResourceEntries = resourceEntries.filter(isBanned);
  const banned = [
    ...bannedAppEntries.map((entry) => `app.asar:${entry}`),
    ...bannedResourceEntries.map((entry) => `resources:${entry}`),
  ];

  if (banned.length) {
    console.error('[verify-public-release] Found banned release contents:');
    for (const entry of banned.slice(0, 120)) console.error(`- ${entry}`);
    if (banned.length > 120) console.error(`...and ${banned.length - 120} more`);
    process.exit(1);
  }

  const bannedSkillContent = findBannedSkillContent(appEntries, resourceEntries);
  if (bannedSkillContent.length) {
    console.error('[verify-public-release] Found private/dev content in public bundled skills:');
    for (const entry of bannedSkillContent.slice(0, 120)) console.error(`- ${entry}`);
    if (bannedSkillContent.length > 120) console.error(`...and ${bannedSkillContent.length - 120} more`);
    process.exit(1);
  }

  const bannedAppContent = findBannedAppContent(appEntries, resourceEntries);
  if (bannedAppContent.length) {
    console.error('[verify-public-release] Found private content in public app bundle:');
    for (const entry of bannedAppContent.slice(0, 120)) console.error(`- ${entry}`);
    if (bannedAppContent.length > 120) console.error(`...and ${bannedAppContent.length - 120} more`);
    process.exit(1);
  }

  verifyRuntimeDependencies(appEntries);
  verifyUpdaterMetadata();

  console.log(`[verify-public-release] OK: scanned ${appEntries.length} app.asar entries and ${resourceEntries.length} resource entries`);
}

main();

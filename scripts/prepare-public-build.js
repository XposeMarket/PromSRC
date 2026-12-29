'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC_WEB_UI = path.join(ROOT, 'web-ui');
const OUT_ROOT = path.join(ROOT, 'generated', 'public-web-ui');
const OUT_STATIC = path.join(OUT_ROOT, 'static');
const ARGS = new Set(process.argv.slice(2));
const WEB_ONLY = ARGS.has('--web-only');
const SKILLS_ONLY = ARGS.has('--skills-only');

const PUBLIC_WEB_VENDOR_FILES = [
  'vendor/codemirror/codemirror.min.css',
  'vendor/codemirror/theme/material-darker.min.css',
  'vendor/codemirror/codemirror.min.js',
  'vendor/codemirror/mode/javascript/javascript.min.js',
  'vendor/codemirror/mode/xml/xml.min.js',
  'vendor/codemirror/mode/css/css.min.js',
  'vendor/codemirror/mode/htmlmixed/htmlmixed.min.js',
  'vendor/codemirror/mode/markdown/markdown.min.js',
  'vendor/codemirror/mode/python/python.min.js',
  'vendor/marked/marked.min.js',
  'vendor/jsqr/jsQR.js',
  'vendor/dompurify/purify.min.js',
  'vendor/fabric/fabric.min.js',
  'vendor/gif/gif.js',
  'vendor/gif/gif.worker.js',
  'vendor/iconify/iconify.min.js',
  'vendor/lottie-player/lottie-player.js',
  'vendor/chart/chart.umd.js',
  'vendor/prom-viz/prom-viz.js',
  'vendor/maplibre/maplibre-gl.js',
  'vendor/maplibre/maplibre-gl.css',
  'vendor/mermaid/mermaid.min.js',
  'vendor/xterm/xterm.mjs',
  'vendor/xterm/xterm.css',
  'vendor/xterm/addon-fit.mjs',
  'vendor/xterm/LICENSE',
  'vendor/xterm/LICENSE-addon-fit',
  'static/fonts/manrope-400.woff2',
  'static/fonts/manrope-500.woff2',
  'static/fonts/manrope-600.woff2',
  'static/fonts/manrope-700.woff2',
  'static/fonts/manrope-800.woff2',
  'static/fonts/ibm-plex-mono-400.woff2',
  'static/fonts/ibm-plex-mono-500.woff2',
  'static/fonts/ibm-plex-mono-600.woff2',
];

let temporaryFileSequence = 0;

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function mkdirp(target) {
  fs.mkdirSync(target, { recursive: true });
}

function isFileLockError(error) {
  return ['EBUSY', 'EACCES', 'EPERM'].includes(error?.code);
}

function waitBriefly(milliseconds) {
  // This build script is intentionally synchronous. Atomics.wait gives us a
  // bounded retry without introducing an async rewrite to every copy helper.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function relativeDisplayPath(filePath) {
  return path.relative(ROOT, filePath).replace(/\\/g, '/');
}

function writeFileIfChanged(destination, data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  mkdirp(path.dirname(destination));

  try {
    if (fs.readFileSync(destination).equals(buffer)) return;
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      if (isFileLockError(error)) {
        throw new Error(
          `[prepare-public-build] Cannot read locked generated file ${relativeDisplayPath(destination)}. ` +
          'Close the app/preview serving the public build and retry.'
        );
      }
      throw error;
    }
  }

  const retryDelays = [50, 100, 200, 400];
  let lastError;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    const temporary = `${destination}.prometheus-tmp-${process.pid}-${Date.now()}-${temporaryFileSequence++}`;
    try {
      fs.writeFileSync(temporary, buffer);
      fs.renameSync(temporary, destination);
      return;
    } catch (error) {
      lastError = error;
      try { fs.rmSync(temporary, { force: true }); } catch {}
      if (!isFileLockError(error) || attempt === retryDelays.length) break;
      waitBriefly(retryDelays[attempt]);
    }
  }

  if (isFileLockError(lastError)) {
    throw new Error(
      `[prepare-public-build] Cannot replace locked generated file ${relativeDisplayPath(destination)}. ` +
      'Close the app/preview serving the public build and retry.'
    );
  }
  throw lastError;
}

function listFiles(root) {
  if (!fs.existsSync(root)) return [];
  const files = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  }
  return files;
}

function expectedPublicWebUiFiles() {
  const expected = new Set(['index.html', ...PUBLIC_WEB_VENDOR_FILES]);
  for (const name of ['mobile.html']) {
    if (fs.existsSync(path.join(SRC_WEB_UI, name))) expected.add(name);
  }
  const sourceRoot = path.join(SRC_WEB_UI, 'src');
  for (const sourcePath of listFiles(sourceRoot)) {
    const relative = path.relative(sourceRoot, sourcePath).replace(/\\/g, '/');
    expected.add(`static/${relative}`);
  }
  for (const name of ['manifest.webmanifest', 'service-worker.js', 'service-worker-v2.js']) {
    if (fs.existsSync(path.join(SRC_WEB_UI, name))) expected.add(name);
  }
  const assetManifestPath = path.join(OUT_ROOT, 'asset-manifest.json');
  if (fs.existsSync(assetManifestPath)) {
    expected.add('asset-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(assetManifestPath, 'utf8'));
    for (const asset of manifest.assets || []) {
      expected.add(String(asset.path || '').replace(/^\/+/, ''));
    }
  }
  return expected;
}

function removeStalePublicWebUiFiles() {
  const expected = expectedPublicWebUiFiles();
  for (const generatedPath of listFiles(OUT_ROOT)) {
    const relative = path.relative(OUT_ROOT, generatedPath).replace(/\\/g, '/');
    if (expected.has(relative)) continue;
    try {
      fs.rmSync(generatedPath, { force: true });
    } catch (error) {
      if (isFileLockError(error)) {
        throw new Error(
          `[prepare-public-build] Cannot remove locked stale generated file ${relativeDisplayPath(generatedPath)}. ` +
          'Close the app/preview serving the public build and retry.'
        );
      }
      throw error;
    }
  }
}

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

// These resources need stable line endings, not the whitespace trimming used for docs.
const SKILL_LF_ONLY = new Set(['.py', '.svg', '.sh', '.jsx', '.ps1', '.tsx', '.gitignore']);

function copyFileForPublicBuild(src, dest, options = {}) {
  mkdirp(path.dirname(dest));
  const ext = path.extname(src).toLowerCase();
  const trim = options.normalizeText && TEXT_EXTENSIONS.has(ext);
  const lf = options.skillText && (trim || SKILL_LF_ONLY.has(ext || path.basename(src)));
  if (!trim && !lf) {
    writeFileIfChanged(dest, fs.readFileSync(src));
    return;
  }

  const bytes = fs.readFileSync(src);
  let text = bytes.toString('utf8');
  // Extensions alone cannot distinguish UTF-8 from e.g. Windows PowerShell
  // UTF-16 scripts. Protect newly normalized resources without changing
  // the established decoding and whitespace policy for docs/manifests.
  if (lf && !trim && (bytes.includes(0) || !Buffer.from(text, 'utf8').equals(bytes))) {
    writeFileIfChanged(dest, bytes);
    return;
  }
  if (lf) text = text.replace(/\r\n/g, '\n');
  writeFileIfChanged(dest, trim ? text.replace(/[ \t]+$/gm, '') : text);
}

function copyRecursive(src, dest, options = {}) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    mkdirp(dest);
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry), options);
    }
    return;
  }
  copyFileForPublicBuild(src, dest, options);
}

function copyVendorFile(srcRel, destRel) {
  const src = path.join(ROOT, srcRel);
  if (!fs.existsSync(src)) {
    throw new Error(`[prepare-public-build] Missing vendor source: ${srcRel}`);
  }
  copyFileForPublicBuild(src, path.join(OUT_ROOT, 'vendor', destRel));
}

// CodeMirror and jsQR are published as readable source only. Ship them minified,
// below the license lines they start with.
function minifyVendorFile(srcRel, destRel) {
  const source = fs.readFileSync(path.join(ROOT, srcRel), 'utf8');
  const { code } = require('esbuild').transformSync(source, {
    loader: path.extname(srcRel).slice(1),
    minify: true,
    target: ['chrome120', 'safari16.4'],
    banner: source.match(/^(?:\/\/.*\r?\n)*/)[0].trim(),
  });
  writeFileIfChanged(path.join(OUT_ROOT, 'vendor', destRel), code);
}

function writeLocalFontCss() {
  const fontsDir = path.join(OUT_STATIC, 'fonts');
  mkdirp(fontsDir);
  const fonts = [
    ['@fontsource/manrope/files/manrope-latin-400-normal.woff2', 'manrope-400.woff2', 'Manrope', 400],
    ['@fontsource/manrope/files/manrope-latin-500-normal.woff2', 'manrope-500.woff2', 'Manrope', 500],
    ['@fontsource/manrope/files/manrope-latin-600-normal.woff2', 'manrope-600.woff2', 'Manrope', 600],
    ['@fontsource/manrope/files/manrope-latin-700-normal.woff2', 'manrope-700.woff2', 'Manrope', 700],
    ['@fontsource/manrope/files/manrope-latin-800-normal.woff2', 'manrope-800.woff2', 'Manrope', 800],
    ['@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2', 'ibm-plex-mono-400.woff2', 'IBM Plex Mono', 400],
    ['@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2', 'ibm-plex-mono-500.woff2', 'IBM Plex Mono', 500],
    ['@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-600-normal.woff2', 'ibm-plex-mono-600.woff2', 'IBM Plex Mono', 600],
  ];
  const declarations = [];
  for (const [srcRel, filename, family, weight] of fonts) {
    const src = path.join(ROOT, 'node_modules', srcRel);
    if (!fs.existsSync(src)) {
      throw new Error(`[prepare-public-build] Missing font source: node_modules/${srcRel}`);
    }
    writeFileIfChanged(path.join(fontsDir, filename), fs.readFileSync(src));
    declarations.push(
      `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:swap;src:url('../fonts/${filename}') format('woff2');}`,
    );
  }
  writeFileIfChanged(path.join(OUT_STATIC, 'styles', 'fonts.css'), `${declarations.join('\n')}\n`);
}

function copyPublicWebVendorAssets() {
  minifyVendorFile('node_modules/codemirror/lib/codemirror.css', 'codemirror/codemirror.min.css');
  minifyVendorFile('node_modules/codemirror/theme/material-darker.css', 'codemirror/theme/material-darker.min.css');
  minifyVendorFile('node_modules/codemirror/lib/codemirror.js', 'codemirror/codemirror.min.js');
  for (const mode of ['javascript', 'xml', 'css', 'htmlmixed', 'markdown', 'python']) {
    minifyVendorFile(`node_modules/codemirror/mode/${mode}/${mode}.js`, `codemirror/mode/${mode}/${mode}.min.js`);
  }
  copyVendorFile('node_modules/marked/marked.min.js', 'marked/marked.min.js');
  minifyVendorFile('node_modules/jsqr/dist/jsQR.js', 'jsqr/jsQR.js');
  copyVendorFile('node_modules/dompurify/dist/purify.min.js', 'dompurify/purify.min.js');
  copyVendorFile('web-ui/vendor/fabric/fabric.min.js', 'fabric/fabric.min.js');
  copyVendorFile('node_modules/gif.js/dist/gif.js', 'gif/gif.js');
  copyVendorFile('node_modules/gif.js/dist/gif.worker.js', 'gif/gif.worker.js');
  copyVendorFile('node_modules/@iconify/iconify/dist/iconify.min.js', 'iconify/iconify.min.js');
  copyVendorFile('node_modules/@lottiefiles/lottie-player/dist/lottie-player.js', 'lottie-player/lottie-player.js');
  copyVendorFile('node_modules/chart.js/dist/chart.umd.js', 'chart/chart.umd.js');
  // The inline chat Viz Kit is a standalone script outside the app bundler.
  // Compact its public copy without renaming the API or changing the HELP source.
  const viz = fs.readFileSync(path.join(SRC_WEB_UI, 'vendor/prom-viz/prom-viz.js'), 'utf8');
  const { code } = require('esbuild').transformSync(viz, { minifyWhitespace: true, charset: 'utf8', legalComments: 'inline' });
  writeFileIfChanged(path.join(OUT_ROOT, 'vendor/prom-viz/prom-viz.js'), code);
  copyVendorFile('node_modules/maplibre-gl/dist/maplibre-gl.js', 'maplibre/maplibre-gl.js');
  copyVendorFile('node_modules/maplibre-gl/dist/maplibre-gl.css', 'maplibre/maplibre-gl.css');
  copyVendorFile('node_modules/mermaid/dist/mermaid.min.js', 'mermaid/mermaid.min.js');
  // xterm.js 6 + fit addon (MIT), vendored for the right-panel terminal; loaded on first use.
  for (const file of ['xterm.mjs', 'xterm.css', 'addon-fit.mjs', 'LICENSE', 'LICENSE-addon-fit']) {
    copyVendorFile(`web-ui/vendor/xterm/${file}`, `xterm/${file}`);
  }
  writeLocalFontCss();
}

// Which skills ship is decided by each skill's declared "visibility"
// (public | personal | dev) in skill.json or its .manifests overlay; see
// scripts/public-skill-policy.js. Content is never used to silently drop a
// skill. Instead the shipped copy is scanned, and owner-specific content or a
// reference to a non-public skill fails the build so the fix is explicit.
const skillPolicy = require('./public-skill-policy');

function removeStale(dir, wantedDir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const wanted = path.join(wantedDir, entry.name);
    if (!fs.existsSync(wanted)) rmrf(path.join(dir, entry.name));
    else if (entry.isDirectory()) removeStale(path.join(dir, entry.name), wanted);
  }
}

// Build and check the bundle in a temporary folder, then copy it over the last
// one and remove what is left over. Emptying the shipped folder first lost
// skills whenever the build was stopped partway or failed the scan.
function bundleSkills() {
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-skill-bundle-'));
  try {
    const summary = stageSkills(staged);
    if (!summary) return;
    const destSkills = path.join(ROOT, 'generated', 'bundled-skills');
    mkdirp(destSkills);
    for (const file of listFiles(staged)) {
      writeFileIfChanged(path.join(destSkills, path.relative(staged, file)), fs.readFileSync(file));
    }
    removeStale(destSkills, staged);
    console.log(summary);
  } finally {
    rmrf(staged);
  }
}

function stageSkills(destSkills) {
  const srcSkills = path.join(ROOT, 'workspace', 'skills');
  const srcManifests = path.join(srcSkills, '.manifests');

  if (!fs.existsSync(srcSkills)) {
    console.log('[prepare-public-build] No workspace skills found, skipping skill bundling');
    return;
  }

  const skills = skillPolicy.classifySourceSkills(srcSkills);
  const untagged = skills.filter((skill) => !skill.visibility).map((skill) => skill.id);
  if (untagged.length) {
    throw new Error(
      `[prepare-public-build] ${untagged.length} skill(s) declare no valid "visibility" `
      + `(${skillPolicy.SKILL_VISIBILITIES.join(' | ')}) in skill.json or .manifests/<id>.skill.json: ${untagged.join(', ')}`,
    );
  }
  const hiddenIds = new Set(skills.filter((skill) => skill.visibility !== 'public').map((skill) => skill.id));

  const problems = [];
  let count = 0;
  for (const skill of skills) {
    if (skill.visibility !== 'public') {
      console.log(`[prepare-public-build] Not shipping ${skill.visibility} skill: ${skill.id}`);
      continue;
    }

    const destSkillDir = path.join(destSkills, skill.id);
    copyRecursive(skill.dir, destSkillDir, { normalizeText: true, skillText: true });

    // Imported skills may keep Prometheus bundle metadata as an overlay in
    // workspace/skills/.manifests. Public bundled skills need that metadata
    // inside each skill directory so future workspaces seed the same triggers,
    // resources, and permissions.
    const destManifest = path.join(destSkillDir, 'skill.json');
    const overlayManifest = path.join(srcManifests, `${skill.id}.skill.json`);
    if (!fs.existsSync(destManifest) && fs.existsSync(overlayManifest)) {
      copyFileForPublicBuild(overlayManifest, destManifest, { normalizeText: true, skillText: true });
    }

    const excluded = skill.excludedResources;
    for (const relativePath of excluded) rmrf(path.join(destSkillDir, relativePath));
    if (fs.existsSync(destManifest)) {
      const manifest = JSON.parse(fs.readFileSync(destManifest, 'utf-8').replace(/^\uFEFF/, ''));
      if (excluded.size || Object.prototype.hasOwnProperty.call(manifest, 'publicExcludeResources')) {
        manifest.resources = (Array.isArray(manifest.resources) ? manifest.resources : [])
          .filter((resource) => !excluded.has(String(resource?.path || '').replace(/\\/g, '/')));
        delete manifest.publicExcludeResources;
        fs.writeFileSync(destManifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
      }
    }

    for (const hit of skillPolicy.scanSkillDirForLeaks(destSkillDir)) {
      problems.push(`${skill.id}/${hit.file}:${hit.line} [${hit.pattern}] ${hit.text}`);
    }
    for (const hit of skillPolicy.scanSkillDirForHiddenSkillRefs(destSkillDir, hiddenIds)) {
      problems.push(`${skill.id}/${hit.file}:${hit.line} [non-public skill: ${hit.skillId}] ${hit.text}`);
    }
    count++;
  }

  if (problems.length) {
    throw new Error(
      `[prepare-public-build] ${problems.length} owner-specific or non-public reference(s) in public skills. `
      + 'Clean the text, list the file in that skill\'s "publicExcludeResources", or mark the skill personal/dev:\n'
      + problems.map((line) => `  - ${line}`).join('\n'),
    );
  }

  return `[prepare-public-build] Bundled ${count} public skills to generated/bundled-skills (${hiddenIds.size} personal/dev skills kept out)`;
}

function buildPublicWebUi() {
  // Do not remove OUT_ROOT first. On Windows, a browser or preview process
  // can briefly hold an existing generated asset open; recursive deletion is
  // incremental and can leave the output tree half-deleted after EBUSY.
  mkdirp(OUT_STATIC);

  for (const name of ['index.html', 'mobile.html']) {
    const sourcePath = path.join(SRC_WEB_UI, name);
    if (!fs.existsSync(sourcePath)) continue;
    let html = fs.readFileSync(sourcePath, 'utf-8');

    // Replace both document-relative and root-relative source references.
    // Root-relative references are required by /mobile/* history routes.
    html = html.replace(/(["'])\/src\//g, '$1/static/');
    html = html.replace(/(["'])src\//g, '$1static/');
    html = html.replace(/(["'])\.\/(src)\//g, '$1./static/');
    html = html.replace(/(EXTRACTED to )src\//g, '$1static/');
    html = html.replace(
      '</head>',
      '<script>window.PROMETHEUS_PUBLIC_BUILD = true;</script>\n</head>',
    );

    writeFileIfChanged(path.join(OUT_ROOT, name), html);
  }
  copyRecursive(path.join(SRC_WEB_UI, 'src'), OUT_STATIC);
  copyPublicWebVendorAssets();

  // Root-level web-ui files that must be served at the site root (PWA contract).
  // The service worker must be at "/" to claim scope "/"; the manifest must be
  // at a stable path that <link rel="manifest"> can resolve.
  const ROOT_LEVEL_FILES = ['manifest.webmanifest', 'service-worker.js', 'service-worker-v2.js'];
  for (const name of ROOT_LEVEL_FILES) {
    const srcFile = path.join(SRC_WEB_UI, name);
    if (fs.existsSync(srcFile)) {
      copyFileForPublicBuild(srcFile, path.join(OUT_ROOT, name), { normalizeText: true });
    }
  }

  const productionBuild = childProcess.spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'build-web-ui-production.mjs')],
    { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' },
  );
  if (productionBuild.status !== 0) {
    throw new Error(
      `[prepare-public-build] Production module build failed.\n${productionBuild.stdout || ''}${productionBuild.stderr || ''}`,
    );
  }
  if (productionBuild.stdout) process.stdout.write(productionBuild.stdout);

  removeStalePublicWebUiFiles();
}

if (!SKILLS_ONLY) {
  buildPublicWebUi();
  console.log('[prepare-public-build] Generated public web UI at generated/public-web-ui');
}

if (!WEB_ONLY) {
  bundleSkills();
}

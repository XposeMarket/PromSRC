import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = path.join(root, 'scripts', 'web-ui-architecture-baseline.json');
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const failures = [];

// These ceilings are code-owned review boundaries, not values loaded from the
// editable baseline document. The JSON ratchet can move down as owners leave a
// legacy surface, but raising it alone can never make a growth regression pass.
// A ceiling change therefore appears as executable policy in review.
const CODE_OWNED_LEGACY_CEILINGS = Object.freeze({
  'web-ui/src/pages/ChatPage.js': 2365536, // Reviewed: fix/launcher-file-search (+250 over main 2365286: one import + lazyFolderRow() in canvasRenderWorkspaceTree + loadLazyFolder() hook in toggleCanvasFolder; logic lives in features/right-panel/canvas-lazy-folders.js), measured 2365536 LF bytes; prior: #993 fix/visual-stream-remount (+429 over main 2364860: spread of utils visualRowAdoption into 3 timeline reconciles, 2 data-visual-transparent markers, 3 trace patchers switched to setInnerHTMLPreservingVisuals; logic lives in utils.js and timeline/keyed-dom.js), measured 2365289 LF bytes; prior: fix/composer-draft-reload (+486 over main 2364372: one reload-blocker registration + 3 saveDesktopComposerDraft calls; logic lives in features/chat/app-reload-coordinator.js and composer-drafts.js), measured 2364858 LF bytes; prior: merge train 2026-11-19 #912 desktop chat tabs + #913 fresh-install approvals + #914 fresh-install UI on top of #899/#903/#907, measured 2364287 LF bytes; prior: projects v2 New-project folder hook (3 one-line window.__pmProjectFolder calls, +153; logic lives in chat/project-folder-field.js); prior: #883 heartbeat single-thread fold (foldLegacyHeartbeatSessions + upsert history keep) on top of #891/#890: measured 2354083 LF bytes
  'web-ui/src/mobile/mobile-pages.js': 898464,
  // Reviewed against the 2026-10-01 main UI: these are tracked LF-byte
  // boundaries, not dynamic baselines. Future growth still fails CI.
  'web-ui/src/mobile/mobile-chat-renderer-runtime.js': 260536, // Reviewed: feat/question-card-nav ‹ X/X › step arrows in the question card head (+646; nav logic lives in mobile-pages.js _mobileQuestionNav); #916 P1 landing for harness chats (+213); #877 reasoning interleave in tool body (+1218); #756 agent-chat Copy/sender toggle; #762 terminal-row disclosure + thread order (+856); merge train 2026-10-26 #774/#764 (+75)
  'web-ui/src/styles/mobile.css': 648118, // Reviewed: fix/mobile-light-themes tone-neutral layout twins for dark-gated rules + install-slot font (+4169); #916 hidden agent row + landing rules (+636); #877 full-paragraph reasoning label (+417); #762 trace thumbnails + terminal row (+377); merge train 2026-10-26 #774 pending status (+111)
  'web-ui/src/styles/components.css': 300430, // Reviewed: merge train 2026-11-19 #912 tab strip + aligned split composers, #913 fading approval receipts, measured 300422 LF bytes; prior: #877 grey reasoning prose (+1231); #870 sign-in card/sheet refresh (+656)
  'web-ui/index.html': 558138,
});
// Reviewed against the extracted mobile-chat-page-runtime.js on 2026-10-01.
// Keep an explicit code-owned cap so subsequent unreviewed growth still fails.
const CODE_OWNED_NEW_MODULE_CEILING = 472009;
const CODE_OWNED_CHAT_FEATURE_MODULE_CEILING = 150000;
const CODE_OWNED_MOBILE_RENDERER_CONTEXT_CEILING = 124;

if (baseline.version !== 3) failures.push(`architecture baseline version must be 3 (received ${baseline.version})`);
for (const [relativePath, ceiling] of Object.entries(CODE_OWNED_LEGACY_CEILINGS)) {
  const configured = Number(baseline.legacySurfaces?.[relativePath]);
  if (!Number.isFinite(configured)) {
    failures.push(`${relativePath}: missing JSON ratchet`);
  } else if (configured > ceiling) {
    failures.push(`${relativePath}: JSON ratchet ${configured} exceeds code-owned ceiling ${ceiling}`);
  }
}
if (Number(baseline.maxNewModuleBytes) > CODE_OWNED_NEW_MODULE_CEILING) {
  failures.push(`new module JSON ceiling ${baseline.maxNewModuleBytes} exceeds code-owned ceiling ${CODE_OWNED_NEW_MODULE_CEILING}`);
}
if (Number(baseline.maxChatFeatureModuleBytes) > CODE_OWNED_CHAT_FEATURE_MODULE_CEILING) {
  failures.push(`chat feature module JSON ceiling ${baseline.maxChatFeatureModuleBytes} exceeds code-owned ceiling ${CODE_OWNED_CHAT_FEATURE_MODULE_CEILING}`);
}
if (Number(baseline.maxMobileRendererContextDependencies) > CODE_OWNED_MOBILE_RENDERER_CONTEXT_CEILING) {
  failures.push(`mobile renderer context JSON ceiling ${baseline.maxMobileRendererContextDependencies} exceeds code-owned ceiling ${CODE_OWNED_MOBILE_RENDERER_CONTEXT_CEILING}`);
}

function bytes(relativePath) {
  const absolute = path.join(root, relativePath);
  if (!fs.existsSync(absolute)) {
    failures.push(`${relativePath}: missing`);
    return 0;
  }
  // Git may materialize text as CRLF on Windows. Architecture budgets measure
  // canonical LF bytes so the same commit has the same result on every runner.
  if (/\.(?:js|mjs|css|html)$/i.test(relativePath)) {
    return Buffer.byteLength(fs.readFileSync(absolute, 'utf8').replace(/\r\n/g, '\n'));
  }
  return fs.statSync(absolute).size;
}

for (const [relativePath, maxBytes] of Object.entries(baseline.legacySurfaces || {})) {
  const actual = bytes(relativePath);
  if (actual > Number(maxBytes)) {
    failures.push(`${relativePath}: grew to ${actual} bytes (ratchet ${maxBytes})`);
  }
}

const legacy = new Set(Object.keys(baseline.legacySurfaces || {}));
const maxNewModuleBytes = Math.min(
  Number(baseline.maxNewModuleBytes || CODE_OWNED_NEW_MODULE_CEILING),
  CODE_OWNED_NEW_MODULE_CEILING,
);
const maxChatFeatureModuleBytes = Math.min(
  Number(baseline.maxChatFeatureModuleBytes || CODE_OWNED_CHAT_FEATURE_MODULE_CEILING),
  CODE_OWNED_CHAT_FEATURE_MODULE_CEILING,
);

function importSpecifiers(source) {
  const specifiers = [];
  const patterns = [
    /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1]);
  }
  return specifiers;
}

function validateChatFeatureDependencies(absolute, relativePath) {
  if (!/^web-ui\/src\/features\/chat\/.+\.(?:js|mjs)$/i.test(relativePath)) return;
  const source = fs.readFileSync(absolute, 'utf8');
  for (const specifier of importSpecifiers(source)) {
    if (!specifier.startsWith('.')) continue;
    const resolved = path.resolve(path.dirname(absolute), specifier).split(path.sep).join('/');
    const relativeTarget = path.relative(root, resolved).split(path.sep).join('/');
    if (relativeTarget.startsWith('web-ui/src/pages/') || relativeTarget === 'web-ui/src/mobile/mobile-pages.js') {
      failures.push(`${relativePath}: chat features must not import page owner ${relativeTarget}`);
    }
  }
}

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(absolute);
      continue;
    }
    if (!/\.(?:js|mjs|css)$/i.test(entry.name)) continue;
    const relativePath = path.relative(root, absolute).split(path.sep).join('/');
    if (legacy.has(relativePath)) continue;
    const actual = bytes(relativePath);
    if (actual > maxNewModuleBytes) {
      failures.push(`${relativePath}: ${actual} bytes exceeds module ceiling ${maxNewModuleBytes}`);
    }
    if (relativePath.startsWith('web-ui/src/features/chat/') && actual > maxChatFeatureModuleBytes) {
      failures.push(`${relativePath}: ${actual} bytes exceeds chat feature module ceiling ${maxChatFeatureModuleBytes}`);
    }
    validateChatFeatureDependencies(absolute, relativePath);
  }
}

walk(path.join(root, 'web-ui', 'src'));

const mobileRendererPath = path.join(root, 'web-ui', 'src', 'mobile', 'mobile-chat-renderer-runtime.js');
const mobileRendererSource = fs.readFileSync(mobileRendererPath, 'utf8');
const contextMatch = mobileRendererSource.match(/const\s*\{([\s\S]*?)\}\s*=\s*context\s*\|\|\s*\{\}/);
if (!contextMatch) {
  failures.push('web-ui/src/mobile/mobile-chat-renderer-runtime.js: runtime context boundary was not found');
} else {
  const dependencyCount = contextMatch[1].split(',').map((value) => value.trim()).filter(Boolean).length;
  const configured = Math.min(
    Number(baseline.maxMobileRendererContextDependencies || CODE_OWNED_MOBILE_RENDERER_CONTEXT_CEILING),
    CODE_OWNED_MOBILE_RENDERER_CONTEXT_CEILING,
  );
  if (dependencyCount > configured) {
    failures.push(`web-ui/src/mobile/mobile-chat-renderer-runtime.js: context grew to ${dependencyCount} dependencies (ratchet ${configured})`);
  }
}

for (const required of [
  'workspace/self/investigations/WEB_UI_ARCHITECTURE.md',
  'workspace/self/investigations/WEB_UI_ARCHITECTURE_PERFORMANCE_REVIEW_2026-08-19.md',
  'workspace/self/investigations/WEB_UI_COMPONENT_OWNERSHIP_REFACTOR_PLAN_2026-08-26.md',
  'workspace/self/investigations/WEB_UI_PERFORMANCE_PROGRAM_2026-08-22.md',
  'web-ui/src/features/chat/OWNERSHIP.md',
]) {
  if (!fs.existsSync(path.join(root, required))) failures.push(`${required}: missing architecture documentation`);
}

if (failures.length) {
  console.error('Web UI architecture guardrails failed:\n' + failures.map((failure) => `- ${failure}`).join('\n'));
  process.exit(1);
}

console.log('Web UI architecture guardrails passed.');
for (const [relativePath, maxBytes] of Object.entries(baseline.legacySurfaces || {})) {
  console.log(`- ${relativePath}: ${bytes(relativePath)} / ${maxBytes} bytes`);
}
console.log(`- new JS/CSS module ceiling: ${maxNewModuleBytes} bytes`);
console.log(`- chat feature JS/CSS module ceiling: ${maxChatFeatureModuleBytes} bytes`);
console.log(`- mobile renderer context ceiling: ${baseline.maxMobileRendererContextDependencies} dependencies`);

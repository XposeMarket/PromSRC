/** HTML motion clip files: manifest, assets, revisions, patches and standalone export. */
import fs from 'fs';
import path from 'path';
import { resolveCanvasPath, isPathInside, guessContentType, getWorkspaceRoot } from '../canvas/canvas-files';
import { cloneData as creativeCloneData } from './contracts';
import { lintHtmlMotionComposition, buildHtmlMotionCompositionMetadata } from './html-motion-spec';
import { getGatewayBaseUrl } from './render-browser';
import { sanitizeCreativeAssetFilename, resolveCreativeStorage, buildCreativeStorageRelativePath } from './session-storage';

export function sanitizeHtmlMotionFilename(raw: string | undefined, fallback = 'html-motion-clip.html'): string {
  const cleaned = sanitizeCreativeAssetFilename(raw, fallback);
  return cleaned.toLowerCase().endsWith('.html') || cleaned.toLowerCase().endsWith('.htm')
    ? cleaned
    : `${cleaned.replace(/\.[^.]+$/i, '') || 'html-motion-clip'}.html`;
}

export function getHtmlMotionDir(storage: ReturnType<typeof resolveCreativeStorage>): string {
  const dir = path.join(storage.creativeDir, 'html-motion');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function buildHtmlMotionClipEntry(
  storage: ReturnType<typeof resolveCreativeStorage>,
  htmlPath: string,
  manifestPath: string,
  manifest: any,
): any {
  const stat = fs.statSync(htmlPath);
  return {
    kind: 'html_motion_clip',
    id: manifest.id,
    title: manifest.title || path.basename(htmlPath),
    filename: path.basename(htmlPath),
    path: buildCreativeStorageRelativePath(storage.workspacePath, htmlPath),
    absPath: htmlPath,
    manifestPath: buildCreativeStorageRelativePath(storage.workspacePath, manifestPath),
    manifestAbsPath: manifestPath,
    width: Number(manifest.width) || 1080,
    height: Number(manifest.height) || 1920,
    durationMs: Math.max(1000, Number(manifest.durationMs) || 8000),
    frameRate: Math.max(1, Number(manifest.frameRate) || 60),
    assets: Array.isArray(manifest.assets)
      ? manifest.assets.map((asset: any) => ({
          id: asset.id,
          type: asset.type || 'asset',
          source: asset.source || asset.path || asset.url || '',
          path: asset.path || null,
          url: asset.url || null,
          mimeType: asset.mimeType || null,
          filename: asset.filename || null,
        }))
      : [],
    composition: manifest.composition || null,
    lint: manifest.lint || null,
    template: manifest.template || null,
    templateId: manifest.templateId || manifest.template?.id || null,
    parameters: Array.isArray(manifest.parameters) ? manifest.parameters : [],
    parameterValues: manifest.parameterValues && typeof manifest.parameterValues === 'object' ? manifest.parameterValues : {},
    createdAt: manifest.createdAt || stat.birthtime.toISOString(),
    updatedAt: manifest.updatedAt || stat.mtime.toISOString(),
    storageRoot: storage.rootAbsPath,
    storageRootRelative: storage.rootRelPath,
    usesProjectRoot: storage.usesProjectRoot,
  };
}

export function readHtmlMotionManifest(storage: ReturnType<typeof resolveCreativeStorage>, htmlPath: string): { manifestPath: string; manifest: any } {
  const dir = getHtmlMotionDir(storage);
  const manifestPath = path.join(dir, `${path.basename(htmlPath).replace(/\.[^.]+$/i, '')}.json`);
  let manifest: any = {};
  if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    } catch {
      manifest = {};
    }
  }
  return { manifestPath, manifest };
}

export function resolveHtmlMotionClipFile(storage: ReturnType<typeof resolveCreativeStorage>, rawPath: string): { absPath: string; relPath: string } {
  const { absPath, relPath } = resolveCanvasPath(String(rawPath || '').trim());
  const htmlDir = getHtmlMotionDir(storage);
  const ext = path.extname(absPath).toLowerCase();
  if (ext !== '.html' && ext !== '.htm') throw new Error('HTML motion clip path must point to an .html file.');
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) throw new Error('HTML motion clip not found.');
  if (!isPathInside(htmlDir, absPath) && !isPathInside(storage.rootAbsPath, absPath)) {
    throw new Error('HTML motion clip must stay inside the creative workspace.');
  }
  return { absPath, relPath };
}

export function sanitizeHtmlMotionAssetId(raw: any, fallback = ''): string {
  return String(raw || fallback || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function normalizeHtmlMotionAssetType(raw: any, source = ''): string {
  const explicit = String(raw || '').trim().toLowerCase();
  if (['image', 'video', 'audio', 'font', 'model', 'asset'].includes(explicit)) return explicit;
  const mime = String(guessContentType(source) || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('model/') || /\.glb$|\.gltf$/i.test(String(source || ''))) return 'model';
  if (/\.woff2?$|\.ttf$|\.otf$/i.test(String(source || ''))) return 'font';
  return 'asset';
}

export function normalizeHtmlMotionClipAssets(storage: ReturnType<typeof resolveCreativeStorage>, rawAssets: any[]): any[] {
  const results: any[] = [];
  const seen = new Set<string>();
  const assets = Array.isArray(rawAssets) ? rawAssets : [];
  assets.forEach((rawAsset, index) => {
    if (!rawAsset || typeof rawAsset !== 'object') return;
    const id = sanitizeHtmlMotionAssetId(rawAsset.id || rawAsset.name || `asset-${index + 1}`);
    const source = String(rawAsset.source || rawAsset.path || rawAsset.url || rawAsset.href || '').trim();
    if (!id || !source || seen.has(id)) return;
    seen.add(id);
    const base = {
      id,
      label: String(rawAsset.label || rawAsset.name || id).trim() || id,
      source,
      type: normalizeHtmlMotionAssetType(rawAsset.type, source),
      mimeType: String(rawAsset.mimeType || '').trim() || null,
      filename: '',
      path: null as string | null,
      absPath: null as string | null,
      url: null as string | null,
      dataUrl: null as string | null,
    };
    if (/^data:/i.test(source)) {
      const mimeMatch = source.match(/^data:([^;,]+)/i);
      results.push({
        ...base,
        dataUrl: source,
        mimeType: base.mimeType || mimeMatch?.[1] || 'application/octet-stream',
      });
      return;
    }
    if (/^https?:\/\//i.test(source)) {
      results.push({
        ...base,
        url: source,
        mimeType: base.mimeType || guessContentType(source),
      });
      return;
    }
    const { absPath } = resolveCanvasPath(source);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      throw new Error(`HTML motion asset not found: ${source}`);
    }
    results.push({
      ...base,
      path: buildCreativeStorageRelativePath(storage.workspacePath, absPath),
      absPath,
      filename: path.basename(absPath),
      mimeType: base.mimeType || guessContentType(absPath),
      type: normalizeHtmlMotionAssetType(rawAsset.type, absPath),
    });
  });
  return results;
}

export function normalizeHtmlMotionManifestAssets(storage: ReturnType<typeof resolveCreativeStorage>, manifest: any): any {
  if (!manifest || typeof manifest !== 'object') return manifest;
  if (!Array.isArray(manifest.assets)) return manifest;
  return {
    ...manifest,
    assets: normalizeHtmlMotionClipAssets(storage, manifest.assets),
  };
}

function resolveHtmlMotionAssetAbsPath(storage: ReturnType<typeof resolveCreativeStorage>, asset: any): string | null {
  for (const candidate of [asset?.absPath, asset?.path, asset?.source]) {
    const raw = String(candidate || '').trim();
    if (!raw || /^https?:\/\//i.test(raw) || /^data:/i.test(raw)) continue;
    try {
      const { absPath } = resolveCanvasPath(raw);
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile() && isPathInside(storage.workspacePath, absPath)) {
        return absPath;
      }
    } catch {}
  }
  return null;
}

export function resolveHtmlMotionAudioAttachment(
  storage: ReturnType<typeof resolveCreativeStorage>,
  manifest: any,
  body: any,
): { sourcePath: string; trimStartMs: number; label: string } | null {
  const requestedAssetId = sanitizeHtmlMotionAssetId(body?.audioAssetId || body?.audio?.assetId || body?.audio?.id || '');
  const explicitSource = String(body?.audioSource || body?.backgroundMusic || body?.narration || body?.audio?.source || '').trim();
  const trimStartMs = Math.max(0, Math.round(Number(body?.audioTrimStartMs ?? body?.audio?.trimStartMs ?? 0) || 0));
  if (requestedAssetId && Array.isArray(manifest?.assets)) {
    const asset = manifest.assets.find((candidate: any) => sanitizeHtmlMotionAssetId(candidate?.id || '') === requestedAssetId);
    const sourcePath = asset ? resolveHtmlMotionAssetAbsPath(storage, asset) : null;
    if (sourcePath) return { sourcePath, trimStartMs, label: requestedAssetId };
  }
  if (explicitSource) {
    const { absPath } = resolveCanvasPath(explicitSource);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      throw new Error(`HTML motion audio source not found: ${explicitSource}`);
    }
    if (!isPathInside(storage.workspacePath, absPath)) {
      throw new Error('HTML motion audio source must stay inside the workspace.');
    }
    return { sourcePath: absPath, trimStartMs, label: path.basename(absPath) };
  }
  if (body?.includeAudio === true && Array.isArray(manifest?.assets)) {
    const asset = manifest.assets.find((candidate: any) => String(candidate?.type || '').toLowerCase() === 'audio');
    const sourcePath = asset ? resolveHtmlMotionAssetAbsPath(storage, asset) : null;
    if (sourcePath) return { sourcePath, trimStartMs, label: sanitizeHtmlMotionAssetId(asset?.id || path.basename(sourcePath)) };
  }
  return null;
}

function getHtmlMotionAssetPublicUrl(asset: any, options: { sessionId: string; htmlPath: string; root?: string; absolute?: boolean; renderToken?: string }): string {
  if (asset?.dataUrl) return String(asset.dataUrl);
  if (asset?.url) return String(asset.url);
  const params = new URLSearchParams({
    sessionId: options.sessionId || 'default',
    path: String(options.htmlPath || ''),
    asset: String(asset?.id || ''),
  });
  if (options.root) params.set('root', options.root);
  if (options.renderToken) params.set('renderToken', options.renderToken);
  const url = `/api/canvas/html-motion-clip/asset?${params.toString()}`;
  return options.absolute ? `${getGatewayBaseUrl()}${url}` : url;
}

const HTML_MOTION_FLOW_RUNTIME = String.raw`
<style id="prometheus-html-motion-flow-runtime-style">
.prometheus-html-motion-flow-spacer{display:block!important;pointer-events:none!important;user-select:none!important;color:transparent!important;overflow:hidden!important}
[data-prometheus-html-motion-flow-active="true"]{text-wrap:pretty}
[data-prometheus-html-motion-flow-detached="true"]{float:none!important;shape-outside:none!important;margin:0!important}
</style>
<script id="prometheus-html-motion-flow-runtime">
(function(){
  if (window.__PROMETHEUS_HTML_MOTION_FLOW_RUNTIME__) return;
  window.__PROMETHEUS_HTML_MOTION_FLOW_RUNTIME__ = true;
  var FLOW_MARGIN = 18;
  var FLOW_EXCLUSION_SELECTOR = '[data-flow-exclusion],[data-layout-exclusion],[data-role="flow-exclusion"],[data-role="exclusion"],[data-role="orb"],.flow-exclusion,.orb';
  var FLOW_TEXT_SELECTOR = '[data-flow-text],[data-role="flow-text"],[data-role="article-text"],[data-role="body-copy"],.flow-text,.article-copy';
  var flowScheduled = false;
  function qsa(sel){ return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function isVisible(el){
    if (!el || !el.getBoundingClientRect) return false;
    var style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    var rect = el.getBoundingClientRect();
    return rect.width >= 8 && rect.height >= 8;
  }
  function selectorFor(el){
    if (!el) return '';
    if (el.id) return '#' + el.id;
    var role = el.getAttribute && el.getAttribute('data-role');
    if (role) return '[data-role="' + String(role).replace(/"/g, '\\"') + '"]';
    var cls = String(el.className || '').trim().split(/\s+/).filter(Boolean).slice(0,2).join('.');
    return cls ? el.tagName.toLowerCase() + '.' + cls : el.tagName.toLowerCase();
  }
  function inflate(rect, halo){
    return { left: rect.left - halo, top: rect.top - halo, right: rect.right + halo, bottom: rect.bottom + halo, width: rect.width + halo * 2, height: rect.height + halo * 2 };
  }
  function overlap(a,b){
    var x = Math.min(a.right,b.right) - Math.max(a.left,b.left);
    var y = Math.min(a.bottom,b.bottom) - Math.max(a.top,b.top);
    return x > 0 && y > 0 ? { x:x, y:y, area:x*y } : null;
  }
  function flowShape(el){
    var explicit = String((el.getAttribute && (el.getAttribute('data-flow-shape') || el.getAttribute('data-layout-shape'))) || '').toLowerCase();
    if (explicit) return explicit;
    var radius = String(getComputedStyle(el).borderRadius || '').toLowerCase();
    if ((el.classList && el.classList.contains('orb')) || radius.indexOf('50%') >= 0 || radius.indexOf('999') >= 0) return 'circle';
    return 'rect';
  }
  function removeSpacers(){
    qsa('.prometheus-html-motion-flow-spacer').forEach(function(node){ node.remove(); });
    qsa('[data-prometheus-html-motion-flow-active="true"]').forEach(function(node){ node.removeAttribute('data-prometheus-html-motion-flow-active'); });
  }
  function exclusions(){
    return qsa(FLOW_EXCLUSION_SELECTOR).filter(isVisible);
  }
  function textTargets(){
    return qsa(FLOW_TEXT_SELECTOR).filter(isVisible);
  }
  function closestFlowText(el){
    return el && el.closest ? el.closest(FLOW_TEXT_SELECTOR) : null;
  }
  function closestFlowExclusion(el){
    return el && el.closest ? el.closest(FLOW_EXCLUSION_SELECTOR) : null;
  }
  function detachNestedExclusions(){
    exclusions().forEach(function(el){
      if (el.getAttribute('data-prometheus-html-motion-flow-detached') === 'true') return;
      var textEl = closestFlowText(el);
      if (!textEl || !textEl.contains(el)) return;
      var rect = el.getBoundingClientRect();
      var textRect = textEl.getBoundingClientRect();
      if (!rect.width || !rect.height || !textRect.width || !textRect.height) return;
      var textStyle = getComputedStyle(textEl);
      if (textStyle.position === 'static') textEl.style.position = 'relative';
      el.style.position = 'absolute';
      el.style.left = Math.round(rect.left - textRect.left) + 'px';
      el.style.top = Math.round(rect.top - textRect.top) + 'px';
      el.style.width = Math.round(rect.width) + 'px';
      el.style.height = Math.round(rect.height) + 'px';
      el.style.float = 'none';
      el.style.margin = '0';
      el.style.shapeOutside = 'none';
      el.style.zIndex = el.style.zIndex || '8';
      el.setAttribute('data-prometheus-html-motion-flow-detached','true');
    });
  }
  function applyOne(textEl, exEl){
    var textRect = textEl.getBoundingClientRect();
    var exRect = exEl.getBoundingClientRect();
    var expanded = inflate(exRect, FLOW_MARGIN);
    var ov = overlap(textRect, expanded);
    if (!ov) return false;
    var side = (exRect.left + exRect.width / 2) < (textRect.left + textRect.width / 2) ? 'left' : 'right';
    var overlapTop = Math.max(0, Math.round(expanded.top - textRect.top));
    var overlapHeight = Math.max(16, Math.round(Math.min(textRect.bottom, expanded.bottom) - Math.max(textRect.top, expanded.top)));
    var intrusion = side === 'left' ? Math.max(0, Math.round(expanded.right - textRect.left)) : Math.max(0, Math.round(textRect.right - expanded.left));
    var spacerWidth = Math.min(Math.max(24, intrusion), Math.max(24, Math.round(textRect.width * 0.82)));
    var spacer = document.createElement('span');
    var shape = flowShape(exEl);
    spacer.className = 'prometheus-html-motion-flow-spacer';
    spacer.setAttribute('aria-hidden','true');
    spacer.dataset.prometheusFlowSource = selectorFor(exEl);
    spacer.style.cssText = [
      'float:' + side,
      'width:' + spacerWidth + 'px',
      'height:' + overlapHeight + 'px',
      'margin-' + (side === 'left' ? 'right' : 'left') + ':' + FLOW_MARGIN + 'px',
      'margin-top:' + overlapTop + 'px',
      shape === 'circle' ? 'shape-outside:circle(50%)' : 'shape-outside:inset(0 round 12px)',
      shape === 'circle' ? 'clip-path:circle(50%)' : ''
    ].filter(Boolean).join(';');
    textEl.insertBefore(spacer, textEl.firstChild);
    textEl.setAttribute('data-prometheus-html-motion-flow-active','true');
    return true;
  }
  function applyFlow(){
    try {
    removeSpacers();
    detachNestedExclusions();
    var ex = exclusions();
    textTargets().forEach(function(textEl){
      var textRect = textEl.getBoundingClientRect();
      var matches = [];
      ex.forEach(function(exEl){
        var rect = exEl.getBoundingClientRect();
        var expanded = inflate(rect, FLOW_MARGIN);
        var ov = overlap(textRect, expanded);
        if (ov) matches.push({ el: exEl, rect: rect, expanded: expanded, area: ov.area });
      });
      matches.sort(function(a,b){
        var topDelta = a.expanded.top - b.expanded.top;
        if (Math.abs(topDelta) > 8) return topDelta;
        return b.area - a.area;
      }).slice(0,4).forEach(function(match){ applyOne(textEl, match.el); });
    });
    } catch {}
  }
  function scheduleFlow(){
    if (flowScheduled) return;
    flowScheduled = true;
    requestAnimationFrame(function(){
      flowScheduled = false;
      applyFlow();
    });
  }
  window.__PROMETHEUS_APPLY_HTML_MOTION_FLOW__ = applyFlow;
  window.__PROMETHEUS_SCHEDULE_HTML_MOTION_FLOW__ = scheduleFlow;
  window.addEventListener('message', function(event){
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.type !== 'prometheus:html-motion-control') return;
    var timeMs = Math.max(0, Number(data.timeMs) || 0);
    window.__PROMETHEUS_HTML_MOTION_TIME_MS__ = Math.round(timeMs);
    window.__PROMETHEUS_HTML_MOTION_TIME_SECONDS__ = timeMs / 1000;
    try {
      window.dispatchEvent(new CustomEvent('prometheus-html-motion-seek', {
        detail: { timeMs: Math.round(timeMs), timeSeconds: timeMs / 1000, playing: data.playing === true }
      }));
    } catch {}
    try {
      if (typeof document.getAnimations === 'function') {
        document.getAnimations({ subtree:true }).forEach(function(animation){
          try {
            animation.currentTime = Math.round(timeMs);
            if (data.playing === true) animation.play(); else animation.pause();
          } catch {}
        });
      }
    } catch {}
    var style = document.getElementById('prometheus-html-motion-playstate-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'prometheus-html-motion-playstate-style';
      (document.head || document.documentElement).appendChild(style);
    }
    style.textContent = data.playing === true ? '' : '*,*::before,*::after{animation-play-state:paused!important;}';
    scheduleFlow();
  });
  try {
    var observer = new MutationObserver(function(records){
      for (var i = 0; i < records.length; i += 1) {
        var target = records[i].target;
        if (closestFlowExclusion(target) || closestFlowText(target)) {
          scheduleFlow();
          break;
        }
      }
    });
    observer.observe(document.documentElement, { subtree:true, attributes:true, attributeFilter:['style','class','data-drag-x','data-drag-y','data-dragX','data-dragY','data-flow-shape','data-layout-shape'] });
  } catch {}
  window.addEventListener('prometheus-html-motion-seek', function(){ requestAnimationFrame(function(){ requestAnimationFrame(applyFlow); }); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', applyFlow, { once:true });
  else requestAnimationFrame(applyFlow);
})();
</script>`;

function injectHtmlMotionFlowRuntime(html: string): string {
  const source = String(html || '');
  if (/__PROMETHEUS_HTML_MOTION_FLOW_RUNTIME__/i.test(source)) return source;
  if (/<\/head>/i.test(source)) return source.replace(/<\/head>/i, `${HTML_MOTION_FLOW_RUNTIME}</head>`);
  if (/<\/body>/i.test(source)) return source.replace(/<\/body>/i, `${HTML_MOTION_FLOW_RUNTIME}</body>`);
  return `${source}${HTML_MOTION_FLOW_RUNTIME}`;
}

export function renderHtmlMotionClipHtml(storage: ReturnType<typeof resolveCreativeStorage>, htmlPath: string, manifest: any, options: { sessionId: string; root?: string; absoluteUrls?: boolean; renderToken?: string }): string {
  let html = fs.readFileSync(htmlPath, 'utf-8');
  const htmlRelPath = buildCreativeStorageRelativePath(storage.workspacePath, htmlPath);
  const assets = Array.isArray(manifest.assets) ? manifest.assets : [];
  assets.forEach((asset: any) => {
    const id = sanitizeHtmlMotionAssetId(asset?.id || '');
    if (!id) return;
    const escapedId = id.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const url = getHtmlMotionAssetPublicUrl(asset, {
      sessionId: options.sessionId,
      htmlPath: htmlRelPath,
      root: options.root,
      absolute: options.absoluteUrls === true,
      renderToken: options.renderToken,
    });
    const escaped = url.replace(/\\/g, '/');
    html = html
      .replace(new RegExp(`\\{\\{\\s*asset\\.${escapedId}\\s*\\}\\}`, 'gi'), escaped)
      .replace(new RegExp(`\\{\\{\\s*${escapedId}\\s*\\}\\}`, 'gi'), escaped)
      .replace(new RegExp(`__PROM_ASSET_${escapedId.toUpperCase()}__`, 'g'), escaped);
  });
  const assetMapJson = JSON.stringify(Object.fromEntries(assets.map((asset: any) => [
    asset.id,
    getHtmlMotionAssetPublicUrl(asset, {
      sessionId: options.sessionId,
      htmlPath: htmlRelPath,
      root: options.root,
      absolute: options.absoluteUrls === true,
      renderToken: options.renderToken,
    }),
  ]))).replace(/</g, '\\u003c');
  if (/<\/head>/i.test(html)) {
    html = html.replace(/<\/head>/i, `<script>window.PROMETHEUS_HTML_MOTION_ASSETS=${assetMapJson};</script></head>`);
  }
  html = injectHtmlMotionFlowRuntime(html);
  return html;
}

function copyThreeVendorForStandalone(targetVendorDir: string): void {
  const threeRoot = path.resolve(getWorkspaceRoot(), 'node_modules', 'three');
  if (!fs.existsSync(threeRoot) || !fs.statSync(threeRoot).isDirectory()) return;
  const copyDir = (fromRel: string) => {
    const from = path.join(threeRoot, fromRel);
    const to = path.join(targetVendorDir, 'three', fromRel);
    if (!fs.existsSync(from)) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, {
      recursive: true,
      filter: (source) => {
        const ext = path.extname(source).toLowerCase();
        return fs.statSync(source).isDirectory() || ['.js', '.mjs', '.json', '.wasm'].includes(ext);
      },
    });
  };
  copyDir('build');
  copyDir(path.join('examples', 'jsm'));
}

export function writeStandaloneHtmlMotionExport(options: {
  storage: ReturnType<typeof resolveCreativeStorage>;
  htmlPath: string;
  manifest: any;
  outputDir: string;
}): { folder: string; files: Array<{ path: string; absPath: string }>; manifest: any } {
  const { storage, htmlPath, manifest, outputDir } = options;
  const resolvedOutputDir = path.resolve(outputDir);
  if (!isPathInside(storage.exportsDir, resolvedOutputDir) && !isPathInside(storage.rootAbsPath, resolvedOutputDir)) {
    throw new Error('Standalone HTML Motion export folder must stay inside the creative workspace.');
  }
  fs.mkdirSync(resolvedOutputDir, { recursive: true });
  const assetsDir = path.join(resolvedOutputDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  let html = fs.readFileSync(htmlPath, 'utf-8');
  const exportedAssets: any[] = [];
  for (const asset of Array.isArray(manifest.assets) ? manifest.assets : []) {
    const id = sanitizeHtmlMotionAssetId(asset?.id || '');
    if (!id) continue;
    let relativeAssetPath = '';
    if (asset?.dataUrl) {
      const mime = String(asset.mimeType || '').trim() || 'application/octet-stream';
      const ext = mime.includes('/') ? `.${mime.split('/')[1].replace(/[^a-z0-9]+/gi, '') || 'bin'}` : '.bin';
      const target = path.join(assetsDir, `${id}${ext}`);
      const payload = String(asset.dataUrl).replace(/^data:.*?;base64,/, '');
      fs.writeFileSync(target, Buffer.from(payload, 'base64'));
      relativeAssetPath = `assets/${path.basename(target)}`;
    } else {
      const sourcePath = resolveHtmlMotionAssetAbsPath(storage, asset);
      if (!sourcePath) continue;
      const ext = path.extname(sourcePath) || '';
      const safeName = sanitizeCreativeAssetFilename(asset.filename || `${id}${ext}`, `${id}${ext || '.asset'}`);
      const target = path.join(assetsDir, safeName);
      fs.copyFileSync(sourcePath, target);
      relativeAssetPath = `assets/${safeName}`;
    }
    html = html.replace(new RegExp(`\\{\\{\\s*asset\\.${id.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\s*\\}\\}`, 'gi'), relativeAssetPath);
    exportedAssets.push({
      id,
      type: asset.type || 'asset',
      path: relativeAssetPath,
      mimeType: asset.mimeType || null,
    });
  }
  if (/\/api\/canvas\/vendor\/three\//.test(html)) {
    copyThreeVendorForStandalone(path.join(assetsDir, 'vendor'));
    html = html.replace(/\/api\/canvas\/vendor\/three\//g, 'assets/vendor/three/');
  }
  const lint = lintHtmlMotionComposition(html, {
    ...manifest,
    assets: exportedAssets,
  });
  const standaloneManifest = {
    kind: 'prometheus-html-motion-standalone-export',
    version: 1,
    source: {
      htmlPath: buildCreativeStorageRelativePath(storage.workspacePath, htmlPath),
      id: manifest.id || null,
      title: manifest.title || path.basename(htmlPath),
    },
    renderer: 'html-motion',
    compatibility: {
      target: 'prometheus-html-motion',
      hyperframesStyle: true,
      notes: 'Self-contained Prometheus HTML Motion folder with HyperFrames-style metadata.',
    },
    width: Number(manifest.width) || lint.composition.width || 1080,
    height: Number(manifest.height) || lint.composition.height || 1920,
    durationMs: Number(manifest.durationMs) || lint.composition.durationMs || 8000,
    frameRate: Number(manifest.frameRate) || lint.composition.frameRate || 30,
    assets: exportedAssets,
    lint,
    exportedAt: new Date().toISOString(),
  };
  const indexPath = path.join(resolvedOutputDir, 'index.html');
  const manifestPath = path.join(resolvedOutputDir, 'manifest.json');
  const readmePath = path.join(resolvedOutputDir, 'README.md');
  fs.writeFileSync(indexPath, html, 'utf-8');
  fs.writeFileSync(manifestPath, JSON.stringify(standaloneManifest, null, 2), 'utf-8');
  fs.writeFileSync(readmePath, [
    '# Prometheus HTML Motion Standalone Export',
    '',
    'Open `index.html` in Prometheus or a browser-capable agent runtime.',
    '',
    'This folder is Prometheus-native HTML Motion with HyperFrames-style metadata. It does not require the HyperFrames runtime.',
    '',
    '- `index.html`: composition source',
    '- `assets/`: local media assets',
    '- `manifest.json`: dimensions, duration, frame rate, assets, and lint summary',
  ].join('\n'), 'utf-8');
  const files = [indexPath, manifestPath, readmePath, ...exportedAssets.map((asset) => path.join(resolvedOutputDir, asset.path))].map((absPath) => ({
    path: buildCreativeStorageRelativePath(storage.workspacePath, absPath),
    absPath,
  }));
  return { folder: resolvedOutputDir, files, manifest: standaloneManifest };
}

function escapeHtmlMotionRegExp(value: string): string {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getHtmlMotionRevisionDir(storage: ReturnType<typeof resolveCreativeStorage>, htmlPath: string): string {
  const clipId = path.basename(htmlPath).replace(/\.[^.]+$/i, '').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 96) || 'clip';
  const dir = path.join(getHtmlMotionDir(storage), 'revisions', clipId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function buildHtmlMotionSourceOutline(html: string): any {
  const ids = Array.from(html.matchAll(/\bid=["']([^"']+)["']/gi)).map((match) => match[1]).slice(0, 80);
  const classes = Array.from(html.matchAll(/\bclass=["']([^"']+)["']/gi))
    .flatMap((match) => String(match[1] || '').split(/\s+/).filter(Boolean))
    .filter((value, index, list) => list.indexOf(value) === index)
    .slice(0, 120);
  const cssVars = Array.from(html.matchAll(/(--[a-z0-9_-]+)\s*:\s*([^;}{]+);/gi))
    .map((match) => ({ name: match[1], value: String(match[2] || '').trim() }))
    .slice(0, 120);
  const keyframes = Array.from(html.matchAll(/@keyframes\s+([a-z0-9_-]+)/gi)).map((match) => match[1]).slice(0, 80);
  const regions = Array.from(html.matchAll(/<!--\s*@prometheus-region\s+([a-z0-9_-]+)\s*-->/gi)).map((match) => match[1]).slice(0, 80);
  const assetPlaceholders = [
    ...Array.from(html.matchAll(/\{\{\s*asset\.([a-z0-9_-]+)\s*\}\}/gi)).map((match) => match[1]),
    ...Array.from(html.matchAll(/\{\{\s*(?!asset\.)([a-z0-9_-]+)\s*\}\}/gi)).map((match) => match[1]),
    ...Array.from(html.matchAll(/__PROM_ASSET_([A-Z0-9_-]+)__/g)).map((match) => match[1].toLowerCase()),
  ].filter((value, index, list) => value && list.indexOf(value) === index).slice(0, 80);
  return {
    ids,
    classes,
    cssVars,
    keyframes,
    regions,
    assetPlaceholders,
    counts: {
      ids: ids.length,
      classes: classes.length,
      cssVars: cssVars.length,
      keyframes: keyframes.length,
      regions: regions.length,
      assetPlaceholders: assetPlaceholders.length,
    },
  };
}

export function buildHtmlMotionSourcePayload(storage: ReturnType<typeof resolveCreativeStorage>, htmlPath: string, manifestPath: string, manifest: any, options: { includeHtml?: boolean } = {}): any {
  const html = fs.readFileSync(htmlPath, 'utf-8');
  const metadata = buildHtmlMotionCompositionMetadata(html, manifest);
  return {
    clip: buildHtmlMotionClipEntry(storage, htmlPath, manifestPath, manifest),
    html: options.includeHtml === false ? undefined : html,
    htmlLength: html.length,
    manifest,
    outline: buildHtmlMotionSourceOutline(html),
    composition: metadata.composition,
    lint: metadata.lint,
  };
}

export function saveHtmlMotionRevision(storage: ReturnType<typeof resolveCreativeStorage>, htmlPath: string, manifestPath: string, reason = ''): any {
  const revisionDir = getHtmlMotionRevisionDir(storage, htmlPath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `${stamp}_${Math.random().toString(36).slice(2, 7)}`;
  const htmlRevisionPath = path.join(revisionDir, `${base}.html`);
  const manifestRevisionPath = path.join(revisionDir, `${base}.json`);
  fs.copyFileSync(htmlPath, htmlRevisionPath);
  if (fs.existsSync(manifestPath)) {
    fs.copyFileSync(manifestPath, manifestRevisionPath);
  } else {
    fs.writeFileSync(manifestRevisionPath, JSON.stringify({ reason, createdAt: new Date().toISOString() }, null, 2), 'utf-8');
  }
  return {
    id: base,
    reason,
    htmlPath: buildCreativeStorageRelativePath(storage.workspacePath, htmlRevisionPath),
    manifestPath: buildCreativeStorageRelativePath(storage.workspacePath, manifestRevisionPath),
    createdAt: new Date().toISOString(),
  };
}

export function listHtmlMotionRevisions(storage: ReturnType<typeof resolveCreativeStorage>, htmlPath: string): any[] {
  const revisionDir = getHtmlMotionRevisionDir(storage, htmlPath);
  if (!fs.existsSync(revisionDir)) return [];
  return fs.readdirSync(revisionDir)
    .filter((filename) => /\.html$/i.test(filename))
    .map((filename) => {
      const htmlRevisionPath = path.join(revisionDir, filename);
      const stat = fs.statSync(htmlRevisionPath);
      const id = filename.replace(/\.html$/i, '');
      const manifestRevisionPath = path.join(revisionDir, `${id}.json`);
      return {
        id,
        htmlPath: buildCreativeStorageRelativePath(storage.workspacePath, htmlRevisionPath),
        manifestPath: fs.existsSync(manifestRevisionPath) ? buildCreativeStorageRelativePath(storage.workspacePath, manifestRevisionPath) : null,
        createdAt: stat.mtime.toISOString(),
        size: stat.size,
      };
    })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 100);
}

function replaceHtmlMotionOccurrence(source: string, find: string, replacement: string, occurrence: number | string | undefined): { next: string; count: number } {
  if (!find) throw new Error('replace_text requires find.');
  if (occurrence === 'all') {
    const parts = source.split(find);
    return { next: parts.join(replacement), count: Math.max(0, parts.length - 1) };
  }
  const targetOccurrence = Math.max(1, Math.round(Number(occurrence) || 1));
  let cursor = 0;
  let count = 0;
  while (true) {
    const index = source.indexOf(find, cursor);
    if (index < 0) break;
    count += 1;
    if (count === targetOccurrence) {
      return {
        next: `${source.slice(0, index)}${replacement}${source.slice(index + find.length)}`,
        count: 1,
      };
    }
    cursor = index + find.length;
  }
  return { next: source, count: 0 };
}

export function applyHtmlMotionPatchOperations(
  storage: ReturnType<typeof resolveCreativeStorage>,
  sourceHtml: string,
  sourceManifest: any,
  rawOps: any[],
): { html: string; manifest: any; applied: any[] } {
  let html = sourceHtml;
  const manifest = creativeCloneData(sourceManifest || {});
  const applied: any[] = [];
  const ops = Array.isArray(rawOps) ? rawOps : [];
  if (!ops.length) throw new Error('patch requires at least one operation.');
  ops.forEach((rawOp, index) => {
    const op = rawOp && typeof rawOp === 'object' ? rawOp : {};
    const opName = String(op.op || op.type || '').trim();
    if (!opName) throw new Error(`patch operation ${index + 1} is missing op.`);
    if (opName === 'replace_text') {
      const result = replaceHtmlMotionOccurrence(html, String(op.find || ''), String(op.replace ?? op.replacement ?? ''), op.occurrence);
      if (!result.count && op.required !== false) throw new Error(`replace_text did not find target: ${String(op.find || '').slice(0, 80)}`);
      html = result.next;
      applied.push({ op: opName, count: result.count });
      return;
    }
    if (opName === 'replace_between') {
      const start = String(op.start || '').trim();
      const end = String(op.end || '').trim();
      if (!start || !end) throw new Error('replace_between requires start and end markers.');
      const startIndex = html.indexOf(start);
      const endIndex = startIndex >= 0 ? html.indexOf(end, startIndex + start.length) : -1;
      if (startIndex < 0 || endIndex < 0) {
        if (op.required === false) {
          applied.push({ op: opName, count: 0 });
          return;
        }
        throw new Error(`replace_between markers not found for operation ${index + 1}.`);
      }
      const replacement = String(op.replacement ?? op.content ?? '');
      html = `${html.slice(0, startIndex + start.length)}${replacement}${html.slice(endIndex)}`;
      applied.push({ op: opName, count: 1 });
      return;
    }
    if (opName === 'insert_before' || opName === 'insert_after') {
      const marker = String(op.marker || '').trim();
      if (!marker) throw new Error(`${opName} requires marker.`);
      const markerIndex = html.indexOf(marker);
      if (markerIndex < 0) {
        if (op.required === false) {
          applied.push({ op: opName, count: 0 });
          return;
        }
        throw new Error(`${opName} marker not found: ${marker.slice(0, 80)}`);
      }
      const content = String(op.content ?? '');
      const insertionIndex = opName === 'insert_before' ? markerIndex : markerIndex + marker.length;
      html = `${html.slice(0, insertionIndex)}${content}${html.slice(insertionIndex)}`;
      applied.push({ op: opName, count: 1 });
      return;
    }
    if (opName === 'set_css_var' || opName === 'replace_css_var') {
      const rawName = String(op.name || op.variable || '').trim();
      const name = rawName.startsWith('--') ? rawName : `--${rawName}`;
      const value = String(op.value ?? '').trim();
      if (!/^--[a-z0-9_-]+$/i.test(name) || !value) throw new Error(`${opName} requires a CSS variable name and value.`);
      const pattern = new RegExp(`(${escapeHtmlMotionRegExp(name)}\\s*:\\s*)([^;}{]+)(;)`, 'gi');
      const matches = html.match(pattern);
      if (matches?.length) {
        html = html.replace(pattern, `$1${value}$3`);
        applied.push({ op: opName, name, count: matches.length });
        return;
      }
      if (op.required === false) {
        applied.push({ op: opName, name, count: 0 });
        return;
      }
      throw new Error(`CSS variable not found: ${name}`);
    }
    if (opName === 'replace_asset') {
      const id = sanitizeHtmlMotionAssetId(op.id || op.assetId || '');
      const source = String(op.source || op.path || op.url || '').trim();
      if (!id || !source) throw new Error('replace_asset requires id and source.');
      const [asset] = normalizeHtmlMotionClipAssets(storage, [{
        id,
        source,
        type: op.assetType || op.type,
        label: op.label,
        mimeType: op.mimeType,
      }]);
      const assets = Array.isArray(manifest.assets) ? manifest.assets.filter((existing: any) => sanitizeHtmlMotionAssetId(existing?.id || '') !== id) : [];
      manifest.assets = [...assets, asset];
      const hasPlaceholder = new RegExp(`\\{\\{\\s*(?:asset\\.)?${escapeHtmlMotionRegExp(id)}\\s*\\}\\}|__PROM_ASSET_${escapeHtmlMotionRegExp(id).toUpperCase()}__`, 'i').test(html);
      if (!hasPlaceholder && op.insertPlaceholder) {
        html = `${html}\n<!-- @prometheus-asset ${id}: {{asset.${id}}} -->\n`;
      }
      applied.push({ op: opName, id, count: 1 });
      return;
    }
    if (opName === 'set_manifest') {
      const key = String(op.key || '').trim();
      if (!key || key.includes('__proto__') || key.includes('constructor')) throw new Error('set_manifest requires a safe key.');
      manifest[key] = op.value;
      applied.push({ op: opName, key, count: 1 });
      return;
    }
    throw new Error(`Unsupported HTML motion patch op: ${opName}`);
  });
  return { html, manifest, applied };
}

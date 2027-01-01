/**
 * utils.js — F1 Scaffold
 *
 * Shared utility functions used across multiple pages.
 * Consolidated from duplicates in the original index.html.
 *
 * Usage:
 *   import { escHtml, timeAgo, showToast, renderMd } from './utils.js';
 */

import { installGameProjectCards } from './components/game-project-card.js';
import { extractCardFences, hasCardFence, installPromCards, renderDataCard, citeChips, extractInlineCards, withoutInlineCards, INLINE_CARD_RE } from './cards/index.js';
import { imageActions } from './image-actions-markup.js';
import { resolveWorkspaceFileLinks } from './workspace-file-links.js';
import { installInlineImageStates, retryInlineImage } from './inline-image-states.js';
export { withoutInlineCards };

// ─── HTML Escaping ─────────────────────────────────────────────
// NOTE: The original index.html had TWO escape functions:
//   escHtml(str)  at L5034 — includes &quot;
//   escapeHtml(s) at L10193 — does NOT include &quot;
// Consolidated here. Use escHtml() everywhere.

export function escHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Alias for backward compat during migration
export const escapeHtml = escHtml;

// ─── Time Formatting ──────────────────────────────────────────

export function timeAgo(ts) {
  const diff = Date.now() - ts;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return `${Math.floor(diff / 86400000)}d ago`;
}

// ─── Stat Formatting ──────────────────────────────────────────

export function fmtPercent(v, digits = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '--%';
  return `${n.toFixed(digits)}%`;
}

export function fmtMemoryGb(usedGb, totalGb) {
  const u = Number(usedGb);
  const t = Number(totalGb);
  if (!Number.isFinite(u) || !Number.isFinite(t) || t <= 0) return '-- / -- GB';
  return `${u.toFixed(1)} / ${t.toFixed(1)} GB`;
}

export function meterWidth(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return '0%';
  return `${Math.max(0, Math.min(100, n))}%`;
}

export function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = String(text || '');
}

// Render a stable-width thinking label. The hidden sizer keeps a summary row
// from changing width while its live text is replaced during a stream.
export function renderThinkingState(text) {
  const value = String(text || '').trim();
  const escaped = escHtml(value);
  return `<span class="t-think-sizer" aria-hidden="true">${escaped}</span><span class="t-think-text" data-text="${escaped}">${escaped}</span>`;
}

// Transition a freshly-rendered thinking label from the previous state. The
// renderer owns the state changes; this helper only supplies the visual hand
// off so the stream never needs a timer or synthetic status text.
export function animateThinkingTextSwap(root, previousText) {
  const previous = String(previousText || '').trim();
  const incoming = root?.querySelector?.('.t-think-text');
  if (!incoming || !previous) return false;
  const next = String(incoming.textContent || '').trim();
  if (!next || next === previous) return false;
  // The same paragraph growing token by token is a stream, not a replacement.
  if (next.startsWith(previous)) return false;

  root.querySelectorAll?.('.t-think-text').forEach((node) => {
    if (node !== incoming) node.remove();
  });

  const outgoing = incoming.cloneNode(true);
  outgoing.classList.remove('is-enter-start');
  outgoing.classList.add('is-exit');
  outgoing.textContent = previous;
  outgoing.setAttribute('data-text', previous);
  incoming.classList.remove('is-exit');
  incoming.classList.add('is-enter-start');

  const sizer = root.querySelector?.('.t-think-sizer');
  if (sizer && previous.length > String(sizer.textContent || '').length) {
    sizer.textContent = previous;
  }
  root.appendChild(outgoing);

  // Force the starting state to be committed before releasing the incoming
  // line, otherwise browsers can coalesce the two styles into a hard swap.
  void incoming.offsetWidth;
  const release = () => {
    if (incoming.isConnected !== false) incoming.classList.remove('is-enter-start');
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(release);
  else if (typeof setTimeout === 'function') setTimeout(release, 0);

  if (typeof setTimeout === 'function') {
    setTimeout(() => {
      if (outgoing.isConnected !== false) outgoing.remove();
      if (incoming.isConnected !== false) incoming.classList.remove('is-enter-start');
    }, 420);
  }
  return true;
}

export function setMeter(id, pct) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.width = meterWidth(pct);
}

// ─── Toast / Confirm ──────────────────────────────────────────

export function showToast(title, body, type = 'info', duration = 5000, options = {}) {
  // A keyed toast is a single, replaceable status surface.  Long-running flows
  // (voice startup is the main example) can move through several states without
  // leaving each intermediate state stacked on screen.
  const key = typeof options?.key === 'string' ? options.key.trim() : '';
  if (key) {
    for (const existing of document.querySelectorAll('.__sc-toast')) {
      if (existing.dataset.scToastKey === key) existing.remove();
    }
  }
  const normalizedType = type === 'warn' ? 'warning' : (['info', 'success', 'error', 'warning'].includes(type) ? type : 'info');
  const icons = { info: '\u2139\uFE0F', success: '\u2713', error: '\u26A0\uFE0F', warning: '\u26A0\uFE0F' };
  const toast = document.createElement('div');
  const existing = document.querySelectorAll('.__sc-toast');
  const offset = 24 + [...existing].reduce((sum, t) => sum + t.offsetHeight + 8, 0);
  toast.className = `__sc-toast __sc-toast--${normalizedType}`;
  if (key) toast.dataset.scToastKey = key;
  toast.style.cssText = `position:fixed;bottom:${offset}px;right:24px;z-index:99999;`;
  toast.innerHTML = `
    <span class="__sc-toast-icon" aria-hidden="true">${icons[normalizedType]}</span>
    <div class="__sc-toast-copy">
      <div class="__sc-toast-title">${escHtml(title)}</div>
      ${body ? `<div class="__sc-toast-body">${escHtml(String(body))}</div>` : ''}
    </div>
    <button class="__sc-toast-close" type="button" aria-label="Dismiss">&times;</button>
  `;
  if (!document.getElementById('__sc-toast-style')) {
    const s = document.createElement('style');
    s.id = '__sc-toast-style';
    s.textContent = '@keyframes scToastIn{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:translateY(0)}}';
    document.head.appendChild(s);
  }
  document.body.appendChild(toast);
  const toastDuration = Math.max(0, Math.min(5000, Number.isFinite(Number(duration)) ? Number(duration) : 5000));
  setTimeout(() => { toast.style.transition = 'opacity 0.3s'; toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, toastDuration);
  toast.querySelector('.__sc-toast-close')?.addEventListener('click', () => toast.remove());
}

export function bgtToast(title, body) {
  showToast(title, body, 'info');
}

export function showConfirm(message, onConfirm, onCancel, opts = {}) {
  const { title = 'Confirm', confirmText = 'Confirm', cancelText = 'Cancel', danger = false, details = '', onDismiss = null } = opts;
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,0.35);display:flex;align-items:center;justify-content:center;animation:scToastIn 0.15s ease';
  const box = document.createElement('div');
  box.style.cssText = 'background:var(--panel);border:1.5px solid var(--line);border-radius:14px;padding:24px 24px 18px;max-width:560px;width:92%;box-shadow:0 8px 40px rgba(0,0,0,0.18);font-family:var(--font)';
  box.innerHTML = `
    <div style="font-size:15px;font-weight:800;margin-bottom:10px">${escHtml(title)}</div>
    <div style="font-size:13px;color:var(--muted);line-height:1.6;margin-bottom:18px">${escHtml(message)}</div>
    ${details ? `<pre style="margin:0 0 18px;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:var(--panel-2);font-size:11px;line-height:1.65;color:var(--text);white-space:pre-wrap;word-break:break-word;font-family:'Cascadia Code','Fira Code','Consolas',monospace">${escHtml(details)}</pre>` : ''}
    <div style="display:flex;gap:8px;justify-content:flex-end">
      <button id="__sc-confirm-cancel" style="border:1px solid var(--line);background:var(--panel-2);color:var(--muted);border-radius:8px;padding:7px 16px;font-size:12px;font-weight:700;cursor:pointer">${escHtml(cancelText)}</button>
      <button id="__sc-confirm-ok" style="border:none;background:${danger ? '#dc2626' : 'var(--brand)'};color:#fff;border-radius:8px;padding:7px 16px;font-size:12px;font-weight:700;cursor:pointer">${escHtml(confirmText)}</button>
    </div>
  `;
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  box.querySelector('#__sc-confirm-cancel').onclick = () => { close(); if (onCancel) onCancel(); };
  box.querySelector('#__sc-confirm-ok').onclick = () => { close(); if (onConfirm) onConfirm(); };
  // onDismiss (outside click) lets a caller abort without triggering the Cancel/secondary choice.
  overlay.addEventListener('click', e => { if (e.target === overlay) { close(); if (onDismiss) onDismiss(); else if (onCancel) onCancel(); } });
}

// ─── Logging ──────────────────────────────────────────────────

const logLines = [];

export function log(text, type = 'log') {
  const ts = new Date().toLocaleTimeString();
  logLines.push({ text: `[${ts}] ${String(text ?? '')}`, type: String(type || 'log').replace(/[^a-z0-9_-]/gi, '') || 'log' });
  if (logLines.length > 100) logLines.shift();
  const lp = document.getElementById('log-panel');
  if (lp) {
    lp.replaceChildren(...logLines.map((line) => {
      const entry = document.createElement('div');
      entry.className = `log-line ${line.type}`;
      entry.textContent = line.text;
      return entry;
    }));
    lp.scrollTop = lp.scrollHeight;
  }
}

// ─── Visual Block Renderer ────────────────────────────────────

const VISUAL_THEME_FALLBACKS = Object.freeze({
  bg: 'transparent',
  bgSoft: 'transparent',
  surface: 'transparent',
  surfaceSecondary: 'transparent',
  border: 'currentColor',
  borderStrong: 'currentColor',
  text: 'currentColor',
  muted: 'currentColor',
  accent: 'currentColor',
  accentStrong: 'currentColor',
  success: 'currentColor',
  warning: 'currentColor',
  danger: 'currentColor',
});

// Cache-bust key for the Viz Kit script. /vendor is served with max-age=86400, so this
// MUST change whenever prom-viz.js changes or clients keep running the old kit for a day
// and new ui.* calls crash. scripts/test-prom-viz-version.mjs enforces it matches ui.version.
const PROM_VIZ_VERSION = '1.2.0';

function cleanVisualCssValue(value, fallback) {
  const cleaned = String(value || '').replace(/[<>{};\r\n]/g, '').trim();
  return cleaned || fallback;
}

// Chart.js and Mermaid need legacy RGB values for computed palette colors.
const legacyVisualColor = /^(#[\da-f]{3,8}|rgba?\([^()]*\))$/i;
let visualColorProbe;
function srgbChannel(value) {
  return Math.round(255 * Math.max(0, Math.min(1, Number(value))));
}
export function plainVisualColor(value) {
  if (legacyVisualColor.test(value)) return value;
  const match = /^color\(srgb\s+([\d.e+-]+)\s+([\d.e+-]+)\s+([\d.e+-]+)(?:\s*\/\s*([\d.e+-]+)(%)?)?\)$/i.exec(value);
  if (!match) return '';
  const rgb = match.slice(1, 4).map(srgbChannel);
  const alpha = Math.max(0, Math.min(1, Number(match[4] ?? 1) / (match[5] ? 100 : 1)));
  if (!rgb.every(Number.isFinite) || !Number.isFinite(alpha)) return '';
  return alpha === 1 ? `rgb(${rgb.join(', ')})` : `rgba(${rgb.join(', ')}, ${alpha})`;
}
function resolveVisualColor(raw) {
  if (legacyVisualColor.test(raw)) return raw;
  if (!visualColorProbe?.isConnected) {
    visualColorProbe = document.createElement('span');
    visualColorProbe.hidden = true;
    document.documentElement.appendChild(visualColorProbe);
  }
  visualColorProbe.style.color = '';
  visualColorProbe.style.color = raw;
  if (!visualColorProbe.style.color) return raw;
  const computed = getComputedStyle(visualColorProbe).color;
  const plain = plainVisualColor(computed);
  if (plain) return plain;
  // Convert other browser-supported spaces (e.g. Display P3) to the iframe's sRGB palette.
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d');
  if (!ctx) return raw;
  ctx.fillStyle = computed;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgba(${r}, ${g}, ${b}, ${a / 255})`;
}

function readVisualTheme() {
  const root = document.documentElement;
  const styles = typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;
  const read = (names, fallback) => {
    for (const name of names) {
      const value = styles?.getPropertyValue(name)?.trim();
      if (value) return cleanVisualCssValue(resolveVisualColor(value), fallback);
    }
    return fallback;
  };
  // The mobile app paints with its own --pm-* skin tokens (Default Dark,
  // Olympian Blue, Aether Violet, ...). The desktop tokens (--text, --brand,
  // --panel) stay at desktop defaults there, which handed inline visuals dark
  // text and a near-white accent on a navy chat. Prefer the mobile skin first.
  const mobile = !!document.body?.classList?.contains('pm-mobile-active')
    || !!document.querySelector?.('.pm-app');
  const m = (mobileNames, desktopNames) => (mobile ? [...mobileNames, ...desktopNames] : desktopNames);
  const theme = {
    // data-tone is the real brightness of the active theme (light palettes keep
    // data-theme for legacy CSS paths); fall back to data-theme when absent.
    isDark: (root.getAttribute('data-tone') || root.getAttribute('data-theme')) === 'dark',
    bg: read(m(['--pm-bg'], ['--bg', '--pm-chat-page-bg']), VISUAL_THEME_FALLBACKS.bg),
    bgSoft: read(m(['--pm-bg-soft'], ['--bg-soft']), VISUAL_THEME_FALLBACKS.bgSoft),
    surface: read(m(['--pm-surface'], ['--panel', '--composer-panel']), VISUAL_THEME_FALLBACKS.surface),
    surfaceSecondary: read(m(['--pm-surface-strong'], ['--panel-2', '--composer-bg']), VISUAL_THEME_FALLBACKS.surfaceSecondary),
    border: read(m(['--pm-border'], ['--line', '--composer-border']), VISUAL_THEME_FALLBACKS.border),
    borderStrong: read(m(['--pm-border-strong'], ['--line-strong']), VISUAL_THEME_FALLBACKS.borderStrong),
    text: read(m(['--pm-text'], ['--text', '--fg', '--composer-text']), VISUAL_THEME_FALLBACKS.text),
    muted: read(m(['--pm-muted'], ['--muted', '--composer-muted']), VISUAL_THEME_FALLBACKS.muted),
    accent: read(m(['--pm-accent'], ['--brand', '--pm-custom-accent']), VISUAL_THEME_FALLBACKS.accent),
    accentStrong: read(m(['--pm-accent-dark'], ['--brand-2']), VISUAL_THEME_FALLBACKS.accentStrong),
    success: read(['--ok'], VISUAL_THEME_FALLBACKS.success),
    warning: read(['--warn'], VISUAL_THEME_FALLBACKS.warning),
    danger: read(['--err'], VISUAL_THEME_FALLBACKS.danger),
  };
  theme.series = [theme.accent, theme.accentStrong, theme.success, theme.warning, theme.danger, theme.muted];
  theme.vars = {
    '--prom-scheme': theme.isDark ? 'dark' : 'light',
    '--prom-bg': theme.bg,
    '--prom-bg-soft': theme.bgSoft,
    '--prom-surface': theme.surface,
    '--prom-surface-secondary': theme.surfaceSecondary,
    '--prom-border': theme.border,
    '--prom-border-strong': theme.borderStrong,
    '--prom-text': theme.text,
    '--prom-muted': theme.muted,
    '--prom-accent': theme.accent,
    '--prom-accent-strong': theme.accentStrong,
    '--prom-success': theme.success,
    '--prom-warning': theme.warning,
    '--prom-danger': theme.danger,
    '--prom-series-1': theme.series[0],
    '--prom-series-2': theme.series[1],
    '--prom-series-3': theme.series[2],
    '--prom-series-4': theme.series[3],
    '--prom-series-5': theme.series[4],
    '--prom-series-6': theme.series[5],
    '--bg': theme.bg,
    '--bg-soft': theme.bgSoft,
    '--panel': theme.surface,
    '--panel-2': theme.surfaceSecondary,
    '--line': theme.border,
    '--line-strong': theme.borderStrong,
    '--text': theme.text,
    '--fg': theme.text,
    '--muted': theme.muted,
    '--brand': theme.accent,
    '--brand-2': theme.accentStrong,
    '--ok': theme.success,
    '--warn': theme.warning,
    '--err': theme.danger,
  };
  return theme;
}

function normalizeVisualTheme(input) {
  if (input && typeof input === 'object' && input.vars) return input;
  const theme = { isDark: typeof input === 'boolean' ? input : !!input?.isDark, ...VISUAL_THEME_FALLBACKS };
  theme.series = [theme.accent, theme.accentStrong, theme.success, theme.warning, theme.danger, theme.muted];
  theme.vars = Object.fromEntries([
    ['--prom-bg', theme.bg], ['--prom-bg-soft', theme.bgSoft], ['--prom-surface', theme.surface],
    ['--prom-surface-secondary', theme.surfaceSecondary], ['--prom-border', theme.border],
    ['--prom-border-strong', theme.borderStrong], ['--prom-text', theme.text], ['--prom-muted', theme.muted],
    ['--prom-accent', theme.accent], ['--prom-accent-strong', theme.accentStrong], ['--prom-success', theme.success],
    ['--prom-warning', theme.warning], ['--prom-danger', theme.danger],
    ...theme.series.map((value, index) => [`--prom-series-${index + 1}`, value]),
    ['--bg', theme.bg], ['--bg-soft', theme.bgSoft], ['--panel', theme.surface], ['--panel-2', theme.surfaceSecondary],
    ['--line', theme.border], ['--line-strong', theme.borderStrong], ['--text', theme.text], ['--fg', theme.text],
    ['--muted', theme.muted], ['--brand', theme.accent], ['--brand-2', theme.accentStrong],
    ['--ok', theme.success], ['--warn', theme.warning], ['--err', theme.danger],
  ]);
  return theme;
}

function visualThemeCss(theme) {
  const vars = theme?.vars && typeof theme.vars === 'object' ? theme.vars : {};
  return Object.entries(vars)
    .map(([name, value]) => `${name}:${cleanVisualCssValue(value, 'transparent')}`)
    .join(';');
}

export function buildVisualSrcdoc(lang, code, themeInput) {
  const theme = normalizeVisualTheme(themeInput);
  // Mermaid parses colors itself and throws on currentColor/transparent/var().
  const mc = (v, dark, light) => (!v || /^(currentColor|transparent|inherit)$/i.test(String(v).trim()) || /var\(/.test(String(v)) ? (theme.isDark ? dark : light) : resolveVisualColor(v));
  const fg = mc(theme.text, '#e6edf3', '#1f2328');
  const mermaidThemeVariables = visualScriptJson({
    background: 'transparent',
    primaryColor: mc(theme.surface, '#1b2733', '#f3f5f8'),
    primaryTextColor: fg,
    primaryBorderColor: mc(theme.borderStrong, '#4a5a6b', '#9aa7b4'),
    lineColor: mc(theme.muted, '#8b98a5', '#57606a'),
    secondaryColor: mc(theme.surfaceSecondary, '#22303d', '#e9edf2'),
    secondaryTextColor: fg,
    secondaryBorderColor: mc(theme.border, '#33424f', '#c9d1d9'),
    tertiaryColor: mc(theme.bgSoft, '#15202a', '#f6f8fa'),
    tertiaryTextColor: fg,
    tertiaryBorderColor: mc(theme.border, '#33424f', '#c9d1d9'),
    textColor: fg,
    mainBkg: mc(theme.surface, '#1b2733', '#f3f5f8'),
    nodeBorder: mc(theme.borderStrong, '#4a5a6b', '#9aa7b4'),
    clusterBkg: mc(theme.surfaceSecondary, '#22303d', '#e9edf2'),
    clusterBorder: mc(theme.border, '#33424f', '#c9d1d9'),
    edgeLabelBackground: 'transparent',
  });
  const chartTheme = visualScriptJson({ text: theme.text, muted: theme.muted, border: theme.border, series: theme.series });
  const sharedStyles = `:root{${visualThemeCss(theme)}color-scheme:${theme.isDark ? 'dark' : 'light'}}*{margin:0;padding:0;box-sizing:border-box}html,body{background:transparent!important;color:var(--prom-text);color-scheme:${theme.isDark ? 'dark' : 'light'};max-width:100%;overflow-x:hidden}body{min-height:0;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}`;

  if (lang === 'chart') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<script src="/vendor/chart/chart.umd.js"><\/script>
<style>${sharedStyles}body{display:flex;align-items:center;justify-content:center;min-height:220px;padding:8px}canvas{width:100%!important;max-width:100%;max-height:100%}<\/style>
</head><body><canvas id="c"></canvas>
<script>try{const visualTheme=${chartTheme};Chart.defaults.color=visualTheme.text;Chart.defaults.borderColor=visualTheme.border;const cfg=(${code});
// Chat fences can put Chart.js data and title at the top level.
if (!cfg.data && Array.isArray(cfg.datasets)) cfg.data = { labels: cfg.labels, datasets: cfg.datasets };
const datasets = cfg.data?.datasets;
if (!Array.isArray(datasets) || !datasets.length) throw new Error('Chart has no datasets.');
cfg.options ||= {};
cfg.options.responsive = true;
if (cfg.title && cfg.options.plugins !== false) {
  cfg.options.plugins ||= {};
  cfg.options.plugins.title ??= { display: true, text: cfg.title };
}
datasets.forEach((dataset,index)=>{const color=visualTheme.series[index%visualTheme.series.length];if(!dataset.backgroundColor)dataset.backgroundColor=color;if(!dataset.borderColor)dataset.borderColor=color;});const chart=new Chart(document.getElementById('c'),cfg);window.addEventListener('prometheus:visual-theme-change',(event)=>{const next=event.detail||{};if(next.text)Chart.defaults.color=next.text;if(next.border)Chart.defaults.borderColor=next.border;chart.update('none');});}catch(e){document.body.innerHTML='<pre style="color:var(--prom-danger);padding:8px;font-size:11px;white-space:pre-wrap">'+e.message+'<\\/pre>';}<\/script>
<\/body><\/html>`;
  }
  if (lang === 'svg') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>${sharedStyles}body{padding:0}.sv-shell{position:relative;min-height:200px;height:200px;overflow:hidden;background:transparent}.sv-viewport{position:absolute;inset:0;cursor:grab;touch-action:none;user-select:none}.sv-viewport.dragging{cursor:grabbing}.sv-stage{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}.sv-stage svg{max-width:none!important;height:auto;display:block}.sv-controls{position:absolute;top:10px;right:10px;display:flex;gap:6px;z-index:5;opacity:0;transform:translateY(-4px);pointer-events:none;transition:opacity .2s ease,transform .2s ease}.sv-shell:hover .sv-controls,.sv-shell:focus-within .sv-controls{opacity:1;transform:translateY(0);pointer-events:auto}.sv-btn{border:1px solid var(--prom-border);background:var(--prom-surface);color:var(--prom-text);border-radius:8px;padding:4px 9px;font-weight:700;font-size:12px;line-height:1;cursor:pointer;backdrop-filter:blur(2px)}.sv-btn:hover{filter:brightness(1.08)}.sv-hint{position:absolute;left:10px;bottom:10px;font-size:11px;color:var(--prom-muted);opacity:0;transform:translateY(4px);background:var(--prom-surface);border:1px solid var(--prom-border);border-radius:999px;padding:4px 9px;pointer-events:none;transition:opacity .2s ease,transform .2s ease}.sv-shell:hover .sv-hint,.sv-shell:focus-within .sv-hint{opacity:.82;transform:translateY(0)}<\/style>
<\/head><body>
<div class="sv-shell">
  <div class="sv-controls">
    <button class="sv-btn" id="sv-out" type="button">-<\/button>
    <button class="sv-btn" id="sv-in" type="button">+<\/button>
    <button class="sv-btn" id="sv-reset" type="button">Reset<\/button>
  <\/div>
  <div class="sv-viewport" id="sv-vp">
    <div class="sv-stage" id="sv-stage">${code}<\/div>
  <\/div>
  <div class="sv-hint">Pinch to zoom · Drag to pan<\/div>
<\/div>
<script>
(function(){
  const viewport=document.getElementById('sv-vp');
  const stage=document.getElementById('sv-stage');
  const clamp=(v,lo,hi)=>Math.min(hi,Math.max(lo,v));
  let scale=1,tx=0,ty=0,minScale=0.2,maxScale=8;

  function applyTransform(){stage.style.transform='translate('+tx+'px,'+ty+'px) scale('+scale+')';}

  function normalizeSvgSize(){
    const svg=stage.querySelector('svg');if(!svg)return;
    const vb=svg.viewBox&&svg.viewBox.baseVal?svg.viewBox.baseVal:null;
    if(!vb||!vb.width||!vb.height)return;
    const rawW=String(svg.getAttribute('width')||''),rawH=String(svg.getAttribute('height')||'');
    if(!rawW||rawW.includes('%'))svg.setAttribute('width',String(vb.width));
    if(!rawH||rawH.includes('%'))svg.setAttribute('height',String(vb.height));
  }

  function svgBounds(){
    const svg=stage.querySelector('svg');
    if(!svg)return null;
    const w=Number(svg.getAttribute('width'))||(svg.viewBox&&svg.viewBox.baseVal?svg.viewBox.baseVal.width:0)||svg.getBoundingClientRect().width;
    const h=Number(svg.getAttribute('height'))||(svg.viewBox&&svg.viewBox.baseVal?svg.viewBox.baseVal.height:0)||svg.getBoundingClientRect().height;
    if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)return null;
    return{width:w,height:h};
  }

  function fitToViewport(){
    const b=svgBounds();if(!b)return;
    const vw=Math.max(1,viewport.clientWidth),vh=Math.max(1,viewport.clientHeight),pad=28;
    const fit=Math.min((vw-pad)/b.width,(vh-pad)/b.height);
    scale=clamp(Number.isFinite(fit)&&fit>0?fit:1,0.15,2.4);
    minScale=Math.max(0.1,scale*0.35);maxScale=Math.max(2.5,scale*12);
    tx=(vw-b.width*scale)/2;ty=(vh-b.height*scale)/2;applyTransform();
  }

  function zoomAt(ns,cx,cy){
    const ts=clamp(ns,minScale,maxScale);
    if(Math.abs(ts-scale)<0.0001)return;
    const r=viewport.getBoundingClientRect();
    const ox=cx-r.left,oy=cy-r.top;
    const wx=(ox-tx)/scale,wy=(oy-ty)/scale;
    scale=ts;tx=ox-wx*scale;ty=oy-wy*scale;applyTransform();
  }

  viewport.addEventListener('wheel',(e)=>{e.preventDefault();zoomAt(scale*(e.deltaY>0?0.9:1.1),e.clientX,e.clientY);},{passive:false});

  const ptrs=new Map();let lpd=0,lpmx=0,lpmy=0;
  viewport.addEventListener('pointerdown',(e)=>{
    ptrs.set(e.pointerId,{x:e.clientX,y:e.clientY});viewport.setPointerCapture(e.pointerId);
    if(ptrs.size===1)viewport.classList.add('dragging');
    if(ptrs.size===2){
      viewport.classList.remove('dragging');
      const[a,b]=[...ptrs.values()];const dx=b.x-a.x,dy=b.y-a.y;
      lpd=Math.sqrt(dx*dx+dy*dy);lpmx=(a.x+b.x)/2;lpmy=(a.y+b.y)/2;
    }
  });
  viewport.addEventListener('pointermove',(e)=>{
    if(!ptrs.has(e.pointerId))return;
    const old=ptrs.get(e.pointerId);ptrs.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if(ptrs.size===2){
      const[a,b]=[...ptrs.values()];const dx=b.x-a.x,dy=b.y-a.y;
      const d=Math.sqrt(dx*dx+dy*dy),mx=(a.x+b.x)/2,my=(a.y+b.y)/2;
      if(lpd>0){zoomAt(scale*(d/lpd),mx,my);tx+=mx-lpmx;ty+=my-lpmy;applyTransform();}
      lpd=d;lpmx=mx;lpmy=my;
    }else if(ptrs.size===1){tx+=e.clientX-old.x;ty+=e.clientY-old.y;applyTransform();}
  });
  function onUp(e){
    ptrs.delete(e.pointerId);
    if(viewport.hasPointerCapture(e.pointerId))viewport.releasePointerCapture(e.pointerId);
    if(ptrs.size===0)viewport.classList.remove('dragging');
    if(ptrs.size<2)lpd=0;
  }
  viewport.addEventListener('pointerup',onUp);viewport.addEventListener('pointercancel',onUp);

  document.getElementById('sv-in').addEventListener('click',()=>{const r=viewport.getBoundingClientRect();zoomAt(scale*1.18,r.left+r.width/2,r.top+r.height/2);});
  document.getElementById('sv-out').addEventListener('click',()=>{const r=viewport.getBoundingClientRect();zoomAt(scale/1.18,r.left+r.width/2,r.top+r.height/2);});
  document.getElementById('sv-reset').addEventListener('click',fitToViewport);
  window.addEventListener('resize',fitToViewport);
  requestAnimationFrame(()=>{normalizeSvgSize();fitToViewport();setTimeout(fitToViewport,80);});
})();
<\/script>
<\/body><\/html>`;
  }
  if (lang === 'mermaid') {
    // Measure hidden charts in SVG units, independent of pan/pinch zoom.
    // The resize bridge must not feed iframe height back into its own sizing.
    return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<script src="/vendor/mermaid/mermaid.min.js"><\/script>
<style>${sharedStyles}body{padding:0}.mm-shell{position:relative;min-height:200px;height:200px;overflow:hidden;background:transparent}.mm-viewport{position:absolute;inset:0;cursor:grab;touch-action:none;user-select:none}.mm-viewport.dragging{cursor:grabbing}.mm-stage{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}.mermaid svg{max-width:none!important;height:auto;background:transparent!important}.mermaid{background:transparent!important}.mm-controls{position:absolute;top:10px;right:10px;display:flex;gap:6px;z-index:5;opacity:0;transform:translateY(-4px);pointer-events:none;transition:opacity .2s ease,transform .2s ease}.mm-shell:hover .mm-controls{opacity:1;transform:translateY(0);pointer-events:auto}.mm-btn{border:1px solid var(--prom-border);background:var(--prom-surface);color:var(--prom-text);border-radius:8px;padding:4px 9px;font-weight:700;font-size:12px;line-height:1;cursor:pointer;backdrop-filter:blur(2px)}.mm-btn:hover{filter:brightness(1.08)}.mm-hint{position:absolute;left:10px;bottom:10px;font-size:11px;color:var(--prom-muted);opacity:0;transform:translateY(4px);background:var(--prom-surface);border:1px solid var(--prom-border);border-radius:999px;padding:4px 9px;pointer-events:none;transition:opacity .2s ease,transform .2s ease}.mm-shell:hover .mm-hint{opacity:.82;transform:translateY(0)}<\/style>
<\/head><body>
<div class="mm-shell">
  <div class="mm-controls">
    <button class="mm-btn" id="mm-zoom-out" type="button">-<\/button>
    <button class="mm-btn" id="mm-zoom-in" type="button">+<\/button>
    <button class="mm-btn" id="mm-reset" type="button">Reset<\/button>
  <\/div>
  <div class="mm-viewport" id="mm-viewport">
    <div class="mm-stage" id="mm-stage">
      <div class="mermaid" id="mm-graph">${code.replace(/</g, '&lt;').replace(/>/g, '&gt;')}<\/div>
    <\/div>
  <\/div>
  <div class="mm-hint">Pinch to zoom · Drag to pan<\/div>
<\/div>
<script>
(function(){
  const viewport = document.getElementById('mm-viewport');
  const stage = document.getElementById('mm-stage');
  const graphEl = document.getElementById('mm-graph');
  const shell = viewport.parentElement;
  const mermaidSource = graphEl.textContent || '';
  const baseMermaidThemeVariables = ${mermaidThemeVariables};
  const zoomInBtn = document.getElementById('mm-zoom-in');
  const zoomOutBtn = document.getElementById('mm-zoom-out');
  const resetBtn = document.getElementById('mm-reset');
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let minScale = 0.2;
  let maxScale = 8;
  function applyTransform() {
    stage.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
  }

  function normalizeSvgSize() {
    const svg = stage.querySelector('svg');
    const vb = svg && svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal : null;
    if (!svg || !vb) return;
    const box = svg.getBBox();
    if (box.width && box.height && (box.width > vb.width + 1 || box.height > vb.height + 1)) {
      svg.setAttribute('viewBox', [box.x - 8, box.y - 8, box.width + 16, box.height + 16].join(' '));
    }
    if (!vb.width || !vb.height) return;
    svg.setAttribute('width', String(vb.width));
    svg.setAttribute('height', String(vb.height));
    svg.style.display = 'block';
  }

  function graphBounds() {
    const svg = stage.querySelector('svg');
    if (!svg) return null;
    const width = Number(svg.getAttribute('width')) || (svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal.width : 0) || svg.getBoundingClientRect().width;
    const height = Number(svg.getAttribute('height')) || (svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal.height : 0) || svg.getBoundingClientRect().height;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
  }

  function fitToViewport() {
    const vw = viewport.clientWidth;
    if (!vw) return;
    normalizeSvgSize();
    const bounds = graphBounds();
    if (!bounds) return;
    const padding = 28;
    const natural = bounds.height * Math.min(1, (vw - padding) / bounds.width);
    shell.style.height = clamp(Math.ceil(natural + padding), 220, 760) + 'px';
    const vh = viewport.clientHeight;
    const fitScale = Math.min((vw - padding) / bounds.width, (vh - padding) / bounds.height);
    scale = fitScale > 0 ? Math.min(fitScale, 1.25) : 1;
    minScale = scale * 0.35;
    maxScale = Math.max(2.5, scale * 12);
    tx = (vw - bounds.width * scale) / 2;
    ty = (vh - bounds.height * scale) / 2;
    applyTransform();
  }

  function zoomAt(nextScale, clientX, clientY) {
    const targetScale = clamp(nextScale, minScale, maxScale);
    if (Math.abs(targetScale - scale) < 0.0001) return;
    const rect = viewport.getBoundingClientRect();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    const worldX = (cx - tx) / scale;
    const worldY = (cy - ty) / scale;
    scale = targetScale;
    tx = cx - worldX * scale;
    ty = cy - worldY * scale;
    applyTransform();
  }

  viewport.addEventListener('wheel', (event) => {
    event.preventDefault();
    const direction = event.deltaY > 0 ? 0.9 : 1.1;
    zoomAt(scale * direction, event.clientX, event.clientY);
  }, { passive: false });

  const ptrs = new Map();
  let lpd = 0, lpmx = 0, lpmy = 0;

  viewport.addEventListener('pointerdown', (event) => {
    ptrs.set(event.pointerId, { x: event.clientX, y: event.clientY });
    viewport.setPointerCapture(event.pointerId);
    if (ptrs.size === 1) viewport.classList.add('dragging');
    if (ptrs.size === 2) {
      viewport.classList.remove('dragging');
      const [a, b] = [...ptrs.values()];
      const dx = b.x - a.x, dy = b.y - a.y;
      lpd = Math.sqrt(dx * dx + dy * dy);
      lpmx = (a.x + b.x) / 2; lpmy = (a.y + b.y) / 2;
    }
  });

  viewport.addEventListener('pointermove', (event) => {
    if (!ptrs.has(event.pointerId)) return;
    const old = ptrs.get(event.pointerId);
    ptrs.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if (lpd > 0) { zoomAt(scale * (d / lpd), mx, my); tx += mx - lpmx; ty += my - lpmy; applyTransform(); }
      lpd = d; lpmx = mx; lpmy = my;
    } else if (ptrs.size === 1) {
      tx += event.clientX - old.x; ty += event.clientY - old.y; applyTransform();
    }
  });

  function onPointerUp(event) {
    ptrs.delete(event.pointerId);
    if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
    if (ptrs.size === 0) viewport.classList.remove('dragging');
    if (ptrs.size < 2) lpd = 0;
  }
  viewport.addEventListener('pointerup', onPointerUp);
  viewport.addEventListener('pointercancel', onPointerUp);

  zoomInBtn.addEventListener('click', () => {
    const rect = viewport.getBoundingClientRect();
    zoomAt(scale * 1.18, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });

  zoomOutBtn.addEventListener('click', () => {
    const rect = viewport.getBoundingClientRect();
    zoomAt(scale / 1.18, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });

  resetBtn.addEventListener('click', fitToViewport);
  window.addEventListener('resize', fitToViewport);

  function showRenderError(err) {
    viewport.style.touchAction = 'auto';
    const msg = err && err.message ? err.message : String(err || 'Mermaid render failed');
    stage.innerHTML = '<pre style="color:var(--prom-danger);padding:12px;font-size:11px;white-space:pre-wrap">Mermaid render error: ' + msg + '<\/pre>';
  }

  function resolveMermaid() {
    return new Promise((resolve, reject) => {
      if (window.mermaid) return resolve(window.mermaid);
      try {
        if (window.parent && window.parent.mermaid) return resolve(window.parent.mermaid);
      } catch {}
      let waited = 0;
      const timer = setInterval(() => {
        if (window.mermaid) {
          clearInterval(timer);
          resolve(window.mermaid);
          return;
        }
        try {
          if (window.parent && window.parent.mermaid) {
            clearInterval(timer);
            resolve(window.parent.mermaid);
            return;
          }
        } catch {}
        waited += 50;
        if (waited >= 3000) {
          clearInterval(timer);
          reject(new Error('Mermaid library unavailable'));
        }
      }, 50);
    });
  }

  resolveMermaid()
    .then((mm) => {
      mm.initialize({startOnLoad:false,theme:'base',securityLevel:'strict',htmlLabels:false,themeVariables:baseMermaidThemeVariables});
      const run = mm.run
        ? mm.run({ querySelector: '#mm-graph' })
        : Promise.resolve(mm.init(undefined, graphEl));
      window.addEventListener('prometheus:visual-theme-change',(event)=>{
        const next=event.detail||{};
        graphEl.removeAttribute('data-processed');
        graphEl.textContent=mermaidSource;
        mm.initialize({startOnLoad:false,theme:'base',securityLevel:'strict',htmlLabels:false,themeVariables:Object.assign({},baseMermaidThemeVariables,{
          primaryColor:next.surface||baseMermaidThemeVariables.primaryColor,
          primaryTextColor:next.text||baseMermaidThemeVariables.primaryTextColor,
          primaryBorderColor:next.borderStrong||baseMermaidThemeVariables.primaryBorderColor,
          lineColor:next.muted||baseMermaidThemeVariables.lineColor,
          secondaryColor:next.surfaceSecondary||baseMermaidThemeVariables.secondaryColor,
          secondaryTextColor:next.text||baseMermaidThemeVariables.secondaryTextColor,
          secondaryBorderColor:next.border||baseMermaidThemeVariables.secondaryBorderColor,
          tertiaryColor:next.bgSoft||baseMermaidThemeVariables.tertiaryColor,
          tertiaryTextColor:next.text||baseMermaidThemeVariables.tertiaryTextColor,
          tertiaryBorderColor:next.border||baseMermaidThemeVariables.tertiaryBorderColor,
          textColor:next.text||baseMermaidThemeVariables.textColor,
          mainBkg:next.surface||baseMermaidThemeVariables.mainBkg,
          nodeBorder:next.borderStrong||baseMermaidThemeVariables.nodeBorder,
          clusterBkg:next.surfaceSecondary||baseMermaidThemeVariables.clusterBkg,
          clusterBorder:next.border||baseMermaidThemeVariables.clusterBorder,
        })});
        const rerun=mm.run?mm.run({querySelector:'#mm-graph'}):Promise.resolve(mm.init(undefined,graphEl));
        Promise.resolve(rerun).then(fitToViewport).catch(showRenderError);
      });
      return Promise.resolve(run);
    })
    .then(() => {
      if (!stage.querySelector('svg')) throw new Error('No SVG output');
      requestAnimationFrame(fitToViewport);
      document.fonts?.ready.then(fitToViewport);
    })
    .catch(showRenderError);
})();
<\/script>
<\/body><\/html>`;
  }
  // html block. The Prometheus Viz Kit (window.ui / window.PV) is preloaded so
  // generated visuals get KPI strips, annotated charts, heatmaps, treemaps,
  // tabs, tooltips, number formatting and design-variant compare for free.
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${sharedStyles}body{font-family:inherit;color:var(--prom-text);min-height:0;width:100%;overflow-x:hidden}<\/style>
<script src="/vendor/prom-viz/prom-viz.js?v=${PROM_VIZ_VERSION}"><\/script>
<\/head><body>${code}<\/body><\/html>`;
}

function escapeAttr(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function visualScriptJson(value) {
  return JSON.stringify(value == null ? null : value).replace(/</g, '\\u003c');
}

function injectVisualResizeBridge(srcdoc, options = {}) {
  const visualId = String(options.visualId || '');
  const initialState = options.state && typeof options.state === 'object' ? options.state : {};
  const bridge = `<script>(function(){
var visualId=${visualScriptJson(visualId)},last=0,state=${visualScriptJson(initialState)}||{};
function post(type,extra){try{parent.postMessage(Object.assign({type:type,visualId:visualId},extra||{}),'*')}catch(e){}}
function send(){try{var d=document.documentElement,b=document.body;var viewport=Math.max(120,window.innerHeight||0);var measured=Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0,d?d.offsetHeight:0,b?b.offsetHeight:0);var h=measured<=viewport+24?viewport:measured;h=Math.min(10000,Math.max(120,h));if(Math.abs(h-last)>1){last=h;post('prometheus:visual-resize',{height:h})}}catch(e){}}
function keyFor(el,index){return el.getAttribute('data-state-key')||el.id||el.name||('control-'+index)}
function captureControls(){var controls={};document.querySelectorAll('input,select,textarea').forEach(function(el,index){var key=keyFor(el,index);controls[key]={value:el.value};if(el.type==='checkbox'||el.type==='radio')controls[key].checked=!!el.checked});var details={};document.querySelectorAll('details').forEach(function(el,index){details[el.id||('details-'+index)]=!!el.open});state=Object.assign({},state,{controls:controls,details:details});if(window.openai)window.openai.widgetState=state;post('prometheus:visual-state',{state:state});return state}
function restoreControls(){var controls=state&&state.controls||{};document.querySelectorAll('input,select,textarea').forEach(function(el,index){var saved=controls[keyFor(el,index)];if(!saved)return;if(Object.prototype.hasOwnProperty.call(saved,'value'))el.value=saved.value;if(Object.prototype.hasOwnProperty.call(saved,'checked'))el.checked=!!saved.checked});var details=state&&state.details||{};document.querySelectorAll('details').forEach(function(el,index){var key=el.id||('details-'+index);if(Object.prototype.hasOwnProperty.call(details,key))el.open=!!details[key]})}
function applyTheme(theme){try{if(!theme||typeof theme!=='object')return;var vars=theme.vars||{};Object.keys(vars).forEach(function(name){if(/^--[a-z0-9-]+$/i.test(name))document.documentElement.style.setProperty(name,String(vars[name]||''))});window.dispatchEvent(new CustomEvent('prometheus:visual-theme-change',{detail:theme}));send()}catch(e){}}
window.addEventListener('message',function(event){var data=event&&event.data;if(!data||data.type!=='prometheus:visual-theme'||String(data.visualId||'')!==String(visualId))return;applyTheme(data.theme)});
window.prometheusVisual={id:visualId,getState:function(){return state},setState:function(next){state=next&&typeof next==='object'?next:{};restoreControls();if(window.openai)window.openai.widgetState=state;post('prometheus:visual-state',{state:state});send()},sendFollowUpMessage:function(input){post('prometheus:visual-followup',{prompt:String(input&&input.prompt||''),title:String(input&&input.title||'')})},insertPrompt:function(input){post('prometheus:visual-insert',{prompt:String(input&&input.prompt||'').slice(0,8000),send:!!(input&&input.send)})},download:function(input){post('prometheus:visual-download',{name:String(input&&input.name||'visual.png').slice(0,120),dataUrl:String(input&&input.dataUrl||''),mime:String(input&&input.mime||'')})}};
window.openai=window.openai||{};window.openai.widgetState=state;window.openai.setWidgetState=function(next){window.prometheusVisual.setState(next)};window.openai.sendFollowUpMessage=function(input){window.prometheusVisual.sendFollowUpMessage(input);return Promise.resolve()};
restoreControls();document.addEventListener('input',captureControls,true);document.addEventListener('change',captureControls,true);document.addEventListener('toggle',captureControls,true);
if('ResizeObserver'in window){var ro=new ResizeObserver(send);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body)}addEventListener('load',function(){restoreControls();send();post('prometheus:visual-ready')});
var errs=0;
addEventListener('error',function(e){
  var message=String(e.message||'Script error').slice(0,240);
  function report(){if(errs++<3)post('prometheus:visual-error',{message:message})}
  if(${options.lang === 'mermaid'} && !e.error && /^Script error[.]?$/.test(message)){
    setTimeout(function(){if(!document.querySelector('#mm-graph svg, #mm-stage pre'))report()},3000);
  }else report();
});
addEventListener('unhandledrejection',function(e){if(errs++>2)return;post('prometheus:visual-error',{message:String(e&&e.reason&&e.reason.message||e&&e.reason||'Unhandled promise rejection').slice(0,240)})});setTimeout(send,50);setTimeout(send,250);setTimeout(send,1000)})();<\/script>`;
  const html = String(srcdoc || '');
  return /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, (head) => `${head}${bridge}`) : `${bridge}${html}`;
}

function installVisualMessageBridge() {
  if (window.__PROM_VISUAL_MESSAGE_BRIDGE_INSTALLED__) return;
  window.__PROM_VISUAL_MESSAGE_BRIDGE_INSTALLED__ = true;
  const broadcastTheme = () => {
    const theme = readVisualTheme();
    document.querySelectorAll('iframe[data-prom-visual="true"]').forEach((frame) => {
      // The document inside the iframe only answers to the id baked into its
      // srcdoc. A reused frame can carry a newer canonical data-visual-id.
      const visualId = visualBridgeId(frame);
      if (!visualId || !frame.contentWindow) return;
      try {
        frame.contentWindow.postMessage({ type: 'prometheus:visual-theme', visualId, theme }, '*');
      } catch {}
    });
  };
  // Expand / collapse a visual to a full-viewport overlay without reloading
  // the iframe (moving it in the DOM would reset its state).
  const collapseExpanded = () => {
    document.querySelectorAll('.visual-block.visual-block--expanded').forEach((block) => {
      block.classList.remove('visual-block--expanded');
      document.documentElement.classList.remove('prom-visual-expanded-open');
      const btn = block.querySelector('[data-visual-expand]');
      if (btn) { btn.setAttribute('title', 'Expand visual'); btn.setAttribute('aria-label', 'Expand visual'); }
    });
  };
  document.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('[data-visual-expand]');
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const block = btn.closest('.visual-block');
    if (!block) return;
    if (block.classList.contains('visual-block--expanded')) { collapseExpanded(); return; }
    collapseExpanded();
    block.classList.add('visual-block--expanded');
    document.documentElement.classList.add('prom-visual-expanded-open');
    btn.setAttribute('title', 'Close expanded visual');
    btn.setAttribute('aria-label', 'Close expanded visual');
  }, true);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') collapseExpanded(); });
  document.addEventListener('prom-theme-change', () => setTimeout(broadcastTheme, 0));
  document.addEventListener('prom-appearance-change', () => setTimeout(broadcastTheme, 0));
  window.addEventListener('message', (event) => {
    const data = event?.data;
    if (!data || !String(data.type || '').startsWith('prometheus:visual-')) return;
    const frame = Array.from(document.querySelectorAll('iframe[data-prom-visual="true"]'))
      .find((candidate) => candidate.contentWindow === event.source);
    if (!frame) return;
    // Accept the id baked into the frame's document (bridge id) and report the
    // frame's canonical id, so a streamed frame kept alive after the turn is
    // committed keeps resizing and saves state to the persisted artifact.
    const visualId = String(frame.getAttribute('data-visual-id') || '');
    const incomingId = String(data.visualId || '');
    if (incomingId !== visualId && incomingId !== visualBridgeId(frame)) return;
    if (data.type === 'prometheus:visual-resize') {
      const height = Number(data.height);
      if (!Number.isFinite(height)) return;
      // Do not add padding here. Several visual documents intentionally use
      // html/body { height: 100% }; adding even one pixel creates a resize
      // feedback loop where the iframe reports its newly enlarged viewport
      // forever (especially visible in iOS Safari as a giant blank canvas).
      const bounded = Math.min(10000, Math.max(120, Math.ceil(height)));
      const current = Math.ceil(frame.getBoundingClientRect().height || 0);
      if (Math.abs(current - bounded) <= 1) return;
      frame.style.height = `${bounded}px`;
      frame.style.minHeight = `${bounded}px`;
      return;
    }
    if (data.type === 'prometheus:visual-state' && data.state && typeof data.state === 'object') {
      window.dispatchEvent(new CustomEvent('prometheus:visual-state-change', { detail: { visualId, state: data.state } }));
      return;
    }
    if (data.type === 'prometheus:visual-error') {
      // A crashed mini-app gets one "Ask Prom to fix it" pill under it (handled
      // by the cards runtime's delegated data-pc-act="send" listener).
      const host = frame.closest('.visual-block') || frame;
      if (host.nextElementSibling?.classList?.contains('pc-visual-error')) return;
      const message = String(data.message || 'Script error').slice(0, 240);
      const pill = document.createElement('div');
      pill.className = 'pc-visual-error';
      pill.setAttribute('data-visual-adornment', 'error');
      const label = document.createElement('span');
      label.textContent = `This visual hit an error: ${message}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pc-chip';
      btn.setAttribute('data-pc-act', 'send');
      btn.setAttribute('data-prompt', `The interactive visual you made crashed with: ${message}. Please fix it and resend the whole visual.`);
      btn.textContent = 'Ask Prom to fix it';
      pill.append(label, btn);
      host.insertAdjacentElement('afterend', pill);
      return;
    }
    if (data.type === 'prometheus:visual-followup' && data.prompt) {
      const detail = { visualId, prompt: String(data.prompt).slice(0, 8000), title: String(data.title || '') };
      const evt = new CustomEvent('prometheus:visual-followup', { detail, cancelable: true });
      // Nothing used to consume this event, so ui.ask / ui.compare "Pick this" never reached the chat.
      if (window.dispatchEvent(evt)) sendVisualPromptToChat(detail.prompt);
      return;
    }
    if (data.type === 'prometheus:visual-insert' && data.prompt) {
      const prompt = String(data.prompt).slice(0, 8000);
      if (data.send) sendVisualPromptToChat(prompt); else insertVisualPromptIntoComposer(prompt);
      return;
    }
    if (data.type === 'prometheus:visual-download' && data.dataUrl) {
      downloadVisualExport(String(data.name || 'visual.png'), String(data.dataUrl), String(data.mime || ''));
    }
  });
}

function sendVisualPromptToChat(prompt) {
  const text = String(prompt || '').trim();
  if (!text) return false;
  try {
    if (typeof window.__pmMobileSendMessage === 'function') { window.__pmMobileSendMessage(text); return true; }
    if (typeof window.sendChat === 'function') { window.sendChat(text); return true; }
  } catch (error) {
    console.warn('[visual] follow-up send failed', error);
  }
  return insertVisualPromptIntoComposer(text);
}

// Tap-to-ask: drop the data point into the composer (append, don't clobber a draft) and focus it.
function insertVisualPromptIntoComposer(prompt) {
  const text = String(prompt || '').trim();
  if (!text) return false;
  const input = document.getElementById('pm-composer-input')
    || document.getElementById('chat-input')
    || document.querySelector('textarea[data-chat-input]');
  if (!input) return false;
  const current = String(input.value || '');
  input.value = current.trim() ? `${current.replace(/\s+$/, '')}\n${text}` : text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  try { input.focus({ preventScroll: true }); input.setSelectionRange(input.value.length, input.value.length); } catch {}
  return true;
}

function downloadVisualExport(name, dataUrl, mime) {
  if (!/^data:(image\/(png|svg\+xml)|text\/csv)[;,]/i.test(dataUrl)) return;
  const safeName = String(name || 'visual').replace(/[^\w.-]+/g, '-').slice(0, 120) || 'visual';
  const viaAnchor = () => {
    const a = document.createElement('a');
    a.href = dataUrl; a.download = safeName; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
  };
  const mobile = document.body?.classList?.contains('pm-mobile') || /iPhone|iPad|Android/i.test(navigator.userAgent || '');
  if (mobile && navigator.canShare && typeof File === 'function') {
    fetch(dataUrl).then((r) => r.blob()).then((blob) => {
      const file = new File([blob], safeName, { type: mime || blob.type });
      if (navigator.canShare({ files: [file] })) return navigator.share({ files: [file], title: safeName });
      viaAnchor();
      return undefined;
    }).catch((err) => { if (err?.name !== 'AbortError') viaAnchor(); });
    return;
  }
  viaAnchor();
}

function visualBridgeId(frame) {
  return String(frame?.getAttribute?.('data-visual-bridge-id') || frame?.getAttribute?.('data-visual-id') || '');
}

// A visual iframe is "the same visual" when its renderer + source match. The
// id is deliberately not part of the key: a streamed visual is built with a
// local fallback id and the committed message carries the server artifact id
// for the exact same source. Keying on the id remounted every visual at the
// end of every turn (blank flash, collapse to min-height, Viz Kit replay).
// The hash lives on the iframe itself so a wrapper whose attributes were
// already synced cannot make a changed source look unchanged.
function visualIframeReuseKey(frame) {
  if (!frame?.getAttribute) return '';
  const hash = String(frame.getAttribute('data-visual-hash') || '').trim();
  if (hash) return `frame:${hash}`;
  const wrapper = frame.closest?.('.visual-block');
  const visualId = String(frame.getAttribute('data-visual-id') || '').trim();
  if (!visualId) return '';
  return 'frame:' + [
    visualId,
    String(frame.getAttribute('data-visual-version') || '1'),
    String(wrapper?.getAttribute('data-vis-lang') || ''),
    String(wrapper?.getAttribute('data-vis-code') || ''),
  ].join('\u0000');
}

// Keep the live browsing context but adopt the next render's identity
// (canonical artifact id/version, element id). The bridge id stays: it is the
// id the running document posts with.
function syncReusedVisualFrame(current, next) {
  if (!current.hasAttribute('data-visual-bridge-id')) {
    current.setAttribute('data-visual-bridge-id', String(current.getAttribute('data-visual-id') || ''));
  }
  for (const name of ['id', 'data-visual-id', 'data-visual-version', 'data-visual-hash']) {
    const value = next.getAttribute(name);
    if (value == null) continue;
    if (current.getAttribute(name) !== value) current.setAttribute(name, value);
  }
}

export function visualContentSignature(node) {
  if (!node?.querySelectorAll) return [];
  const frames = node.matches?.('iframe[data-prom-visual="true"]')
    ? [node]
    : Array.from(node.querySelectorAll('iframe[data-prom-visual="true"]'));
  return frames.map(visualIframeReuseKey);
}

// Row-level adoption: when a timeline row disappears and a differently keyed
// row with the same interactive visuals appears (the live streaming bubble
// becoming the committed message), morph the old row instead of replacing it.
export function canAdoptVisualRow(current, next) {
  const currentKeys = visualContentSignature(current);
  if (!currentKeys.length) return false;
  const nextKeys = visualContentSignature(next);
  return currentKeys.length === nextKeys.length
    && currentKeys.every((key, index) => !!key && key === nextKeys[index]);
}

// Desktop timeline reconcile options: the live streaming row is transient and
// its committed successor adopts it, so visuals stay mounted at turn end.
export const visualRowAdoption = Object.freeze({
  adoptRow: canAdoptVisualRow,
  isTransientRow: (node) => String(node?.getAttribute?.('data-chat-row-key') || '').startsWith('live:'),
});

// Live-only wrappers (marked data-visual-transparent) that sit between a row
// and its answer. When the committed row no longer has them, they cannot be
// removed without detaching (and reloading) the iframe inside, so they become
// layout-neutral carriers instead.
function isVisualCarrier(node) {
  return node?.nodeType === 1
    && (node.hasAttribute('data-visual-transparent') || node.hasAttribute('data-visual-carrier'));
}

function neutralizeVisualCarrier(node) {
  if (node.hasAttribute('data-visual-carrier') && node.attributes.length === 2) return;
  Array.from(node.attributes).forEach((attribute) => node.removeAttribute(attribute.name));
  node.setAttribute('data-visual-carrier', '1');
  node.setAttribute('style', 'display:contents');
}

// Host-inserted siblings of a visual (error pill, mobile save row). They are
// not part of the rendered markup, so a patch must not delete them while
// their visual is still mounted.
function isVisualAdornment(node) {
  return node?.nodeType === 1 && node.hasAttribute('data-visual-adornment');
}

function pruneOrphanVisualAdornments(parent) {
  Array.from(parent?.children || []).forEach((node) => {
    if (!isVisualAdornment(node)) return;
    let previous = node.previousElementSibling;
    while (previous && isVisualAdornment(previous)) previous = previous.previousElementSibling;
    if (!previous?.classList?.contains('visual-block')) node.remove();
  });
}

const liveCardSelector = '.chat-question-card[data-question-id], .chat-approval-card[data-approval-id]';
function liveCardKey(node) {
  return node?.matches?.(liveCardSelector)
    ? `card:${node.dataset.questionId ? 'q:' + node.dataset.questionId : 'a:' + node.dataset.approvalId}` : '';
}

function visualKeyForNode(node) {
  if (!node?.querySelector && !node?.matches) return '';
  if (isVisualAdornment(node)) return '';
  const frame = node.matches?.('iframe[data-prom-visual="true"]')
    ? node
    : node.querySelector?.('iframe[data-prom-visual="true"]');
  if (frame) return visualIframeReuseKey(frame);
  const cardKey = liveCardKey(node) || liveCardKey(node.querySelector?.(liveCardSelector));
  if (cardKey) return cardKey;
  const img = node.matches?.('img[src]') ? node : node.querySelector?.('img[src]');
  return img ? `img:${img.getAttribute('src')}` : '';
}

function canMorphDomNodes(current, next) {
  if (!current || !next || current.nodeType !== next.nodeType) return false;
  if (current.nodeType !== 1) return true;
  return String(current.tagName || '').toLowerCase() === String(next.tagName || '').toLowerCase();
}

function syncMorphAttributes(current, next) {
  const isVisualFrame = current.matches?.('iframe[data-prom-visual="true"]');
  const preserved = isVisualFrame ? new Set(['srcdoc', 'style']) : new Set();
  Array.from(current.attributes || []).forEach((attribute) => {
    if (preserved.has(attribute.name) || next.hasAttribute(attribute.name)) return;
    current.removeAttribute(attribute.name);
  });
  Array.from(next.attributes || []).forEach((attribute) => {
    if (preserved.has(attribute.name)) return;
    if (current.getAttribute(attribute.name) !== attribute.value) {
      current.setAttribute(attribute.name, attribute.value);
    }
  });
}

function patchLinearDomNodes(parent, currentNodes, nextNodes, insertBefore = null) {
  const currentList = Array.from(currentNodes || []).filter((node) => !isVisualAdornment(node));
  const nextList = Array.from(nextNodes || []);
  const shared = Math.min(currentList.length, nextList.length);
  let reused = 0;
  for (let index = 0; index < shared; index += 1) {
    const current = currentList[index];
    const next = nextList[index];
    const result = morphVisualDomNode(current, next);
    if (result) {
      reused += result.reused;
      continue;
    }
    const clone = next.cloneNode(true);
    parent.replaceChild(clone, current);
  }
  for (let index = shared; index < nextList.length; index += 1) {
    parent.insertBefore(nextList[index].cloneNode(true), insertBefore);
  }
  for (let index = shared; index < currentList.length; index += 1) {
    currentList[index].remove();
  }
  return reused;
}

function sameVisualKeySequence(currentKeys, nextKeys) {
  return currentKeys.length === nextKeys.length
    && currentKeys.every((key, index) => key === nextKeys[index]);
}

function patchMorphChildren(parent, nextParent) {
  const reused = patchMorphNodeLists(parent, Array.from(parent.childNodes || []), Array.from(nextParent.childNodes || []));
  pruneOrphanVisualAdornments(parent);
  return reused;
}

function patchAnchoredNodeLists(parent, currentChildren, nextChildren, keyOf, keys) {
  let currentStart = 0;
  let nextStart = 0;
  let reused = 0;
  for (const key of keys) {
    const currentAnchorIndex = currentChildren.findIndex((node, index) => index >= currentStart && keyOf(node) === key);
    const nextAnchorIndex = nextChildren.findIndex((node, index) => index >= nextStart && keyOf(node) === key);
    if (currentAnchorIndex < 0 || nextAnchorIndex < 0) return null;
    reused += patchLinearDomNodes(
      parent,
      currentChildren.slice(currentStart, currentAnchorIndex),
      nextChildren.slice(nextStart, nextAnchorIndex),
      currentChildren[currentAnchorIndex],
    );
    const anchorResult = morphVisualAnchor(currentChildren[currentAnchorIndex], nextChildren[nextAnchorIndex]);
    if (!anchorResult) return null;
    reused += anchorResult.reused;
    currentStart = currentAnchorIndex + 1;
    nextStart = nextAnchorIndex + 1;
  }
  reused += patchLinearDomNodes(
    parent,
    currentChildren.slice(currentStart),
    nextChildren.slice(nextStart),
  );
  return reused;
}

// `settled` leading child nodes are already correct and are not in the lists.
function patchMorphNodeLists(parent, currentChildren, nextChildren, settled = 0) {
  const currentKeys = currentChildren.map(visualKeyForNode).filter(Boolean);
  const nextKeys = nextChildren.map(visualKeyForNode).filter(Boolean);

  // Visual-containing nodes act as fixed anchors. Patch each ordinary DOM
  // segment around those anchors, so a streaming text update can add/remove
  // siblings without ever moving or removing the live iframe node.
  // An anchored pass can stop part-way (an anchor whose tag changed) after it
  // already replaced earlier segments. Any fallback must re-read the live
  // children: the snapshot still lists the replaced nodes, and patching them
  // threw NotFoundError (opening a split from a chat with images, Dec 8 2026).
  const liveChildren = () => Array.from(parent.childNodes || []).slice(settled);
  if (currentKeys.length && sameVisualKeySequence(currentKeys, nextKeys)) {
    const reused = patchAnchoredNodeLists(parent, currentChildren, nextChildren, visualKeyForNode, nextKeys);
    if (reused != null) return reused;
    return patchLinearDomNodes(parent, liveChildren(), nextChildren);
  }

  // Images or cards can come and go around a visual (the live trace and the
  // completed trace drawer show different previews). Interactive visuals are
  // the expensive thing to lose, so anchor on them alone when only they agree.
  const frameKeyOf = (node) => {
    const key = visualKeyForNode(node);
    return key.startsWith('frame:') ? key : '';
  };
  const currentFrameKeys = currentChildren.map(frameKeyOf).filter(Boolean);
  const nextFrameKeys = nextChildren.map(frameKeyOf).filter(Boolean);
  if (currentFrameKeys.length && sameVisualKeySequence(currentFrameKeys, nextFrameKeys)) {
    const reused = patchAnchoredNodeLists(parent, currentChildren, nextChildren, frameKeyOf, nextFrameKeys);
    if (reused != null) return reused;
    return patchLinearDomNodes(parent, liveChildren(), nextChildren);
  }

  return patchLinearDomNodes(parent, currentChildren, nextChildren);
}

function morphVisualAnchor(current, next) {
  if (isVisualCarrier(current) && !isVisualCarrier(next)) {
    neutralizeVisualCarrier(current);
    const reused = patchMorphNodeLists(current, Array.from(current.childNodes || []), [next]);
    pruneOrphanVisualAdornments(current);
    return { reused };
  }
  return morphVisualDomNode(current, next);
}

function morphVisualDomNode(current, next) {
  if (!canMorphDomNodes(current, next)) return null;
  if (current.nodeType === 3 || current.nodeType === 8) {
    if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
    return { reused: 0 };
  }
  if (current.matches?.('iframe[data-prom-visual="true"]')) {
    if (visualIframeReuseKey(current) !== visualIframeReuseKey(next)) return null;
    syncReusedVisualFrame(current, next);
    return { reused: 1 };
  }
  const card = liveCardKey(current);
  if (card !== liveCardKey(next)) return null;
  if (card && current.isEqualNode(next)) return { reused: 1 };
  // The markup holds an empty, hidden placeholder that reply-questions.js fills in.
  // Copying it over the same live question would blank it.
  if (current.matches?.('.pc-questions') && next.matches('.pc-questions')) {
    return current.dataset.cardJson === next.dataset.cardJson ? { reused: 1 } : null;
  }
  // Mobile previews acquire src after intersection. A fresh render only has
  // data-src; stripping the live src won't trigger the insertion observer again.
  if (next.matches?.('img[data-pm-preview][data-src]')) {
    if (current.dataset.src !== next.dataset.src) return null;
    if (current.hasAttribute('src')) {
      next.removeAttribute('data-pm-preview');
      for (const name of ['src', 'loading', 'data-retries']) {
        if (current.hasAttribute(name)) next.setAttribute(name, current.getAttribute(name));
      }
    }
  } else if (next.matches?.('.prom-inline-figure')) {
    const preview = next.querySelector('img[data-pm-preview][data-src]');
    if (preview && preview.dataset.src === current.querySelector('img[src]')?.dataset.src) {
      for (const state of ['is-loaded', 'is-failed', 'is-retrying']) {
        if (current.classList.contains(state)) next.classList.add(state);
      }
    }
  }
  syncMorphAttributes(current, next);
  return { reused: patchMorphChildren(current, next) };
}

// Chat messages are intentionally rendered from fresh HTML during streaming
// and history reconciliation. Reusing the iframe browsing context is
// essential for interactive visuals: replacing or moving the node restarts
// its sandbox, resets local UI state, and can make an active visual look like
// the whole chat is refreshing. The source/version key means a genuinely
// changed visual still gets a clean document.
export function preserveVisualIframes(previousRoot, nextRoot) {
  if (!previousRoot?.childNodes || !nextRoot?.childNodes) return 0;
  return patchMorphChildren(previousRoot, nextRoot);
}

// Grow a streaming answer in place. Finished blocks are never touched (a
// hydrated card or copy button stays as it is) and the block still being
// written keeps its element, so text already on screen is not repainted.
const streamBlockMarkup = new WeakMap();
const proseBlockSelector = 'p, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, pre, table, hr, .pm-md-table-scroll';
const streamBlocks = (root) => Array.from(root.childNodes).filter((node) => !isVisualAdornment(node));
const blockMarkup = (node) => node.outerHTML ?? node.nodeValue;
function rememberStreamBlocks(root, nextRoot) {
  const next = Array.from(nextRoot.childNodes);
  streamBlocks(root).forEach((node, index) => {
    streamBlockMarkup.set(node, blockMarkup(next[index]));
    if (node.matches?.('.markdown-body')) rememberStreamBlocks(node, next[index]);
  });
}
export function patchStreamingBlocks(root, nextRoot) {
  if (!root?.childNodes || !nextRoot?.childNodes) return;
  const current = streamBlocks(root);
  const next = Array.from(nextRoot.childNodes);
  if (current.length === 1 && next.length === 1
    && current[0].matches?.('.markdown-body') && next[0].matches?.('.markdown-body')) {
    syncMorphAttributes(current[0], next[0]);
    patchStreamingBlocks(current[0], next[0]);
    return;
  }
  const isSettled = (node, to) => (streamBlockMarkup.get(node) ?? blockMarkup(node)) === blockMarkup(to);
  const shared = Math.min(current.length, next.length);
  let settled = 0;
  while (settled < shared && isSettled(current[settled], next[settled])) settled += 1;
  // Cards hydrate when they are inserted, so a changed one needs a new element.
  for (let index = settled; index < shared; index += 1) {
    const from = current[index];
    const to = next[index];
    if (to.nodeType !== 1 || visualKeyForNode(from) || visualKeyForNode(to)) continue;
    if (from.matches?.(proseBlockSelector) && to.matches(proseBlockSelector)) continue;
    from.replaceWith(to.cloneNode(true));
  }
  const live = Array.from(root.childNodes);
  const skip = settled ? live.indexOf(current[settled - 1]) + 1 : 0;
  patchMorphNodeLists(root, live.slice(skip), next.slice(settled), skip);
  pruneOrphanVisualAdornments(root);
  rememberStreamBlocks(root, nextRoot);
}

// Set a chat-rendered container's contents without tearing down unchanged
// interactive visual iframes. This is deliberately a small DOM helper rather
// than a renderer-specific special case so desktop, mobile, and side-chat
// surfaces all share the same lifecycle behavior.
export function setInnerHTMLPreservingVisuals(root, html) {
  if (!root) return 0;
  const markup = String(html || '');
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || typeof root.appendChild !== 'function') {
    root.innerHTML = markup;
    return 0;
  }
  const template = document.createElement('template');
  template.innerHTML = markup;
  // Mounted images must survive row patches too: remounting a lazy image
  // can collapse its row until the next decode.
  const selector = 'iframe[data-prom-visual="true"], img[src]';
  const currentHasVisual = !!root.querySelector?.(selector);
  const nextHasVisual = !!template.content.querySelector?.(selector);
  if (!currentHasVisual && !nextHasVisual) {
    root.innerHTML = markup;
    return 0;
  }
  return preserveVisualIframes(root, template.content);
}

function fnv1aHash(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function fallbackVisualId(lang, code, ordinal = 0) {
  return `visual_local_${fnv1aHash(`${lang}\0${ordinal}\0${code}`)}`;
}

function visualSourceHash(lang, code) {
  const source = `${lang}\0${code}`;
  return `${fnv1aHash(source)}${source.length.toString(36)}`;
}

export function buildVisualIframe(lang, code, options = {}) {
  installVisualMessageBridge();
  const artifact = options.artifact && typeof options.artifact === 'object' ? options.artifact : null;
  const visualId = String(artifact?.id || options.visualId || fallbackVisualId(lang, code, options.ordinal || 0));
  const id = `vis_${visualId.replace(/[^a-z0-9_-]/gi, '_')}`;
  const theme = readVisualTheme();
  const srcdoc = injectVisualResizeBridge(buildVisualSrcdoc(lang, code, theme), { visualId, lang, state: artifact?.state || options.state || {} });
  const encoded = escapeAttr(srcdoc);
  const escapedLang = lang.replace(/"/g, '');
  const escapedCode = escapeAttr(code);
  const minHeight = lang === 'chart' ? 240 : lang === 'html' ? 180 : 220;
  return `<div class="visual-block visual-block--inline" id="${id}-wrap" data-vis-lang="${escapedLang}" data-vis-code="${escapedCode}" data-vis-surface="inline">
  <button type="button" class="visual-expand-btn" data-visual-expand="1" title="Expand visual" aria-label="Expand visual"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
  <iframe
    id="${id}"
    data-prom-visual="true"
    data-visual-id="${escapeAttr(visualId)}"
    data-visual-bridge-id="${escapeAttr(visualId)}"
    data-visual-hash="${escapeAttr(visualSourceHash(lang, code))}"
    data-visual-version="${escapeAttr(artifact?.version || 1)}"
    srcdoc="${encoded}"
    sandbox="allow-scripts allow-downloads"
    style="width:100%;height:${minHeight}px;min-height:${minHeight}px;border:none;display:block;background:transparent;color-scheme:${theme.isDark ? 'dark' : 'light'}"
    loading="lazy"
  ><\/iframe>
<\/div>`;
}

// ─── Markdown Renderer ────────────────────────────────────────

export function sanitizeHtml(html) {
  const source = String(html || '');
  const purifier = typeof window !== 'undefined' ? window.DOMPurify : null;
  if (!purifier || typeof purifier.sanitize !== 'function') return escHtml(source);
  return purifier.sanitize(source, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'option', 'svg', 'math', 'link', 'meta', 'base'],
    FORBID_ATTR: ['style', 'srcdoc', 'formaction', 'xlink:href'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: true,
    RETURN_TRUSTED_TYPE: false,
  });
}

// Markdown images that point at workspace files (`![shot](games/x/shot.png)`,
// `C:\...\shot.png`, `file:///...`) must go through the authenticated inline
// media route. Left as-is, the browser resolved them against the page origin,
// got a 404 and showed a broken-image box (2026-09-25 Last Ward reply).
// Surfaces with a different gateway origin or auth (mobile pairing token)
// install window.__promResolveWorkspaceMediaUrl; the default is same-origin.
export function workspaceMediaUrl(rawPath) {
  let p = String(rawPath || '').trim();
  if (!p) return '';
  if (/^file:\/\//i.test(p)) {
    try { p = decodeURIComponent(p.replace(/^file:\/\/\/?/i, '')); } catch { p = p.replace(/^file:\/\/\/?/i, ''); }
  }
  p = p.replace(/^\.\//, '');
  const resolver = typeof window !== 'undefined' ? window.__promResolveWorkspaceMediaUrl : null;
  if (typeof resolver === 'function') {
    try {
      const resolved = resolver(p);
      if (resolved) return String(resolved);
    } catch { /* fall back to same-origin route */ }
  }
  return `/api/canvas/inline?path=${encodeURIComponent(p)}`;
}

function isWorkspaceImageSrc(src) {
  const s = String(src || '').trim();
  if (!s || s.startsWith('#')) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^[a-z]:[\\/]/i.test(s)) return true; // Windows absolute path
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return false; // http:, https:, data:, blob:, ...
  if (s.startsWith('/') || s.startsWith('\\')) return false; // already a server route
  return true;
}

const INLINE_VIDEO_RE = /\.(mp4|webm|mov|m4v)(?:$|[?#])/i;

// Workspace media in a final reply renders as a figure: the image (or video,
// for `![clip](renders/demo.mp4)`) plus its alt text as a caption. Images in
// the same paragraph form a gallery grid (CSS :has on the paragraph). A tap
// opens the host viewer (mobile media sheet / desktop lightbox).
function resolveWorkspaceImageSources(html) {
  const source = String(html || '');
  if (!source.includes('<img')) return source;
  return source.replace(/<img\b([^>]*?)\ssrc="([^"]*)"([^>]*)>/gi, (match, before, src, after) => {
    const decoded = src.replace(/&amp;/g, '&');
    if (!isWorkspaceImageSrc(decoded)) return match;
    const url = workspaceMediaUrl(decoded);
    const attrs = `${before}${after}`;
    const altMatch = attrs.match(/\salt="([^"]*)"/i);
    const alt = altMatch ? altMatch[1] : '';
    const pathAttr = escapeAttr(decoded);
    const caption = alt ? `<span class="prom-inline-caption">${alt}</span>` : '';
    const mobile = typeof window !== 'undefined' && window.__promMobilePreviewAttrs;
    if (INLINE_VIDEO_RE.test(decoded)) {
      const saveIcon = `<button type="button" class="prom-inline-save" aria-label="Save video" title="Save video" data-save-src="${escapeAttr(url)}" data-workspace-path="${pathAttr}"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg></button>`;
      const poster = mobile && mobile(url, escapeAttr, true);
      if (poster && poster.startsWith('data-pm-preview')) {
        return `<span class="prom-inline-figure is-video"><span style="display:grid;position:relative"><video class="prom-inline-media" ${poster} playsinline preload="none" data-workspace-path="${pathAttr}"></video><button type="button" data-pm-play aria-label="Play video" style="position:absolute;inset:0;margin:auto;border:0;border-radius:50%;width:52px;height:52px;background:rgba(0,0,0,.7);color:white;font-size:22px">▶</button></span><span class="prom-inline-video-row">${caption || '<span></span>'}${saveIcon}</span></span>`;
      }
      // #t=0.1 makes iOS paint a first frame instead of a black box.
      return `<span class="prom-inline-figure is-video"><video class="prom-inline-media" src="${escapeAttr(url)}#t=0.1" controls playsinline preload="metadata" data-workspace-path="${pathAttr}" data-base-src="${escapeAttr(url)}"></video><span class="prom-inline-video-row">${caption || '<span></span>'}${saveIcon}</span></span>`;
    }
    const rest = attrs.replace(/\s(?:loading|class|data-src|data-pm-preview|srcset)="[^"]*"/gi, '');
    const sourceAttrs = mobile ? mobile(url, escapeAttr) : `src="${escapeAttr(url)}"`;
    return `<span class="prom-inline-figure"><img${rest} ${sourceAttrs} class="prom-inline-media" loading="lazy" decoding="async" data-workspace-path="${pathAttr}" role="button" tabindex="0">${caption}${typeof document !== 'undefined' && !document.body?.classList.contains('pm-mobile-active') ? imageActions : ''}</span>`;
  });
}

// One delegated handler for every rendered message. Hosts can install
// window.__promOpenInlineMedia({ src, path, name, kind }) (mobile uses its media
// sheet); otherwise a minimal built-in lightbox is used.
export function openInlineMediaLightbox({ src, name, kind }) {
  document.getElementById('prom-inline-lightbox')?.remove();
  const box = document.createElement('div');
  box.id = 'prom-inline-lightbox';
  box.className = 'prom-inline-lightbox';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const media = document.createElement(kind === 'video' || kind === 'audio' ? kind : 'img');
  media.src = src;
  if (media.tagName === 'IMG') media.alt = name || '';
  else {
    media.controls = true;
    media.setAttribute('aria-label', name || kind);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'prom-inline-lightbox-close';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '\u00d7';
  box.append(media, close);
  const previous = document.activeElement;
  const dismiss = () => { media.pause?.(); box.remove(); document.removeEventListener('keydown', onKey); previous?.focus?.(); };
  const onKey = (e) => { if (e.key === 'Escape') dismiss(); };
  box.addEventListener('click', (e) => { if (e.target !== media) dismiss(); });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(box);
  close.focus();
}

if (typeof document !== 'undefined' && !window.__promInlineMediaWired) {
  window.__promInlineMediaWired = true;
  installInlineImageStates();
  const activate = (event) => {
    // A failed image's retry box (::after) sits over it, so clicks land on the figure.
    const failedFigure = event.target?.closest?.('.prom-inline-figure.is-failed:not(.is-video)');
    const img = failedFigure?.querySelector('img.prom-inline-media') || event.target?.closest?.('img.prom-inline-media');
    if (!img) return;
    if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
    if (failedFigure && event.target?.closest?.('.prom-image-actions')) return;
    event.preventDefault();
    if (failedFigure) { img.dataset.retries = '0'; retryInlineImage(img, failedFigure); return; }
    const path = img.getAttribute('data-workspace-path') || '';
    const detail = {
      kind: 'image',
      src: img.dataset.src || img.currentSrc || img.src,
      path,
      name: img.getAttribute('alt') || path.split(/[\\/]/).pop() || 'Image',
    };
    const opener = window.__promOpenInlineMedia;
    if (typeof opener === 'function') {
      try { opener(detail); return; } catch { /* fall through to lightbox */ }
    }
    if (document.body.classList.contains('pm-mobile-active')) openInlineMediaLightbox(detail);
    else import('./cards/gallery-lightbox.js').then(({ openLightbox }) => openLightbox([{ src:detail.src, title:detail.name, path }]));
  };
  // Desktop-only Save/Copy image handlers (and the Electron context menu) load on demand,
  // keeping them out of the shared mobile chat slice. Mobile never renders the bar.
  if (!document.body?.classList.contains('pm-mobile-active')) {
    import('./desktop-image-actions.js').then(({ handleImageAction, imageContextMenu }) => {
      document.addEventListener('contextmenu', imageContextMenu);
      document.addEventListener('click', handleImageAction);
      window.__promImageActionsReady = true;
    });
  }
  document.addEventListener('click', activate);
  document.addEventListener('keydown', activate);

  // Markdown links to workspace files (`[plan](plans/x/PLAN.md)`) open in the
  // host file viewer: mobile installs window.__promOpenWorkspaceFile (canvas
  // sheet), desktop uses its Canvas. A plain navigation has no auth on a
  // proxied/paired phone and landed on a raw Unauthorized JSON page.
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target?.closest?.('a[data-workspace-file]');
    const path = link?.getAttribute('data-workspace-file') || '';
    if (!path) return;
    const name = path.split(/[\\/]/).pop() || path;
    const opener = typeof window.__promOpenWorkspaceFile === 'function'
      ? window.__promOpenWorkspaceFile
      : (typeof window.canvasPresentFile === 'function' ? (p, n) => window.canvasPresentFile(p, n) : null);
    if (!opener) return;
    event.preventDefault();
    try { opener(path, name); } catch { /* the authenticated fallback href stays usable */ }
  });

  import('./inline-video-controls.js').then(m => m.installInlineVideoControls());
}

// Rendering the same finished message repeatedly (every chat re-render, chat
// switch, sidebar refresh) re-ran marked + DOMPurify from scratch each time.
// Cache plain-markdown output; anything with visual fences is not cached since
// its output embeds per-render placeholders and persisted artifacts.
const RENDER_MD_CACHE_MAX = 600;
const RENDER_MD_CACHEABLE_MAX_CHARS = 200000;
const renderMdCache = new Map();

/**
 * GPT models sometimes emit ChatGPT's private UI markup (<row>, <box>,
 * <AsyncImage/>, <Entity value="X"/>). We have no renderer for it, so labels
 * vanished, bold kept raw ** and image slots left gaps. Keep Entity text, drop
 * the layout/image tags. Code fences are left untouched. Mirrors
 * src/gateway/comms/chat-ui-markup.ts (server-side cleanup of new replies);
 * this copy also repairs replies already saved in history.
 */
const CHAT_UI_MARKUP_TEST_RE = /<(?:Entity|AsyncImage)\b|<\/?(?:row|box)\b/;
export function stripChatUiMarkup(text) {
  const s = String(text ?? '');
  if (!CHAT_UI_MARKUP_TEST_RE.test(s)) return s;
  return s.split(/(```[\s\S]*?```)/).map((part, i) => (i % 2 ? part : part
    .replace(/<Entity\b[^>]*?\bvalue=(?:"([^"]*)"|'([^']*)')[^>]*?\/?>/g, (_, a, b) => a ?? b ?? '')
    .replace(/<Entity\b[^>]*?\/?>/g, '')
    .replace(/<AsyncImage\b[^>]*?\/?>[ \t]*\n?/g, '')
    .replace(/^[ \t]*<\/?(?:row|box)\b[^>]*>[ \t]*(?:\n|$)/gm, '')
    .replace(/<\/?(?:row|box)\b[^>]*>/g, '')
    .replace(/^[ \t]+(?=\*\*|\[|[A-Za-z])/gm, '')
  )).join('').replace(/\n{3,}/g, '\n\n');
}

export function renderMd(text, options = {}) {
  if (!text) return '';
  const source = String(text);
  // A cold phone can paint escaped text before the deferred libraries load.
  // Never let that provisional paint shadow the markdown-ready redraw.
  const cacheable = typeof globalThis.marked?.parse === 'function'
    && typeof globalThis.window?.DOMPurify?.sanitize === 'function'
    && source.length <= RENDER_MD_CACHEABLE_MAX_CHARS
    && !(typeof window !== 'undefined' && window.__promMobilePreviewAttrs && /!\[|<img\b/i.test(source))
    && !/```(chart|svg|html|mermaid)\n/.test(source)
    && !hasCardFence(source)
    && !(INLINE_CARD_RE.lastIndex = 0, INLINE_CARD_RE.test(source))
    && !(Array.isArray(options.visualArtifacts) && options.visualArtifacts.length);
  if (cacheable) {
    const hit = renderMdCache.get(source);
    if (hit !== undefined) {
      renderMdCache.delete(source);
      renderMdCache.set(source, hit);
      return hit;
    }
    const html = renderMdUncached(source, options);
    renderMdCache.set(source, html);
    if (renderMdCache.size > RENDER_MD_CACHE_MAX) renderMdCache.delete(renderMdCache.keys().next().value);
    return html;
  }
  return renderMdUncached(source, options);
}

// ```video-project {"projectId":"vp_..."}``` becomes a live project card
// (components/video-project-card.js hydrates it): anchors, shots, cost
// approval, takes and the final render, all without leaving chat.
const VIDEO_PROJECT_FENCE_RE = /```video-project[ \t]*\n([\s\S]*?)```/g;
const VIDEO_PROJECT_OPEN_RE = /```video-project[ \t]*\n[\s\S]*$/;

function videoProjectCardHtml(body) {
  let id = '';
  try { id = String(JSON.parse(String(body || '').trim())?.projectId || ''); }
  catch { id = (String(body || '').match(/vp_[A-Za-z0-9_-]+/) || [''])[0]; }
  if (!/^vp_[A-Za-z0-9_-]{3,64}$/.test(id)) return '';
  return `<div class="prom-vp-card" data-vp-project="${id}"></div>`;
}

// ```game-project {"projectId":"gp_..."}``` becomes a live Games-mode card
// (components/game-project-card.js): stage, art approval, audio, playable iframe.
const GAME_PROJECT_FENCE_RE = /```game-project[ \t]*\n([\s\S]*?)```/g;
const GAME_PROJECT_OPEN_RE = /```game-project[ \t]*\n[\s\S]*$/;

function gameProjectCardHtml(body) {
  let id = '';
  try { id = String(JSON.parse(String(body || '').trim())?.projectId || ''); }
  catch { id = (String(body || '').match(/gp_[A-Za-z0-9_-]+/) || [''])[0]; }
  if (!/^gp_[A-Za-z0-9_-]{3,64}$/.test(id)) return '';
  return `<div class="prom-gp-card" data-gp-project="${id}"></div>`;
}

function renderMdUncached(text, options = {}) {
  const vpCards = [];
  const vpPrefix = `PROMVPCARD${Math.random().toString(36).slice(2)}X`;
  try {
    const visuals = [];
    const placeholderPrefix = `PROMVISUAL${Math.random().toString(36).slice(2)}X`;
    text = stripChatUiMarkup(String(text))
      .replace(VIDEO_PROJECT_FENCE_RE, (_, body) => {
        vpCards.push(videoProjectCardHtml(body));
        return `\n\n${vpPrefix}${vpCards.length - 1}END\n\n`;
      })
      .replace(VIDEO_PROJECT_OPEN_RE, '')
      .replace(GAME_PROJECT_FENCE_RE, (_, body) => {
        vpCards.push(gameProjectCardHtml(body));
        return `\n\n${vpPrefix}${vpCards.length - 1}END\n\n`;
      })
      .replace(GAME_PROJECT_OPEN_RE, '');
    // ```quiz / flashcards / poll / writing / followups / reminder -> native cards (cards/).
    const extracted = extractCardFences(text, vpPrefix + 'C');
    text = extracted.text;
    extracted.cards.forEach((html, i) => { vpCards.push(html); text = text.replace(`${vpPrefix}C${i}END`, `${vpPrefix}${vpCards.length - 1}END`); });
    // {{card:REF}} -> the show_ui_card artifact placed inline (unknown refs vanish).
    const inline = extractInlineCards(text, vpPrefix + 'I', options.visualArtifacts, options.renderArtifact);
    text = inline.text;
    inline.cards.forEach((html, i) => { vpCards.push(html); text = text.replace(`${vpPrefix}I${i}END`, `${vpPrefix}${vpCards.length - 1}END`); });

    // Match COMPLETE fenced visual blocks
    const FENCE_RE = /```(chart|svg|html|mermaid)\n([\s\S]*?)```/g;
    let visualOrdinal = 0;
    const persistedVisuals = Array.isArray(options.visualArtifacts) ? options.visualArtifacts.filter((artifact) => artifact?.type === 'visual') : [];
    let withPlaceholders = String(text).replace(FENCE_RE, (_, lang, code) => {
      const idx = visuals.length;
      const normalizedLang = lang.toLowerCase();
      const artifact = persistedVisuals.find((item) => Number(item.ordinal) === visualOrdinal && String(item.renderer || '') === normalizedLang) || null;
      visuals.push({ lang: normalizedLang, code: code.trim(), partial: false, artifact, ordinal: visualOrdinal });
      visualOrdinal += 1;
      return `${placeholderPrefix}${idx}END`;
    });

    // Detect a trailing INCOMPLETE (streaming) code block — no closing fence yet.
    // Replace it with a placeholder so raw code is never shown to the user.
    const OPEN_FENCE_RE = /```(chart|svg|html|mermaid)\n([\s\S]*)$/;
    const openMatch = withPlaceholders.match(OPEN_FENCE_RE);
    if (openMatch) {
      const idx = visuals.length;
      visuals.push({ lang: openMatch[1].toLowerCase(), code: openMatch[2], partial: true });
      withPlaceholders = withPlaceholders.slice(0, openMatch.index) + `${placeholderPrefix}${idx}END`;
    }

    let html = citeChips(resolveWorkspaceFileLinks(resolveWorkspaceImageSources(
      sanitizeHtml(marked.parse(withPlaceholders, { breaks: true, gfm: true, mangle: false, headerIds: false })),
    ), workspaceMediaUrl));

    if (visuals.length) {
      const placeholderRe = new RegExp(`${placeholderPrefix}(\\d+)END`, 'g');
      html = html.replace(placeholderRe, (_, i) => {
        const v = visuals[+i];
        if (!v) return '';
        return v.partial ? '' : buildVisualIframe(v.lang, v.code, { artifact: v.artifact, ordinal: v.ordinal });
      });
      html = html.replace(/<p>\s*(<div class="visual-block"[\s\S]*?<\/div>)\s*<\/p>/g, '$1');
    }

    if (vpCards.length) {
      const vpRe = new RegExp(`(?:<p>\\s*)?${vpPrefix}(\\d+)END(?:\\s*<\\/p>)?`, 'g');
      html = html.replace(vpRe, (_, i) => vpCards[+i] || '');
    }

    return html;
  } catch (e) {
    // Never leak card placeholder tokens: cards still render when markdown fails.
    return escHtml(text).replace(new RegExp(`${vpPrefix}(\\d+)END`, 'g'), (_, i) => vpCards[+i] || '');
  }
}

// ─── Expose on window for inline script and HTML onclick handlers ────────────
window.escHtml = escHtml;
window.escapeHtml = escHtml;
window.sanitizeHtml = sanitizeHtml;
window.renderMd = renderMd;
// Video projects are rare in chat. Keep their editor out of mobile's initial
// render bundle; hydrate on demand and let the card's observer handle updates.
if (typeof document !== 'undefined') {
  let videoCardLoading = false;
  const loadVideoCards = () => {
    if (videoCardLoading || !document.querySelector('.prom-vp-card')) return;
    videoCardLoading = true;
    import('./components/video-project-card.js').then(({ installVideoProjectCards }) => {
      installVideoProjectCards();
      videoCardObserver?.disconnect();
    }).catch(() => { videoCardLoading = false; });
  };
  const videoCardObserver = typeof MutationObserver === 'function'
    ? new MutationObserver(loadVideoCards) : null;
  videoCardObserver?.observe(document.documentElement, { childList: true, subtree: true });
  loadVideoCards();
}
installGameProjectCards();
installPromCards();
window.renderPromDataCard = renderDataCard;
window.timeAgo = timeAgo;
window.fmtPercent = fmtPercent;
window.fmtMemoryGb = fmtMemoryGb;
window.meterWidth = meterWidth;
window.setText = setText;
window.setMeter = setMeter;
window.showToast = showToast;
window.bgtToast = bgtToast;
window.showConfirm = showConfirm;
window.log = log;
window.buildVisualSrcdoc = buildVisualSrcdoc;
window.buildVisualIframe = buildVisualIframe;
window.preserveVisualIframes = preserveVisualIframes;
window.setInnerHTMLPreservingVisuals = setInnerHTMLPreservingVisuals;
window.canAdoptVisualRow = canAdoptVisualRow;
window.renderMd = renderMd;

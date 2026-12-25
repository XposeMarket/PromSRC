/** Opens an HTML motion clip in a browser to inspect it, take frames and render video. */
import fs from 'fs';
import path from 'path';
import { launchCreativeRenderBrowser } from './render-browser';

async function openHtmlMotionPage(options: { url: string; width: number; height: number }): Promise<{ browser: any; context: any; page: any }> {
  const browser = await launchCreativeRenderBrowser();
  const context = await browser.newContext({
    viewport: {
      width: Math.max(1, Math.round(Number(options.width) || 1080)),
      height: Math.max(1, Math.round(Number(options.height) || 1920)),
    },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  page.setDefaultTimeout?.(20_000);
  page.setDefaultNavigationTimeout?.(20_000);
  await page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  await page.addStyleTag({
    content: 'html,body{margin:0!important;overflow:hidden!important;}',
  });
  await assertHtmlMotionPageLoaded(page, options.url);
  return { browser, context, page };
}

async function assertHtmlMotionPageLoaded(page: any, url: string): Promise<void> {
  const bodyText = await page.evaluate(`() => String(document.body && document.body.innerText || '').trim().slice(0, 300)`).catch(() => '');
  if (/Account login required|not_authenticated|Unauthorized|Forbidden origin/i.test(String(bodyText || ''))) {
    throw new Error(`HTML motion preview auth failed for ${url}: ${bodyText}`);
  }
}

function promiseWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

async function setHtmlMotionPageTime(page: any, atMs: number): Promise<void> {
  const seconds = Math.max(0, Number(atMs) || 0) / 1000;
  await page.evaluate(`(timeSeconds) => {
    const doc = globalThis.document;
    globalThis.__PROMETHEUS_HTML_MOTION_TIME_SECONDS__ = timeSeconds;
    globalThis.__PROMETHEUS_HTML_MOTION_TIME_MS__ = Math.round(timeSeconds * 1000);
    const seekHyperframesTimelines = () => {
      try {
        if (typeof globalThis.__PROM_HF_PATCH_TIMELINES__ === 'function') globalThis.__PROM_HF_PATCH_TIMELINES__();
      } catch {}
      try {
        const timelines = globalThis.__timelines || {};
        Object.keys(timelines).forEach((key) => {
          const timeline = timelines[key];
          if (!timeline) return;
          if (typeof timeline.seek === 'function') timeline.seek(timeSeconds, false);
          else if (typeof timeline.totalTime === 'function') timeline.totalTime(timeSeconds, false);
          else if (typeof timeline.time === 'function') timeline.time(timeSeconds, false);
        });
      } catch {}
    };
    try {
      globalThis.dispatchEvent(new CustomEvent('prometheus-html-motion-seek', {
        detail: { timeSeconds, timeMs: Math.round(timeSeconds * 1000) }
      }));
    } catch {}
    try {
      globalThis.postMessage({ source: 'hf-parent', action: 'seek', payload: { timeMs: Math.round(timeSeconds * 1000) } }, '*');
    } catch {}
    seekHyperframesTimelines();
    try {
      const animations = typeof doc.getAnimations === 'function' ? doc.getAnimations({ subtree: true }) : [];
      for (const animation of animations) {
        try {
          animation.pause();
          animation.currentTime = Math.max(0, Math.round(timeSeconds * 1000));
        } catch {}
      }
    } catch {}
    let style = doc.getElementById('__prometheus_html_motion_clock__');
    if (!style) {
      style = doc.createElement('style');
      style.id = '__prometheus_html_motion_clock__';
      doc.head.appendChild(style);
    }
    style.textContent = '*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;}';
    const readSeconds = (el, names, fallback) => {
      for (const name of names) {
        const raw = el.getAttribute(name);
        if (raw === null || raw === '') continue;
        const value = String(raw).trim();
        const numeric = Number(value.replace(/ms$/i, '').replace(/s$/i, ''));
        if (!Number.isFinite(numeric)) continue;
        if (/ms$/i.test(value)) return numeric / 1000;
        if (/s$/i.test(value)) return numeric;
        return numeric / 1000;
      }
      return fallback;
    };
    for (const el of Array.from(doc.querySelectorAll('[data-start],[data-duration],[data-end]'))) {
      const start = readSeconds(el, ['data-start', 'data-from'], 0);
      const duration = readSeconds(el, ['data-duration'], Number.POSITIVE_INFINITY);
      const explicitEnd = readSeconds(el, ['data-end'], Number.NaN);
      const end = Number.isFinite(explicitEnd) ? explicitEnd : start + duration;
      const active = timeSeconds + 0.0001 >= start && timeSeconds < end - 0.0001;
      el.toggleAttribute('data-prometheus-active-frame', active);
      el.toggleAttribute('data-prometheus-inactive-frame', !active);
      if (!el.dataset.prometheusOriginalVisibility) {
        el.dataset.prometheusOriginalVisibility = el.style.visibility || '__empty__';
      }
      el.style.visibility = active ? (el.dataset.prometheusOriginalVisibility === '__empty__' ? '' : el.dataset.prometheusOriginalVisibility) : 'hidden';
    }
  }`, seconds);
  await page.evaluate(`async (timeSeconds) => {
    const media = Array.from(globalThis.document.querySelectorAll('video,audio'));
    const readSeconds = (el, names, fallback) => {
      for (const name of names) {
        const raw = el.getAttribute(name);
        if (raw === null || raw === '') continue;
        const value = String(raw).trim();
        const numeric = Number(value.replace(/ms$/i, '').replace(/s$/i, ''));
        if (!Number.isFinite(numeric)) continue;
        if (/ms$/i.test(value)) return numeric / 1000;
        if (/s$/i.test(value)) return numeric;
        return numeric / 1000;
      }
      return fallback;
    };
    await Promise.all(media.map((node) => new Promise((resolve) => {
      try {
        const hasExplicitTiming = node.hasAttribute('data-start')
          || node.hasAttribute('data-from')
          || node.hasAttribute('data-trim-start')
          || node.hasAttribute('data-offset')
          || node.hasAttribute('data-media-start')
          || node.hasAttribute('data-duration')
          || node.hasAttribute('data-end');
        if (!hasExplicitTiming) {
          // Custom HTML Motion clips often own media seeking inside their
          // prometheus-html-motion-seek handler. Do not override those videos
          // with global timeline seconds, or multi-shot HTML clips freeze or
          // seek every embedded video to the wrong offset.
          resolve(true);
          return;
        }
        const elementStart = readSeconds(node, ['data-start', 'data-from'], 0);
        const trimStart = readSeconds(node, ['data-trim-start', 'data-offset', 'data-media-start'], 0);
        const duration = Number.isFinite(node.duration) && node.duration > 0 ? node.duration : Math.max(0, timeSeconds - elementStart + trimStart);
        const target = Math.max(0, Math.min(Math.max(0, (duration || 0) - 0.02), timeSeconds - elementStart + trimStart));
        node.pause();
        if (timeSeconds + 0.0001 < elementStart) {
          if (Math.abs((Number(node.currentTime) || 0) - trimStart) >= 0.04) node.currentTime = trimStart;
          resolve(true);
          return;
        }
        if (Math.abs((Number(node.currentTime) || 0) - target) < 0.04) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => resolve(false), 700);
        node.addEventListener('seeked', () => {
          clearTimeout(timer);
          resolve(true);
        }, { once: true });
        node.currentTime = target;
      } catch {
        resolve(false);
      }
    })));
  }`, seconds);
  await page.evaluate(`() => {
    try {
      if (typeof globalThis.__PROMETHEUS_APPLY_HTML_MOTION_FLOW__ === 'function') {
        globalThis.__PROMETHEUS_APPLY_HTML_MOTION_FLOW__();
      }
    } catch {}
  }`);
  await page.evaluate(`() => new Promise((resolve) => {
    const raf = globalThis.requestAnimationFrame || ((callback) => setTimeout(callback, 16));
    raf(() => raf(() => {
      try {
        const timeSeconds = Number(globalThis.__PROMETHEUS_HTML_MOTION_TIME_SECONDS__) || 0;
        const timelines = globalThis.__timelines || {};
        Object.keys(timelines).forEach((key) => {
          const timeline = timelines[key];
          if (!timeline) return;
          if (typeof timeline.seek === 'function') timeline.seek(timeSeconds, false);
          else if (typeof timeline.totalTime === 'function') timeline.totalTime(timeSeconds, false);
          else if (typeof timeline.time === 'function') timeline.time(timeSeconds, false);
        });
      } catch {}
      resolve(true);
    }));
  })`);
  await page.waitForTimeout(90);
}

async function screenshotHtmlMotionFrame(page: any, options: {
  pathForFrame?: string;
  timeoutMs: number;
  label: string;
}): Promise<Buffer> {
  let lastError: any = null;
  const timeoutMs = Math.max(10_000, Math.round(Number(options.timeoutMs) || 45_000));
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      if (attempt > 1) await page.waitForTimeout(250 * attempt);
      return await promiseWithTimeout<Buffer>(
        page.screenshot({
          type: 'png',
          path: options.pathForFrame,
          fullPage: false,
          animations: 'disabled',
          caret: 'hide',
          timeout: timeoutMs,
        }),
        timeoutMs + 1_000,
        `${options.label}${attempt > 1 ? ` retry ${attempt}` : ''}`,
      );
    } catch (err: any) {
      lastError = err;
      try {
        await page.evaluate(`() => {
          try { document.body && document.body.offsetHeight; } catch {}
        }`);
      } catch {}
    }
  }
  throw lastError;
}

export async function captureHtmlMotionFrames(options: {
  url: string;
  width: number;
  height: number;
  sampleTimesMs: number[];
  framePathForIndex?: (index: number) => string;
  includeDataUrl?: boolean;
  perFrameTimeoutMs?: number;
  onProgress?: (progress: { index: number; total: number; atMs: number }) => void;
}): Promise<Array<{ width: number; height: number; atMs: number; mimeType: string; dataUrl?: string }>> {
  let browser: any = null;
  let context: any = null;
  let page: any = null;
  try {
    ({ browser, context, page } = await openHtmlMotionPage({
      url: options.url,
      width: options.width,
      height: options.height,
    }));
    const frames: Array<{ width: number; height: number; atMs: number; mimeType: string; dataUrl?: string }> = [];
    for (let index = 0; index < options.sampleTimesMs.length; index += 1) {
      const atMs = Math.max(0, Math.round(Number(options.sampleTimesMs[index]) || 0));
      const timeoutMs = Math.max(10_000, Math.round(Number(options.perFrameTimeoutMs) || 45_000));
      await promiseWithTimeout(setHtmlMotionPageTime(page, atMs), timeoutMs, `HTML motion seek frame ${index + 1}`);
      const pathForFrame = options.framePathForIndex ? options.framePathForIndex(index) : undefined;
      const buffer = await screenshotHtmlMotionFrame(page, {
        pathForFrame,
        timeoutMs,
        label: `HTML motion screenshot frame ${index + 1}`,
      });
      frames.push({
        width: Math.max(1, Math.round(Number(options.width) || 1080)),
        height: Math.max(1, Math.round(Number(options.height) || 1920)),
        atMs,
        mimeType: 'image/png',
        dataUrl: options.includeDataUrl === false ? undefined : `data:image/png;base64,${Buffer.from(buffer).toString('base64')}`,
      });
      options.onProgress?.({ index: index + 1, total: options.sampleTimesMs.length, atMs });
    }
    return frames;
  } finally {
    try { await page?.close?.(); } catch {}
    try { await context?.close?.(); } catch {}
    try { await browser?.close?.(); } catch {}
  }
}

export async function inspectHtmlMotionPage(options: {
  url: string;
  width: number;
  height: number;
  durationMs: number;
  sampleTimesMs: number[];
  perFrameTimeoutMs?: number;
}): Promise<{
  ok: boolean;
  issueCount: number;
  issues: Array<{ severity: 'info' | 'warning' | 'error'; code: string; message: string; selector?: string; atMs?: number; hint?: string }>;
  samples: Array<{ atMs: number; textIssueCount: number; spatialIssueCount: number; frameHash: string }>;
  frameDelta: { sampleCount: number; exactDuplicateFrameCount: number; staticFrameRatio: number };
}> {
  let browser: any = null;
  let context: any = null;
  let page: any = null;
  const issues: Array<{ severity: 'info' | 'warning' | 'error'; code: string; message: string; selector?: string; atMs?: number; hint?: string }> = [];
  const samples: Array<{ atMs: number; textIssueCount: number; spatialIssueCount: number; frameHash: string }> = [];
  try {
    ({ browser, context, page } = await openHtmlMotionPage({
      url: options.url,
      width: options.width,
      height: options.height,
    }));
    let previousHash = '';
    let exactDuplicateFrameCount = 0;
    for (let index = 0; index < options.sampleTimesMs.length; index += 1) {
      const atMs = Math.max(0, Math.min(Math.max(0, options.durationMs), Math.round(Number(options.sampleTimesMs[index]) || 0)));
      const timeoutMs = Math.max(10_000, Math.round(Number(options.perFrameTimeoutMs) || 45_000));
      await promiseWithTimeout(setHtmlMotionPageTime(page, atMs), timeoutMs, `HTML motion inspect seek ${index + 1}`);
      const textIssues = await page.evaluate(`(viewport) => {
        function selectorFor(el) {
          if (el.id) return '#' + el.id;
          var role = el.getAttribute && el.getAttribute('data-role');
          if (role) return el.tagName.toLowerCase() + '[data-role="' + role + '"]';
          var cls = String(el.className || '').trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.');
          return cls ? el.tagName.toLowerCase() + '.' + cls : el.tagName.toLowerCase();
        }
        function isVisible(el) {
          var style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
          var rect = el.getBoundingClientRect();
          return rect.width > 1 && rect.height > 1;
        }
        function hasOwnText(el) {
          var text = '';
          for (var i = 0; i < el.childNodes.length; i += 1) {
            var node = el.childNodes[i];
            if (node.nodeType === Node.TEXT_NODE) text += node.textContent || '';
          }
          return text.trim().length > 0;
        }
        function clippingAncestor(el, rect) {
          var parent = el.parentElement;
          while (parent && parent !== document.body && parent !== document.documentElement) {
            var style = getComputedStyle(parent);
            if (/(hidden|clip|scroll|auto)/.test(style.overflow + style.overflowX + style.overflowY)) {
              var box = parent.getBoundingClientRect();
              if (rect.left < box.left - 1 || rect.top < box.top - 1 || rect.right > box.right + 1 || rect.bottom > box.bottom + 1) {
                return selectorFor(parent);
              }
            }
            parent = parent.parentElement;
          }
          return null;
        }
        var findings = [];
        Array.from(document.body.querySelectorAll('*')).forEach(function(el) {
          if (!hasOwnText(el) || !isVisible(el)) return;
          var rect = el.getBoundingClientRect();
          var selector = selectorFor(el);
          if (rect.left < -1 || rect.top < -1 || rect.right > viewport.width + 1 || rect.bottom > viewport.height + 1) {
            findings.push({
              severity: 'warning',
              code: 'off-canvas-visible-text',
              selector: selector,
              message: 'Visible text extends outside the composition canvas.'
            });
          }
          var clippedBy = clippingAncestor(el, rect);
          if (clippedBy) {
            findings.push({
              severity: 'warning',
              code: 'clipped-visible-text',
              selector: selector,
              message: 'Visible text appears clipped by ancestor ' + clippedBy + '.'
            });
          }
        });
        return findings;
      }`, { width: options.width, height: options.height });
      const spatialIssues = await page.evaluate(`(viewport) => {
        function selectorFor(el) {
          if (el.id) return '#' + el.id;
          var role = el.getAttribute && el.getAttribute('data-role');
          if (role) return el.tagName.toLowerCase() + '[data-role="' + role + '"]';
          var cls = String(el.className || '').trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.');
          return cls ? el.tagName.toLowerCase() + '.' + cls : el.tagName.toLowerCase();
        }
        function isVisible(el) {
          var style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
          var rect = el.getBoundingClientRect();
          return rect.width > 6 && rect.height > 6;
        }
        function isLayoutBody(el) {
          if (!el || el.id === 'prometheus-html-motion-transform-overlay') return false;
          if (el.classList && el.classList.contains('prometheus-html-motion-flow-spacer')) return false;
          if (el.hasAttribute('data-layout-body') || el.hasAttribute('data-flow-exclusion') || el.hasAttribute('data-layout-exclusion') || el.hasAttribute('data-flow-text')) return true;
          var role = String((el.getAttribute && el.getAttribute('data-role')) || '').toLowerCase();
          if (/^(cta|lower-third|chart|headline|flow-text|article-text|body-copy|flow-exclusion|exclusion|orb)$/.test(role)) return true;
          return el.classList && (el.classList.contains('bubble') || el.classList.contains('kicker') || el.classList.contains('stat-card') || el.classList.contains('orb') || el.classList.contains('flow-text') || el.classList.contains('article-copy'));
        }
        function overlap(a, b) {
          var x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          var y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          return x > 0 && y > 0 ? { x:x, y:y, area:x*y } : null;
        }
        function isFlowPair(a, b) {
          var aFlowText = a.el.hasAttribute('data-flow-text') || /^(flow-text|article-text|body-copy)$/.test(String(a.el.getAttribute('data-role') || '').toLowerCase()) || a.el.classList.contains('flow-text') || a.el.classList.contains('article-copy');
          var bFlowText = b.el.hasAttribute('data-flow-text') || /^(flow-text|article-text|body-copy)$/.test(String(b.el.getAttribute('data-role') || '').toLowerCase()) || b.el.classList.contains('flow-text') || b.el.classList.contains('article-copy');
          var aEx = a.el.hasAttribute('data-flow-exclusion') || a.el.hasAttribute('data-layout-exclusion') || /^(flow-exclusion|exclusion|orb)$/.test(String(a.el.getAttribute('data-role') || '').toLowerCase()) || a.el.classList.contains('orb') || a.el.classList.contains('flow-exclusion');
          var bEx = b.el.hasAttribute('data-flow-exclusion') || b.el.hasAttribute('data-layout-exclusion') || /^(flow-exclusion|exclusion|orb)$/.test(String(b.el.getAttribute('data-role') || '').toLowerCase()) || b.el.classList.contains('orb') || b.el.classList.contains('flow-exclusion');
          return (aFlowText && bEx) || (bFlowText && aEx);
        }
        var raw = Array.from(document.body.querySelectorAll('[data-layout-body],[data-flow-exclusion],[data-layout-exclusion],[data-flow-text],[data-role="cta"],[data-role="lower-third"],[data-role="chart"],[data-role="headline"],[data-role="flow-text"],[data-role="article-text"],[data-role="body-copy"],[data-role="flow-exclusion"],[data-role="exclusion"],[data-role="orb"],.bubble,.kicker,.stat-card,.orb,.flow-text,.article-copy,.flow-exclusion'))
          .filter(function(el){ return isLayoutBody(el) && isVisible(el); });
        var bodies = raw.filter(function(el) {
          return !raw.some(function(other) { return other !== el && other.contains(el) && isLayoutBody(other); });
        }).map(function(el) {
          var rect = el.getBoundingClientRect();
          return { el: el, selector: selectorFor(el), rect: rect, area: Math.max(1, rect.width * rect.height) };
        });
        var findings = [];
        var safe = Math.round(Math.min(viewport.width, viewport.height) * 0.045);
        bodies.forEach(function(body) {
          var r = body.rect;
          if (r.right < -1 || r.bottom < -1 || r.left > viewport.width + 1 || r.top > viewport.height + 1) {
            findings.push({ severity:'error', code:'spatial-off-canvas', selector:body.selector, message:'Layout body is fully outside the composition canvas.' });
          } else if (r.left < -1 || r.top < -1 || r.right > viewport.width + 1 || r.bottom > viewport.height + 1) {
            findings.push({ severity:'warning', code:'spatial-clipped-body', selector:body.selector, message:'Layout body extends outside the composition canvas.' });
          }
          if ((r.left < safe || r.top < safe || r.right > viewport.width - safe || r.bottom > viewport.height - safe) && !/background|stage/i.test(body.selector)) {
            findings.push({ severity:'info', code:'spatial-safe-margin', selector:body.selector, message:'Layout body is inside the recommended video safe margin.' });
          }
        });
        for (var i = 0; i < bodies.length; i += 1) {
          for (var j = i + 1; j < bodies.length; j += 1) {
            var a = bodies[i], b = bodies[j];
            if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
            if (isFlowPair(a, b) && (a.el.getAttribute('data-prometheus-html-motion-flow-active') === 'true' || b.el.getAttribute('data-prometheus-html-motion-flow-active') === 'true')) continue;
            var ov = overlap(a.rect, b.rect);
            if (!ov) continue;
            var ratio = ov.area / Math.max(1, Math.min(a.area, b.area));
            if (ratio > 0.18) {
              findings.push({
                severity: 'warning',
                code: 'spatial-body-overlap',
                selector: a.selector,
                message: a.selector + ' overlaps ' + b.selector + ' by ' + Math.round(ratio * 100) + '% of the smaller body.'
              });
            }
          }
        }
        return findings;
      }`, { width: options.width, height: options.height });
      const webglIssues = await page.evaluate(`() => {
        function selectorFor(el) {
          if (el.id) return '#' + el.id;
          var role = el.getAttribute && el.getAttribute('data-role');
          if (role) return el.tagName.toLowerCase() + '[data-role="' + role + '"]';
          return el.tagName.toLowerCase();
        }
        var findings = [];
        Array.from(document.querySelectorAll('canvas[data-prometheus-webgl="true"],canvas[data-renderer="three"]')).forEach(function(canvas) {
          var rect = canvas.getBoundingClientRect();
          var selector = selectorFor(canvas);
          if (rect.width < 8 || rect.height < 8) {
            findings.push({ severity:'error', code:'webgl-zero-size', selector:selector, message:'WebGL canvas has no visible render area.' });
          }
          var status = String(canvas.dataset.prometheusThreeStatus || '').toLowerCase();
          if (status === 'loading') {
            findings.push({ severity:'warning', code:'three-model-loading', selector:selector, message:'Three.js model was still loading at capture time.' });
          }
          if (status === 'fallback') {
            findings.push({ severity:'info', code:'three-fallback-object', selector:selector, message:'Three.js scene rendered a procedural fallback instead of the requested model asset.' });
          }
          try {
            var data = canvas.toDataURL('image/png');
            if (!data || data.length < 512) {
              findings.push({ severity:'warning', code:'webgl-empty-data-url', selector:selector, message:'WebGL canvas produced a tiny frame payload; verify the scene is not blank.' });
            }
          } catch (err) {
            findings.push({ severity:'warning', code:'webgl-readback-blocked', selector:selector, message:'WebGL canvas could not be read back for blank-frame QA.' });
          }
        });
        return findings;
      }`);
      const buffer = await promiseWithTimeout<Buffer>(
        page.screenshot({ type: 'png', fullPage: false, timeout: timeoutMs }),
        timeoutMs + 500,
        `HTML motion inspect screenshot ${index + 1}`,
      );
      const frameHash = require('crypto').createHash('sha1').update(buffer).digest('hex');
      if (previousHash && frameHash === previousHash) exactDuplicateFrameCount += 1;
      previousHash = frameHash;
      for (const finding of Array.isArray(textIssues) ? textIssues : []) {
        issues.push({ ...finding, atMs });
      }
      for (const finding of Array.isArray(spatialIssues) ? spatialIssues : []) {
        issues.push({ ...finding, atMs });
      }
      for (const finding of Array.isArray(webglIssues) ? webglIssues : []) {
        issues.push({ ...finding, atMs });
      }
      samples.push({
        atMs,
        textIssueCount: Array.isArray(textIssues) ? textIssues.length : 0,
        spatialIssueCount: (Array.isArray(spatialIssues) ? spatialIssues.length : 0) + (Array.isArray(webglIssues) ? webglIssues.length : 0),
        frameHash,
      });
    }
    const staticFrameRatio = samples.length > 1 ? exactDuplicateFrameCount / (samples.length - 1) : 0;
    if (samples.length > 1 && staticFrameRatio >= 0.9) {
      issues.push({
        severity: 'warning',
        code: 'static-frame-samples',
        message: 'Sampled frames are nearly identical. If this clip should have motion, check deterministic seek adapters and timing.',
        hint: 'Use the official prometheus-html-motion-seek event and derive animation state from timeMs/timeSeconds.',
      });
    }
    const errorCount = issues.filter((issue) => issue.severity === 'error').length;
    return {
      ok: errorCount === 0,
      issueCount: issues.length,
      issues,
      samples,
      frameDelta: { sampleCount: samples.length, exactDuplicateFrameCount, staticFrameRatio },
    };
  } finally {
    try { await page?.close?.(); } catch {}
    try { await context?.close?.(); } catch {}
    try { await browser?.close?.(); } catch {}
  }
}

export function buildHtmlMotionQaSampleTimes(durationMs: number, composition: any = {}, maxSamples = 14): number[] {
  const duration = Math.max(1000, Math.round(Number(durationMs) || 8000));
  const samples = new Set<number>([
    0,
    Math.min(duration, 350),
    Math.round(duration * 0.25),
    Math.round(duration * 0.5),
    Math.round(duration * 0.75),
    Math.max(0, duration - 350),
    duration,
  ]);
  const nodes = Array.isArray(composition?.timedNodes) ? composition.timedNodes : [];
  nodes.forEach((node: any) => {
    const start = Math.max(0, Math.min(duration, Math.round(Number(node?.startMs) || 0)));
    const endRaw = Number(node?.endMs);
    const end = Number.isFinite(endRaw) ? Math.max(0, Math.min(duration, Math.round(endRaw))) : null;
    [start - 40, start + 40].forEach((value) => samples.add(Math.max(0, Math.min(duration, Math.round(value)))));
    if (end !== null) [end - 40, end + 40].forEach((value) => samples.add(Math.max(0, Math.min(duration, Math.round(value)))));
  });
  return [...samples]
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b)
    .filter((value, index, arr) => index === 0 || Math.abs(value - arr[index - 1]) >= 25)
    .slice(0, Math.max(3, maxSamples));
}

export async function renderHtmlMotionVideoFrames(options: {
  url: string;
  width: number;
  height: number;
  durationMs: number;
  frameRate: number;
  tempDir: string;
  maxFrames?: number;
  perFrameTimeoutMs?: number;
  onProgress?: (progress: { phase: 'frames'; index: number; total: number; atMs: number }) => void;
}): Promise<{
  framePattern: string;
  frameCount: number;
  encodedFrameRate: number;
  exactDuplicateFrameCount: number;
}> {
  const requestedFrameRate = Math.max(1, Math.min(60, Math.round(Number(options.frameRate) || 24)));
  const durationMs = Math.max(1, Math.round(Number(options.durationMs) || 8000));
  const maxFrames = Math.max(24, Math.min(1800, Math.round(Number(options.maxFrames) || 720)));
  const frameRate = Math.max(1, Math.min(requestedFrameRate, Math.max(1, Math.floor((maxFrames * 1000) / durationMs))));
  const frameCount = Math.max(1, Math.ceil((durationMs / 1000) * frameRate));
  const sampleTimesMs = Array.from({ length: frameCount }, (_, index) => {
    return Math.min(durationMs, Math.round((index * 1000) / frameRate));
  });
  const framePattern = path.join(options.tempDir, 'frame_%06d.png');
  await captureHtmlMotionFrames({
    url: options.url,
    width: options.width,
    height: options.height,
    sampleTimesMs,
    includeDataUrl: false,
    perFrameTimeoutMs: Math.max(10_000, Math.round(Number(options.perFrameTimeoutMs) || 45_000)),
    onProgress: (progress) => {
      if (progress.index === 1 || progress.index === progress.total || progress.index % Math.max(1, Math.ceil(progress.total / 20)) === 0) {
        options.onProgress?.({ phase: 'frames', ...progress });
      }
    },
    framePathForIndex: (index) => path.join(options.tempDir, `frame_${String(index + 1).padStart(6, '0')}.png`),
  });

  let exactDuplicateFrameCount = 0;
  let previousHash = '';
  for (let index = 1; index <= frameCount; index += 1) {
    const framePath = path.join(options.tempDir, `frame_${String(index).padStart(6, '0')}.png`);
    const hash = require('crypto').createHash('sha1').update(fs.readFileSync(framePath)).digest('hex');
    if (previousHash && hash === previousHash) exactDuplicateFrameCount += 1;
    previousHash = hash;
  }

  return {
    framePattern,
    frameCount,
    encodedFrameRate: frameRate,
    exactDuplicateFrameCount,
  };
}

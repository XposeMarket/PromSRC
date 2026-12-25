// Older creative workspace markup still used as a fallback.
import { escHtml } from '../../../utils.js';
import {
  creativeMediaSourceUrl, creativeSceneDoc, creativeSelectedId, creativeTimelineMs, ensureCreativeSceneForMode,
  formatCreativeTimelineTime, getSelectedCreativeElement, getStructuredCreativeModeLabel, isCreativePlaybackActive,
  isStructuredCreativeMode, setCreativeSelection, setCreativeTimelineMs, stopCreativeAudioPreview, stopCreativePlayback,
} from './scene-state.js';
import { CREATIVE_SIZE_PRESETS, buildSceneSelectionContext } from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { normalizeCreativeMode } from './mode.js';
import { renderHyperframesInspector, syncHyperframesControllers } from './hyperframes.js';
import {
  creativeStageLastMode, disposeCreativeFabricBridge, setCreativeStageLastMode, setCreativeStageViewportSignature,
  setCreativeStageZoomMode,
} from './fabric-stage.js';
import { bindCreativeStageInteractions, getRenderedCreativeElement } from './stage-gestures.js';
import { getActiveCreativeElementLibrary } from './library.js';
import { renderCompositionAssetSection, renderCompositionTimelineStrip } from './composition-view.js';
import { renderCreativeWorkspaceStudioV3 } from './studio-view.js';

export function renderCreativeWorkspace(options = {}) {
  const shell = document.getElementById('canvas-creative-shell');
  const library = document.getElementById('canvas-creative-library');
  const stage = document.getElementById('canvas-creative-stage');
  const props = document.getElementById('canvas-creative-properties');
  const timeline = document.getElementById('canvas-video-timeline');
  const timelineTracks = document.getElementById('canvas-video-track-list');
  const timelineMeta = document.getElementById('canvas-video-meta');
  const title = document.getElementById('canvas-creative-title');
  const subtitle = document.getElementById('canvas-creative-subtitle');
  const emptyState = document.getElementById('canvas-empty-state');
  const noFilesHint = document.getElementById('canvas-no-files-hint');
  const fileBrowser = document.getElementById('canvas-file-browser');
  const editorWrap = document.getElementById('canvas-editor-wrap');
  const previewShell = document.getElementById('canvas-preview-shell');
  const previewFrame = document.getElementById('canvas-preview-frame');
  if (!shell || !library || !stage || !props) return;
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  if (mode !== 'video') {
    if (isCreativePlaybackActive()) stopCreativePlayback({ persist: false });
    stopCreativeAudioPreview();
  }
  if (!isStructuredCreativeMode(mode)) {
    setCreativeStageLastMode(null);
    setCreativeStageZoomMode('auto');
    setCreativeStageViewportSignature('');
    disposeCreativeFabricBridge();
    shell.style.display = 'none';
    return;
  }
  if (creativeStageLastMode !== mode) {
    setCreativeStageLastMode(mode);
    setCreativeStageZoomMode('auto');
    setCreativeStageViewportSignature('');
  }
  if (emptyState) emptyState.style.display = 'none';
  if (noFilesHint) noFilesHint.style.display = 'none';
  if (fileBrowser) fileBrowser.style.display = 'none';
  if (editorWrap) editorWrap.style.display = 'none';
  if (previewShell) previewShell.style.display = 'none';
  if (previewFrame) previewFrame.style.display = 'none';
  try {
    ensureCreativeSceneForMode(mode);
    setCreativeTimelineMs(Math.max(0, Math.min(Math.max(1000, Number(creativeSceneDoc.durationMs) || 12000), creativeTimelineMs)));
    return renderCreativeWorkspaceStudioV3({ shell, library, stage, props, timeline, timelineTracks, timelineMeta, title, subtitle, mode, skipStageRender: options.skipStageRender === true });
  } catch (err) {
    shell.style.display = 'flex';
    if (title) title.textContent = getStructuredCreativeModeLabel(mode);
    if (subtitle) subtitle.textContent = 'Creative workspace recovered from a render error';
    library.innerHTML = `<div style="padding:16px;color:#a8a29e;font-size:11px;line-height:1.7">The creative library could not render for this frame.</div>`;
    stage.style.width = '100%';
    stage.style.height = '100%';
    stage.style.background = 'linear-gradient(180deg,#18181b,#27272a)';
    stage.innerHTML = `<div style="position:absolute;inset:18px;display:flex;align-items:center;justify-content:center;border:1px dashed rgba(248,113,113,0.45);border-radius:18px;color:#fecaca;font-size:12px;font-weight:700;text-align:center;padding:24px">Creative workspace render error<br>${escHtml(String(err?.message || err || 'Unknown error'))}</div>`;
    props.innerHTML = `<div style="padding:18px 16px"><div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#fca5a5">Render Error</div><div style="font-size:12px;color:#e7e5e4;line-height:1.7;margin-top:10px">${escHtml(String(err?.stack || err?.message || err || 'Unknown error')).slice(0, 2000)}</div></div>`;
    if (timeline) timeline.style.display = 'none';
    addProcessEntry('error', `Creative workspace render failed: ${String(err?.message || err || 'Unknown error')}`);
    return;
  }
  shell.style.display = 'flex';
  if (title) title.textContent = getStructuredCreativeModeLabel(mode);
  if (subtitle) subtitle.textContent = mode === 'video'
    ? 'Shared scene graph with a video timeline foundation'
    : 'Shared scene graph with direct composition controls';

  const selected = getSelectedCreativeElement();
  library.innerHTML = `<div style="padding:10px 14px;border-bottom:1px solid rgba(255,255,255,0.06)"><button onclick="canvasOpenHyperframesCatalog()" style="width:100%;text-align:left;padding:8px 10px;border:1px solid rgba(255,255,255,0.12);background:linear-gradient(135deg,#0ea5e9,#6366f1);color:#fff;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer">＋ HyperFrames Catalog</button></div>` + (mode === 'video' ? renderCompositionAssetSection() : '') + Object.entries(getActiveCreativeElementLibrary()).map(([section, items]) => `
    <div style="padding:14px 14px 6px">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e;margin-bottom:8px">${escHtml(section)}</div>
      <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px">
        ${items.map((item) => `
          <button onclick="canvasAddCreativeLibraryItem('${escHtml(section)}','${escHtml(item.kind)}')" style="text-align:left;border:1px solid rgba(255,255,255,0.09);background:rgba(255,255,255,0.04);color:#f5f5f4;border-radius:10px;padding:10px 10px 9px;cursor:pointer">
            <div style="font-size:12px;font-weight:700">${escHtml(item.label)}</div>
            <div style="font-size:10px;color:#a8a29e;margin-top:4px">${escHtml(item.type)}</div>
          </button>
        `).join('')}
      </div>
    </div>
  `).join('');

  stage.style.width = `${creativeSceneDoc.width}px`;
  stage.style.height = `${creativeSceneDoc.height}px`;
  stage.style.background = creativeSceneDoc.background || '#ffffff';
  stage.innerHTML = creativeSceneDoc.elements
    .slice()
    .sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0))
    .map((element) => {
      const selectedClass = element.id === creativeSelectedId ? '2px solid #38bdf8' : '1px solid transparent';
      const baseStyle = [
        'position:absolute',
        `left:${Number(element.x) || 0}px`,
        `top:${Number(element.y) || 0}px`,
        `width:${Math.max(8, Number(element.width) || 0)}px`,
        `height:${Math.max(8, Number(element.height) || 0)}px`,
        `opacity:${Number.isFinite(Number(element.opacity)) ? Number(element.opacity) : 1}`,
        `transform:rotate(${Number(element.rotation) || 0}deg)`,
        `z-index:${Number(element.zIndex) || 0}`,
        `outline:${selectedClass}`,
        'outline-offset:0',
        'cursor:pointer',
      ].join(';');
      if (element.type === 'text') {
        return `<div onclick="canvasSelectCreativeElement('${element.id}')" style="${baseStyle};padding:4px 6px;color:${escHtml(element.meta?.color || '#111827')};font-size:${Number(element.meta?.fontSize) || 24}px;font-weight:${Number(element.meta?.fontWeight) || 700};line-height:${Number(element.meta?.lineHeight) || 1.2};letter-spacing:${Number(element.meta?.letterSpacing) || 0}px;white-space:pre-wrap;overflow:hidden">${escHtml(element.meta?.content || 'Text')}</div>`;
      }
      if (element.type === 'icon') {
        return `<div onclick="canvasSelectCreativeElement('${element.id}')" style="${baseStyle};display:flex;align-items:center;justify-content:center;color:${escHtml(element.meta?.color || '#111827')}"><iconify-icon icon="${escHtml(element.meta?.iconName || 'solar:stars-bold-duotone')}" width="${Math.max(24, Math.min(Number(element.width) || 64, Number(element.height) || 64))}" height="${Math.max(24, Math.min(Number(element.width) || 64, Number(element.height) || 64))}"></iconify-icon></div>`;
      }
      if (element.type === 'image') {
        const bg = element.meta?.source ? `background-image:url('${escHtml(creativeMediaSourceUrl(element.meta.source)).replace(/'/g, '&#39;')}');background-size:cover;background-position:center center;` : 'background:linear-gradient(135deg,#d6d3d1,#f5f5f4);';
        return `<div onclick="canvasSelectCreativeElement('${element.id}')" style="${baseStyle};border-radius:${Number(element.meta?.radius) || 18}px;border:1px dashed rgba(15,23,42,0.18);${bg}"></div>`;
      }
      if (element.type === 'hyperframes') {
        // Mount placeholder — the HyperFrames iframe controller is attached
        // post-render in syncHyperframesControllers(), which keeps a registry
        // keyed by element.id so the iframe survives stage re-renders.
        return `<div onclick="canvasSelectCreativeElement('${element.id}')" data-hyperframes-mount="${escHtml(element.id)}" style="${baseStyle};background:rgba(0,0,0,0.04);overflow:hidden;border-radius:8px"></div>`;
      }
      const fill = element.meta?.fill || '#111827';
      const stroke = element.meta?.stroke || 'transparent';
      const radius = Number(element.meta?.radius) || 0;
      return `<div onclick="canvasSelectCreativeElement('${element.id}')" style="${baseStyle};background:${escHtml(fill)};border:${Math.max(0, Number(element.meta?.strokeWidth) || 0)}px solid ${escHtml(stroke)};border-radius:${radius}px"></div>`;
    }).join('');
  syncHyperframesControllers(stage);
  stage.onclick = (event) => {
    if (event.target === stage) setCreativeSelection(null);
  };

  const selectedContext = selected ? buildSceneSelectionContext(creativeSceneDoc, selected.id) : null;
  props.innerHTML = selected ? `
    <div style="padding:16px 16px 12px;border-bottom:1px solid rgba(255,255,255,0.08)">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e">Selection</div>
      <div style="font-size:15px;font-weight:800;color:#fafaf9;margin-top:6px">${escHtml(selected.type)} · ${escHtml(selected.id)}</div>
      <div style="font-size:11px;color:#a8a29e;line-height:1.6;margin-top:6px">${escHtml(`x ${selected.x} · y ${selected.y} · ${selected.width}×${selected.height}`)}</div>
      <div style="font-size:10px;color:#a8a29e;line-height:1.5;margin-top:6px">${escHtml(mode === 'video' ? 'Drag on stage to create or update a keyframe at the current playhead.' : 'Drag on stage to move elements. Use the corner handle to resize.')}</div>
    </div>
    <div style="padding:14px 16px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
      ${renderCreativePropertyField('X', 'x', selected.x)}
      ${renderCreativePropertyField('Y', 'y', selected.y)}
      ${renderCreativePropertyField('Width', 'width', selected.width)}
      ${renderCreativePropertyField('Height', 'height', selected.height)}
      ${renderCreativePropertyField('Rotate', 'rotation', selected.rotation)}
      ${renderCreativePropertyField('Opacity', 'opacity', selected.opacity, 'number', { step: '0.1', min: '0', max: '1' })}
    </div>
    ${selected.type === 'text' ? `
      <div style="padding:0 16px 14px">
        ${renderCreativePropertyTextarea('Content', 'meta.content', selected.meta?.content || '')}
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px">
          ${renderCreativePropertyField('Font Size', 'meta.fontSize', selected.meta?.fontSize || 24)}
          ${renderCreativePropertyField('Weight', 'meta.fontWeight', selected.meta?.fontWeight || 700)}
          ${renderCreativePropertyField('Line Height', 'meta.lineHeight', selected.meta?.lineHeight || 1.2, 'number', { step: '0.1' })}
          ${renderCreativePropertyField('Color', 'meta.color', selected.meta?.color || '#111827', 'color')}
        </div>
      </div>` : ''}
    ${selected.type === 'shape' ? `
      <div style="padding:0 16px 14px">
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
          ${renderCreativePropertyField('Fill', 'meta.fill', selected.meta?.fill || '#111827', 'color')}
          ${renderCreativePropertyField('Stroke', 'meta.stroke', selected.meta?.stroke || '#111827', 'color')}
          ${renderCreativePropertyField('Radius', 'meta.radius', selected.meta?.radius || 0)}
          ${renderCreativePropertyField('Stroke Width', 'meta.strokeWidth', selected.meta?.strokeWidth || 0)}
        </div>
      </div>` : ''}
    ${selected.type === 'hyperframes' ? renderHyperframesInspector(selected) : ''}
    ${selected.type === 'icon' ? `
      <div style="padding:0 16px 14px">
        ${renderCreativePropertyField('Icon', 'meta.iconName', selected.meta?.iconName || 'solar:stars-bold-duotone', 'text')}
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px">
          ${renderCreativePropertyField('Color', 'meta.color', selected.meta?.color || '#111827', 'color')}
        </div>
      </div>` : ''}
    <div style="padding:4px 16px 16px;display:flex;flex-wrap:wrap;gap:8px">
      <button onclick="canvasDeleteCreativeSelection()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(239,68,68,0.28);background:rgba(239,68,68,0.12);color:#fca5a5;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer"><iconify-icon icon="solar:trash-bin-trash-bold-duotone" width="14" height="14"></iconify-icon>Delete</button>
      <button onclick="canvasNudgeCreativeZ(1)" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.05);color:#f5f5f4;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer"><iconify-icon icon="solar:arrow-up-bold-duotone" width="14" height="14"></iconify-icon>Forward</button>
      <button onclick="canvasNudgeCreativeZ(-1)" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.05);color:#f5f5f4;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer"><iconify-icon icon="solar:arrow-down-bold-duotone" width="14" height="14"></iconify-icon>Back</button>
    </div>
    <div style="padding:0 16px 16px">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e;margin-bottom:8px">AI Focus</div>
      <pre style="margin:0;padding:12px;border-radius:12px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.03);color:#d6d3d1;font-size:10px;line-height:1.65;white-space:pre-wrap">${escHtml(JSON.stringify(selectedContext, null, 2).slice(0, 2200))}</pre>
    </div>
  ` : `
    <div style="padding:18px 16px">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e">Properties</div>
      <div style="font-size:13px;font-weight:700;color:#fafaf9;margin-top:10px">Nothing selected</div>
      <div style="font-size:11px;color:#a8a29e;line-height:1.7;margin-top:8px">Select an element on the stage and this panel will expose focused controls and AI context.</div>
    </div>
  `;

  if (timeline && timelineTracks && timelineMeta) {
    const isVideo = mode === 'video';
    timeline.style.display = isVideo ? 'block' : 'none';
    if (isVideo) {
      timelineMeta.textContent = `${creativeSceneDoc.elements.length} tracks · 12s draft`;
      timelineTracks.innerHTML = creativeSceneDoc.elements.map((element, idx) => `
        <div style="display:grid;grid-template-columns:160px minmax(0,1fr);gap:10px;align-items:center">
          <div style="font-size:11px;color:${element.id === creativeSelectedId ? '#f8fafc' : '#a8a29e'};font-weight:${element.id === creativeSelectedId ? '700' : '600'}">${escHtml(element.meta?.content || element.meta?.iconName || `${element.type} ${idx + 1}`)}</div>
          <div style="height:16px;border-radius:999px;background:rgba(255,255,255,0.06);position:relative;overflow:hidden">
            <div style="position:absolute;left:${8 + idx * 6}%;top:2px;bottom:2px;width:${Math.max(18, 28 - idx)}%;border-radius:999px;background:${element.id === creativeSelectedId ? 'linear-gradient(90deg,#38bdf8,#60a5fa)' : 'linear-gradient(90deg,#d6b75e,#f0d98b)'}"></div>
          </div>
        </div>
      `).join('');
    }
  }
}

function renderCreativePropertyField(label, key, value, type = 'number', extra = {}) {
  const step = extra.step ? `step="${escHtml(extra.step)}"` : '';
  const min = extra.min ? `min="${escHtml(extra.min)}"` : '';
  const max = extra.max ? `max="${escHtml(extra.max)}"` : '';
  const inputValue = type === 'color' || type === 'text'
    ? String(value ?? '')
    : Number.isFinite(Number(value)) ? String(value) : '0';
  return `
    <label style="display:flex;flex-direction:column;gap:5px">
      <span style="font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:#a8a29e">${escHtml(label)}</span>
      <input type="${type}" value="${escHtml(inputValue)}" ${step} ${min} ${max} oninput="canvasUpdateCreativeProperty('${escHtml(key)}', this.value, '${type}')" style="width:100%;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:9px;padding:8px 10px;font-size:12px;font-family:inherit">
    </label>
  `;
}

function renderCreativePropertyTextarea(label, key, value) {
  return `
    <label style="display:flex;flex-direction:column;gap:5px">
      <span style="font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:#a8a29e">${escHtml(label)}</span>
      <textarea oninput="canvasUpdateCreativeProperty('${escHtml(key)}', this.value, 'text')" style="width:100%;min-height:88px;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:10px;padding:10px 12px;font-size:12px;font-family:inherit;resize:vertical">${escHtml(String(value || ''))}</textarea>
    </label>
  `;
}

function renderCreativePropertyFieldV2(label, key, value, type = 'number', extra = {}) {
  const step = extra.step ? `step="${escHtml(extra.step)}"` : '';
  const min = extra.min ? `min="${escHtml(extra.min)}"` : '';
  const max = extra.max ? `max="${escHtml(extra.max)}"` : '';
  const handler = extra.handler || 'canvasUpdateCreativeProperty';
  const inputValue = type === 'color'
    ? (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(value ?? '').trim()) ? String(value).trim() : '#111827')
    : type === 'text'
    ? String(value ?? '')
    : Number.isFinite(Number(value)) ? String(value) : '0';
  return `
    <label style="display:flex;flex-direction:column;gap:5px">
      <span style="font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:#a8a29e">${escHtml(label)}</span>
      <input type="${type}" value="${escHtml(inputValue)}" ${step} ${min} ${max} oninput="${handler}('${escHtml(key)}', this.value, '${type}')" style="width:100%;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:9px;padding:8px 10px;font-size:12px;font-family:inherit">
    </label>
  `;
}

function renderCreativePropertyToggleV2(label, key, value, extra = {}) {
  const handler = extra.handler || 'canvasUpdateCreativeProperty';
  return `
    <label style="display:flex;flex-direction:column;gap:5px;justify-content:flex-end">
      <span style="font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:#a8a29e">${escHtml(label)}</span>
      <label style="display:flex;align-items:center;gap:8px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:9px;padding:9px 10px;font-size:12px">
        <input type="checkbox" ${value ? 'checked' : ''} onchange="${handler}('${escHtml(key)}', this.checked, 'boolean')">
        <span>${value ? 'On' : 'Off'}</span>
      </label>
    </label>
  `;
}

function renderCreativePropertyTextareaV2(label, key, value, extra = {}) {
  const handler = extra.handler || 'canvasUpdateCreativeProperty';
  return `
    <label style="display:flex;flex-direction:column;gap:5px">
      <span style="font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:#a8a29e">${escHtml(label)}</span>
      <textarea oninput="${handler}('${escHtml(key)}', this.value, 'text')" style="width:100%;min-height:88px;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:10px;padding:10px 12px;font-size:12px;font-family:inherit;resize:vertical">${escHtml(String(value || ''))}</textarea>
    </label>
  `;
}

function renderCreativeKeyframeSectionV2(selected) {
  const keyframes = Array.isArray(selected?.meta?.keyframes) ? selected.meta.keyframes.slice().sort((a, b) => (a.atMs || 0) - (b.atMs || 0)) : [];
  const currentEase = keyframes.find((keyframe) => Number(keyframe.atMs) === Number(creativeTimelineMs))?.ease || '';
  return `
    <div style="padding:0 16px 14px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
        <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e">Keyframes</div>
        <button onclick="canvasAddCreativeKeyframe()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(56,189,248,0.35);background:rgba(56,189,248,0.14);color:#7dd3fc;border-radius:8px;padding:6px 9px;font-size:11px;font-weight:700;cursor:pointer"><iconify-icon icon="solar:add-circle-bold-duotone" width="14" height="14"></iconify-icon>Add @ ${escHtml(formatCreativeTimelineTime(creativeTimelineMs))}</button>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px">
        <button onclick="canvasApplyCreativeAnimationPreset('fade_in')" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(214,183,94,0.32);background:rgba(214,183,94,0.14);color:#fdba74;border-radius:8px;padding:6px 9px;font-size:11px;font-weight:700;cursor:pointer">Fade In</button>
        <button onclick="canvasApplyCreativeAnimationPreset('slide_up')" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(56,189,248,0.32);background:rgba(56,189,248,0.14);color:#7dd3fc;border-radius:8px;padding:6px 9px;font-size:11px;font-weight:700;cursor:pointer">Slide Up</button>
        <button onclick="canvasApplyCreativeAnimationPreset('fade_slide_up')" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(168,85,247,0.32);background:rgba(168,85,247,0.14);color:#d8b4fe;border-radius:8px;padding:6px 9px;font-size:11px;font-weight:700;cursor:pointer">Fade + Up</button>
      </div>
      <label style="display:flex;flex-direction:column;gap:5px;margin-bottom:10px">
        <span style="font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:#a8a29e">Ease At Playhead</span>
        <select onchange="canvasSetCreativeKeyframeEase(this.value)" style="width:100%;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:10px;padding:9px 10px;font-size:12px;font-family:inherit">
          <option value="">Choose ease...</option>
          ${['power2.out', 'power2.inOut', 'power3.out', 'power3.inOut', 'back.out(1.7)'].map((ease) => `
            <option value="${escHtml(ease)}" ${currentEase === ease ? 'selected' : ''}>${escHtml(ease)}</option>
          `).join('')}
        </select>
      </label>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px">
        <button onclick="canvasApplyCreativeAnimationPreset('fade_in')" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(214,183,94,0.32);background:rgba(214,183,94,0.14);color:#fdba74;border-radius:8px;padding:6px 9px;font-size:11px;font-weight:700;cursor:pointer">Fade In</button>
        <button onclick="canvasApplyCreativeAnimationPreset('slide_up')" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(56,189,248,0.32);background:rgba(56,189,248,0.14);color:#7dd3fc;border-radius:8px;padding:6px 9px;font-size:11px;font-weight:700;cursor:pointer">Slide Up</button>
        <button onclick="canvasApplyCreativeAnimationPreset('fade_slide_up')" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(168,85,247,0.32);background:rgba(168,85,247,0.14);color:#d8b4fe;border-radius:8px;padding:6px 9px;font-size:11px;font-weight:700;cursor:pointer">Fade + Up</button>
      </div>
      <label style="display:flex;flex-direction:column;gap:5px;margin-bottom:10px">
        <span style="font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:#a8a29e">Ease At Playhead</span>
        <select onchange="canvasSetCreativeKeyframeEase(this.value)" style="width:100%;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:10px;padding:9px 10px;font-size:12px;font-family:inherit">
          <option value="">Choose ease...</option>
          ${['power2.out', 'power2.inOut', 'power3.out', 'power3.inOut', 'back.out(1.7)'].map((ease) => `
            <option value="${escHtml(ease)}" ${currentEase === ease ? 'selected' : ''}>${escHtml(ease)}</option>
          `).join('')}
        </select>
      </label>
      ${keyframes.length ? keyframes.map((keyframe) => `
        <div style="display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;padding:8px 10px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.03);border-radius:10px;margin-bottom:8px">
          <div>
            <div style="font-size:11px;font-weight:700;color:#fafaf9">${escHtml(formatCreativeTimelineTime(keyframe.atMs))}</div>
            <div style="font-size:10px;color:#a8a29e;margin-top:3px">${escHtml(`x ${Math.round(Number(keyframe.x ?? selected.x) || 0)} | y ${Math.round(Number(keyframe.y ?? selected.y) || 0)} | opacity ${Number(keyframe.opacity ?? selected.opacity ?? 1).toFixed(2)}${keyframe.ease ? ` | ${keyframe.ease}` : ''}`)}</div>
          </div>
          <button onclick="canvasDeleteCreativeKeyframe('${escHtml(keyframe.id)}')" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(239,68,68,0.24);background:rgba(239,68,68,0.12);color:#fca5a5;border-radius:8px;padding:6px 8px;font-size:11px;font-weight:700;cursor:pointer"><iconify-icon icon="solar:trash-bin-trash-bold-duotone" width="13" height="13"></iconify-icon></button>
        </div>
      `).join('') : `<div style="font-size:11px;color:#a8a29e;line-height:1.6">No keyframes yet. Scrub the playhead, then add one from the current element state.</div>`}
    </div>
  `;
}

function renderCreativeStageElementV2(baseElement, mode) {
  const element = getRenderedCreativeElement(baseElement, mode);
  const selectedClass = baseElement.id === creativeSelectedId ? '2px solid #38bdf8' : '1px solid transparent';
  const canResize = baseElement.id === creativeSelectedId && baseElement.locked !== true && baseElement.visible !== false;
  const resizeHandle = canResize
    ? `<div data-creative-resize-handle="true" title="Drag to resize" style="position:absolute;right:6px;bottom:6px;width:12px;height:12px;border-radius:4px;background:#f8fafc;border:2px solid #0f172a;box-shadow:0 0 0 1px rgba(56,189,248,0.65);cursor:nwse-resize;z-index:3"></div>`
    : '';
  const sharedStyle = [
    'position:absolute',
    `left:${Number(element.x) || 0}px`,
    `top:${Number(element.y) || 0}px`,
    `width:${Math.max(8, Number(element.width) || 0)}px`,
    `height:${Math.max(8, Number(element.height) || 0)}px`,
    `opacity:${Number.isFinite(Number(element.opacity)) ? Number(element.opacity) : 1}`,
    `transform:rotate(${Number(element.rotation) || 0}deg)`,
    `z-index:${Number(baseElement.zIndex) || 0}`,
    `outline:${selectedClass}`,
    `box-shadow:${baseElement.locked ? 'inset 0 0 0 1px rgba(250,204,21,0.85)' : 'none'}`,
    `visibility:${baseElement.visible === false ? 'hidden' : 'visible'}`,
    `pointer-events:${baseElement.visible === false ? 'none' : 'auto'}`,
    'outline-offset:0',
    `cursor:${baseElement.locked ? 'not-allowed' : (baseElement.id === creativeSelectedId ? 'grab' : 'pointer')}`,
    'touch-action:none',
  ].join(';');
  const clickAttr = `onclick="canvasSelectCreativeElement('${baseElement.id}')"`;
  const baseAttrs = `${clickAttr} data-creative-element-id="${escHtml(baseElement.id)}"`;
  if (baseElement.type === 'text') {
    return `<div ${baseAttrs} style="${sharedStyle}"><div style="width:100%;height:100%;padding:4px 6px;box-sizing:border-box;color:${escHtml(baseElement.meta?.color || '#111827')};font-size:${Number(baseElement.meta?.fontSize) || 24}px;font-weight:${Number(baseElement.meta?.fontWeight) || 700};font-family:${escHtml(baseElement.meta?.fontFamily || 'Manrope')};font-style:${escHtml(baseElement.meta?.fontStyle || 'normal')};line-height:${Number(baseElement.meta?.lineHeight) || 1.2};letter-spacing:${Number(baseElement.meta?.letterSpacing) || 0}px;text-align:${escHtml(baseElement.meta?.textAlign || 'left')};white-space:pre-wrap;overflow:hidden">${escHtml(baseElement.meta?.content || 'Text')}</div>${resizeHandle}</div>`;
  }
  if (baseElement.type === 'icon') {
    const size = Math.max(24, Math.min(Number(element.width) || 64, Number(element.height) || 64));
    return `<div ${baseAttrs} style="${sharedStyle}"><div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:${escHtml(baseElement.meta?.color || '#111827')}"><iconify-icon icon="${escHtml(baseElement.meta?.iconName || 'solar:stars-bold-duotone')}" width="${size}" height="${size}"></iconify-icon></div>${resizeHandle}</div>`;
  }
  if (baseElement.type === 'image') {
    const bg = baseElement.meta?.source
      ? `background-image:url('${escHtml(creativeMediaSourceUrl(baseElement.meta.source)).replace(/'/g, '&#39;')}');background-size:${escHtml(baseElement.meta?.fit || 'cover')};background-position:center center;`
      : 'background:linear-gradient(135deg,#d6d3d1,#f5f5f4);';
    return `<div ${baseAttrs} style="${sharedStyle}"><div style="width:100%;height:100%;border-radius:${Number(baseElement.meta?.radius) || 18}px;border:1px dashed rgba(15,23,42,0.18);${bg}"></div>${resizeHandle}</div>`;
  }
  if (baseElement.type === 'video') {
    const source = escHtml(creativeMediaSourceUrl(baseElement.meta?.source || ''));
    const fit = escHtml(String(baseElement.meta?.fit || 'cover'));
    const radius = Number(baseElement.meta?.radius) || 18;
    const poster = baseElement.meta?.poster ? ` poster="${escHtml(creativeMediaSourceUrl(baseElement.meta.poster))}"` : '';
    const body = source
      ? `<video data-creative-video-element="${escHtml(baseElement.id)}" src="${source}"${poster} muted playsinline preload="auto" style="width:100%;height:100%;object-fit:${fit};border-radius:${radius}px;display:block;background:#111827"></video>`
      : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;border-radius:${radius}px;border:1px dashed rgba(15,23,42,0.18);background:linear-gradient(135deg,#1f2937,#374151);color:#f9fafb;font-size:12px;font-weight:800">Video</div>`;
    return `<div ${baseAttrs} style="${sharedStyle}">${body}${resizeHandle}</div>`;
  }
  if (baseElement.type === 'group') {
    const component = String(baseElement.meta?.component || 'component');
    return `<div ${baseAttrs} style="${sharedStyle}"><div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;border-radius:${component === 'badge' ? 999 : 18}px;border:1px solid rgba(255,255,255,0.16);background:linear-gradient(135deg,#1f2937,#334155);color:#f8fafc;font-size:12px;font-weight:800;letter-spacing:0.04em;text-transform:${component === 'badge' ? 'uppercase' : 'none'}">${escHtml(component)}</div>${resizeHandle}</div>`;
  }
  const shape = String(baseElement.meta?.shape || 'rect');
  const fill = baseElement.meta?.fill || '#111827';
  const stroke = baseElement.meta?.stroke || 'transparent';
  const strokeWidth = Math.max(0, Number(baseElement.meta?.strokeWidth) || 0);
  const radius = shape === 'circle' ? 999 : Math.max(0, Number(baseElement.meta?.radius) || 0);
  if (shape === 'line' || shape === 'arrow') {
    const arrowHead = shape === 'arrow'
      ? `<div style="position:absolute;right:-1px;top:50%;transform:translateY(-50%);width:0;height:0;border-top:${Math.max(6, strokeWidth * 2)}px solid transparent;border-bottom:${Math.max(6, strokeWidth * 2)}px solid transparent;border-left:${Math.max(10, strokeWidth * 3)}px solid ${escHtml(stroke || fill)}"></div>`
      : '';
    return `<div ${baseAttrs} style="${sharedStyle};background:${escHtml(stroke || fill)};border-radius:999px">${arrowHead}${resizeHandle}</div>`;
  }
  return `<div ${baseAttrs} style="${sharedStyle};background:${escHtml(fill)};border:${strokeWidth}px solid ${escHtml(stroke)};border-radius:${radius}px">${resizeHandle}</div>`;
}

function renderCreativeWorkspaceV2({ shell, library, stage, props, timeline, timelineTracks, timelineMeta, title, subtitle, mode }) {
  shell.style.display = 'flex';
  shell.style.position = 'relative';
  shell.style.zIndex = '2';
  if (title) title.textContent = getStructuredCreativeModeLabel(mode);
  if (subtitle) subtitle.textContent = mode === 'video'
    ? 'Shared scene graph with timeline, playhead, and keyframes'
    : 'Shared scene graph with direct composition controls';
  const selected = getSelectedCreativeElement();
  const selectedContext = selected ? buildSceneSelectionContext(creativeSceneDoc, selected.id) : null;
  const selectedRendered = selected ? getRenderedCreativeElement(selected, mode) : null;

  library.innerHTML = `<div style="padding:10px 14px;border-bottom:1px solid rgba(255,255,255,0.06)"><button onclick="canvasOpenHyperframesCatalog()" style="width:100%;text-align:left;padding:8px 10px;border:1px solid rgba(255,255,255,0.12);background:linear-gradient(135deg,#0ea5e9,#6366f1);color:#fff;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer">＋ HyperFrames Catalog</button></div>` + (mode === 'video' ? renderCompositionAssetSection() : '') + Object.entries(getActiveCreativeElementLibrary()).map(([section, items]) => `
    <div style="padding:14px 14px 6px">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e;margin-bottom:8px">${escHtml(section)}</div>
      <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px">
        ${items.map((item) => `
          <button onclick="canvasAddCreativeLibraryItem('${escHtml(section)}','${escHtml(item.kind)}')" style="text-align:left;border:1px solid rgba(255,255,255,0.09);background:rgba(255,255,255,0.04);color:#f5f5f4;border-radius:10px;padding:10px 10px 9px;cursor:pointer">
            <div style="font-size:12px;font-weight:700">${escHtml(item.label)}</div>
            <div style="font-size:10px;color:#a8a29e;margin-top:4px">${escHtml(item.type)}</div>
          </button>
        `).join('')}
      </div>
    </div>
  `).join('');
  library.style.minWidth = '0';
  library.style.overflowY = 'auto';

  stage.style.width = `${creativeSceneDoc.width}px`;
  stage.style.height = `${creativeSceneDoc.height}px`;
  stage.style.background = creativeSceneDoc.background || '#ffffff';
  stage.style.maxWidth = '100%';
  stage.innerHTML = creativeSceneDoc.elements
    .slice()
    .sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0))
    .map((element) => renderCreativeStageElementV2(element, mode))
    .join('');
  bindCreativeStageInteractions(stage, mode);
  stage.onclick = (event) => {
    if (event.target === stage) setCreativeSelection(null);
  };

  const stageWrap = document.getElementById('canvas-creative-stage-wrap');
  if (stageWrap) {
    stageWrap.style.minWidth = '0';
    stageWrap.style.position = 'relative';
    stageWrap.style.isolation = 'isolate';
  }

  props.style.minWidth = '0';
  props.style.overflowX = 'hidden';
  props.style.overflowY = 'auto';
  const propertyElement = mode === 'video' && selectedRendered ? { ...selected, ...selectedRendered } : selected;

  props.innerHTML = selected ? `
    <div style="padding:16px 16px 12px;border-bottom:1px solid rgba(255,255,255,0.08)">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e">Selection</div>
      <div style="font-size:15px;font-weight:800;color:#fafaf9;margin-top:6px">${escHtml(selected.type)} · ${escHtml(selected.id)}</div>
      <div style="font-size:11px;color:#a8a29e;line-height:1.6;margin-top:6px">${escHtml(`x ${Math.round(selectedRendered?.x || selected.x)} · y ${Math.round(selectedRendered?.y || selected.y)} · ${Math.round(selectedRendered?.width || selected.width)}×${Math.round(selectedRendered?.height || selected.height)}`)}</div>
      ${mode === 'video' ? `<div style="font-size:10px;color:#7dd3fc;margin-top:6px">Playhead ${formatCreativeTimelineTime(creativeTimelineMs)} · ${Array.isArray(selected.meta?.keyframes) ? selected.meta.keyframes.length : 0} keyframes</div>` : ''}
    </div>
    <div style="padding:14px 16px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
      ${renderCreativePropertyFieldV2('X', 'x', propertyElement?.x ?? selected.x)}
      ${renderCreativePropertyFieldV2('Y', 'y', propertyElement?.y ?? selected.y)}
      ${renderCreativePropertyFieldV2('Width', 'width', propertyElement?.width ?? selected.width)}
      ${renderCreativePropertyFieldV2('Height', 'height', propertyElement?.height ?? selected.height)}
      ${renderCreativePropertyFieldV2('Rotate', 'rotation', propertyElement?.rotation ?? selected.rotation)}
      ${renderCreativePropertyFieldV2('Opacity', 'opacity', propertyElement?.opacity ?? selected.opacity, 'number', { step: '0.1', min: '0', max: '1' })}
      ${renderCreativePropertyFieldV2('Z Index', 'zIndex', selected.zIndex)}
      ${renderCreativePropertyToggleV2('Visible', 'visible', selected.visible !== false)}
      ${renderCreativePropertyToggleV2('Locked', 'locked', selected.locked === true)}
    </div>
    ${selected.type === 'text' ? `
      <div style="padding:0 16px 14px">
        ${renderCreativePropertyTextareaV2('Content', 'meta.content', selected.meta?.content || '')}
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px">
          ${renderCreativePropertyFieldV2('Font Size', 'meta.fontSize', selected.meta?.fontSize || 24)}
          ${renderCreativePropertyFieldV2('Weight', 'meta.fontWeight', selected.meta?.fontWeight || 700)}
          ${renderCreativePropertyFieldV2('Font Family', 'meta.fontFamily', selected.meta?.fontFamily || 'Manrope', 'text')}
          ${renderCreativePropertyFieldV2('Align', 'meta.textAlign', selected.meta?.textAlign || 'left', 'text')}
          ${renderCreativePropertyFieldV2('Line Height', 'meta.lineHeight', selected.meta?.lineHeight || 1.2, 'number', { step: '0.1' })}
          ${renderCreativePropertyFieldV2('Letter Spacing', 'meta.letterSpacing', selected.meta?.letterSpacing || 0, 'number', { step: '0.5' })}
          ${renderCreativePropertyFieldV2('Color', 'meta.color', selected.meta?.color || '#111827', 'color')}
        </div>
        <div style="margin-top:10px;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.03);font-size:11px;color:#d6d3d1;line-height:1.7">
          <div><strong>Measurement:</strong> ${escHtml(selected.meta?.pretextMeasured ? 'Pretext' : (selected.meta?.measurement?.kind || 'fallback'))}</div>
          <div><strong>Lines:</strong> ${escHtml(String(selected.meta?.measurement?.lineCount || 1))} · <strong>Height:</strong> ${escHtml(String(Math.round(Number(selected.meta?.measurement?.height || selected.height || 0))))} px</div>
        </div>
      </div>` : ''}
    ${selected.type === 'shape' ? `
      <div style="padding:0 16px 14px">
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
          ${renderCreativePropertyFieldV2('Shape', 'meta.shape', selected.meta?.shape || 'rect', 'text')}
          ${renderCreativePropertyFieldV2('Fill', 'meta.fill', selected.meta?.fill || '#111827', 'color')}
          ${renderCreativePropertyFieldV2('Stroke', 'meta.stroke', selected.meta?.stroke || '#111827', 'color')}
          ${renderCreativePropertyFieldV2('Radius', 'meta.radius', selected.meta?.radius || 0)}
          ${renderCreativePropertyFieldV2('Stroke Width', 'meta.strokeWidth', selected.meta?.strokeWidth || 0)}
        </div>
      </div>` : ''}
    ${selected.type === 'icon' ? `
      <div style="padding:0 16px 14px">
        ${renderCreativePropertyFieldV2('Icon', 'meta.iconName', selected.meta?.iconName || 'solar:stars-bold-duotone', 'text')}
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px">
          ${renderCreativePropertyFieldV2('Color', 'meta.color', selected.meta?.color || '#111827', 'color')}
        </div>
      </div>` : ''}
    ${selected.type === 'image' || selected.type === 'video' ? `
        <div style="padding:0 16px 14px">
          ${renderCreativePropertyFieldV2('Source', 'meta.source', selected.meta?.source || '', 'text')}
          <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px">
            ${renderCreativePropertyFieldV2('Fit', 'meta.fit', selected.meta?.fit || 'cover', 'text')}
            ${renderCreativePropertyFieldV2('Radius', 'meta.radius', selected.meta?.radius || 18)}
          </div>
          ${selected.type === 'video' ? `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px">
            ${renderCreativePropertyFieldV2('Start Ms', 'meta.timelineStartMs', selected.meta?.timelineStartMs || 0)}
            ${renderCreativePropertyFieldV2('Trim Start', 'meta.trimStartMs', selected.meta?.trimStartMs || 0)}
          </div>` : ''}
        </div>` : ''}
    ${selected.type === 'group' ? `
      <div style="padding:0 16px 14px">
        ${renderCreativePropertyFieldV2('Component', 'meta.component', selected.meta?.component || 'card', 'text')}
      </div>` : ''}
    ${mode === 'video' ? renderCreativeKeyframeSectionV2(selected) : ''}
    <div style="padding:4px 16px 16px;display:flex;flex-wrap:wrap;gap:8px">
      <button onclick="canvasDeleteCreativeSelection()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(239,68,68,0.28);background:rgba(239,68,68,0.12);color:#fca5a5;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer"><iconify-icon icon="solar:trash-bin-trash-bold-duotone" width="14" height="14"></iconify-icon>Delete</button>
      <button onclick="canvasNudgeCreativeZ(1)" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.05);color:#f5f5f4;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer"><iconify-icon icon="solar:arrow-up-bold-duotone" width="14" height="14"></iconify-icon>Forward</button>
      <button onclick="canvasNudgeCreativeZ(-1)" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.05);color:#f5f5f4;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer"><iconify-icon icon="solar:arrow-down-bold-duotone" width="14" height="14"></iconify-icon>Back</button>
    </div>
    <div style="padding:0 16px 16px">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e;margin-bottom:8px">AI Focus</div>
      <pre style="margin:0;padding:12px;border-radius:12px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.03);color:#d6d3d1;font-size:10px;line-height:1.65;white-space:pre-wrap">${escHtml(JSON.stringify(selectedContext, null, 2).slice(0, 2200))}</pre>
    </div>
  ` : `
    <div style="padding:18px 16px">
      <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e">Scene</div>
      <div style="font-size:13px;font-weight:700;color:#fafaf9;margin-top:10px">${escHtml(getStructuredCreativeModeLabel(mode))}</div>
      <div style="font-size:11px;color:#a8a29e;line-height:1.7;margin-top:8px">No element selected. Adjust the scene shell directly or select an element on the stage for shared property controls.</div>
    </div>
    <div style="padding:0 16px 14px">
      <label style="display:flex;flex-direction:column;gap:5px;margin-bottom:10px">
        <span style="font-size:10px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:#a8a29e">Canvas Preset</span>
        <select onchange="canvasApplyCreativeSizePreset(this.value)" style="width:100%;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:10px;padding:9px 10px;font-size:12px;font-family:inherit">
          <option value="">Choose a preset…</option>
          ${Object.entries(CREATIVE_SIZE_PRESETS).map(([presetKey, preset]) => `
            <option value="${escHtml(presetKey)}">${escHtml(`${preset.label} · ${preset.width}×${preset.height}`)}</option>
          `).join('')}
        </select>
      </label>
      <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
      ${renderCreativePropertyFieldV2('Canvas Width', 'width', creativeSceneDoc.width, 'number', { handler: 'canvasUpdateCreativeDocumentProperty' })}
      ${renderCreativePropertyFieldV2('Canvas Height', 'height', creativeSceneDoc.height, 'number', { handler: 'canvasUpdateCreativeDocumentProperty' })}
      ${renderCreativePropertyFieldV2('Background', 'background', creativeSceneDoc.background || '#ffffff', 'color', { handler: 'canvasUpdateCreativeDocumentProperty' })}
      ${mode === 'video' ? renderCreativePropertyFieldV2('Duration (ms)', 'durationMs', creativeSceneDoc.durationMs || 12000, 'number', { min: '1000', step: '250', handler: 'canvasUpdateCreativeDocumentProperty' }) : ''}
            ${mode === 'video' ? renderCreativePropertyFieldV2('Frame Rate', 'frameRate', creativeSceneDoc.frameRate || 60, 'number', { min: '60', step: '1', handler: 'canvasUpdateCreativeDocumentProperty' }) : ''}
      </div>
    </div>
    ${mode === 'video' ? `
      <div style="padding:0 16px 16px">
        <div style="font-size:10px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#a8a29e;margin-bottom:8px">Timeline</div>
        <div style="font-size:11px;color:#d6d3d1;margin-bottom:8px">Playhead ${escHtml(formatCreativeTimelineTime(creativeTimelineMs))}</div>
          <input type="range" data-creative-timeline-range="true" min="0" max="${Math.max(1000, Number(creativeSceneDoc.durationMs) || 12000)}" step="50" value="${creativeTimelineMs}" oninput="canvasSetCreativeTimeline(this.value)" style="width:100%">
        <div style="display:flex;gap:8px;margin-top:10px">
          <button onclick="toggleCreativePlayback()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(56,189,248,0.35);background:rgba(56,189,248,0.14);color:#7dd3fc;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer">${isCreativePlaybackActive() ? 'Pause' : 'Play'}</button>
          <button onclick="stopCreativePlayback({ reset: true, persist: true })" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.05);color:#f5f5f4;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer">Reset</button>
        </div>
      </div>` : ''}
  `;

  if (timeline && timelineTracks && timelineMeta) {
    const isVideo = mode === 'video';
    timeline.style.display = isVideo ? 'block' : 'none';
    if (isVideo) {
      const durationMs = Math.max(1000, Number(creativeSceneDoc.durationMs) || 12000);
      timelineMeta.textContent = `${creativeSceneDoc.elements.length} tracks · ${formatCreativeTimelineTime(durationMs)} · ${Number(creativeSceneDoc.frameRate) || 60}fps · playhead ${formatCreativeTimelineTime(creativeTimelineMs)}`;
      timelineTracks.innerHTML = `
        <div style="display:grid;grid-template-columns:160px minmax(0,1fr);gap:10px;align-items:center;margin-bottom:10px">
          <div style="display:flex;align-items:center;gap:8px;font-size:11px;color:#7dd3fc;font-weight:700">
            <button onclick="toggleCreativePlayback()" style="display:inline-flex;align-items:center;justify-content:center;border:1px solid rgba(56,189,248,0.35);background:rgba(56,189,248,0.14);color:#7dd3fc;border-radius:8px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">${isCreativePlaybackActive() ? 'Pause' : 'Play'}</button>
            <button onclick="stopCreativePlayback({ reset: true, persist: true })" style="display:inline-flex;align-items:center;justify-content:center;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.05);color:#f5f5f4;border-radius:8px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">Reset</button>
          </div>
        <div><input type="range" data-creative-timeline-range="true" min="0" max="${durationMs}" step="50" value="${creativeTimelineMs}" oninput="canvasSetCreativeTimeline(this.value)" style="width:100%"></div>
        </div>
      ` + renderCompositionTimelineStrip() + creativeSceneDoc.elements.map((element, idx) => {
        const label = element.meta?.content || element.meta?.iconName || element.meta?.component || `${element.type} ${idx + 1}`;
        const keyframes = Array.isArray(element.meta?.keyframes) ? element.meta.keyframes.slice().sort((a, b) => (a.atMs || 0) - (b.atMs || 0)) : [];
        const firstAt = keyframes.length ? Math.max(0, Number(keyframes[0].atMs) || 0) : 0;
        const lastAt = keyframes.length ? Math.max(firstAt, Number(keyframes[keyframes.length - 1].atMs) || 0) : durationMs;
        const left = Math.max(0, Math.min(100, (firstAt / durationMs) * 100));
        const width = Math.max(8, Math.min(100 - left, ((Math.max(firstAt + 300, lastAt) - firstAt) / durationMs) * 100));
        const playheadLeft = Math.max(0, Math.min(100, (creativeTimelineMs / durationMs) * 100));
        return `
          <div style="display:grid;grid-template-columns:160px minmax(0,1fr);gap:10px;align-items:center;margin-bottom:8px">
            <div style="font-size:11px;color:${element.id === creativeSelectedId ? '#f8fafc' : '#a8a29e'};font-weight:${element.id === creativeSelectedId ? '700' : '600'};cursor:pointer" onclick="canvasSelectCreativeElement('${element.id}')">${escHtml(String(label).slice(0, 34))}</div>
            <div style="height:20px;border-radius:999px;background:rgba(255,255,255,0.06);position:relative;overflow:hidden">
              <div style="position:absolute;left:${left}%;top:3px;bottom:3px;width:${width}%;border-radius:999px;background:${element.id === creativeSelectedId ? 'linear-gradient(90deg,#38bdf8,#60a5fa)' : 'linear-gradient(90deg,#d6b75e,#f0d98b)'}"></div>
              ${keyframes.map((keyframe) => {
                const dotLeft = Math.max(0, Math.min(100, ((Number(keyframe.atMs) || 0) / durationMs) * 100));
                return `<div title="${escHtml(formatCreativeTimelineTime(keyframe.atMs))}" style="position:absolute;left:calc(${dotLeft}% - 4px);top:5px;width:8px;height:8px;border-radius:999px;background:${element.id === creativeSelectedId ? '#e0f2fe' : '#fde68a'};box-shadow:0 0 0 2px rgba(15,23,42,0.75)"></div>`;
              }).join('')}
              <div style="position:absolute;left:calc(${playheadLeft}% - 1px);top:0;bottom:0;width:2px;background:#f8fafc;opacity:0.9"></div>
            </div>
          </div>
        `;
      }).join('');
    }
  }
}

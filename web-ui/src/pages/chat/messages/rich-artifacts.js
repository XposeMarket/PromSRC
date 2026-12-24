// Rich cards: products, email, maps, weather, charts, stocks, agent work, connections.
import { renderDesktopConnectionCard } from '../../../features/connectors/connection-chat-card.js';
import { api } from '../../../api.js';
import { renderSourcePills } from '../../../cards/index.js';
import { escHtml, withoutInlineCards, showToast } from '../../../utils.js';
import { wsEventBus } from '../../../ws.js';
import { encodeInlineJsString } from '../shared.js';
import { openSession, persistActiveChat } from '../session/session-switch.js';
import { getChatSessionById } from '../session/session-store.js';
import { syncSessionHistoryToServerById } from '../session/side-chat.js';
import { fetchJsonWithTimeout } from '../stream/active-runs.js';
import { mergeServerSessionSummaries } from '../session/session-loading.js';
import { renderChatMessages } from './timeline.js';
import { formatGoalElapsed } from '../goals.js';
import { normalizePresentedMediaFile, renderPresentedMediaCards } from './generated-media.js';
import { normalizeCanvasPath } from '../canvas/paths.js';

function pcUpdateProductCarouselArrows(track) {
  if (!track) return;
  const carousel = track.closest('.product-carousel');
  if (!carousel) return;
  const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
  const canScrollLeft = track.scrollLeft > 4;
  const canScrollRight = track.scrollLeft < maxScroll - 4;
  const prev = carousel.querySelector('[data-carousel-prev]');
  const next = carousel.querySelector('[data-carousel-next]');
  if (prev) prev.classList.toggle('is-hidden', !canScrollLeft);
  if (next) next.classList.toggle('is-hidden', maxScroll <= 4 || !canScrollRight);
}

function pcScroll(btn, direction = 1) {
  const track = btn.closest('.product-carousel')?.querySelector('[data-carousel]');
  if (!track) return;
  track.scrollBy({ left: 268 * direction, behavior: 'smooth' });
  window.setTimeout(() => pcUpdateProductCarouselArrows(track), 260);
}

function pcScrollRight(btn) { pcScroll(btn, 1); }
function pcScrollLeft(btn) { pcScroll(btn, -1); }

function pcCleanText(value, max = 120) {
  let text = String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/#{2,}/g, '')
    .replace(/\b(?:Shop|Buy)\s+now\b.*$/i, '')
    .trim();
  if (!text) return '';
  if (text.length > max) text = `${text.slice(0, Math.max(0, max - 1)).trim()}…`;
  return text;
}

function pcCleanTitle(item) {
  const raw = String(item?.title || 'Product')
    .replace(/^\s*(?:Amazon\.com|Walmart\.com|Target|Best Buy|eBay)\s*:\s*/i, '')
    .replace(/\s*[-|]\s*(?:Amazon\.com|Walmart\.com|Target|Best Buy|eBay).*$/i, '')
    .trim();
  return pcCleanText(raw || 'Product', 78);
}

function pcCleanDescription(item) {
  const raw = String(item?.description || '')
    .replace(/^\s*[-•]\s*/, '')
    .replace(/\b(?:Customer Review|Ships from|Sold by|delivery|Keyboard shortcuts?|Image unavailable)\b.*$/i, '')
    .trim();
  return pcCleanText(raw, 96);
}

function pcMerchantLabel(item) {
  const merchant = pcCleanText(item?.merchant, 24);
  if (merchant) return merchant;
  try {
    const host = new URL(String(item?.productUrl || '')).hostname.replace(/^www\./, '');
    return pcCleanText(host.split('.')[0], 24);
  } catch {
    return 'Product';
  }
}

export function renderProductCarousel(msg) {
  // Legacy alias path: skip if a `products` rich artifact already covers this
  // message (renderRichArtifacts handles it) to avoid double-rendering.
  if (Array.isArray(msg?.richArtifacts) && msg.richArtifacts.some((a) => a?.type === 'products')) return '';
  return pcRenderCarousel(msg?.productCarousel);
}

function pcRenderCarousel(carousel) {
  const items = Array.isArray(carousel?.items) ? carousel.items : [];
  if (!items.length) return '';
  const title = String(carousel?.title || '');
  const cards = items.map((item) => {
    const imgSrc = item.imagePath
      ? `/api/canvas/download?path=${encodeURIComponent(item.imagePath)}`
      : (item.imageUrl || '');
    const titleText = pcCleanTitle(item);
    const descText = pcCleanDescription(item);
    const merchantText = pcMerchantLabel(item);
    const tagText = String(item.tag || item.badge || '').trim();
    const reviewValue = item.reviews ?? item.reviewCount;
    const stars = item.rating != null
      ? `<span class="pc-rating">★ ${Number(item.rating).toFixed(1)}</span>`
      : '';
    const reviews = reviewValue != null && Number.isFinite(Number(reviewValue)) && Number(reviewValue) > 0
      ? `<span class="pc-reviews">${Number(reviewValue).toLocaleString()} reviews</span>`
      : '';
    const tag = tagText ? `<span class="pc-tag">${escHtml(tagText)}</span>` : '';
    const price = item.price ? `<span class="pc-price">${escHtml(pcCleanText(item.price, 28))}</span>` : '';
    const inlineBadge = tagText ? `<span class="pc-badge-inline">${escHtml(pcCleanText(tagText, 24))}</span>` : '';
    const desc = descText ? `<span class="pc-desc">${escHtml(descText)}</span>` : '';
    const imgEl = imgSrc
      ? `<img class="pc-img" src="${escHtml(imgSrc)}" alt="" loading="lazy" onerror="this.closest('.pc-img-wrap')?.classList.add('pc-img-missing');this.remove()">`
      : '';
    return `<a class="pc-card" href="${escHtml(item.productUrl)}" target="_blank" rel="noopener noreferrer">
        <div class="pc-img-wrap${imgSrc ? '' : ' pc-img-missing'}">${imgEl}<div class="pc-img-placeholder"><span>${escHtml(merchantText)}</span></div>${tag}</div>
        <div class="pc-card-body">
          <div class="pc-merchant">${escHtml(merchantText)}</div>
          <strong class="pc-title">${escHtml(titleText)}</strong>
          ${(price || stars || reviews || inlineBadge) ? `<div class="pc-stats">${price}${stars}${reviews}${inlineBadge}</div>` : ''}
          ${desc ? `<div class="pc-meta">${desc}</div>` : ''}
        </div>
      </a>`;
  }).join('');
  const arrowBtns = items.length > 2
    ? `<button class="pc-arrow pc-prev is-hidden" data-carousel-prev onclick="pcScrollLeft(this)" aria-label="Scroll left">‹</button>
       <button class="pc-arrow pc-next" data-carousel-next onclick="pcScrollRight(this)" aria-label="Scroll right">›</button>`
    : '';
  return `<div class="product-carousel">
    ${title ? `<div class="pc-heading">${escHtml(title)}</div>` : ''}
    <div class="pc-track" data-carousel onscroll="pcUpdateProductCarouselArrows(this)" onmouseenter="pcUpdateProductCarouselArrows(this)" onfocus="pcUpdateProductCarouselArrows(this)">${cards}</div>
    ${arrowBtns}
  </div>`;
}

// ─── Rich artifacts (additive lane: products + agent_work) ───────────────────

export function renderRichArtifacts(msg) {
  const artifacts = withoutInlineCards(msg);
  if (!artifacts.length) return '';
  return artifacts.map((a) => {
    switch (a?.type) {
      case 'products': return renderProductsArtifact(a);
      case 'agent_work': return renderAgentWorkArtifact(a);
      case 'sources': return renderSourcesArtifact(a);
      case 'stocks': return renderStocksArtifact(a);
      case 'weather': return renderWeatherArtifact(a);
      case 'comparison': return renderComparisonArtifact(a);
      case 'chart': return renderChartArtifact(a);
      case 'run_result': return renderRunResultArtifact(a);
      case 'map': return renderMapArtifact(a);
      case 'email_composer': return renderEmailComposerArtifact(a);
      case 'prediction_market': return renderPredictionMarketArtifact(a);
      default: return window.renderPromDataCard?.(a) || '';
    }
  }).join('');
}

export function renderGoalCompletionReport(report) {
  if (!report || typeof report !== 'object') return '';
  const elapsed = formatGoalElapsed(Math.max(0, Number(report.elapsedMs || 0)));
  const tokens = Math.max(0, Math.round(Number(report.totalTokens || 0)));
  const costMicros = Math.max(0, Math.round(Number(report.totalCostMicros || 0)));
  const cost = costMicros > 0 ? ` · $${(costMicros / 1_000_000).toFixed(costMicros >= 10_000 ? 2 : 4)} est.` : '';
  return `<div class="goal-completion-report" aria-label="Goal completion totals">
    <span>Goal complete</span>
    <strong>${escHtml(elapsed)}</strong>
    <span aria-hidden="true">·</span>
    <strong>${escHtml(tokens.toLocaleString())} tokens</strong>${cost ? `<span>${escHtml(cost)}</span>` : ''}
  </div>`;
}

export function renderThreadLinkArtifacts(msg) {
  const artifacts = Array.isArray(msg?.richArtifacts)
    ? msg.richArtifacts.filter((artifact) => artifact?.type === 'thread_links')
    : [];
  if (!artifacts.length) return '';
  const items = artifacts.flatMap((artifact) => Array.isArray(artifact?.items) ? artifact.items : [])
    .filter((item) => String(item?.sessionId || '').trim());
  if (!items.length) return '';
  const seen = new Set();
  const cards = items.filter((item) => {
    const sessionId = String(item.sessionId || '').trim();
    if (seen.has(sessionId)) return false;
    seen.add(sessionId);
    return true;
  }).map((item) => {
    const sessionId = String(item.sessionId || '').trim();
    const label = String(item.label || 'Thread touched').trim();
    const title = String(item.title || 'Prometheus thread').trim();
    const detail = String(item.subtitle || item.status || '').trim();
    return `<button type="button" class="thread-link-card" data-thread-session="${escHtml(sessionId)}" onclick="openPrometheusThreadLink(this.dataset.threadSession)" aria-label="Open Prometheus thread ${escHtml(title)}">
      <span class="thread-link-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M7.5 18.25 4 20l.85-3.75A8 8 0 1 1 7.5 18.25Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      <span class="thread-link-copy"><span class="thread-link-label">${escHtml(label)}</span><strong>${escHtml(title)}</strong>${detail ? `<small>${escHtml(detail)}</small>` : ''}</span>
      <span class="thread-link-open">Open thread <span aria-hidden="true">›</span></span>
    </button>`;
  }).join('');
  return `<div class="thread-links-artifact">${cards}</div>`;
}

export async function openPrometheusThreadLink(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  if (document.body.classList.contains('pm-mobile-active')) {
    window.location.hash = `#mobile/chat/${encodeURIComponent(id)}`;
    return;
  }
  if (!window.chatSessions.some((session) => session?.id === id)) {
    try {
      const data = await fetchJsonWithTimeout(`/api/sessions/${encodeURIComponent(id)}?historyLimit=1&processLimit=1&includeToolLog=0`, 3000);
      if (data?.session) mergeServerSessionSummaries([data.session]);
    } catch {}
  }
  await openSession(id);
}

function normalizeEmailComposerList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean);
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function renderEmailComposerArtifact(a) {
  if (!a || typeof a !== 'object') return '';
  const id = String(a.id || `email-${Date.now()}`);
  const status = String(a.status || a.mode || 'draft').toLowerCase();
  const sent = status === 'sent' || String(a.mode || '').toLowerCase() === 'sent';
  const to = normalizeEmailComposerList(a.to).join(', ');
  const cc = normalizeEmailComposerList(a.cc).join(', ');
  const bcc = normalizeEmailComposerList(a.bcc).join(', ');
  const subject = String(a.subject || '');
  const body = String(a.body || '');
  const attachments = Array.isArray(a.attachments) ? a.attachments : [];
  const title = sent ? 'Email sent' : (subject || 'New email');
  const attachmentHtml = attachments.length
    ? `<div class="email-composer-attachments">${attachments.map((att) => {
        const label = String(att?.name || att?.path || 'Attachment').trim();
        return `<span class="email-composer-attachment">${escHtml(label)}</span>`;
      }).join('')}</div>`
    : '';
  return `<article class="email-composer-card ${sent ? 'is-sent' : 'is-draft'}" data-email-artifact-id="${escHtml(id)}">
    <input class="email-field-to" type="hidden" value="${escHtml(to)}">
    <input class="email-field-cc-input" type="hidden" value="${escHtml(cc)}">
    <input class="email-field-bcc-input" type="hidden" value="${escHtml(bcc)}">
    <input class="email-field-subject" type="hidden" value="${escHtml(subject)}">
    <textarea class="email-field-body" hidden>${escHtml(body)}</textarea>
    <div class="email-composer-kicker">${escHtml(title)}</div>
    <div class="email-composer-preview">${escHtml(body || '(empty draft)')}</div>
    ${attachmentHtml}
    ${sent ? `<div class="email-composer-sent">Sent</div>` : `<div class="email-composer-actions">
      <button type="button" class="email-send-btn" onclick="emailComposerSend(this)">Send email</button>
      <button type="button" class="email-discard-btn" onclick="emailComposerDiscard(this)">Discard</button>
    </div>`}
  </article>`;
}

function findEmailComposerArtifact(artifactId) {
  const id = String(artifactId || '').trim();
  if (!id) return null;
  for (const session of (window.chatSessions || [])) {
    for (const msg of (session.history || [])) {
      const artifacts = Array.isArray(msg.richArtifacts) ? msg.richArtifacts : [];
      const artifact = artifacts.find((item) => String(item?.id || '') === id);
      if (artifact) return artifact;
    }
  }
  return null;
}

function emailComposerPayload(card) {
  const value = (selector) => String(card.querySelector(selector)?.value || '').trim();
  return {
    artifactId: String(card.dataset.emailArtifactId || '').trim(),
    sessionId: String(window.activeChatSessionId || window.agentSessionId || 'default'),
    to: value('.email-field-to'),
    cc: value('.email-field-cc-input'),
    bcc: value('.email-field-bcc-input'),
    subject: value('.email-field-subject'),
    body: String(card.querySelector('.email-field-body')?.value || ''),
  };
}

async function emailComposerSend(btn) {
  const card = btn?.closest('.email-composer-card');
  if (!card) return;
  const payload = emailComposerPayload(card);
  if (!payload.to || !payload.subject) {
    showToast?.('Email needs a recipient and subject', '', 'error', 3500);
    return;
  }
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Sending...';
  card.classList.add('is-sending');
  try {
    const data = await api('/api/connectors/gmail/send-composer', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!data?.success) throw new Error(data?.error || 'Send failed');
    const artifact = findEmailComposerArtifact(payload.artifactId);
    if (artifact && data.artifact) Object.assign(artifact, data.artifact);
    showToast?.('Email sent', payload.subject, 'success', 3500);
    persistActiveChat();
    const activeSession = getChatSessionById(window.activeChatSessionId);
    if (activeSession) syncSessionHistoryToServerById(activeSession.id, activeSession.history || []).catch(() => {});
    renderChatMessages();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = original || 'Send';
    card.classList.remove('is-sending');
    showToast?.('Email send failed', String(err?.message || err), 'error', 5000);
  }
}

function emailComposerInsertText(btn, text) {
  const card = btn?.closest('.email-composer-card');
  const body = card?.querySelector('.email-field-body');
  if (!body || body.readOnly) return;
  const start = body.selectionStart || body.value.length;
  const end = body.selectionEnd || start;
  body.value = `${body.value.slice(0, start)}${text}${body.value.slice(end)}`;
  body.focus();
  body.selectionStart = body.selectionEnd = start + String(text).length;
}

function emailComposerDiscard(btn) {
  const card = btn?.closest('.email-composer-card');
  if (!card || !confirm('Discard this email draft?')) return;
  card.remove();
}

function emailComposerNotice(message) {
  showToast?.(String(message || 'Coming soon'), '', 'info', 2500);
}

function renderPredictionMarketArtifact(a) {
  const items = Array.isArray(a?.items) ? a.items.filter(Boolean) : [];
  if (!items.length) return '';
  const title = String(a?.title || 'Polymarket').trim();
  const cards = items.map((it) => {
    const outcomes = Array.isArray(it.outcomes) ? it.outcomes.slice(0, 6) : [];
    const binary = outcomes.length === 2 && /^(yes|no)$/i.test(String(outcomes[0]?.label || ''));
    const rows = outcomes
      .slice()
      .sort((x, y) => (Number(y.price) || 0) - (Number(x.price) || 0))
      .map((o) => {
        const pct = Number.isFinite(Number(o.price)) ? Math.round(Number(o.price) * 100) : null;
        return `<div class="pmkt-outcome">
          <div class="pmkt-outcome-top"><span class="pmkt-outcome-label">${escHtml(String(o.label || ''))}</span><span class="pmkt-outcome-pct">${pct != null ? pct + '%' : '—'}</span></div>
          <div class="pmkt-bar"><div class="pmkt-bar-fill${binary && /^yes$/i.test(String(o.label)) ? ' yes' : (binary ? ' no' : '')}" style="width:${pct != null ? pct : 0}%"></div></div>
        </div>`;
      }).join('');
    const vol = Number(it.volume) > 0 ? `$${mkFmtCap(it.volume)} Vol` : '';
    const end = it.endDate ? new Date(it.endDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
    const meta = [vol, end ? `Ends ${end}` : ''].filter(Boolean).join(' · ');
    const icon = it.icon ? `<img class="pmkt-icon" src="${escHtml(String(it.icon))}" alt="" loading="lazy" onerror="this.remove()">` : '';
    const head = `<div class="pmkt-q">${icon}<span>${escHtml(String(it.question || ''))}</span></div>`;
    const inner = `${head}<div class="pmkt-outcomes">${rows}</div>${meta ? `<div class="pmkt-meta">${escHtml(meta)}</div>` : ''}`;
    return it.url
      ? `<a class="pmkt-card" href="${escHtml(String(it.url))}" target="_blank" rel="noopener noreferrer">${inner}</a>`
      : `<div class="pmkt-card">${inner}</div>`;
  }).join('');
  return `<div class="prediction-market-artifact">
    <div class="pmkt-heading">${escHtml(title)}</div>
    <div class="pmkt-cards">${cards}</div>
    <div class="pmkt-source">Source: Polymarket · read-only</div>
  </div>`;
}

function renderRunResultArtifact(a) {
  if (!a || typeof a !== 'object') return '';
  const title = String(a.title || 'Task complete').trim();
  const status = String(a.status || '').trim();
  const summary = String(a.summary || '').trim();
  const files = Array.isArray(a.files) ? a.files : [];
  const links = Array.isArray(a.links) ? a.links : [];
  const taskId = String(a.taskId || '').trim();
  const filePills = files.map((f) => {
    const p = String(f.path || '').trim();
    if (!p) return '';
    const label = String(f.label || p.split(/[\\/]/).pop() || p);
    return `<button class="rr-file" onclick="openInFileLocation(${encodeInlineJsString(p)})" title="${escHtml(p)}">📄 ${escHtml(label)}</button>`;
  }).join('');
  const linkPills = links.map((l) => `<a class="rr-link" href="${escHtml(String(l.href))}" target="_blank" rel="noopener noreferrer">${escHtml(String(l.label || l.href))} ↗</a>`).join('');
  const rerun = taskId ? `<button class="aw-act aw-act-primary" onclick="awTaskAction(${encodeInlineJsString(taskId)}, 'restart', this)">Rerun</button>` : '';
  return `<div class="run-result-artifact">
    <div class="rr-head"><span class="rr-icon">✅</span><div class="rr-title">${escHtml(title)}</div>${status ? `<span class="aw-status ${escHtml(status.toLowerCase())}">${escHtml(status)}</span>` : ''}</div>
    ${summary ? `<div class="rr-summary">${escHtml(summary)}</div>` : ''}
    ${filePills ? `<div class="rr-files">${filePills}</div>` : ''}
    ${linkPills ? `<div class="rr-links">${linkPills}</div>` : ''}
    ${rerun ? `<div class="rr-actions">${rerun}</div>` : ''}
  </div>`;
}

function richMapSrcdoc(center, markers, zoom) {
  const located = markers.filter((m) => Number.isFinite(Number(m.lat)) && Number.isFinite(Number(m.lng))).map((m) => ({ ...m, lat: Number(m.lat), lng: Number(m.lng) }));
  const fallback = located[0] || { lat: 0, lng: 0 };
  const payload = JSON.stringify({ center: { lat: Number(center?.lat) || fallback.lat, lng: Number(center?.lng) || fallback.lng }, zoom: Math.max(2, Math.min(18, Number(zoom) || 12)), markers: located }).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/vendor/maplibre/maplibre-gl.css"><style>html,body,#map{margin:0;width:100%;height:100%;overflow:hidden;background:#09151d}.maplibregl-canvas{filter:brightness(.72) saturate(.82) contrast(1.06)}.maplibregl-ctrl-group{overflow:hidden!important;border:1px solid rgba(164,205,219,.22)!important;border-radius:10px!important;background:rgba(10,25,34,.86)!important;box-shadow:0 8px 22px rgba(0,0,0,.3)!important;backdrop-filter:blur(10px)}.maplibregl-ctrl-group button{width:31px!important;height:31px!important}.maplibregl-ctrl-group button span{filter:invert(1) hue-rotate(145deg) saturate(.55)}.maplibregl-ctrl-attrib{padding:2px 6px!important;border-radius:8px 0 0 0!important;background:rgba(8,20,28,.74)!important;color:#9eb4bd!important;font:10px/1.35 system-ui!important}.maplibregl-ctrl-attrib a{color:#c2d6da!important}.pm-pin{width:18px;height:18px;border:3px solid #f5fbfc;border-radius:50% 50% 50% 0;background:#31b6cf;box-shadow:0 0 0 4px rgba(49,182,207,.2),0 5px 14px rgba(0,0,0,.45);transform:rotate(-45deg)}.pm-pin:after{content:'';position:absolute;inset:4px;border-radius:50%;background:#073745}.maplibregl-popup-content{padding:9px 11px!important;border:1px solid rgba(166,221,230,.2)!important;border-radius:10px!important;background:#0d202a!important;color:#e9f5f7!important;font:12px/1.35 system-ui!important;box-shadow:0 10px 28px rgba(0,0,0,.35)!important}.maplibregl-popup-tip{border-top-color:#0d202a!important;border-bottom-color:#0d202a!important}</style></head><body><div id="map"></div><script src="/vendor/maplibre/maplibre-gl.js"><\/script><script>const payload=${payload};const map=new maplibregl.Map({container:'map',style:{version:8,sources:{carto:{type:'raster',tiles:['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],tileSize:256,attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>'}},layers:[{id:'background',type:'background',paint:{'background-color':'#09151d'}},{id:'carto',type:'raster',source:'carto',paint:{'raster-saturation':-.18,'raster-contrast':.08}}]},center:[payload.center.lng,payload.center.lat],zoom:payload.zoom,attributionControl:false});map.addControl(new maplibregl.NavigationControl({showCompass:false}),'top-right');map.addControl(new maplibregl.AttributionControl({compact:true}));const popup=(m)=>{const node=document.createElement('div');const title=document.createElement('strong');title.textContent=m.label||'Location';node.append(title);if(m.address){const sub=document.createElement('div');sub.style.opacity='.72';sub.style.marginTop='2px';sub.textContent=m.address;node.append(sub)}return node};map.on('load',()=>{const bounds=new maplibregl.LngLatBounds();payload.markers.forEach((m)=>{bounds.extend([m.lng,m.lat]);const pin=document.createElement('div');pin.className='pm-pin';new maplibregl.Marker({element:pin,anchor:'bottom'}).setLngLat([m.lng,m.lat]).setPopup(new maplibregl.Popup({offset:18,closeButton:false}).setDOMContent(popup(m))).addTo(map)});if(payload.markers.length>1)map.fitBounds(bounds,{padding:42,maxZoom:14,duration:0})});<\/script></body></html>`;
}

function renderMapArtifact(a) {
  if (!a || typeof a !== 'object') return '';
  const markers = Array.isArray(a.markers) ? a.markers : [];
  if (!markers.length) return '';
  const title = String(a.title || '').trim();
  const iframe = `<iframe class="map-frame" title="Interactive map" srcdoc="${escHtml(richMapSrcdoc(a.center, markers, a.zoom))}" loading="lazy"></iframe>`;
  const list = markers.map((m, i) => {
    const name = String(m.label || `Location ${i + 1}`);
    const cat = String(m.category || '').trim();
    const rating = Number.isFinite(Number(m.rating)) ? `★ ${Number(m.rating).toFixed(1)}` : '';
    const addr = String(m.address || '').trim();
    const dirHref = (Number.isFinite(Number(m.lat)) && Number.isFinite(Number(m.lng)))
      ? `https://www.google.com/maps/search/?api=1&query=${m.lat},${m.lng}`
      : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name + ' ' + addr)}`;
    const web = m.url ? `<a class="map-link" href="${escHtml(String(m.url))}" target="_blank" rel="noopener noreferrer">Website ↗</a>` : '';
    return `<div class="map-marker">
      <div class="map-marker-num">${i + 1}</div>
      <div class="map-marker-body">
        <div class="map-marker-top"><strong>${escHtml(name)}</strong>${rating ? `<span class="map-rating">${escHtml(rating)}</span>` : ''}</div>
        ${(cat || addr) ? `<div class="map-marker-sub">${[escHtml(cat), escHtml(addr)].filter(Boolean).join(' · ')}</div>` : ''}
        <div class="map-marker-links"><a class="map-link" href="${escHtml(dirHref)}" target="_blank" rel="noopener noreferrer">Directions ↗</a>${web}</div>
      </div>
    </div>`;
  }).join('');
  return `<div class="map-artifact">
    ${title ? `<div class="map-heading">${escHtml(title)}</div>` : ''}
    <div class="map-frame-wrap">${iframe}</div>
    <div class="map-markers">${list}</div>
  </div>`;
}

function renderWeatherArtifact(a) {
  if (!a || typeof a !== 'object') return '';
  const loc = String(a.location || '').trim();
  const unit = String(a.unit || 'F').toUpperCase();
  const cur = a.current || {};
  const daily = Array.isArray(a.daily) ? a.daily : [];
  const hourly = Array.isArray(a.hourly) ? a.hourly : [];
  if (!loc && !daily.length) return '';
  const selectDay = `const c=this.closest('.weather-artifact');const i=Number(this.dataset.wxDay);c.querySelectorAll('.wx-day').forEach((b)=>{const active=Number(b.dataset.wxDay)===i;b.classList.toggle('is-active',active);b.setAttribute('aria-pressed',String(active))});c.querySelectorAll('.wx-hourly-panel').forEach((p)=>{p.hidden=Number(p.dataset.wxPanel)!==i});`;
  const days = daily.map((d, i) => `
    <button type="button" class="wx-day${i === 0 ? ' is-active' : ''}" data-wx-day="${i}" aria-pressed="${i === 0 ? 'true' : 'false'}" onclick="${selectDay}">
      <div class="wx-day-name">${escHtml(String(d.day || ''))}</div>
      <div class="wx-day-icon">${escHtml(String(d.icon || '🌡️'))}</div>
      <div class="wx-day-hi">${d.high != null ? escHtml(String(d.high)) + '°' : ''}</div>
      <div class="wx-day-lo">${d.low != null ? escHtml(String(d.low)) + '°' : ''}</div>
    </button>`).join('');
  const panels = daily.map((d, i) => {
    const date = String(d.date || '');
    const hours = hourly.filter((h) => (date ? String(h.date || '') === date : i === 0 && !h.date));
    const cells = hours.map((h) => {
      const precip = Number(h.precipitationProbability);
      const feels = Number(h.feelsLike);
      const showFeels = Number.isFinite(feels) && Math.abs(feels - Number(h.temp)) >= 2;
      return `<div class="wx-hour"><span class="wx-hour-time">${escHtml(String(h.time || ''))}</span><span class="wx-hour-icon">${escHtml(String(h.icon || '🌡️'))}</span><strong>${h.temp != null ? escHtml(String(h.temp)) + '°' : '—'}</strong>${showFeels ? `<small>Feels ${escHtml(String(feels))}°</small>` : ''}${Number.isFinite(precip) && precip > 0 ? `<small class="wx-hour-rain">💧 ${precip}%</small>` : ''}</div>`;
    }).join('');
    return `<div class="wx-hourly-panel" data-wx-panel="${i}"${i === 0 ? '' : ' hidden'}><div class="wx-hourly-title"><strong>${escHtml(String(d.day || ''))} hourly</strong><span>Swipe for more</span></div>${cells ? `<div class="wx-hourly-track">${cells}</div>` : `<div class="wx-hourly-empty">Hourly details are unavailable for this day.</div>`}</div>`;
  }).join('');
  return `<div class="weather-artifact">
    <div class="wx-head">
      <div class="wx-loc">${escHtml(loc)}</div>
      <div class="wx-now"><span class="wx-temp">${cur.temp != null ? escHtml(String(cur.temp)) + '°' : ''}</span><span class="wx-unit">${escHtml(unit)}</span></div>
      <div class="wx-cond">${escHtml(String(cur.icon || ''))} ${escHtml(String(cur.condition || ''))}</div>
    </div>
    ${days ? `<div class="wx-days">${days}</div>` : ''}
    ${panels ? `<div class="wx-hourly">${panels}</div>` : ''}
  </div>`;
}

function renderComparisonArtifact(a) {
  const columns = Array.isArray(a?.columns) ? a.columns.filter((c) => c && c.key) : [];
  const rows = Array.isArray(a?.rows) ? a.rows : [];
  if (!columns.length || !rows.length) return '';
  const title = String(a?.title || '').trim();
  const labelKey = String(a?.labelKey || columns[0].key);
  const highlight = String(a?.highlightColumn || '');
  const head = `<tr>${columns.map((c) => `<th class="${c.key === highlight ? 'cmp-hl' : ''}${c.key === labelKey ? ' cmp-label' : ''}">${escHtml(String(c.label || c.key))}</th>`).join('')}</tr>`;
  const body = rows.map((r) => `<tr>${columns.map((c) => {
    const v = r[c.key];
    const cell = (v === true) ? '✓' : (v === false) ? '—' : (v == null ? '' : String(v));
    return `<td class="${c.key === highlight ? 'cmp-hl' : ''}${c.key === labelKey ? ' cmp-label' : ''}">${escHtml(cell)}</td>`;
  }).join('')}</tr>`).join('');
  return `<div class="comparison-artifact">
    ${title ? `<div class="cmp-heading">${escHtml(title)}</div>` : ''}
    <div class="cmp-scroll"><table class="cmp-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>
  </div>`;
}

function richChartSrcdoc(artifact, dark = false) {
  const series = (Array.isArray(artifact?.series) ? artifact.series : []).map((s) => ({ ...s, points: (Array.isArray(s?.points) ? s.points : (Array.isArray(s?.data) ? s.data : [])).map((p, i) => ({ x: p?.x ?? p?.label ?? p?.date ?? p?.time ?? i + 1, y: Number(p?.y ?? p?.value) })).filter((p) => Number.isFinite(p.y)) })).filter((s) => s.points.length);
  const payload = JSON.stringify({ chartType: artifact?.chartType, series, xLabel: artifact?.xLabel, yLabel: artifact?.yLabel, unit: artifact?.unit, stacked: artifact?.stacked === true, dark }).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:${dark ? '#141b22' : '#fff'};font-family:system-ui,sans-serif}#chart{height:100%;width:100%}</style></head><body><canvas id="chart"></canvas><script src="/vendor/chart/chart.umd.js"><\/script><script>const a=${payload};const palette=['#55a7ff','#42d392','#f6b44d','#fb7185','#b58cff','#2dd4bf','#f472b6','#a3e635'];const labels=[...new Set(a.series.flatMap(s=>s.points.map(p=>String(p.x))))];const rgba=(hex,alpha)=>{const clean=String(hex||'').replace('#','');if(!/^[0-9a-f]{6}$/i.test(clean))return 'rgba(85,167,255,'+alpha+')';const n=parseInt(clean,16);return 'rgba('+((n>>16)&255)+','+((n>>8)&255)+','+(n&255)+','+alpha+')'};const radial=['pie','doughnut'].includes(a.chartType);const type=a.chartType==='area'?'line':(a.chartType==='scatter'?'scatter':(radial?a.chartType:(a.chartType==='bar'?'bar':'line')));const datasets=a.series.map((s,i)=>{const color=s.color||palette[i%palette.length];const values=radial?s.points.map(p=>p.y):(type==='scatter'?s.points.map(p=>({x:p.x,y:p.y})):labels.map(x=>{const p=s.points.find(point=>String(point.x)===x);return p?p.y:null}));return {label:s.label||'Series '+(i+1),data:values,borderColor:color,backgroundColor:radial?s.points.map((p,j)=>p.color||palette[j%palette.length]):rgba(color,type==='bar'?'.72':(a.chartType==='area'?'.25':'.12')),borderWidth:radial?1:2,fill:a.chartType==='area',tension:.32,pointRadius:type==='line'?2.5:(type==='scatter'?4:0),pointHoverRadius:5,borderRadius:type==='bar'?5:0,stack:a.stacked?'prometheus':undefined};});const tickColor=a.dark?'#9fb1bd':'#64748b';const gridColor=a.dark?'rgba(173,208,220,.12)':'rgba(100,116,139,.14)';new Chart(document.getElementById('chart'),{type,data:{labels,datasets},options:{responsive:true,maintainAspectRatio:false,animation:false,interaction:{mode:'index',intersect:false},plugins:{legend:{display:!radial&&datasets.length>1,position:'bottom',labels:{color:tickColor,boxWidth:10,boxHeight:10,padding:14,font:{size:11}}},tooltip:{backgroundColor:a.dark?'#0b1820':'#0f172a',padding:10,callbacks:{label:c=>{const v=c.parsed.y??c.raw;return ' '+c.dataset.label+': '+String(v)+(a.unit||'')}}}},scales:radial?{}:{x:{stacked:a.stacked,ticks:{color:tickColor,maxRotation:0,autoSkip:true,maxTicksLimit:7,font:{size:10}},title:{display:!!a.xLabel,text:a.xLabel,color:tickColor,font:{size:10,weight:'600'}},grid:{display:false}},y:{stacked:a.stacked,ticks:{color:tickColor,font:{size:10},callback:v=>String(v)+(a.unit||'')},title:{display:!!a.yLabel,text:a.yLabel,color:tickColor,font:{size:10,weight:'600'}},grid:{color:gridColor}}}}});<\/script></body></html>`;
}

function renderChartArtifact(a) {
  const title = String(a?.title || '').trim();
  const source = String(a?.source || '').trim();
  const updatedAt = a?.updatedAt ? new Date(a.updatedAt) : null;
  const freshness = updatedAt && Number.isFinite(updatedAt.getTime()) ? `Updated ${updatedAt.toLocaleString()}` : '';
  const dark = document.documentElement?.dataset?.theme === 'dark';
  const chart = richChartSrcdoc(a, dark);
  return `<div class="chart-artifact">${title ? `<div class="chart-heading">${escHtml(title)}</div>` : ''}<div class="chart-frame-wrap"><iframe class="chart-frame" title="Interactive ${escHtml(String(a?.chartType || 'line'))} chart" srcdoc="${escHtml(chart)}" loading="lazy"></iframe></div>${(source || freshness) ? `<div class="chart-meta">${source ? `<span>${escHtml(source)}</span>` : ''}${freshness ? `<span>${escHtml(freshness)}</span>` : ''}</div>` : ''}</div>`;
}

function renderSourcesArtifact(artifact) {
  const items = Array.isArray(artifact?.items) ? artifact.items.filter(Boolean) : [];
  if (!items.length) return '';
  if (artifact?.layout === 'pills') return renderSourcePills(artifact, escHtml);
  const title = String(artifact?.title || '').trim();
  const layout = artifact?.layout === 'list' ? 'list' : 'cards';
  const cards = items.map((it) => {
    const url = String(it.url || '').trim();
    const img = it.imagePath
      ? `/api/canvas/download?path=${encodeURIComponent(String(it.imagePath))}`
      : String(it.imageUrl || '').trim();
    const publisher = String(it.publisher || '').trim();
    const headline = String(it.title || url || 'Source').trim();
    const snippet = String(it.snippet || '').trim();
    const date = String(it.publishedAt || '').trim();
    const badge = String(it.badge || '').trim();
    const inner = `<div class="src-img-wrap${img ? '' : ' src-img-missing'}">${img ? `<img class="src-img" src="${escHtml(img)}" alt="" loading="lazy" onerror="this.closest('.src-img-wrap')?.classList.add('src-img-missing');this.remove()">` : ''}<div class="src-img-placeholder"><span>${escHtml(publisher || headline)}</span></div></div>
<div class="src-body">${publisher ? `<div class="src-publisher">${escHtml(publisher)}${badge ? ` <span class="src-badge">${escHtml(badge)}</span>` : ''}</div>` : (badge ? `<div class="src-publisher"><span class="src-badge">${escHtml(badge)}</span></div>` : '')}
<strong class="src-title">${escHtml(headline)}</strong>
${snippet ? `<div class="src-snippet">${escHtml(snippet)}</div>` : ''}
${date ? `<div class="src-date">${escHtml(date)}</div>` : ''}</div>`;
    return url
      ? `<a class="src-card" href="${escHtml(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
      : `<div class="src-card">${inner}</div>`;
  }).join('');
  return `<div class="sources-artifact sources-${layout}">${title ? `<div class="src-heading">${escHtml(title)}</div>` : ''}<div class="src-track">${cards}</div></div>`;
}

function awSparklineSvg(points, up) {
  const nums = (Array.isArray(points) ? points : []).filter((n) => Number.isFinite(n));
  if (nums.length < 2) return '';
  const w = 120, h = 32, min = Math.min(...nums), max = Math.max(...nums);
  const range = (max - min) || 1;
  const step = w / (nums.length - 1);
  const d = nums.map((n, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(h - ((n - min) / range) * h).toFixed(1)}`).join(' ');
  const color = up ? '#22c55e' : '#ef4444';
  return `<svg class="mk-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><path d="${d}" fill="none" stroke="${color}" stroke-width="1.5"/></svg>`;
}

function mkFmtPrice(value, currency) {
  if (value == null || !Number.isFinite(Number(value))) return '';
  const n = Number(value);
  const cur = String(currency || 'USD').toUpperCase();
  const digits = n < 1 ? (n < 0.01 ? 6 : 4) : 2;
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur, maximumFractionDigits: digits }).format(n);
  } catch {
    return `${n.toFixed(digits)} ${cur}`;
  }
}

function mkFmtCap(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  return n.toLocaleString();
}

function renderStocksArtifact(artifact) {
  const items = Array.isArray(artifact?.items) ? artifact.items.filter(Boolean) : [];
  if (!items.length) return '';
  const title = String(artifact?.title || '').trim();
  const single = items.length === 1;
  const rows = items.map((it) => {
    const up = Number(it.changePct) >= 0;
    const pct = Number.isFinite(Number(it.changePct))
      ? `<span class="mk-delta ${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${Math.abs(Number(it.changePct)).toFixed(2)}%</span>`
      : '';
    const logo = it.logoUrl ? `<img class="mk-logo" src="${escHtml(String(it.logoUrl))}" alt="" loading="lazy" onerror="this.remove()">` : '';
    const cap = mkFmtCap(it.marketCap);
    return `<div class="mk-row${single ? ' mk-single' : ''}">
      <div class="mk-id">${logo}<div class="mk-id-text"><strong>${escHtml(String(it.symbol || ''))}</strong>${it.name ? `<span>${escHtml(String(it.name))}</span>` : ''}</div></div>
      ${single && Array.isArray(it.sparkline) ? awSparklineSvg(it.sparkline, up) : ''}
      <div class="mk-figures">
        <div class="mk-price">${escHtml(mkFmtPrice(it.price, it.currency))}</div>
        ${pct}
        ${cap ? `<div class="mk-cap">MCap ${escHtml(cap)}</div>` : ''}
      </div>
    </div>`;
  }).join('');
  const src = String(artifact?.source || (items[0] && items[0].source) || 'CoinGecko');
  return `<div class="stocks-artifact">
    ${title ? `<div class="mk-heading">${escHtml(title)}</div>` : ''}
    ${rows}
    <div class="mk-source">Source: ${escHtml(src)}</div>
  </div>`;
}

function renderProductsArtifact(artifact) {
  return pcRenderCarousel({ title: artifact?.title, items: artifact?.items });
}

const AGENT_WORK_ICONS = {
  calendar: '🗓️', users: '👥', clipboard: '📋', check: '✅',
  bolt: '⚡', clock: '⏱️', flag: '🚩', sparkles: '✨',
};

function renderAgentWorkArtifact(artifact) {
  if (!artifact || typeof artifact !== 'object') return '';
  const greeting = String(artifact.greeting || '').trim();
  const title = String(artifact.title || '').trim();
  const subtitle = String(artifact.subtitle || '').trim();
  const summaryRows = Array.isArray(artifact.summaryRows) ? artifact.summaryRows : [];
  const priorities = Array.isArray(artifact.priorities) ? artifact.priorities : [];
  const teams = Array.isArray(artifact.teams) ? artifact.teams : [];
  const activeWork = Array.isArray(artifact.activeWork) ? artifact.activeWork : [];
  if (!summaryRows.length && !priorities.length && !teams.length && !activeWork.length && !greeting && !title) return '';

  const summaryHtml = summaryRows.length ? `<div class="aw-summary">${summaryRows.map((s) => `
    <div class="aw-summary-row">
      <span class="aw-icon">${AGENT_WORK_ICONS[s.icon] || AGENT_WORK_ICONS.clipboard}</span>
      <span class="aw-meta"><strong>${escHtml(String(s.title || ''))}</strong>${s.subtitle ? `<span>${escHtml(String(s.subtitle))}</span>` : ''}</span>
    </div>`).join('')}</div>` : '';

  const prioritiesHtml = priorities.length ? `<ol class="aw-priorities">${priorities.map((p) => {
    const clickable = awRowIsClickable(p);
    const body = `<div class="aw-priority-body"><strong>${escHtml(String(p.title || ''))}</strong>${p.subtitle ? `<span>${escHtml(String(p.subtitle))}</span>` : ''}</div>${p.status ? `<span class="aw-status ${escHtml(String(p.status))}">${escHtml(String(p.status))}</span>` : ''}`;
    if (!clickable) return `<li><div class="aw-row-head">${body}</div></li>`;
    return `<li>${awClickableHead(p, body)}${awDetailShell(p)}</li>`;
  }).join('')}</ol>` : '';

  const teamsHtml = teams.length ? `<div class="aw-teams">${teams.map((t) => `
    <div class="aw-team-row"><span class="aw-team-icon">${escHtml(String(t.icon || '🏠'))}</span><div class="aw-team-body"><strong>${escHtml(String(t.name || ''))}</strong>${t.detail ? `<span>${escHtml(String(t.detail))}</span>` : ''}</div>${t.status ? `<span class="aw-status ${escHtml(String(t.status))}">${escHtml(String(t.status))}</span>` : ''}</div>`).join('')}</div>` : '';

  const activeHtml = activeWork.length ? `<div class="aw-active">${activeWork.map((w) => {
    const body = `<div class="aw-active-body"><strong>${escHtml(String(w.title || ''))}</strong>${w.progressLabel ? `<span>${escHtml(String(w.progressLabel))}</span>` : ''}</div>${w.status ? `<span class="aw-status ${escHtml(String(w.status))}">${escHtml(String(w.status))}</span>` : ''}`;
    if (awRowIsClickable(w)) return `<div class="aw-active-item">${awClickableHead(w, body)}${awDetailShell(w)}</div>`;
    return w.href
      ? `<a class="aw-active-row" href="${escHtml(String(w.href))}">${body}</a>`
      : `<div class="aw-active-row">${body}</div>`;
  }).join('')}</div>` : '';

  const head = (greeting || title || subtitle) ? `<div class="aw-head">${greeting ? `<div class="aw-greeting">${escHtml(greeting)}</div>` : ''}${title ? `<div class="aw-title">${escHtml(title)}</div>` : ''}${subtitle ? `<div class="aw-subtitle">${escHtml(subtitle)}</div>` : ''}</div>` : '';

  return `<div class="agent-work-card">${head}${summaryHtml}${prioritiesHtml}${teamsHtml}${activeHtml}</div>`;
}

// A row is interactive when it links to a background task.
function awRowIsClickable(item) {
  return !!(item && typeof item === 'object' && String(item.taskId || '').trim());
}

function awClickableHead(item, bodyHtml) {
  const taskId = escHtml(String(item.taskId || ''));
  return `<div class="aw-row-head aw-clickable" data-aw-task="${taskId}" role="button" tabindex="0" onclick="awToggleDetail(this)" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();awToggleDetail(this);}">${bodyHtml}<span class="aw-chevron" aria-hidden="true">▾</span></div>`;
}

function awDetailShell() {
  return `<div class="aw-detail" hidden></div>`;
}

async function awToggleDetail(headEl) {
  try {
    const wrap = headEl.parentElement;
    const detail = wrap && wrap.querySelector('.aw-detail');
    if (!detail) return;
    const taskId = headEl.getAttribute('data-aw-task') || '';
    if (detail.hasAttribute('hidden')) {
      detail.removeAttribute('hidden');
      headEl.classList.add('aw-open');
      if (!detail.getAttribute('data-loaded')) await awLoadTaskDetail(taskId, detail);
    } else {
      detail.setAttribute('hidden', '');
      headEl.classList.remove('aw-open');
    }
  } catch (err) {
    console.warn('[agent_work] toggle failed', err);
  }
}

async function awLoadTaskDetail(taskId, container) {
  const key = String(taskId);
  const state = awTaskComposers.get(key) || { draft: '', pendingText: null };
  state.draft = container.querySelector('.aw-msg-input')?.value ?? state.draft;
  state.detail = container;
  state.loading = true;
  awTaskComposers.set(key, state);
  container.innerHTML = '<div class="aw-detail-loading">Loading…</div>';
  try {
    const data = await api('/api/bg-tasks/' + encodeURIComponent(taskId));
    const task = (data && data.task) ? data.task : (data || {});
    container.setAttribute('data-loaded', '1');
    container.innerHTML = awRenderTaskDetail(taskId, task);
    awPaintComposer(container, state);
  } catch (err) {
    container.removeAttribute('data-loaded');
    container.innerHTML = `<div class="aw-detail-loading">Could not load task: ${escHtml(String(err && err.message ? err.message : err))}</div>`;
  } finally {
    state.loading = false;
    if (state.pendingText == null && (!state.draft || container.querySelector('.aw-msg-input'))) awTaskComposers.delete(key);
  }
}

function awRenderTaskDetail(taskId, task) {
  const status = String(task.status || 'unknown');
  const plan = Array.isArray(task.plan) ? task.plan : [];
  const total = plan.length;
  const step = total ? Math.min((Number(task.currentStepIndex) || 0) + 1, total) : 0;
  const stepLine = total ? `Step ${step}/${total}` : '';
  const issue = String(task.pauseReason || '').trim();
  const summary = String(task.finalSummary || '').trim();
  const prompt = String(task.prompt || '').trim();
  const prop = task.proposalExecution && typeof task.proposalExecution === 'object' ? task.proposalExecution : null;
  const propSummary = prop ? String(prop.summary || prop.title || '').trim() : '';

  const meta = [
    `<span class="aw-status ${escHtml(status)}">${escHtml(status)}</span>`,
    stepLine ? `<span class="aw-detail-step">${escHtml(stepLine)}</span>` : '',
  ].filter(Boolean).join('');

  const rows = [
    issue ? `<div class="aw-detail-row"><b>Blocker:</b> ${escHtml(issue.slice(0, 400))}</div>` : '',
    summary ? `<div class="aw-detail-row"><b>Summary:</b> ${escHtml(summary.slice(0, 600))}</div>` : '',
    propSummary ? `<div class="aw-detail-row"><b>Proposal:</b> ${escHtml(propSummary.slice(0, 600))}</div>` : '',
    (!summary && prompt) ? `<div class="aw-detail-row aw-detail-prompt"><b>Task:</b> ${escHtml(prompt.slice(0, 400))}${prompt.length > 400 ? '…' : ''}</div>` : '',
  ].filter(Boolean).join('');

  const canResume = ['paused', 'stalled', 'needs_assistance', 'awaiting_user_input', 'failed', 'queued'].includes(status);
  const canPause = status === 'running';
  const idArg = encodeInlineJsString(taskId);
  const actions = [
    canResume ? `<button class="aw-act aw-act-primary" onclick="awTaskAction(${idArg}, 'resume', this)">Resume</button>` : '',
    canPause ? `<button class="aw-act" onclick="awTaskAction(${idArg}, 'pause', this)">Pause</button>` : '',
    status === 'failed' ? `<button class="aw-act" onclick="awTaskAction(${idArg}, 'restart', this)">Restart</button>` : '',
    `<button class="aw-act aw-act-danger" onclick="awTaskAction(${idArg}, 'delete', this)">Delete</button>`,
  ].filter(Boolean).join('');

  const composer = `<div class="aw-msg">
    <input type="text" class="aw-msg-input" placeholder="Message this task's agent…" onkeydown="if(window.pmSendsChat(event)){event.preventDefault();awSendTaskMessage(${idArg}, this);}">
    <button class="aw-act" onclick="awSendTaskMessage(${idArg}, this)">Send</button>
  </div>`;

  return `<div class="aw-detail-meta">${meta}</div>${rows}<div class="aw-detail-actions">${actions}</div>${composer}`;
}

async function awTaskAction(taskId, action, btn) {
  const detail = btn && btn.closest('.aw-detail');
  const headEl = detail && detail.parentElement ? detail.parentElement.querySelector('.aw-row-head') : null;
  try {
    if (action === 'delete') {
      if (!confirm('Delete this task? This cannot be undone.')) return;
      await api('/api/bg-tasks/' + encodeURIComponent(taskId), { method: 'DELETE' });
      if (detail) detail.innerHTML = '<div class="aw-detail-loading">Task deleted.</div>';
      if (headEl) headEl.classList.add('aw-row-removed');
      showToast?.('Task deleted', taskId, 'success', 3000);
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '…'; }
    await api('/api/bg-tasks/' + encodeURIComponent(taskId) + '/' + action, { method: 'POST' });
    showToast?.(`Task ${action}`, taskId, 'success', 3000);
    if (detail) { detail.removeAttribute('data-loaded'); await awLoadTaskDetail(taskId, detail); }
  } catch (err) {
    showToast?.('Action failed', String(err && err.message ? err.message : err), 'error', 4000);
    if (btn) { btn.disabled = false; }
  }
}

// Keep the draft outside the controls while a send or detail refresh owns it.
const awTaskComposers = new Map();
function awPaintComposer(detail, state) {
  const input = detail.querySelector('.aw-msg-input');
  const button = detail.querySelector('.aw-msg .aw-act');
  if (input) {
    input.value = state.draft;
    input.disabled = state.pendingText != null;
  }
  if (button) button.disabled = state.pendingText != null;
}
async function awSendTaskMessage(taskId, el) {
  const key = String(taskId || '');
  const state = awTaskComposers.get(key) || {};
  if (!key || state.pendingText != null) return;
  const detail = el?.closest('.aw-detail');
  const draft = detail?.querySelector('.aw-msg-input')?.value || '';
  const message = draft.trim();
  if (!message) return;
  Object.assign(state, { draft, pendingText: draft, detail });
  awTaskComposers.set(key, state);
  awPaintComposer(detail, state);
  let res, sent = false;
  try {
    res = await api('/api/bg-tasks/' + encodeURIComponent(taskId) + '/message', {
      method: 'POST', body: JSON.stringify({ message }),
    });
    sent = true;
  } catch (err) {
    showToast?.('Message failed', String(err && err.message ? err.message : err), 'error', 4000);
  } finally {
    const visible = state.detail.querySelector('.aw-msg-input')?.value ?? state.draft;
    state.draft = visible === state.pendingText ? (sent ? '' : state.pendingText) : visible || (sent ? '' : state.pendingText);
    state.pendingText = null;
    awPaintComposer(state.detail, state);
    if (!state.loading) awTaskComposers.delete(key);
  }
  if (!sent) return;
  showToast?.(res && res.resumed ? 'Message sent — task resumed' : 'Message sent', taskId, 'success', 3000);
  if (!state.loading) { state.detail.removeAttribute('data-loaded'); await awLoadTaskDetail(taskId, state.detail); }
}

export function renderArtifacts(artifacts) {
  const rows = Array.isArray(artifacts) ? artifacts : [];
  if (!rows.length) return '';
  const mediaCards = rows
    .map((a) => normalizePresentedMediaFile(a))
    .filter(Boolean);
  const mediaKeys = new Set(mediaCards.map((file) => file.path));
  const seenAttempts = new Set();
  const cards = rows.filter((a) => {
    const attemptId = a?.type === 'connection_card' && (a.attempt || a).id;
    if (attemptId && seenAttempts.has(attemptId)) return false;
    if (attemptId) seenAttempts.add(attemptId);
    const locationTarget = normalizeCanvasPath(String(a?.to_path || a?.path || a?.from_path || '').trim());
    return !locationTarget || !mediaKeys.has(locationTarget);
  }).map((a, idx) => {
    if (String(a?.type || '') === 'connection_card') return renderConnectionCardArtifact(a);
    const type = String(a?.type || '').trim();
    const title = String(a?.title || type || `Artifact ${idx + 1}`).trim();
    const status = String(a?.status || 'ok').toLowerCase();
    const pathVal = String(a?.path || '').trim();
    const fromPath = String(a?.from_path || '').trim();
    const toPath = String(a?.to_path || '').trim();
    const summary = String(a?.summary || '').trim();
    const preview = String(a?.preview || '').trim();
    const files = Array.isArray(a?.files) ? a.files.slice(0, 12).map(x => String(x || '')).filter(Boolean) : [];
    const dirs = Array.isArray(a?.directories) ? a.directories.slice(0, 8).map(x => String(x || '')).filter(Boolean) : [];
    const locationTarget = toPath || pathVal || fromPath;
    const openTarget = pathVal || locationTarget;
    const locationTargetArg = encodeInlineJsString(locationTarget);
    const openTargetArg = encodeInlineJsString(openTarget);
    const openTitleArg = encodeInlineJsString(String(a?.title || pathVal || locationTarget).split('/').pop() || '');
    return `
      <div class="artifact-card">
        <div class="artifact-head">
          <div class="artifact-title">${escHtml(title)}</div>
          <div class="artifact-status ${escHtml(status)}">${escHtml(status)}</div>
        </div>
        ${pathVal ? `<div class="artifact-row"><b>Path:</b> <code>${escHtml(pathVal)}</code></div>` : ''}
        ${fromPath ? `<div class="artifact-row"><b>From:</b> <code>${escHtml(fromPath)}</code></div>` : ''}
        ${toPath ? `<div class="artifact-row"><b>To:</b> <code>${escHtml(toPath)}</code></div>` : ''}
        ${summary ? `<div class="artifact-row">${escHtml(summary)}</div>` : ''}
        ${files.length ? `<div class="artifact-row"><b>Files:</b> ${escHtml(files.join(', '))}${Array.isArray(a?.files) && a.files.length > files.length ? ' ...' : ''}</div>` : ''}
        ${dirs.length ? `<div class="artifact-row"><b>Directories:</b> ${escHtml(dirs.join(', '))}${Array.isArray(a?.directories) && a.directories.length > dirs.length ? ' ...' : ''}</div>` : ''}
        ${preview ? `<div class="artifact-preview">${escHtml(preview)}</div>` : ''}
        ${locationTarget ? `
          <div class="artifact-actions">
            <button class="artifact-btn" onclick="openInFileLocation(${locationTargetArg})">Open In File Location</button>
            <button class="canvas-open-btn" onclick="canvasPresentFile(${openTargetArg}, ${openTitleArg})">&#9654; Open in Canvas</button>
          </div>
        ` : ''}
      </div>
    `;
  }).join('');
  return `${renderPresentedMediaCards(mediaCards)}${cards ? `<div class="artifact-list">${cards}</div>` : ''}`;
}

function renderConnectionCardArtifact(artifact) {
  const attempt = artifact?.attempt || artifact;
  const id = String(attempt?.id || '').trim();
  const action = attempt?.requiredUserAction || null;
  const title = String(attempt?.serviceName || attempt?.serviceId || 'Connection');
  const state = String(attempt?.state || 'requested');
  const summary = String(attempt?.plan?.summary || artifact?.summary || '');
  const scopes = Array.isArray(action?.scopes) ? action.scopes : [];
  if (id && attempt?.serviceId && (['api-key', 'setup-token', 'connector-oauth', 'mcp-oauth'].includes(attempt.plan?.strategy?.adapter) || action?.type === 'secure-input' || attempt.metadata?.protectedPluginSetup)) return renderDesktopConnectionCard(attempt);
  const idArg = encodeInlineJsString(id);
  let controls = '';
  if (state === 'awaiting_approval') controls = `<button class="artifact-btn" onclick="connectionCardContinue(${idArg}, {approved:true}, this)">Approve and continue</button>`;
  if (action?.type === 'oauth') {
    const mobile = window.matchMedia?.('(max-width: 760px)')?.matches === true;
    controls = action.desktopRequired && mobile
      ? `<div class="artifact-row"><b>Continue on desktop.</b> ${escHtml(String(action.desktopReason || 'This provider requires desktop authorization.'))}</div>`
      : `<button class="artifact-btn" onclick="connectionCardOAuth(${idArg}, ${encodeInlineJsString(String(action.authorizationUrl || ''))}, this)">${escHtml(String(action.label || 'Authorize'))}</button>`;
  }
  if (state === 'research_required') controls = `<div class="artifact-row">Official-source research is required before this connector can be installed or authorized.</div>`;
  if (action?.type === 'secure-input') {
    // Metadata only; values are entered in the shared protected card, never inline here.
    const meta = window.promProtectedPlugin?.fromAction?.(attempt?.serviceId, id, action) || null;
    controls = `<div class="connection-secure-fields" data-protected-request="${escHtml(JSON.stringify(meta || {}))}"><button class="artifact-btn" onclick="connectionCardSecureInput(${idArg}, this)">Open protected entry</button></div>`;
  }
  return `<div class="artifact-card connection-card" data-connection-attempt="${escHtml(id)}"><div class="artifact-head"><div class="artifact-title">${escHtml(title)}</div><div class="artifact-status ${escHtml(state)}">${escHtml(state.replace(/_/g, ' '))}</div></div>${summary ? `<div class="artifact-row">${escHtml(summary)}</div>` : ''}${scopes.length ? `<div class="artifact-row"><b>Requested scopes:</b> ${escHtml(scopes.join(', '))}</div>` : ''}<div class="artifact-actions">${controls}<button class="artifact-btn" onclick="connectionCardRefresh(${idArg}, this)">Refresh</button></div></div>`;
}

async function connectionCardContinue(attemptId, input, button) {
  try { if (button) button.disabled = true; const result = input?.approved === true ? await (await import('../../../features/connectors/connection-actions.js')).approveConnection(api, attemptId) : await api(`/api/connection-attempts/${encodeURIComponent(attemptId)}/continue`, { method: 'POST', body: JSON.stringify(input || {}) }); showToast?.('Connection updated', String(result?.attempt?.state || ''), 'success', 3000); await connectionCardRefresh(attemptId, button); }
  catch (error) { showToast?.('Connection failed', String(error?.message || error), 'error', 5000); if (button) button.disabled = false; }
}

async function connectionCardOAuth(attemptId, url, button) {
  if (url) {
    if (typeof window.openPrometheusExternalLink === 'function') window.openPrometheusExternalLink(url, { target: '_blank', features: 'noopener,noreferrer' });
    else window.open(url, '_blank', 'noopener,noreferrer');
  }
  if (button) { button.disabled = true; button.textContent = 'Waiting for authorization…'; }
  const started = Date.now();
  while (Date.now() - started < 10 * 60 * 1000) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try { const result = await api(`/api/connection-attempts/${encodeURIComponent(attemptId)}/continue`, { method: 'POST', body: '{}' }); const state = String(result?.attempt?.state || ''); if (!state.startsWith('awaiting_')) { showToast?.('Authorization updated', state, state === 'failed' ? 'error' : 'success', 4000); break; } } catch {}
  }
  await connectionCardRefresh(attemptId, button);
}

async function connectionCardSecureInput(attemptId, button) {
  const wrap = button?.closest?.('.connection-secure-fields');
  let meta = null;
  try { meta = JSON.parse(wrap?.getAttribute('data-protected-request') || 'null'); } catch { meta = null; }
  if (!meta?.request?.id) { showToast?.('Protected entry unavailable', 'Refresh this card and try again. Nothing was collected.', 'error', 5000); return; }
  await window.promProtectedPlugin?.open?.({ serviceId: meta.serviceId, request: meta.request, onSaved: () => connectionCardRefresh(attemptId, button) });
}

async function connectionCardRefresh(attemptId, button) {
  try {
    const result = await api(`/api/connection-attempts/${encodeURIComponent(attemptId)}`);
    const card = button?.closest?.('.connection-card') || document.querySelector(`[data-connection-attempt="${CSS.escape(attemptId)}"]`);
    if (card && result?.attempt) card.outerHTML = renderConnectionCardArtifact({ type: 'connection_card', attempt: result.attempt });
  } catch (error) { showToast?.('Refresh failed', String(error?.message || error), 'error', 3000); }
}
window.connectionCardContinue = connectionCardContinue;
window.connectionCardOAuth = connectionCardOAuth;
window.connectionCardSecureInput = connectionCardSecureInput;
window.connectionCardRefresh = connectionCardRefresh;

// Connection attempts are durable and may advance in another browser/device
// (for example mobile -> desktop OAuth). Keep any visible card synchronized
// with the gateway's canonical attempt rather than relying on tool prose.
wsEventBus.on('connection_attempt_updated', (event) => {
  const attempt = event?.attempt;
  const id = String(attempt?.id || '').trim();
  if (!id) return;
  document.querySelectorAll(`.connection-card[data-connection-attempt="${CSS.escape(id)}"]`).forEach((card) => {
    card.outerHTML = renderConnectionCardArtifact({ type: 'connection_card', attempt });
  });
});
window.openPrometheusThreadLink = openPrometheusThreadLink;
window.pcUpdateProductCarouselArrows = pcUpdateProductCarouselArrows;
window.pcScrollLeft = pcScrollLeft;
window.pcScrollRight = pcScrollRight;
window.renderArtifacts = renderArtifacts;
window.emailComposerSend = emailComposerSend;
window.emailComposerInsertText = emailComposerInsertText;
window.emailComposerDiscard = emailComposerDiscard;
window.emailComposerNotice = emailComposerNotice;
// Agent-work task cards use inline handlers; ES modules do not expose these on their own.
window.awToggleDetail = awToggleDetail;
window.awTaskAction = awTaskAction;
window.awSendTaskMessage = awSendTaskMessage;

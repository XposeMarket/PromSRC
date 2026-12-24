// Rich cards: products, email, maps, weather, charts, markets, agent work.
import { renderAgentPet } from '../../../components/agent-pets.js';
import { ICONS, escapeHtml } from '../../mobile-shell.js';
import { pmToast } from '../../mobile-feedback.js';
import { mobileCardImageSources, mobileCardImageOnError } from '../../mobile-card-images.js';
import {
  MOBILE_CHAT_SESSION_ID, updateMobileChatSessionHistory, mobileGatewayFetch, buildInlineMediaUrl, buildMobileVisionPreviewUrl,
} from '../../mobile-api.js';
import { withoutInlineCards } from '../../../utils.js';
import { renderSourcePills } from '../../../cards/index.js';
import { __pmChat, _activeMobileThread } from '../state.js';
import { _rememberMobileLastChatSession } from '../session-drafts.js';
import { _mobileHistoryForServer } from '../history/server-mapping.js';
import { _renderMobileChatSessionNow } from '../renderer-bridge.js';

// Local copy via the authenticated gateway URL (origin + pairing token), with
// the original remote image as fallback. See mobile-card-images.js.
function _mobileCardImg(item, cls, onFinalError) {
  const { src, fallback } = mobileCardImageSources(item, { inline: buildInlineMediaUrl, preview: buildMobileVisionPreviewUrl });
  if (!src) return '';
  return `<img class="${cls}" src="${escapeHtml(src)}"${fallback ? ` data-fallback="${escapeHtml(fallback)}"` : ''} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="${escapeHtml(mobileCardImageOnError(onFinalError))}">`;
}

export function _renderMobileProductCarousel(message) {
  const carousel = message?.productCarousel && typeof message.productCarousel === 'object' ? message.productCarousel : null;
  const items = Array.isArray(carousel?.items) ? carousel.items.filter(Boolean) : [];
  if (!items.length) return '';
  const title = String(carousel?.title || '').trim();
  const cards = items.map((item) => {
    const productUrl = String(item?.productUrl || '').trim();
    const imgHtml = _mobileCardImg(item, 'pm-product-img', "var p=document.createElement('div');p.className='pm-product-img pm-product-img-placeholder';this.replaceWith(p);");
    const tag = String(item?.tag || item?.badge || '').trim();
    const price = String(item?.price || '').trim();
    const desc = String(item?.description || '').trim();
    const rating = item?.rating != null && Number.isFinite(Number(item.rating))
      ? Number(item.rating).toFixed(1)
      : '';
    const reviewValue = item?.reviews ?? item?.reviewCount;
    const reviewLabel = reviewValue != null && Number.isFinite(Number(reviewValue)) && Number(reviewValue) > 0
      ? ` (${Number(reviewValue).toLocaleString()})`
      : '';
    const body = `
      <div class="pm-product-img-wrap">
        ${imgHtml || '<div class="pm-product-img pm-product-img-placeholder"></div>'}
        ${tag ? `<span class="pm-product-tag">${escapeHtml(tag)}</span>` : ''}
      </div>
      <strong class="pm-product-title">${escapeHtml(String(item?.title || 'Product'))}</strong>
      ${(price || desc) ? `<div class="pm-product-meta">${price ? `<span>${escapeHtml(price)}</span>` : ''}${desc ? `<em>${escapeHtml(desc)}</em>` : ''}</div>` : ''}
      ${rating ? `<div class="pm-product-rating">Rating ${escapeHtml(rating)}${escapeHtml(reviewLabel)}</div>` : ''}
    `;
    return productUrl
      ? `<a class="pm-product-card" href="${escapeHtml(productUrl)}" target="_blank" rel="noopener noreferrer">${body}</a>`
      : `<div class="pm-product-card">${body}</div>`;
  }).join('');
  return `<div class="pm-product-carousel">
    ${title ? `<div class="pm-product-heading">${escapeHtml(title)}</div>` : ''}
    <div class="pm-product-track">${cards}</div>
  </div>`;
}

function _mobileEmailList(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(',');
  return raw.map((item) => String(item || '').trim()).filter(Boolean);
}

function _renderMobileEmailComposerArtifact(a) {
  if (!a || typeof a !== 'object') return '';
  const id = String(a.id || `email_${Date.now().toString(36)}`).trim();
  const status = String(a.status || a.mode || 'draft').toLowerCase();
  const sent = status === 'sent' || String(a.mode || '').toLowerCase() === 'sent';
  const to = _mobileEmailList(a.to).join(', ');
  const cc = _mobileEmailList(a.cc).join(', ');
  const bcc = _mobileEmailList(a.bcc).join(', ');
  const subject = String(a.subject || '').trim();
  const body = String(a.body || '');
  const attachments = Array.isArray(a.attachments) ? a.attachments.filter(Boolean) : [];
  const title = sent ? 'Email sent' : (subject || 'New email');
  const sentMeta = [
    a.sentAt ? new Date(a.sentAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '',
    a.messageId ? `Message ${String(a.messageId).slice(0, 18)}` : '',
  ].filter(Boolean).join(' · ');
  const hidden = (name, value) => `<input type="hidden" data-email-field="${name}" value="${escapeHtml(String(value || ''))}">`;
  return `<article class="pm-email-composer-card ${sent ? 'is-sent' : 'is-draft'}" data-email-composer-id="${escapeHtml(id)}">
    ${hidden('to', to)}${hidden('cc', cc)}${hidden('bcc', bcc)}${hidden('subject', subject)}
    <textarea class="pm-email-composer-body" data-email-field="body" hidden>${escapeHtml(body)}</textarea>
    <div class="pm-email-composer-kicker">${escapeHtml(title)}</div>
    <div class="pm-email-composer-preview">${escapeHtml(body || '(empty draft)')}</div>
    ${attachments.length ? `<div class="pm-email-composer-attachments">${attachments.map((att) => {
      const name = String(att?.name || att?.filename || 'Attachment').trim();
      return `<span>${ICONS.paperclip}${escapeHtml(name)}</span>`;
    }).join('')}</div>` : ''}
    ${sent ? `<div class="pm-email-composer-sent">Sent${sentMeta ? ' · ' + escapeHtml(sentMeta) : ''}</div>` : `<div class="pm-email-composer-actions">
      <button type="button" class="pm-email-composer-send" data-email-composer-action="send">Send email</button>
      <button type="button" class="pm-email-composer-discard" data-email-composer-action="discard">Discard</button>
    </div>`}
    <div class="pm-email-composer-notice" hidden></div>
  </article>`;
}

function _findMobileEmailComposerArtifact(artifactId) {
  const id = String(artifactId || '').trim();
  if (!id) return null;
  const threads = __pmChat.threads && typeof __pmChat.threads === 'object' ? __pmChat.threads : {};
  for (const [sessionId, thread] of Object.entries(threads)) {
    if (!Array.isArray(thread)) continue;
    for (const message of thread) {
      const artifacts = Array.isArray(message?.richArtifacts) ? message.richArtifacts : [];
      const artifact = artifacts.find((item) => item?.type === 'email_composer' && String(item.id || '') === id);
      if (artifact) return { sessionId, thread, message, artifact };
    }
  }
  return null;
}

function _mobileEmailComposerPayload(card) {
  const get = (name) => String(card?.querySelector?.(`[data-email-field="${name}"]`)?.value || '').trim();
  return {
    artifactId: String(card?.getAttribute?.('data-email-composer-id') || '').trim(),
    sessionId: String(__pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID,
    to: get('to'),
    cc: get('cc'),
    bcc: get('bcc'),
    subject: get('subject'),
    body: get('body'),
  };
}

function _setMobileEmailComposerNotice(card, message, kind = 'info') {
  if (!card) return;
  let notice = card.querySelector('.pm-email-composer-notice');
  if (!notice) {
    notice = document.createElement('div');
    notice.className = 'pm-email-composer-notice';
    card.querySelector('.pm-email-composer-panel')?.appendChild(notice);
  }
  notice.textContent = String(message || '');
  notice.dataset.kind = kind;
  notice.hidden = !message;
}

async function _sendMobileEmailComposer(button) {
  const card = button?.closest?.('.pm-email-composer-card');
  const payload = _mobileEmailComposerPayload(card);
  if (!payload.to) {
    _setMobileEmailComposerNotice(card, 'Add at least one recipient.', 'error');
    return;
  }
  if (!payload.subject) {
    _setMobileEmailComposerNotice(card, 'Add a subject before sending.', 'error');
    return;
  }
  // Text-only busy label: the bare send SVG has no size rule here and blew both buttons up into giant circles.
  const actions = Array.from(card?.querySelectorAll?.('[data-email-composer-action]') || []);
  actions.forEach((b) => { b.disabled = true; });
  const previous = button.textContent;
  button.textContent = 'Sending…';
  _setMobileEmailComposerNotice(card, '', 'info');
  try {
    const data = await mobileGatewayFetch('/api/connectors/gmail/send-composer', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!data?.success) throw new Error(data?.error || 'Could not send email');
    const found = _findMobileEmailComposerArtifact(payload.artifactId);
    if (found?.artifact && data.artifact) Object.assign(found.artifact, data.artifact);
    const sid = found?.sessionId || payload.sessionId;
    const thread = found?.thread || __pmChat.threads?.[sid] || _activeMobileThread();
    if (sid && Array.isArray(thread)) {
      updateMobileChatSessionHistory(sid, _mobileHistoryForServer(thread)).catch((err) => {
        console.warn('[mobile email composer] failed to sync sent email card:', err);
      });
    }
    pmToast('Email sent', 'success');
    // Swap this card to its sent state in place (the thread re-render can keep the stale draft DOM).
    // Never let a refresh error fall into the send-failure path after Gmail accepted the email.
    try {
      const sentArtifact = found?.artifact || data.artifact;
      if (sentArtifact && card?.isConnected) card.outerHTML = _renderMobileEmailComposerArtifact({ ...sentArtifact, status: 'sent' });
      _renderMobileChatSessionNow(sid);
    } catch (err) {
      console.warn('[mobile email composer] sent-card refresh failed:', err);
    }
  } catch (err) {
    _setMobileEmailComposerNotice(card, err?.message || 'Could not send email.', 'error');
    actions.forEach((b) => { b.disabled = false; });
    button.textContent = previous;
  }
}

export function _handleMobileEmailComposerAction(button) {
  const action = String(button?.getAttribute?.('data-email-composer-action') || '').trim();
  const card = button?.closest?.('.pm-email-composer-card');
  if (!action || !card) return;
  if (action === 'send') {
    _sendMobileEmailComposer(button);
    return;
  }
  if (action === 'discard') {
    card.remove();
    pmToast('Draft hidden', 'info');
    return;
  }
  _setMobileEmailComposerNotice(card, action === 'attach' ? 'Attachments are managed by Prometheus for now.' : 'You can edit the draft text directly.', 'info');
}

export function _renderMobileRichArtifacts(message) {
  const artifacts = withoutInlineCards(message);
  if (!artifacts.length) return '';
  return artifacts.map((a) => {
    switch (a?.type) {
      case 'products': return _renderMobileProductCarousel({ productCarousel: { title: a.title, items: a.items } });
      case 'agent_work': return _renderMobileAgentWork(a);
      case 'sources': return _renderMobileSources(a);
      case 'stocks': return _renderMobileMarket(a);
      case 'weather': return _renderMobileWeather(a);
      case 'comparison': return _renderMobileComparison(a);
      case 'chart': return _renderMobileChart(a);
      case 'run_result': return _renderMobileRunResult(a);
      case 'map': return _renderMobileMap(a);
      case 'prediction_market': return _renderMobilePredictionMarket(a);
      case 'email_composer': return _renderMobileEmailComposerArtifact(a);
      default: return window.renderPromDataCard?.(a) || '';
    }
  }).join('');
}

export function _renderMobileThreadLinkArtifacts(message) {
  const artifacts = Array.isArray(message?.richArtifacts)
    ? message.richArtifacts.filter((artifact) => artifact?.type === 'thread_links')
    : [];
  if (!artifacts.length) return '';
  const seen = new Set();
  const cards = artifacts.flatMap((artifact) => Array.isArray(artifact?.items) ? artifact.items : [])
    .filter((item) => {
      const sessionId = String(item?.sessionId || '').trim();
      if (!sessionId || seen.has(sessionId)) return false;
      seen.add(sessionId);
      return true;
    })
    .map((item) => {
      const sessionId = String(item.sessionId || '').trim();
      const label = String(item.label || 'Thread touched').trim();
      const title = String(item.title || 'Prometheus thread').trim();
      const detail = String(item.subtitle || item.status || '').trim();
      return `<button type="button" class="pm-thread-link-card" data-pm-thread-session="${escapeHtml(sessionId)}" onclick="window.pmOpenPrometheusThread(this.dataset.pmThreadSession)" aria-label="Open Prometheus thread ${escapeHtml(title)}">
        <span class="pm-thread-link-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M7.5 18.25 4 20l.85-3.75A8 8 0 1 1 7.5 18.25Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <span class="pm-thread-link-copy"><span class="pm-thread-link-label">${escapeHtml(label)}</span><strong>${escapeHtml(title)}</strong>${detail ? `<small>${escapeHtml(detail)}</small>` : ''}</span>
        <span class="pm-thread-link-open">Open thread <span aria-hidden="true">›</span></span>
      </button>`;
    }).join('');
  return cards ? `<div class="pm-thread-links-artifact">${cards}</div>` : '';
}

function _openMobilePrometheusThread(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  __pmChat.activeSessionId = id;
  _rememberMobileLastChatSession(id);
  window.location.hash = `#mobile/chat/${encodeURIComponent(id)}`;
}

window.pmOpenPrometheusThread = _openMobilePrometheusThread;

function _renderMobilePredictionMarket(a) {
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
        return `<div class="pm-pmkt-outcome">
          <div class="pm-pmkt-outcome-top"><span>${escapeHtml(String(o.label || ''))}</span><span class="pm-pmkt-pct">${pct != null ? pct + '%' : '—'}</span></div>
          <div class="pm-pmkt-bar"><div class="pm-pmkt-bar-fill${binary && /^yes$/i.test(String(o.label)) ? ' yes' : (binary ? ' no' : '')}" style="width:${pct != null ? pct : 0}%"></div></div>
        </div>`;
      }).join('');
    const end = it.endDate ? new Date(it.endDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
    const icon = it.icon ? `<img class="pm-pmkt-icon" src="${escapeHtml(String(it.icon))}" alt="" loading="lazy">` : '';
    const inner = `<div class="pm-pmkt-q">${icon}<span>${escapeHtml(String(it.question || ''))}</span></div><div class="pm-pmkt-outcomes">${rows}</div>${end ? `<div class="pm-pmkt-meta">Ends ${escapeHtml(end)}</div>` : ''}`;
    return it.url
      ? `<a class="pm-pmkt-card" href="${escapeHtml(String(it.url))}" target="_blank" rel="noopener noreferrer">${inner}</a>`
      : `<div class="pm-pmkt-card">${inner}</div>`;
  }).join('');
  return `<div class="pm-prediction-market"><div class="pm-pmkt-heading">${escapeHtml(title)}</div><div class="pm-pmkt-cards">${cards}</div><div class="pm-pmkt-source">Polymarket · read-only</div></div>`;
}

function _renderMobileWeather(a) {
  if (!a || typeof a !== 'object') return '';
  const loc = String(a.location || '').trim();
  const unit = String(a.unit || 'F').toUpperCase();
  const cur = a.current || {};
  const daily = Array.isArray(a.daily) ? a.daily : [];
  const hourly = Array.isArray(a.hourly) ? a.hourly : [];
  if (!loc && !daily.length) return '';
  const selectDay = `const c=this.closest('.pm-weather');const i=Number(this.dataset.pmWxDay);c.querySelectorAll('.pm-wx-day').forEach((b)=>{const active=Number(b.dataset.pmWxDay)===i;b.classList.toggle('is-active',active);b.setAttribute('aria-pressed',String(active))});c.querySelectorAll('.pm-wx-hourly-panel').forEach((p)=>{p.hidden=Number(p.dataset.pmWxPanel)!==i});`;
  const days = daily.map((d, i) => `
    <button type="button" class="pm-wx-day${i === 0 ? ' is-active' : ''}" data-pm-wx-day="${i}" aria-pressed="${i === 0 ? 'true' : 'false'}" onclick="${selectDay}">
      <div class="pm-wx-day-name">${escapeHtml(String(d.day || ''))}</div>
      <div class="pm-wx-day-icon">${escapeHtml(String(d.icon || '🌡️'))}</div>
      <div class="pm-wx-day-hi">${d.high != null ? escapeHtml(String(d.high)) + '°' : ''}</div>
      <div class="pm-wx-day-lo">${d.low != null ? escapeHtml(String(d.low)) + '°' : ''}</div>
    </button>`).join('');
  const panels = daily.map((d, i) => {
    const date = String(d.date || '');
    const hours = hourly.filter((h) => (date ? String(h.date || '') === date : i === 0 && !h.date));
    const cells = hours.map((h) => {
      const precip = Number(h.precipitationProbability);
      const feels = Number(h.feelsLike);
      const showFeels = Number.isFinite(feels) && Math.abs(feels - Number(h.temp)) >= 2;
      return `<div class="pm-wx-hour"><span class="pm-wx-hour-time">${escapeHtml(String(h.time || ''))}</span><span class="pm-wx-hour-icon">${escapeHtml(String(h.icon || '🌡️'))}</span><strong>${h.temp != null ? escapeHtml(String(h.temp)) + '°' : '—'}</strong>${showFeels ? `<small>Feels ${escapeHtml(String(feels))}°</small>` : ''}${Number.isFinite(precip) && precip > 0 ? `<small class="pm-wx-hour-rain">💧 ${precip}%</small>` : ''}</div>`;
    }).join('');
    return `<div class="pm-wx-hourly-panel" data-pm-wx-panel="${i}"${i === 0 ? '' : ' hidden'}><div class="pm-wx-hourly-title"><strong>${escapeHtml(String(d.day || ''))} hourly</strong><span>Swipe for more</span></div>${cells ? `<div class="pm-wx-hourly-track">${cells}</div>` : `<div class="pm-wx-hourly-empty">Hourly details are unavailable for this day.</div>`}</div>`;
  }).join('');
  return `<div class="pm-weather">
    <div class="pm-wx-head">
      <div class="pm-wx-loc">${escapeHtml(loc)}</div>
      <div class="pm-wx-now">${cur.temp != null ? escapeHtml(String(cur.temp)) + '°' + escapeHtml(unit) : ''}</div>
      <div class="pm-wx-cond">${escapeHtml(String(cur.icon || ''))} ${escapeHtml(String(cur.condition || ''))}</div>
    </div>
    ${days ? `<div class="pm-wx-days">${days}</div>` : ''}
    ${panels ? `<div class="pm-wx-hourly">${panels}</div>` : ''}
  </div>`;
}

function _renderMobileComparison(a) {
  const columns = Array.isArray(a?.columns) ? a.columns.filter((c) => c && c.key) : [];
  const rows = Array.isArray(a?.rows) ? a.rows : [];
  if (!columns.length || !rows.length) return '';
  const title = String(a?.title || '').trim();
  const labelKey = String(a?.labelKey || columns[0].key);
  const highlight = String(a?.highlightColumn || '');
  const head = `<tr>${columns.map((c) => `<th class="${c.key === highlight ? 'pm-cmp-hl' : ''}">${escapeHtml(String(c.label || c.key))}</th>`).join('')}</tr>`;
  const body = rows.map((r) => `<tr>${columns.map((c) => {
    const v = r[c.key];
    const cell = (v === true) ? '✓' : (v === false) ? '—' : (v == null ? '' : String(v));
    return `<td class="${c.key === highlight ? 'pm-cmp-hl' : ''}${c.key === labelKey ? ' pm-cmp-label' : ''}">${escapeHtml(cell)}</td>`;
  }).join('')}</tr>`).join('');
  return `<div class="pm-comparison">${title ? `<div class="pm-cmp-heading">${escapeHtml(title)}</div>` : ''}<div class="pm-cmp-scroll"><table class="pm-cmp-table"><thead>${head}</thead><tbody>${body}</tbody></table></div></div>`;
}

function _pmRichChartSrcdoc(artifact) {
  const series = (Array.isArray(artifact?.series) ? artifact.series : []).map((s) => ({ ...s, points: (Array.isArray(s?.points) ? s.points : (Array.isArray(s?.data) ? s.data : [])).map((p, i) => ({ x: p?.x ?? p?.label ?? p?.date ?? p?.time ?? i + 1, y: Number(p?.y ?? p?.value) })).filter((p) => Number.isFinite(p.y)) })).filter((s) => s.points.length);
  const payload = JSON.stringify({ chartType: artifact?.chartType, series, xLabel: artifact?.xLabel, yLabel: artifact?.yLabel, unit: artifact?.unit, stacked: artifact?.stacked === true }).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#101a22;font-family:system-ui,sans-serif}#chart{height:100%;width:100%}</style></head><body><canvas id="chart"></canvas><script src="/vendor/chart/chart.umd.js"><\/script><script>const a=${payload};const palette=['#55a7ff','#42d392','#f6b44d','#fb7185','#b58cff','#2dd4bf','#f472b6','#a3e635'];const labels=[...new Set(a.series.flatMap(s=>s.points.map(p=>String(p.x))))];const rgba=(hex,alpha)=>{const clean=String(hex||'').replace('#','');if(!/^[0-9a-f]{6}$/i.test(clean))return 'rgba(85,167,255,'+alpha+')';const n=parseInt(clean,16);return 'rgba('+((n>>16)&255)+','+((n>>8)&255)+','+(n&255)+','+alpha+')'};const radial=['pie','doughnut'].includes(a.chartType);const type=a.chartType==='area'?'line':(a.chartType==='scatter'?'scatter':(radial?a.chartType:(a.chartType==='bar'?'bar':'line')));const datasets=a.series.map((s,i)=>{const color=s.color||palette[i%palette.length];const values=radial?s.points.map(p=>p.y):(type==='scatter'?s.points.map(p=>({x:p.x,y:p.y})):labels.map(x=>{const p=s.points.find(point=>String(point.x)===x);return p?p.y:null}));return {label:s.label||'Series '+(i+1),data:values,borderColor:color,backgroundColor:radial?s.points.map((p,j)=>p.color||palette[j%palette.length]):rgba(color,type==='bar'?'.72':(a.chartType==='area'?'.25':'.12')),borderWidth:radial?1:2,fill:a.chartType==='area',tension:.32,pointRadius:type==='line'?2.5:(type==='scatter'?4:0),pointHoverRadius:5,borderRadius:type==='bar'?5:0,stack:a.stacked?'prometheus':undefined};});const tick='#9fb1bd',grid='rgba(173,208,220,.12)';new Chart(document.getElementById('chart'),{type,data:{labels,datasets},options:{responsive:true,maintainAspectRatio:false,animation:false,interaction:{mode:'index',intersect:false},plugins:{legend:{display:!radial&&datasets.length>1,position:'bottom',labels:{color:tick,boxWidth:10,boxHeight:10,padding:12,font:{size:10}}},tooltip:{backgroundColor:'#0b1820',padding:10,callbacks:{label:c=>{const v=c.parsed.y??c.raw;return ' '+c.dataset.label+': '+String(v)+(a.unit||'')}}}},scales:radial?{}:{x:{stacked:a.stacked,ticks:{color:tick,maxRotation:0,autoSkip:true,maxTicksLimit:5,font:{size:9}},title:{display:!!a.xLabel,text:a.xLabel,color:tick,font:{size:9,weight:'600'}},grid:{display:false}},y:{stacked:a.stacked,ticks:{color:tick,font:{size:9},callback:v=>String(v)+(a.unit||'')},title:{display:!!a.yLabel,text:a.yLabel,color:tick,font:{size:9,weight:'600'}},grid:{color:grid}}}}});<\/script></body></html>`;
}
function _renderMobileChart(a) {
  const title = String(a?.title || '').trim();
  const source = String(a?.source || '').trim();
  const updatedAt = a?.updatedAt ? new Date(a.updatedAt) : null;
  const freshness = updatedAt && Number.isFinite(updatedAt.getTime()) ? `Updated ${updatedAt.toLocaleString()}` : '';
  return `<div class="pm-chart">${title ? `<div class="pm-chart-heading">${escapeHtml(title)}</div>` : ''}<div class="pm-chart-frame-wrap"><iframe class="pm-chart-frame" title="Interactive chart" srcdoc="${escapeHtml(_pmRichChartSrcdoc(a))}" loading="lazy"></iframe></div>${(source || freshness) ? `<div class="pm-chart-meta">${source ? `<span>${escapeHtml(source)}</span>` : ''}${freshness ? `<span>${escapeHtml(freshness)}</span>` : ''}</div>` : ''}</div>`;
}

function _renderMobileRunResult(a) {
  if (!a || typeof a !== 'object') return '';
  const title = String(a.title || 'Task complete').trim();
  const status = String(a.status || '').trim();
  const summary = String(a.summary || '').trim();
  const files = Array.isArray(a.files) ? a.files : [];
  const links = Array.isArray(a.links) ? a.links : [];
  const filePills = files.map((f) => {
    const p = String(f.path || '').trim();
    if (!p) return '';
    return `<span class="pm-rr-file">📄 ${escapeHtml(String(f.label || p.split(/[\\/]/).pop() || p))}</span>`;
  }).join('');
  const linkPills = links.map((l) => `<a class="pm-rr-link" href="${escapeHtml(String(l.href))}" target="_blank" rel="noopener noreferrer">${escapeHtml(String(l.label || l.href))} ↗</a>`).join('');
  return `<div class="pm-run-result">
    <div class="pm-rr-head"><span>✅</span><strong>${escapeHtml(title)}</strong>${status ? `<span class="pm-aw-status ${escapeHtml(status.toLowerCase())}">${escapeHtml(status)}</span>` : ''}</div>
    ${summary ? `<div class="pm-rr-summary">${escapeHtml(summary)}</div>` : ''}
    ${filePills ? `<div class="pm-rr-files">${filePills}</div>` : ''}
    ${linkPills ? `<div class="pm-rr-links">${linkPills}</div>` : ''}
  </div>`;
}

function _pmRichMapSrcdoc(center, markers, zoom) {
  const located = markers.filter((m) => Number.isFinite(Number(m.lat)) && Number.isFinite(Number(m.lng))).map((m) => ({ ...m, lat: Number(m.lat), lng: Number(m.lng) }));
  const fallback = located[0] || { lat: 0, lng: 0 };
  const payload = JSON.stringify({ center: { lat: Number(center?.lat) || fallback.lat, lng: Number(center?.lng) || fallback.lng }, zoom: Math.max(2, Math.min(18, Number(zoom) || 12)), markers: located }).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/vendor/maplibre/maplibre-gl.css"><style>html,body,#map{margin:0;width:100%;height:100%;overflow:hidden;background:#09151d}.maplibregl-canvas{filter:brightness(.72) saturate(.82) contrast(1.06)}.maplibregl-ctrl-group{overflow:hidden!important;border:1px solid rgba(164,205,219,.22)!important;border-radius:10px!important;background:rgba(10,25,34,.86)!important;box-shadow:0 8px 22px rgba(0,0,0,.3)!important}.maplibregl-ctrl-group button{width:30px!important;height:30px!important}.maplibregl-ctrl-group button span{filter:invert(1) hue-rotate(145deg) saturate(.55)}.maplibregl-ctrl-attrib{padding:2px 6px!important;border-radius:8px 0 0 0!important;background:rgba(8,20,28,.74)!important;color:#9eb4bd!important;font:9px/1.25 system-ui!important}.maplibregl-ctrl-attrib a{color:#c2d6da!important}.pm-pin{width:17px;height:17px;border:3px solid #f5fbfc;border-radius:50% 50% 50% 0;background:#31b6cf;box-shadow:0 0 0 4px rgba(49,182,207,.2),0 5px 14px rgba(0,0,0,.45);transform:rotate(-45deg)}.pm-pin:after{content:'';position:absolute;inset:4px;border-radius:50%;background:#073745}.maplibregl-popup-content{padding:8px 10px!important;border:1px solid rgba(166,221,230,.2)!important;border-radius:10px!important;background:#0d202a!important;color:#e9f5f7!important;font:11px/1.3 system-ui!important}.maplibregl-popup-tip{border-top-color:#0d202a!important;border-bottom-color:#0d202a!important}</style></head><body><div id="map"></div><script src="/vendor/maplibre/maplibre-gl.js"><\/script><script>const payload=${payload};const map=new maplibregl.Map({container:'map',style:{version:8,sources:{carto:{type:'raster',tiles:['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],tileSize:256,attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>'}},layers:[{id:'background',type:'background',paint:{'background-color':'#09151d'}},{id:'carto',type:'raster',source:'carto',paint:{'raster-saturation':-.18,'raster-contrast':.08}}]},center:[payload.center.lng,payload.center.lat],zoom:payload.zoom,attributionControl:false});map.addControl(new maplibregl.NavigationControl({showCompass:false}),'top-right');map.addControl(new maplibregl.AttributionControl({compact:true}));const popup=(m)=>{const node=document.createElement('div');const title=document.createElement('strong');title.textContent=m.label||'Location';node.append(title);if(m.address){const sub=document.createElement('div');sub.style.opacity='.72';sub.style.marginTop='2px';sub.textContent=m.address;node.append(sub)}return node};map.on('load',()=>{const bounds=new maplibregl.LngLatBounds();payload.markers.forEach((m)=>{bounds.extend([m.lng,m.lat]);const pin=document.createElement('div');pin.className='pm-pin';new maplibregl.Marker({element:pin,anchor:'bottom'}).setLngLat([m.lng,m.lat]).setPopup(new maplibregl.Popup({offset:17,closeButton:false}).setDOMContent(popup(m))).addTo(map)});if(payload.markers.length>1)map.fitBounds(bounds,{padding:36,maxZoom:14,duration:0})});<\/script></body></html>`;
}

function _renderMobileMap(a) {
  if (!a || typeof a !== 'object') return '';
  const markers = Array.isArray(a.markers) ? a.markers : [];
  if (!markers.length) return '';
  const title = String(a.title || '').trim();
  const list = markers.map((m, i) => {
    const name = String(m.label || `Location ${i + 1}`);
    const cat = String(m.category || '').trim();
    const rating = Number.isFinite(Number(m.rating)) ? `★ ${Number(m.rating).toFixed(1)}` : '';
    const addr = String(m.address || '').trim();
    const dirHref = (Number.isFinite(Number(m.lat)) && Number.isFinite(Number(m.lng)))
      ? `https://www.google.com/maps/search/?api=1&query=${m.lat},${m.lng}`
      : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name + ' ' + addr)}`;
    return `<div class="pm-map-marker"><div class="pm-map-num">${i + 1}</div><div><div class="pm-map-top"><strong>${escapeHtml(name)}</strong>${rating ? `<span class="pm-map-rating">${escapeHtml(rating)}</span>` : ''}</div>${(cat || addr) ? `<div class="pm-map-sub">${[escapeHtml(cat), escapeHtml(addr)].filter(Boolean).join(' · ')}</div>` : ''}<a class="pm-map-link" href="${escapeHtml(dirHref)}" target="_blank" rel="noopener noreferrer">Directions ↗</a></div></div>`;
  }).join('');
  return `<div class="pm-map">${title ? `<div class="pm-map-heading">${escapeHtml(title)}</div>` : ''}<div class="pm-map-frame-wrap"><iframe class="pm-map-frame" title="Interactive map" srcdoc="${escapeHtml(_pmRichMapSrcdoc(a.center, markers, a.zoom))}" loading="lazy"></iframe></div><div class="pm-map-markers">${list}</div></div>`;
}

function _renderMobileSources(a) {
  const items = Array.isArray(a?.items) ? a.items.filter(Boolean) : [];
  if (!items.length) return '';
  if (a?.layout === 'pills') return renderSourcePills(a, escapeHtml);
  const title = String(a?.title || '').trim();
  const cards = items.map((it) => {
    const url = String(it.url || '').trim();
    const imgHtml = _mobileCardImg(it, 'pm-src-img', "this.closest('.pm-src-img-wrap')?.classList.add('pm-src-img-missing');this.remove();");
    const publisher = String(it.publisher || '').trim();
    const headline = String(it.title || url || 'Source').trim();
    const date = String(it.publishedAt || '').trim();
    const inner = `
      <div class="pm-src-img-wrap${imgHtml ? '' : ' pm-src-img-missing'}">${imgHtml}<div class="pm-src-img-placeholder"><span>${escapeHtml(publisher || headline)}</span></div></div>
      <div class="pm-src-body">
        ${publisher ? `<div class="pm-src-publisher">${escapeHtml(publisher)}</div>` : ''}
        <strong class="pm-src-title">${escapeHtml(headline)}</strong>
        ${date ? `<div class="pm-src-date">${escapeHtml(date)}</div>` : ''}
      </div>`;
    return url
      ? `<a class="pm-src-card" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
      : `<div class="pm-src-card">${inner}</div>`;
  }).join('');
  return `<div class="pm-sources">${title ? `<div class="pm-src-heading">${escapeHtml(title)}</div>` : ''}<div class="pm-src-track">${cards}</div></div>`;
}

function _renderMobileMarket(a) {
  const items = Array.isArray(a?.items) ? a.items.filter(Boolean) : [];
  if (!items.length) return '';
  const title = String(a?.title || '').trim();
  const rows = items.map((it) => {
    const up = Number(it.changePct) >= 0;
    const pct = Number.isFinite(Number(it.changePct))
      ? `<span class="pm-mk-delta ${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${Math.abs(Number(it.changePct)).toFixed(2)}%</span>`
      : '';
    const logo = it.logoUrl ? `<img class="pm-mk-logo" src="${escapeHtml(String(it.logoUrl))}" alt="" loading="lazy">` : '';
    let price = '';
    const n = Number(it.price);
    if (Number.isFinite(n)) {
      const digits = n < 1 ? (n < 0.01 ? 6 : 4) : 2;
      price = `${n.toFixed(digits)} ${escapeHtml(String(it.currency || 'USD'))}`;
    }
    return `<div class="pm-mk-row">
      <div class="pm-mk-id">${logo}<div class="pm-mk-id-text"><strong>${escapeHtml(String(it.symbol || ''))}</strong>${it.name ? `<span>${escapeHtml(String(it.name))}</span>` : ''}</div></div>
      <div class="pm-mk-figures"><div class="pm-mk-price">${price}</div>${pct}</div>
    </div>`;
  }).join('');
  const src = String(a?.source || (items[0] && items[0].source) || 'CoinGecko');
  return `<div class="pm-market">${title ? `<div class="pm-mk-heading">${escapeHtml(title)}</div>` : ''}${rows}<div class="pm-mk-source">${escapeHtml(src)}</div></div>`;
}

function _renderMobileAgentWork(a) {
  if (!a || typeof a !== 'object') return '';
  const greeting = String(a.greeting || '').trim();
  const title = String(a.title || '').trim();
  const summaryRows = Array.isArray(a.summaryRows) ? a.summaryRows : [];
  const priorities = Array.isArray(a.priorities) ? a.priorities : [];
  const teams = Array.isArray(a.teams) ? a.teams : [];
  const activeWork = Array.isArray(a.activeWork) ? a.activeWork : [];
  if (!greeting && !title && !summaryRows.length && !priorities.length && !teams.length && !activeWork.length) return '';
  let out = '';
  if (greeting || title) {
    out += `<div class="pm-agent-work-head">${greeting ? `<strong>${escapeHtml(greeting)}</strong>` : ''}${title ? `<span>${escapeHtml(title)}</span>` : ''}</div>`;
  }
  if (summaryRows.length) {
    out += `<div class="pm-summary-rows">${summaryRows.map(s => `
      <div class="pm-summary-row">
        <span class="pm-icon">${ICONS[s.icon] || ICONS.clipboard}</span>
        <span class="pm-meta"><strong>${escapeHtml(String(s.title || ''))}</strong><span>${escapeHtml(String(s.subtitle || ''))}</span></span>
      </div>`).join('')}</div>`;
  }
  if (priorities.length) {
    out += `<ol class="pm-numbered">${priorities.map((n, i) => {
      const inner = `<span class="pm-num">${i+1}</span><div><strong>${escapeHtml(String(n.title || ''))}</strong><span>${escapeHtml(String(n.subtitle || ''))}</span></div>`;
      if (_awmClickable(n)) {
        return `<li class="pm-aw-item">${_awmHead(n, inner)}${_awmShell()}</li>`;
      }
      return `<li>${inner}</li>`;
    }).join('')}</ol>`;
  }
  if (teams.length) {
    out += `<div class="pm-team-rows">${teams.map(t => `
      <div class="pm-team-row"><span class="pm-team-icon">${escapeHtml(String(t.icon || '🏠'))}</span><div><strong>${escapeHtml(String(t.name || ''))}</strong><span>${escapeHtml(String(t.detail || ''))}</span></div></div>
    `).join('')}</div>`;
  }
  if (activeWork.length) {
    out += `<div class="pm-team-rows">${activeWork.map(w => {
      const body = `<span class="pm-team-icon">⚙️</span><div><strong>${escapeHtml(String(w.title || ''))}</strong><span>${escapeHtml(String(w.progressLabel || w.status || ''))}</span></div>`;
      if (_awmClickable(w)) {
        return `<div class="pm-aw-item">${_awmHead(w, body)}${_awmShell()}</div>`;
      }
      return w.href
        ? `<a class="pm-team-row" href="${escapeHtml(String(w.href))}">${body}</a>`
        : `<div class="pm-team-row">${body}</div>`;
    }).join('')}</div>`;
  }
  return out;
}

// ── Mobile agent_work interactivity (mirrors desktop) ────────────────────────
function _awmClickable(item) {
  return !!(item && typeof item === 'object' && String(item.taskId || '').trim());
}
function _awmHead(item, innerHtml) {
  const taskId = escapeHtml(String(item.taskId || ''));
  return `<div class="pm-team-row pm-aw-head" data-aw-task="${taskId}" onclick="_awmToggle(this)">${innerHtml}<span class="pm-aw-chevron">▾</span></div>`;
}
function _awmShell() {
  return `<div class="pm-aw-detail" hidden></div>`;
}
async function _awmToggle(headEl) {
  try {
    const wrap = headEl.parentElement;
    const detail = wrap && wrap.querySelector('.pm-aw-detail');
    if (!detail) return;
    const taskId = headEl.getAttribute('data-aw-task') || '';
    if (detail.hasAttribute('hidden')) {
      detail.removeAttribute('hidden');
      headEl.classList.add('pm-aw-open');
      if (!detail.getAttribute('data-loaded')) await _awmLoad(taskId, detail);
    } else {
      detail.setAttribute('hidden', '');
      headEl.classList.remove('pm-aw-open');
    }
  } catch (err) { console.warn('[agent_work mobile] toggle failed', err); }
}
async function _awmLoad(taskId, container) {
  container.innerHTML = '<div class="pm-aw-loading">Loading…</div>';
  try {
    const data = await window.api('/api/bg-tasks/' + encodeURIComponent(taskId));
    const task = (data && data.task) ? data.task : (data || {});
    container.setAttribute('data-loaded', '1');
    const status = String(task.status || 'unknown');
    const plan = Array.isArray(task.plan) ? task.plan : [];
    const total = plan.length;
    const step = total ? Math.min((Number(task.currentStepIndex) || 0) + 1, total) : 0;
    const issue = String(task.pauseReason || '').trim();
    const summary = String(task.finalSummary || '').trim();
    const idJson = JSON.stringify(taskId);
    const canResume = ['paused', 'stalled', 'needs_assistance', 'awaiting_user_input', 'failed', 'queued'].includes(status);
    const canPause = status === 'running';
    const acts = [
      canResume ? `<button class="pm-aw-act primary" onclick='_awmAction(${idJson},"resume",this)'>Resume</button>` : '',
      canPause ? `<button class="pm-aw-act" onclick='_awmAction(${idJson},"pause",this)'>Pause</button>` : '',
      status === 'failed' ? `<button class="pm-aw-act" onclick='_awmAction(${idJson},"restart",this)'>Restart</button>` : '',
      `<button class="pm-aw-act danger" onclick='_awmAction(${idJson},"delete",this)'>Delete</button>`,
    ].filter(Boolean).join('');
    container.innerHTML = `
      <div class="pm-aw-meta"><span class="pm-aw-status ${escapeHtml(status)}">${escapeHtml(status)}</span>${total ? `<span class="pm-aw-step">Step ${step}/${total}</span>` : ''}</div>
      ${issue ? `<div class="pm-aw-row"><b>Blocker:</b> ${escapeHtml(issue.slice(0, 300))}</div>` : ''}
      ${summary ? `<div class="pm-aw-row"><b>Summary:</b> ${escapeHtml(summary.slice(0, 400))}</div>` : ''}
      <div class="pm-aw-actions">${acts}</div>
      <div class="pm-aw-msg"><input type="text" class="pm-aw-msg-input" placeholder="Message this task's agent…"><button class="pm-aw-act" onclick='_awmSend(${idJson},this)'>Send</button></div>`;
  } catch (err) {
    container.removeAttribute('data-loaded');
    container.innerHTML = `<div class="pm-aw-loading">Could not load task.</div>`;
  }
}
async function _awmAction(taskId, action, btn) {
  const detail = btn && btn.closest('.pm-aw-detail');
  try {
    if (action === 'delete') {
      if (!confirm('Delete this task?')) return;
      await window.api('/api/bg-tasks/' + encodeURIComponent(taskId), { method: 'DELETE' });
      if (detail) detail.innerHTML = '<div class="pm-aw-loading">Task deleted.</div>';
      return;
    }
    if (btn) btn.disabled = true;
    await window.api('/api/bg-tasks/' + encodeURIComponent(taskId) + '/' + action, { method: 'POST' });
    if (detail) { detail.removeAttribute('data-loaded'); await _awmLoad(taskId, detail); }
  } catch (err) {
    if (btn) btn.disabled = false;
  }
}
async function _awmSend(taskId, el) {
  const detail = el && el.closest('.pm-aw-detail');
  const input = detail ? detail.querySelector('.pm-aw-msg-input') : null;
  const message = input ? String(input.value || '').trim() : '';
  if (!message) return;
  try {
    if (input) input.disabled = true;
    await window.api('/api/bg-tasks/' + encodeURIComponent(taskId) + '/message', { method: 'POST', body: JSON.stringify({ message }) });
    if (detail) { detail.removeAttribute('data-loaded'); await _awmLoad(taskId, detail); }
  } catch (err) {
    if (input) input.disabled = false;
  }
}
if (typeof window !== 'undefined') {
  window._awmToggle = _awmToggle;
  window._awmAction = _awmAction;
  window._awmSend = _awmSend;
}

const SUBAGENT_AGENT_COLORS = ['#4c8dff','#31b884','#d6a64f','#e05c5c','#a78bfa','#38bdf8','#fb923c','#4ade80'];

function _subagentHash(s) {
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h) ^ str.charCodeAt(i);
  return Math.abs(h);
}

function _subagentColor(id) {
  return SUBAGENT_AGENT_COLORS[_subagentHash(id) % SUBAGENT_AGENT_COLORS.length];
}

// Kept as a thin wrapper so existing mobile callers need no edits. The robot SVG is gone;
// every agent identity renders as a pixel pet from the shared module (agent-pets.js).
export function _drawAgentSVG(agentId, { scale = 1 } = {}) {
  return renderAgentPet(agentId, { size: Math.round(80 * scale) });
}

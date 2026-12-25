// Voice worker deck and workgroups.
import { escapeHtml } from '../mobile-shell.js';
import { mobileGatewayFetch } from '../mobile-api.js';
import { _findMobileVoiceWorkgroupMessage, _upsertMobileVoiceWorkgroup } from './renderer-bridge.js';
import { _pmRenderTaskJournal } from './approval-copy.js';

export function _normalizeMobileVoiceWorkgroup(value) {
  if (!value || typeof value !== 'object') return null;
  const id = String(value.id || value.workgroupId || '').trim();
  if (!id) return null;
  const workers = (Array.isArray(value.workers) ? value.workers : Array.isArray(value.tasks) ? value.tasks : [])
    .map((worker, index) => ({
      taskId: String(worker?.taskId || worker?.id || '').trim(),
      title: String(worker?.title || worker?.name || `Worker ${index + 1}`).trim(),
      prompt: String(worker?.prompt || worker?.task || '').trim(),
      index: Number.isFinite(Number(worker?.index)) ? Number(worker.index) : index,
      status: String(worker?.status || 'queued').trim().toLowerCase() || 'queued',
      kind: worker?.kind === 'primary_chat' ? 'primary_chat' : 'background_task',
      currentStep: String(worker?.currentStep || '').trim(),
      completedSteps: Array.isArray(worker?.completedSteps) ? worker.completedSteps.map((step) => String(step || '').trim()).filter(Boolean) : [],
      finalResult: String(worker?.finalResult || '').trim(),
      updatedAt: Number(worker?.updatedAt || worker?.timestamp || Date.now()) || Date.now(),
      processEntries: (Array.isArray(worker?.processEntries) ? worker.processEntries : [])
        .map((entry) => ({
          t: Number(entry?.t || entry?.timestamp || Date.now()) || Date.now(),
          type: String(entry?.type || 'event').trim() || 'event',
          content: String(entry?.content || entry?.detail || '').trim(),
          detail: String(entry?.detail || '').trim(),
        }))
        .filter((entry) => entry.content)
        .slice(-40),
    }))
    .sort((a, b) => a.index - b.index);
  return {
    id,
    parentSessionId: String(value.parentSessionId || value.sessionId || '').trim(),
    mode: String(value.mode || 'parallel').trim() === 'sequential' ? 'sequential' : 'parallel',
    delivery: String(value.delivery || 'report_each').trim(),
    status: String(value.status || '').trim().toLowerCase() || _mobileVoiceWorkgroupStatus(workers),
    createdAt: Number(value.createdAt || Date.now()) || Date.now(),
    updatedAt: Number(value.updatedAt || Date.now()) || Date.now(),
    workers,
  };
}

export function _mobileVoiceWorkgroupStatus(workers) {
  const statuses = (Array.isArray(workers) ? workers : []).map((worker) => String(worker?.status || 'queued').toLowerCase());
  if (!statuses.length) return 'queued';
  if (statuses.every((status) => status === 'complete')) return 'complete';
  if (statuses.every((status) => status === 'failed' || status === 'cancelled')) return 'failed';
  if (statuses.some((status) => status === 'paused' || status === 'awaiting_input' || status === 'needs_assistance')) return 'paused';
  if (statuses.some((status) => status === 'complete' || status === 'failed' || status === 'cancelled')) return 'partially_complete';
  if (statuses.some((status) => status === 'running' || status === 'in_progress' || status === 'working')) return 'running';
  return 'queued';
}

export function _mobileWorkerStatusLabel(status) {
  const clean = String(status || 'queued').toLowerCase();
  if (clean === 'in_progress' || clean === 'working') return 'Running';
  if (clean === 'awaiting_input' || clean === 'needs_assistance') return 'Needs input';
  if (clean === 'partially_complete') return 'In progress';
  return clean.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function _renderMobileVoiceWorkgroup(message) {
  const workgroup = _normalizeMobileVoiceWorkgroup(message?.voiceWorkgroup);
  const workers = workgroup?.workers || [];
  if (!workgroup || !workers.length) return '';
  const completeCount = workers.filter((worker) => worker.status === 'complete').length;
  const cards = workers.map((worker, index) => {
    const status = String(worker.status || 'queued').toLowerCase();
    const journal = Array.isArray(worker.processEntries) ? worker.processEntries : [];
    const emptyLabel = worker.kind === 'primary_chat'
      ? 'Live tool activity from this chat will appear here.'
      : (status === 'queued' ? 'Waiting for the worker to start.' : 'Waiting for tool activity.');
    const processLog = journal.length
      ? _pmRenderTaskJournal(journal)
      : `<div class="pm-worker-process-empty">${escapeHtml(emptyLabel)}</div>`;
    return `<article class="pm-worker-card is-${escapeHtml(status)}" data-pm-worker-card data-worker-index="${index}" data-worker-task-id="${escapeHtml(worker.taskId)}" tabindex="0" aria-label="${escapeHtml(`${worker.title}, ${_mobileWorkerStatusLabel(status)}`)}">
      <div class="pm-worker-card-head">
        <span class="pm-worker-status"><span></span>${escapeHtml(worker.kind === 'primary_chat' && ['queued', 'running', 'in_progress', 'working'].includes(status) ? 'In chat' : _mobileWorkerStatusLabel(status))}</span>
        <span class="pm-worker-index">${String(index + 1).padStart(2, '0')}</span>
      </div>
      <strong class="pm-worker-title">${escapeHtml(worker.title || `Worker ${index + 1}`)}</strong>
      <div class="pm-worker-process" data-pm-worker-process>${processLog}</div>
    </article>`;
  }).join('');
  const dots = workers.map((worker, index) => `<button type="button" class="pm-worker-dot${index === 0 ? ' active' : ''}" data-pm-worker-dot="${index}" aria-label="Show worker ${index + 1}"></button>`).join('');
  return `<section class="pm-worker-deck" data-pm-worker-deck="${escapeHtml(workgroup.id)}" aria-label="Voice worker group">
    <div class="pm-worker-deck-head"><strong>${workers.length} worker${workers.length === 1 ? '' : 's'}</strong><span>${completeCount}/${workers.length} complete</span></div>
    <div class="pm-worker-track" data-pm-worker-track>${cards}</div>
    ${workers.length > 1 ? `<div class="pm-worker-pagination" aria-label="Worker carousel position">${dots}</div>` : ''}
  </section>`;
}


function _renderMobileRealtimeVoiceAssistantText(m) {
  if (!m || m.role !== 'ai' || m.source !== 'voice_agent_realtime' || !m.voiceRealtimeActive) return '';
  const clean = String(m.body?.text || m.content || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return `<div class="pm-voice-chat-transcript">${escapeHtml(clean)}</div>`;
}

function _mobileVoiceLyricLines(text = '', wordsPerLine = 7) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  for (let i = 0; i < words.length; i += wordsPerLine) lines.push(words.slice(i, i + wordsPerLine));
  return { words, lines };
}

export function _renderMobileVoiceLyrics(text = '', progress = 0, options = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const safeProgress = Math.max(0, Math.min(1, Number(progress) || 0));
  const wordsPerLine = options.compact ? 7 : 4;
  const { words, lines } = _mobileVoiceLyricLines(clean, wordsPerLine);
  const weights = words.map((word) => {
    const cleanWord = String(word || '').replace(/[^\p{L}\p{N}']/gu, '');
    const syllableLike = Math.max(1, (cleanWord.match(/[aeiouy]+/gi) || []).length);
    const punctuationPause = /[.!?]$/.test(word) ? 1.8 : /[,;:]$/.test(word) ? .75 : 0;
    return Math.max(.7, Math.min(2.6, .42 + (cleanWord.length * .065) + (syllableLike * .28) + punctuationPause));
  });
  const totalWeight = Math.max(1, weights.reduce((sum, weight) => sum + weight, 0));
  const progressWeight = safeProgress * totalWeight;
  let activeWordIndex = Math.max(0, words.length - 1);
  let traversedWeight = 0;
  for (let index = 0; index < weights.length; index += 1) {
    traversedWeight += weights[index];
    if (progressWeight < traversedWeight) {
      activeWordIndex = index;
      break;
    }
  }
  const activeLineIndex = Math.min(Math.max(0, lines.length - 1), Math.floor(activeWordIndex / wordsPerLine));
  const startLine = Math.max(0, Math.min(Math.max(0, lines.length - 3), activeLineIndex - 1));
  const visible = lines.slice(startLine, startLine + 3);
  const html = visible.map((line, visibleIndex) => {
    const lineIndex = startLine + visibleIndex;
    const lineStart = lineIndex * wordsPerLine;
    const wordHtml = line.map((word, index) => {
      const absoluteIndex = lineStart + index;
      const state = absoluteIndex < activeWordIndex ? 'spoken' : absoluteIndex === activeWordIndex ? 'active' : 'pending';
      return `<span class="pm-voice-lyric-word pm-voice-lyric-word--${state}">${escapeHtml(word)}</span>`;
    }).join(' ');
    const lineState = lineIndex < activeLineIndex ? 'past' : lineIndex === activeLineIndex ? 'current' : 'future';
    return `<div class="pm-voice-lyric-line pm-voice-lyric-line--${lineState}">${wordHtml}</div>`;
  }).join('');
  return `<div class="pm-voice-chat-lyrics${options.standalone ? ' pm-voice-page-lyrics' : ''}">${html}</div>`;
}

const _mobileWorkerDeckViewState = new Map();

export function _captureMobileWorkerDeckViewState(root = document) {
  root?.querySelectorAll?.('[data-pm-worker-deck]')?.forEach((deck) => {
    const workgroupId = String(deck.getAttribute('data-pm-worker-deck') || '').trim();
    const track = deck.querySelector('[data-pm-worker-track]');
    if (!workgroupId || !track) return;
    const activeIndex = Math.max(0, Number(deck.dataset.activeWorker || 0) || 0);
    _mobileWorkerDeckViewState.set(workgroupId, { activeIndex, scrollLeft: track.scrollLeft });
  });
}

export function _wireMobileWorkerDecks(root = document) {
  root?.querySelectorAll?.('[data-pm-worker-deck]')?.forEach((deck) => {
    if (deck.dataset.pmWorkerDeckWired === '1') return;
    deck.dataset.pmWorkerDeckWired = '1';
    const track = deck.querySelector('[data-pm-worker-track]');
    const cards = Array.from(deck.querySelectorAll('[data-pm-worker-card]'));
    const dots = Array.from(deck.querySelectorAll('[data-pm-worker-dot]'));
    if (!track || !cards.length) return;
    const workgroupId = String(deck.getAttribute('data-pm-worker-deck') || '').trim();
    const savedView = workgroupId ? _mobileWorkerDeckViewState.get(workgroupId) : null;
    if (savedView && Number.isFinite(Number(savedView.scrollLeft))) {
      track.scrollLeft = Math.max(0, Number(savedView.scrollLeft));
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      const trackRect = track.getBoundingClientRect();
      const center = trackRect.left + trackRect.width / 2;
      let activeIndex = 0;
      let nearest = Infinity;
      cards.forEach((card, index) => {
        const rect = card.getBoundingClientRect();
        const cardCenter = rect.left + rect.width / 2;
        const distance = Math.max(-2, Math.min(2, (cardCenter - center) / Math.max(1, rect.width)));
        const absolute = Math.abs(distance);
        card.style.setProperty('--pm-worker-distance', absolute.toFixed(3));
        card.style.setProperty('--pm-worker-direction', distance.toFixed(3));
        card.style.zIndex = String(20 - Math.round(absolute * 5));
        card.classList.toggle('is-active', absolute < 0.42);
        if (absolute < nearest) { nearest = absolute; activeIndex = index; }
      });
      dots.forEach((dot, index) => dot.classList.toggle('active', index === activeIndex));
      deck.dataset.activeWorker = String(activeIndex);
      if (workgroupId) {
        _mobileWorkerDeckViewState.set(workgroupId, { activeIndex, scrollLeft: track.scrollLeft });
        if (_mobileWorkerDeckViewState.size > 60) {
          _mobileWorkerDeckViewState.delete(_mobileWorkerDeckViewState.keys().next().value);
        }
      }
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(update);
    };
    track.addEventListener('scroll', () => {
      if (workgroupId) {
        const current = _mobileWorkerDeckViewState.get(workgroupId) || {};
        _mobileWorkerDeckViewState.set(workgroupId, { ...current, scrollLeft: track.scrollLeft });
      }
      schedule();
    }, { passive: true });
    cards.forEach((card) => card.addEventListener('click', () => card.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })));
    dots.forEach((dot, index) => dot.addEventListener('click', () => cards[index]?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })));
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(schedule).observe(track);
    requestAnimationFrame(() => {
      if (savedView && Number.isFinite(Number(savedView.scrollLeft))) {
        track.scrollLeft = Math.max(0, Number(savedView.scrollLeft));
      } else if (savedView && Number.isFinite(Number(savedView.activeIndex))) {
        const card = cards[Math.max(0, Math.min(cards.length - 1, Number(savedView.activeIndex)))];
        if (card) track.scrollLeft = Math.max(0, card.offsetLeft - ((track.clientWidth - card.offsetWidth) / 2));
      }
      update();
    });
    if (workgroupId) {
      mobileGatewayFetch(`/api/voice-agent/workgroups/${encodeURIComponent(workgroupId)}`)
        .then((data) => {
          const fresh = _normalizeMobileVoiceWorkgroup(data?.workgroup);
          const found = _findMobileVoiceWorkgroupMessage(workgroupId);
          const currentUpdatedAt = Number(found?.message?.voiceWorkgroup?.updatedAt || 0);
          if (fresh && Number(fresh.updatedAt || 0) > currentUpdatedAt) {
            _upsertMobileVoiceWorkgroup(found?.sessionId || fresh.parentSessionId, fresh);
          }
        })
        .catch(() => {});
    }
  });
}

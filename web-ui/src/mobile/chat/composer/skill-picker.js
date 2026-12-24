// Skill matching pill and selected skills.
import { escapeHtml } from '../../mobile-shell.js';
import { pmToast } from '../../mobile-feedback.js';
import { mobileGatewayFetch } from '../../mobile-api.js';
import { _pmMatchSlashCommandValue, _pmSkillComposerState, _pmSlashCommandState } from './slash-commands.js';

let pmSkillTriggerExpanded = false;
let pmSkillTriggerSelectedId = '';
let pmSkillTriggerLastKey = '';
let pmSkillTriggerExcludedIds = new Set();
export let pmSelectedComposerSkillIds = [];
export let pmSelectedComposerSkills = [];

export function _pmNormalizeSkillText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Unified matcher: the pill now uses the SAME backend matcher that surfaces
// "matching skills" to the AI (GET /api/skills/match), instead of a duplicate
// client-side matcher that could drift. We keep a tiny cache of the last query
// result so render can stay synchronous; _pmFetchComposerSkillMatches refreshes
// it asynchronously (debounced) and re-renders when results change.
let _pmSkillMatchCacheQuery = '';
let _pmSkillMatchCacheResult = [];
let _pmSkillMatchInflight = '';
let _pmSkillMatchDebounce = null;

function _pmSkillTriggerExclusionKey(value) {
  return String(value || '').trim().toLowerCase();
}

function _pmSkillTriggerIdentity(skill) {
  return String(skill?.id || skill?.name || '').trim();
}

export function _pmNormalizeSelectedSkillIds(value) {
  const raw = Array.isArray(value) ? value : [];
  const seen = new Set();
  const ids = [];
  raw.forEach((item) => {
    const id = String(item || '').trim();
    const key = id.toLowerCase();
    if (!id || seen.has(key)) return;
    seen.add(key);
    ids.push(id);
  });
  return ids;
}

export function _pmRememberSelectedComposerSkill(id, title = '') {
  pmSelectedComposerSkillIds = _pmNormalizeSelectedSkillIds([...pmSelectedComposerSkillIds, id]).slice(0, 8);
  const skillId = String(id || '').trim();
  const skillTitle = String(title || id || '').trim();
  if (!skillTitle) return;
  const key = (skillId || skillTitle).toLowerCase();
  const next = Array.isArray(pmSelectedComposerSkills) ? pmSelectedComposerSkills.filter((item) => {
    const itemKey = String(item?.id || item?.title || '').trim().toLowerCase();
    return itemKey && itemKey !== key;
  }) : [];
  next.push({ id: skillId || skillTitle, title: skillTitle });
  pmSelectedComposerSkills = next.slice(-8);
}

export function _pmClearSelectedComposerSkills() {
  pmSelectedComposerSkillIds = [];
  pmSelectedComposerSkills = [];
}

export function _pmNormalizeSelectedComposerSkillRefs(value) {
  const raw = Array.isArray(value) ? value : [];
  const seen = new Set();
  const refs = [];
  raw.forEach((item) => {
    const title = String(item?.title || item?.name || '').trim();
    const id = String(item?.id || title).trim();
    const key = (id || title).toLowerCase();
    if (!title || !key || seen.has(key)) return;
    seen.add(key);
    refs.push({ id: id || title, title });
  });
  return refs;
}

export function _pmGetExcludedSkillIds() {
  return Array.from(pmSkillTriggerExcludedIds || []).filter(Boolean);
}

export function _pmClearSkillExclusions() {
  pmSkillTriggerExcludedIds = new Set();
}

function _pmIsSkillExcluded(skill) {
  const key = _pmSkillTriggerExclusionKey(_pmSkillTriggerIdentity(skill));
  return !!key && pmSkillTriggerExcludedIds.has(key);
}

function _pmComposerSkillMatches(value) {
  const text = String(value || '').toLowerCase().trim();
  if (!text) return [];
  const filterExcluded = (matches) => (Array.isArray(matches) ? matches : []).filter((skill) => !_pmIsSkillExcluded(skill));
  // Never render a stale response for a newer composer query.
  if (text !== _pmSkillMatchCacheQuery) return [];
  return filterExcluded(_pmSkillMatchCacheResult);
}

function _pmSkillMatchEvidence(skill) {
  const evidence = [
    ...(Array.isArray(skill?.promptSignalEvidence) ? skill.promptSignalEvidence : []),
    ...(Array.isArray(skill?.matchedPromptSignals) ? skill.matchedPromptSignals : []),
    ...(Array.isArray(skill?.matchedTriggers) ? skill.matchedTriggers : []),
    ...(Array.isArray(skill?.matchedDomains) ? skill.matchedDomains.map((value) => `domain: ${value}`) : []),
  ].map((value) => String(value || '').trim()).filter(Boolean);
  return [...new Set(evidence)].slice(0, 3);
}

function _pmFetchComposerSkillMatches(value, page) {
  const text = String(value || '').toLowerCase().trim();
  if (!text) { _pmSkillMatchCacheQuery = ''; _pmSkillMatchCacheResult = []; return; }
  if (text === _pmSkillMatchCacheQuery || text === _pmSkillMatchInflight) return;
  if (_pmSkillMatchDebounce) clearTimeout(_pmSkillMatchDebounce);
  _pmSkillMatchDebounce = setTimeout(() => {
    _pmSkillMatchInflight = text;
    mobileGatewayFetch('/api/skills/match?q=' + encodeURIComponent(text) + '&limit=8')
      .then((data) => {
        // Ignore stale responses if the composer text changed since.
        if (_pmSkillMatchInflight !== text) return;
        _pmSkillMatchCacheQuery = text;
        _pmSkillMatchCacheResult = Array.isArray(data?.matches) ? data.matches : [];
        const input = page?.querySelector?.('.pm-composer textarea, .pm-composer input[type="text"]');
        if (input && String(input.value || '').toLowerCase().trim() === text) {
          _pmRenderSkillTriggerPill(page, input);
        }
      })
      .catch((err) => console.warn('[mobile skills] match fetch failed:', err))
      .finally(() => { if (_pmSkillMatchInflight === text) _pmSkillMatchInflight = ''; });
  }, 140);
}

let _pmSkillCacheLoadPromise = null;
// An empty array is a valid loaded result, but it is also the value used by
// the desktop skills page while its request is still in flight. Keep that
// distinction explicit so typing `$` never renders a picker and immediately
// hides it during the async load.
export let _pmSkillCacheReady = Array.isArray(window.prometheusSkillsCache)
  && window.prometheusSkillsCache.length > 0;
export function _pmEnsureSkillTriggerCacheLoaded() {
  if (_pmSkillCacheReady) return Promise.resolve(window.prometheusSkillsCache || []);
  if (Array.isArray(window.prometheusSkillsCache) && window.prometheusSkillsCache.length) {
    _pmSkillCacheReady = true;
    return Promise.resolve(window.prometheusSkillsCache);
  }
  if (_pmSkillCacheLoadPromise) return _pmSkillCacheLoadPromise;
  // Always use the mobile-authenticated fetch. The desktop loadInstalledSkills()
  // uses the desktop api() helper + #skills-list DOM and fails silently on mobile,
  // leaving window.prometheusSkillsCache empty so the trigger pill never renders.
  _pmSkillCacheLoadPromise = mobileGatewayFetch('/api/skills?full=1')
    .then((data) => {
      window.prometheusSkillsCache = Array.isArray(data?.skills) ? data.skills : [];
      _pmSkillCacheReady = true;
      window.dispatchEvent(new CustomEvent('prometheus:skills-cache-updated', { detail: { skills: window.prometheusSkillsCache } }));
      return window.prometheusSkillsCache;
    })
    .catch((err) => {
      console.warn('[mobile skills] trigger cache load failed:', err);
      // Complete the same render cycle on failure so a temporary loading
      // surface cannot remain open forever above the composer. Preserve any
      // cache another surface may have populated while this request ran.
      if (!Array.isArray(window.prometheusSkillsCache)) window.prometheusSkillsCache = [];
      _pmSkillCacheReady = true;
      window.dispatchEvent(new CustomEvent('prometheus:skills-cache-updated', { detail: { skills: window.prometheusSkillsCache, error: err } }));
      return window.prometheusSkillsCache;
    })
    .finally(() => { _pmSkillCacheLoadPromise = null; });
  return _pmSkillCacheLoadPromise;
}

function _pmSkillTriggerIcon() {
  return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.7 5.2L19 10l-5.3 1.8L12 17l-1.7-5.2L5 10l5.3-1.8L12 3z"/><path d="M19 16l.7 2.1L22 19l-2.3.9L19 22l-.7-2.1L16 19l2.3-.9L19 16z"/></svg>`;
}

export function _pmHideSkillTriggerPill(page) {
  const pill = page?.querySelector?.('#pm-skill-trigger-pill') || document.getElementById('pm-skill-trigger-pill');
  if (!pill) return;
  pill.hidden = true;
  pill.classList.remove('expanded', 'pop');
  pill.innerHTML = '';
  pmSkillTriggerExpanded = false;
  pmSkillTriggerSelectedId = '';
  pmSkillTriggerLastKey = '';
}

function _pmRemoveComposerSkillMatch(page, input, id) {
  const key = _pmSkillTriggerExclusionKey(id);
  if (!key) return;
  pmSkillTriggerExcludedIds.add(key);
  if (_pmSkillTriggerExclusionKey(pmSkillTriggerSelectedId) === key) pmSkillTriggerSelectedId = '';
  _pmRenderSkillTriggerPill(page, input);
  input?.dispatchEvent(new Event('pm-mobile-draft-skills-changed'));
  pmToast('Skill removed from this message', 'info');
}

export function _pmRenderSkillTriggerPill(page, input) {
  const pill = page?.querySelector?.('#pm-skill-trigger-pill');
  if (!pill) return;
  // Explicit skill references own the composer suggestion surface. Do not
  // stack the unrelated skill matcher beneath the picker while typing `$`.
  if (_pmSlashCommandState(input) || _pmSkillComposerState(input) || _pmMatchSlashCommandValue(input?.value || '')) {
    _pmHideSkillTriggerPill(page);
    return;
  }
  if (!String(input?.value || '').trim()) _pmClearSkillExclusions();
  _pmEnsureSkillTriggerCacheLoaded();
  _pmFetchComposerSkillMatches(input?.value || '', page);
  const matches = _pmComposerSkillMatches(input?.value || '');
  if (!matches.length) {
    _pmHideSkillTriggerPill(page);
    return;
  }
  const nextKey = matches.map((skill) => String(skill.id || skill.name || '')).join('|');
  const shouldPop = pill.hidden || nextKey !== pmSkillTriggerLastKey;
  pmSkillTriggerLastKey = nextKey;
  if (pmSkillTriggerSelectedId && !matches.some((skill) => String(skill.id || '') === pmSkillTriggerSelectedId)) {
    pmSkillTriggerSelectedId = '';
  }
  const visibleNames = matches.slice(0, 3);
  const overflow = Math.max(0, matches.length - visibleNames.length);
  const selectedSkill = matches.find((skill) => String(skill.id || '') === pmSkillTriggerSelectedId) || null;

  pill.classList.toggle('expanded', pmSkillTriggerExpanded);
  pill.innerHTML = `
    <button type="button" class="pm-skill-trigger-summary" aria-expanded="${pmSkillTriggerExpanded ? 'true' : 'false'}">
      <span class="pm-skill-trigger-icon">${_pmSkillTriggerIcon()}</span>
      <span class="pm-skill-trigger-label">Related Skills</span>
      <span class="pm-skill-trigger-count">${matches.length}</span>
      <span class="pm-skill-trigger-preview">${visibleNames.map((skill) => `<span>${escapeHtml(skill.name || skill.id || 'Skill')}</span>`).join('')}${overflow ? `<span>+${overflow}</span>` : ''}</span>
    </button>
    <button type="button" class="pm-skill-trigger-close" aria-label="Dismiss related skills">x</button>
    ${pmSkillTriggerExpanded ? `
      <div class="pm-skill-trigger-row">
        ${matches.map((skill) => `
          <button type="button" class="pm-skill-trigger-item${String(skill.id || '') === pmSkillTriggerSelectedId ? ' active' : ''}" data-skill-id="${escapeHtml(skill.id || '')}">
            <span>${escapeHtml(skill.name || skill.id || 'Skill')}</span>
            <small>${escapeHtml(`${skill.confidence || 'match'}${Number.isFinite(Number(skill.score)) ? ` · ${Math.round(Number(skill.score))}` : ''}`)}</small>
          </button>
        `).join('')}
      </div>
      <div class="pm-skill-trigger-desc">
        ${selectedSkill ? `
          <div class="pm-skill-trigger-desc-copy">
            <strong>${escapeHtml(selectedSkill.name || selectedSkill.id || 'Skill')}</strong>
            <span>${escapeHtml(selectedSkill.description || 'No description available.')}</span>
            <small>${escapeHtml(_pmSkillMatchEvidence(selectedSkill).length ? `Matched: ${_pmSkillMatchEvidence(selectedSkill).join(' · ')}` : 'Matched by the canonical skill router.')}</small>
          </div>
          <button type="button" class="pm-skill-trigger-remove" data-skill-id="${escapeHtml(_pmSkillTriggerIdentity(selectedSkill))}">Remove</button>
        ` : '<span>Select a skill to preview its description.</span>'}
      </div>
    ` : ''}
  `;
  pill.querySelector('.pm-skill-trigger-summary')?.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    pmSkillTriggerExpanded = !pmSkillTriggerExpanded;
    if (!pmSkillTriggerExpanded) pmSkillTriggerSelectedId = '';
    _pmRenderSkillTriggerPill(page, input);
  });
  pill.querySelector('.pm-skill-trigger-close')?.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    _pmHideSkillTriggerPill(page);
  });
  pill.querySelectorAll('.pm-skill-trigger-item').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      pmSkillTriggerExpanded = true;
      pmSkillTriggerSelectedId = button.getAttribute('data-skill-id') || '';
      _pmRenderSkillTriggerPill(page, input);
    });
  });
  pill.querySelector('.pm-skill-trigger-remove')?.addEventListener('click', (event) => {
    event.preventDefault();
    _pmRemoveComposerSkillMatch(page, input, event.currentTarget?.getAttribute('data-skill-id') || '');
  });
  pill.hidden = false;
  if (shouldPop) {
    pill.classList.remove('pop');
    void pill.offsetWidth;
    pill.classList.add('pop');
  }
}

// Imports are read-only bindings, so other modules change this state through its owner.
export function assignPmSkillCacheReady(value) { return (_pmSkillCacheReady = value); }
export function setPmSelectedComposerSkillIds(value) { return (pmSelectedComposerSkillIds = value); }
export function setPmSelectedComposerSkills(value) { return (pmSelectedComposerSkills = value); }

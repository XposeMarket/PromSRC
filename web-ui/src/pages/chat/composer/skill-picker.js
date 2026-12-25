// Skill matching pill and selected skills.
import { api } from '../../../api.js';
import { escHtml, showToast } from '../../../utils.js';
import { getSkillComposerState, renderSlashCommandPopover } from './slash-commands.js';

let skillTriggerPillExpanded = false;
let skillTriggerSelectedId = '';
let skillTriggerLastKey = '';
let skillTriggerCacheLoadPromise = null;
let skillTriggerCacheReady = Array.isArray(window.prometheusSkillsCache)
  && window.prometheusSkillsCache.length > 0;
let skillMatchCacheQuery = '';
let skillMatchCacheResult = [];
let skillMatchInflight = '';
let skillMatchDebounce = null;
let skillTriggerExcludedIds = new Set();
export let selectedComposerSkillIds = [];
export let selectedComposerSkillRefs = [];

export function normalizeSkillMatchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getInstalledSkillCache() {
  return Array.isArray(window.prometheusSkillsCache) ? window.prometheusSkillsCache : [];
}

export function normalizeSelectedSkillIds(value) {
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

export function normalizeSelectedComposerSkillRefs(value) {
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

export function rememberSelectedComposerSkill(id, title = '') {
  selectedComposerSkillIds = normalizeSelectedSkillIds([...selectedComposerSkillIds, id]).slice(0, 8);
  const skillId = String(id || '').trim();
  const skillTitle = String(title || id || '').trim();
  if (!skillTitle) return;
  const key = (skillId || skillTitle).toLowerCase();
  const next = selectedComposerSkillRefs.filter((item) => {
    const itemKey = String(item?.id || item?.title || '').trim().toLowerCase();
    return itemKey && itemKey !== key;
  });
  next.push({ id: skillId || skillTitle, title: skillTitle });
  selectedComposerSkillRefs = next.slice(-8);
}

export function clearSelectedComposerSkills() {
  selectedComposerSkillIds = [];
  selectedComposerSkillRefs = [];
}

function normalizeSkillTriggerExclusionId(value) {
  return String(value || '').trim().toLowerCase();
}

function getSkillTriggerIdentity(skill) {
  return String(skill?.id || skill?.name || '').trim();
}

export function getSkillTriggerExcludedIds() {
  return Array.from(skillTriggerExcludedIds || []).filter(Boolean);
}

export function clearSkillTriggerExclusions() {
  skillTriggerExcludedIds = new Set();
}

function isSkillTriggerExcluded(skill) {
  const key = normalizeSkillTriggerExclusionId(getSkillTriggerIdentity(skill));
  return !!key && skillTriggerExcludedIds.has(key);
}

export function ensureSkillTriggerCacheLoaded() {
  if (skillTriggerCacheReady) return Promise.resolve(getInstalledSkillCache());
  if (skillTriggerCacheLoadPromise) return skillTriggerCacheLoadPromise;
  skillTriggerCacheLoadPromise = api('/api/skills?full=1')
    .then((data) => {
      const skills = Array.isArray(data?.skills) ? data.skills : [];
      window.prometheusSkillsCache = skills;
      skillTriggerCacheReady = true;
      window.dispatchEvent(new CustomEvent('prometheus:skills-cache-updated', { detail: { skills } }));
      return skills;
    })
    .catch((err) => {
      console.warn('[skills] composer trigger cache load failed:', err);
      if (!Array.isArray(window.prometheusSkillsCache)) window.prometheusSkillsCache = [];
      skillTriggerCacheReady = true;
      window.dispatchEvent(new CustomEvent('prometheus:skills-cache-updated', { detail: { skills: window.prometheusSkillsCache, error: err } }));
      return window.prometheusSkillsCache;
    })
    .finally(() => { skillTriggerCacheLoadPromise = null; });
  return skillTriggerCacheLoadPromise;
}

function fetchSkillTriggerMatches(value) {
  const text = String(value || '').toLowerCase().trim();
  if (!text) {
    skillMatchCacheQuery = '';
    skillMatchCacheResult = [];
    skillMatchInflight = '';
    if (skillMatchDebounce) clearTimeout(skillMatchDebounce);
    skillMatchDebounce = null;
    return;
  }
  if (text === skillMatchCacheQuery || text === skillMatchInflight) return;
  if (skillMatchDebounce) clearTimeout(skillMatchDebounce);
  skillMatchDebounce = setTimeout(() => {
    skillMatchInflight = text;
    api(`/api/skills/match?q=${encodeURIComponent(text)}&limit=8`)
      .then((data) => {
        if (skillMatchInflight !== text) return;
        skillMatchCacheQuery = text;
        skillMatchCacheResult = Array.isArray(data?.matches) ? data.matches : [];
        const input = document.getElementById('chat-input');
        if (input && String(input.value || '').toLowerCase().trim() === text) renderSkillTriggerPill(input.value);
      })
      .catch((error) => {
        if (skillMatchInflight !== text) return;
        skillMatchCacheQuery = text;
        skillMatchCacheResult = [];
        console.warn('[skills] desktop match fetch failed:', error);
        const input = document.getElementById('chat-input');
        if (input && String(input.value || '').toLowerCase().trim() === text) renderSkillTriggerPill(input.value);
      })
      .finally(() => {
        if (skillMatchInflight === text) skillMatchInflight = '';
      });
  }, 140);
}

function getComposerSkillMatches(value) {
  const text = String(value || '').toLowerCase().trim();
  if (!text.trim()) return [];
  if (text !== skillMatchCacheQuery) return [];
  return skillMatchCacheResult.filter((skill) => !isSkillTriggerExcluded(skill)).slice(0, 8);
}

function getSkillMatchEvidence(skill) {
  const evidence = [
    ...(Array.isArray(skill?.promptSignalEvidence) ? skill.promptSignalEvidence : []),
    ...(Array.isArray(skill?.matchedPromptSignals) ? skill.matchedPromptSignals : []),
    ...(Array.isArray(skill?.matchedTriggers) ? skill.matchedTriggers : []),
    ...(Array.isArray(skill?.matchedDomains) ? skill.matchedDomains.map((value) => `domain: ${value}`) : []),
  ].map((value) => String(value || '').trim()).filter(Boolean);
  return [...new Set(evidence)].slice(0, 3);
}

function renderSkillTriggerIcon() {
  return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.7 5.2L19 10l-5.3 1.8L12 17l-1.7-5.2L5 10l5.3-1.8L12 3z"/><path d="M19 16l.7 2.1L22 19l-2.3.9L19 22l-.7-2.1L16 19l2.3-.9L19 16z"/></svg>`;
}

// The related-skills pill always spans exactly the composer row, whatever the
// chat column width (browser panel open, sidebar open, narrow window).
let skillTriggerPillGeometryObserver = null;
function syncSkillTriggerPillGeometry() {
  const pill = document.getElementById('chat-skill-trigger-pill');
  if (!pill || pill.style.display === 'none') return;
  const row = pill.parentElement?.querySelector(':scope > .chat-input-row');
  const host = pill.offsetParent;
  if (!row || !host) return;
  const rowRect = row.getBoundingClientRect();
  const hostRect = host.getBoundingClientRect();
  if (!rowRect.width) return;
  pill.style.setProperty('--skill-pill-left', `${Math.round(rowRect.left - hostRect.left - (host.clientLeft || 0))}px`);
  pill.style.setProperty('--skill-pill-width', `${Math.round(rowRect.width)}px`);
  if (!skillTriggerPillGeometryObserver && typeof ResizeObserver === 'function') {
    skillTriggerPillGeometryObserver = new ResizeObserver(() => syncSkillTriggerPillGeometry());
    skillTriggerPillGeometryObserver.observe(row);
    skillTriggerPillGeometryObserver.observe(host);
  }
}

export function hideSkillTriggerPill() {
  const pill = document.getElementById('chat-skill-trigger-pill');
  if (!pill) return;
  pill.style.display = 'none';
  pill.classList.remove('expanded', 'pop');
  pill.innerHTML = '';
  skillTriggerPillExpanded = false;
  skillTriggerSelectedId = '';
  skillTriggerLastKey = '';
}

function openSkillTriggerDescription(id) {
  skillTriggerSelectedId = String(id || '');
  skillTriggerPillExpanded = true;
  const input = document.getElementById('chat-input');
  renderSkillTriggerPill(input ? input.value : '');
}

function removeComposerSkillMatch(id) {
  const key = normalizeSkillTriggerExclusionId(id);
  if (!key) return;
  skillTriggerExcludedIds.add(key);
  if (normalizeSkillTriggerExclusionId(skillTriggerSelectedId) === key) skillTriggerSelectedId = '';
  const input = document.getElementById('chat-input');
  renderSkillTriggerPill(input ? input.value : '');
  if (typeof showToast === 'function') showToast('Skill removed from this message', 'It will not be sent as a matching skill for this turn.', 'info', 1800);
}

function toggleSkillTriggerPill() {
  skillTriggerPillExpanded = !skillTriggerPillExpanded;
  if (!skillTriggerPillExpanded) skillTriggerSelectedId = '';
  const input = document.getElementById('chat-input');
  renderSkillTriggerPill(input ? input.value : '');
}

function renderSkillTriggerPill(value = '') {
  const pill = document.getElementById('chat-skill-trigger-pill');
  if (!pill) return;
  // The explicit skill picker owns the composer while its trigger is active.
  // Do not show the natural-language related-skills pill underneath it.
  if (getSkillComposerState(document.getElementById('chat-input'))) {
    hideSkillTriggerPill();
    return;
  }
  fetchSkillTriggerMatches(value);
  const matches = getComposerSkillMatches(value);
  if (!matches.length) {
    hideSkillTriggerPill();
    return;
  }

  const nextKey = matches.map((skill) => String(skill.id || skill.name || '')).join('|');
  const shouldPop = pill.style.display === 'none' || nextKey !== skillTriggerLastKey;
  skillTriggerLastKey = nextKey;
  if (skillTriggerSelectedId && !matches.some((skill) => String(skill.id || '') === skillTriggerSelectedId)) {
    skillTriggerSelectedId = '';
  }
  const selectedSkill = matches.find((skill) => String(skill.id || '') === skillTriggerSelectedId) || null;
  const visibleNames = matches.slice(0, 4);
  const overflow = Math.max(0, matches.length - visibleNames.length);

  pill.classList.toggle('expanded', skillTriggerPillExpanded);
  pill.innerHTML = `
    <button type="button" class="skill-trigger-summary" aria-expanded="${skillTriggerPillExpanded ? 'true' : 'false'}">
      <span class="skill-trigger-icon">${renderSkillTriggerIcon()}</span>
      <span class="skill-trigger-label">Related Skills</span>
      <span class="skill-trigger-count">${matches.length}</span>
      <span class="skill-trigger-preview">${visibleNames.map((skill) => `<span>${escHtml(skill.name || skill.id || 'Skill')}</span>`).join('')}${overflow ? `<span>+${overflow}</span>` : ''}</span>
    </button>
    <button type="button" class="skill-trigger-close" aria-label="Dismiss related skills">x</button>
    ${skillTriggerPillExpanded ? `
      <div class="skill-trigger-expanded" role="list">
        ${matches.map((skill) => `
          <button type="button" class="skill-trigger-item${String(skill.id || '') === skillTriggerSelectedId ? ' active' : ''}" data-skill-id="${escHtml(skill.id || '')}" role="listitem">
            <span class="skill-trigger-item-title">${escHtml(skill.name || skill.id || 'Skill')}</span>
            <span class="skill-trigger-item-meta">${escHtml(`${skill.confidence || 'match'}${Number.isFinite(Number(skill.score)) ? ` · ${Math.round(Number(skill.score))}` : ''}`)}</span>
          </button>
        `).join('')}
      </div>
      <div class="skill-trigger-description">
        ${selectedSkill ? `
          <div class="skill-trigger-description-copy">
            <strong>${escHtml(selectedSkill.name || selectedSkill.id || 'Skill')}</strong>
            <span>${escHtml(selectedSkill.description || 'No description available.')}</span>
            <small>${escHtml(getSkillMatchEvidence(selectedSkill).length ? `Matched: ${getSkillMatchEvidence(selectedSkill).join(' · ')}` : 'Matched by the canonical skill router.')}</small>
          </div>
          <button type="button" class="skill-trigger-remove" data-skill-id="${escHtml(getSkillTriggerIdentity(selectedSkill))}">Remove</button>
        ` : '<span>Select a skill to preview its description.</span>'}
      </div>
    ` : ''}
  `;

  pill.querySelector('.skill-trigger-summary')?.addEventListener('mousedown', (event) => {
    event.preventDefault();
    toggleSkillTriggerPill();
  });
  pill.querySelector('.skill-trigger-close')?.addEventListener('mousedown', (event) => {
    event.preventDefault();
    hideSkillTriggerPill();
  });
  pill.querySelectorAll('.skill-trigger-item').forEach((button) => {
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      openSkillTriggerDescription(button.getAttribute('data-skill-id') || '');
    });
  });
  pill.querySelector('.skill-trigger-remove')?.addEventListener('mousedown', (event) => {
    event.preventDefault();
    removeComposerSkillMatch(event.currentTarget?.getAttribute('data-skill-id') || '');
  });

  pill.style.display = 'flex';
  syncSkillTriggerPillGeometry();
  if (shouldPop) {
    pill.classList.remove('pop');
    void pill.offsetWidth;
    pill.classList.add('pop');
  }
}

export function handleSkillTriggerInput(input) {
  if (!input) return;
  if (!String(input.value || '').trim()) clearSkillTriggerExclusions();
  ensureSkillTriggerCacheLoaded();
  renderSkillTriggerPill(input.value);
}
window.addEventListener('prometheus:skills-cache-updated', (event) => {
  if (Array.isArray(event?.detail?.skills)) {
    window.prometheusSkillsCache = event.detail.skills;
    skillTriggerCacheReady = true;
  }
  const input = document.getElementById('chat-input');
  if (input) {
    handleSkillTriggerInput(input);
    if (getSkillComposerState(input)) renderSlashCommandPopover(input.value);
  }
});

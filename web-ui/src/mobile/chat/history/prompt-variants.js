// Edited prompt variants and branches.
import { _activeMobileThread, _nowTime } from '../state.js';
import { _isMobileAssistantMessage, _sanitizeMobileAttachmentPreviewForServer, _stripMobileInternalUploadContext } from './server-mapping.js';
import { _pmNormalizeSelectedComposerSkillRefs } from '../composer/skill-picker.js';

export function _cloneMobileMessageForBranch(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const clone = JSON.parse(JSON.stringify(msg));
  delete clone.streaming;
  delete clone.liveTraceEntries;
  delete clone.finalResponseStarted;
  delete clone.toolActivityStarted;
  delete clone.agentExecutionMode;
  delete clone._editingDraft;
  return clone;
}

function _findMobileAssistantResponseIndex(thread, userIndex) {
  const list = Array.isArray(thread) ? thread : [];
  for (let i = userIndex + 1; i < list.length; i += 1) {
    const msg = list[i];
    if (!msg) continue;
    if (msg.role === 'user') return -1;
    if (_isMobileAssistantMessage(msg)) return i;
  }
  return -1;
}

function _makeMobilePromptVariantFromTimeline(userIndex, thread = _activeMobileThread()) {
  const user = _cloneMobileMessageForBranch(thread[userIndex]);
  if (!user) return null;
  const assistantIndex = _findMobileAssistantResponseIndex(thread, userIndex);
  const assistant = assistantIndex >= 0 ? _cloneMobileMessageForBranch(thread[assistantIndex]) : null;
  const tailStart = assistantIndex >= 0 ? assistantIndex + 1 : userIndex + 1;
  const tail = thread.slice(tailStart).map(_cloneMobileMessageForBranch).filter(Boolean);
  return { user, assistant, tail };
}

export function _getMobilePromptVariants(userIndex) {
  const msg = _activeMobileThread()[userIndex];
  return Array.isArray(msg?._promptVariants) ? msg._promptVariants : [];
}

export function _getMobilePromptVariantActiveIndex(userIndex) {
  const variants = _getMobilePromptVariants(userIndex);
  const raw = Number(_activeMobileThread()[userIndex]?._promptVariantActive);
  if (!variants.length) return -1;
  return Number.isFinite(raw) ? Math.max(0, Math.min(Math.floor(raw), variants.length - 1)) : 0;
}

export function _saveActiveMobilePromptVariant(userIndex) {
  const thread = _activeMobileThread();
  const msg = thread[userIndex];
  const variants = Array.isArray(msg?._promptVariants) ? msg._promptVariants : null;
  if (!variants || !variants.length) return variants || [];
  const activeIndex = _getMobilePromptVariantActiveIndex(userIndex);
  const current = _makeMobilePromptVariantFromTimeline(userIndex, thread);
  if (current) variants[activeIndex] = current;
  msg._promptVariants = variants;
  msg._promptVariantActive = activeIndex;
  return variants;
}

export function _ensureMobilePromptVariantsForEdit(userIndex) {
  const thread = _activeMobileThread();
  const msg = thread[userIndex];
  if (!msg || msg.role !== 'user') return null;
  if (Array.isArray(msg._promptVariants) && msg._promptVariants.length) {
    _saveActiveMobilePromptVariant(userIndex);
    return msg._promptVariants;
  }
  const original = _makeMobilePromptVariantFromTimeline(userIndex, thread);
  msg._promptVariants = original ? [original] : [];
  msg._promptVariantActive = 0;
  return msg._promptVariants;
}

export function _attachMobilePromptVariantsToUserMessage(user, variants, activeIndex) {
  const next = _cloneMobileMessageForBranch(user) || { role: 'user', body: { text: '' }, time: _nowTime(), timestamp: Date.now() };
  next._promptVariants = variants;
  next._promptVariantActive = activeIndex;
  return next;
}

export function _makeMobileUserMessage(text, attachments = [], options = {}) {
  const content = _stripMobileInternalUploadContext(text);
  const attachmentPreviews = Array.isArray(attachments) ? attachments.map(_sanitizeMobileAttachmentPreviewForServer) : [];
  const selectedSkillRefs = _pmNormalizeSelectedComposerSkillRefs(options.selectedSkillRefs || options.selectedSkills);
  return {
    role: 'user',
    time: _nowTime(),
    timestamp: Date.now(),
    body: { text: content, attachments, selectedSkillRefs },
    content,
    selectedSkillRefs,
    attachmentPreviews,
  };
}

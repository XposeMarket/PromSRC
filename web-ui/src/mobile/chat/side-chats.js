// Side chat links and boundary messages.
import { PM_MOBILE_SIDE_CHAT_LINKS_KEY, _nowTime } from './state.js';
import { _isMobileHiddenTranscriptMessage } from './history/server-mapping.js';
import { _mobileMessageCopyText } from './messages/markdown.js';

export function _generateMobileSideChatId() {
  const rand = Math.random().toString(36).slice(2, 8);
  return `side_mobile_${Date.now().toString(36)}_${rand}`;
}

function _normalizeMobileSideChatLink(link) {
  const id = String(link?.id || '').trim();
  const parentSessionId = String(link?.parentSessionId || '').trim();
  if (!id || !parentSessionId) return null;
  return {
    id,
    parentSessionId,
    title: String(link?.title || 'Side chat').trim() || 'Side chat',
    anchorPreview: String(link?.anchorPreview || '').trim(),
    createdAt: Number(link?.createdAt || Date.now()),
    updatedAt: Number(link?.updatedAt || Date.now()),
    closed: link?.closed === true,
  };
}

export function _loadMobileSideChatLinks() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PM_MOBILE_SIDE_CHAT_LINKS_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.map(_normalizeMobileSideChatLink).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function _saveMobileSideChatLinks(links) {
  try {
    localStorage.setItem(PM_MOBILE_SIDE_CHAT_LINKS_KEY, JSON.stringify((Array.isArray(links) ? links : []).map(_normalizeMobileSideChatLink).filter(Boolean)));
  } catch {}
}

export function _getMobileSideChatLinksForParent(parentSessionId) {
  const parent = String(parentSessionId || '').trim();
  if (!parent) return [];
  return _loadMobileSideChatLinks()
    .filter((link) => link.parentSessionId === parent && link.closed !== true)
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
}

export function _makeMobileSideChatTitle(seed = '') {
  const text = String(seed || '').replace(/\s+/g, ' ').trim();
  return text ? `Side chat - ${text.slice(0, 52)}` : 'Side chat';
}

function _mobileSideReferenceSnapshot(parentThread = []) {
  const visible = (Array.isArray(parentThread) ? parentThread : [])
    .filter((msg, index) => msg && !_isMobileHiddenTranscriptMessage(msg, index))
    .filter((msg) => msg.role === 'user' || msg.role === 'ai')
    .slice(-8);
  return visible.map((msg) => {
    const label = msg.role === 'user' ? 'User' : 'Prometheus';
    return `${label}: ${_mobileMessageCopyText(msg).replace(/\s+/g, ' ').trim().slice(0, 420)}`;
  }).filter(Boolean);
}

export function _buildMobileSideChatBoundaryMessage(parentSessionId, parentThread = [], parentTitle = 'Mobile chat') {
  const reference = _mobileSideReferenceSnapshot(parentThread);
  return {
    role: 'ai',
    time: _nowTime(),
    timestamp: Date.now(),
    sideChatBoundary: true,
    content: [
      '[Side chat boundary]',
      `Parent chat: ${parentTitle || parentSessionId}`,
      'Inherited parent context is reference only.',
      'Do not continue old plans, edits, tool calls, approvals, or implementation work from the parent unless the user explicitly asks in this side chat.',
      reference.length ? 'Reference snapshot:' : '',
      ...reference.map((line) => `- ${line}`),
      '[/Side chat boundary]',
    ].filter(Boolean).join('\n'),
    body: { sender: 'Prometheus', text: '' },
  };
}

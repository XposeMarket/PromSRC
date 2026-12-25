// Automatic and server chat titles.
import { syncChatTopbarTitle } from './session-switch.js';
import { getChatSessionById, isInternalChatMessage } from './session-store.js';
import { saveChatSessions } from './session-storage.js';

export function isSessionTitleCommandMessage(msg) {
  if (!msg || msg.role !== 'user') return false;
  const text = String(msg.content || '').trim();
  return /^\/[a-z][\w-]*(?:@\w+)?(?:\s|$)/i.test(text);
}

function isCommandSessionTitle(value) {
  return /^\/[a-z][\w-]*(?:@\w+)?(?:\s|$)/i.test(String(value || '').trim());
}

function normalizeSessionTitleText(value) {
  return String(value || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#*_~>[\]()"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGreetingOnlySessionMessage(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return true;
  return /^(?:hey|hi|hello|yo|sup|gm|good\s+(?:morning|afternoon|evening)|howdy|hiya|heya|thanks|thank you|ok|okay|cool|nice|great|test|testing|new chat|greeting)[\s!.,-]*(?:prom|prometheus)?[\s!.,-]*(?:how(?:'|’)s it going\??|what(?:'|’)s up\??)?$/i.test(t);
}

function titleCaseSessionWord(word, index) {
  const lower = String(word || '').toLowerCase();
  const keepLower = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'or', 'the', 'to', 'via', 'with']);
  const upper = new Set(['ai', 'api', 'ci', 'css', 'html', 'ui', 'ux', 'llm', 'mcp', 'pwa', 'qr', 'sms', 'seo']);
  if (upper.has(lower)) return lower.toUpperCase();
  if (index > 0 && keepLower.has(lower)) return lower;
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function polishSessionTitle(raw) {
  let text = normalizeSessionTitleText(raw)
    .replace(/^(?:please\s+)?(?:can|could|would)\s+you\s+/i, '')
    .replace(/^(?:please\s+)?(?:can|could|would)\s+we\s+/i, '')
    .replace(/^(?:please\s+)?(?:help\s+me\s+|help\s+us\s+|help\s+)/i, '')
    .replace(/^(?:please\s+)?(?:look\s+into|check\s+out|take\s+a\s+look\s+at|investigate|review|fix|update|add|create|make|build|implement|debug)\s+/i, (match) => {
      const verb = match.replace(/please\s+/i, '').trim();
      return verb.replace(/\s+/g, ' ') + ' ';
    })
    .replace(/\b(?:please|pls|thanks|thank you)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  text = text
    .replace(/\b(?:i think|maybe|kind of|sort of|basically|actually)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = text.split(/\s+/).filter(Boolean);
  const stopAt = words.findIndex((word, index) => index >= 3 && /^(?:because|where|while|when|after|before|so|and|but|however)$/i.test(word));
  const kept = (stopAt > 0 ? words.slice(0, stopAt) : words).slice(0, 7);
  const title = kept.map(titleCaseSessionWord).join(' ').replace(/[.,:;!?-]+$/g, '').trim();
  return title.length > 56 ? `${title.slice(0, 53).trim()}...` : title;
}

function makeSessionTitle(history) {
  const earlyUsers = (Array.isArray(history) ? history : [])
    .filter(m => m?.role === 'user' && !isSessionTitleCommandMessage(m) && !isInternalChatMessage(m))
    .slice(0, 3);
  const candidate = earlyUsers
    .map(m => normalizeSessionTitleText(m.content))
    .find(text => text.length >= 8 && !isGreetingOnlySessionMessage(text));
  return candidate ? polishSessionTitle(candidate) || 'New chat' : 'New chat';
}

function shouldAutoRefreshSessionTitle(session, history) {
  if (session?.autoTitleLocked === true) return false;
  const current = String(session?.title || '').trim();
  if (!current || current === 'New chat' || isCommandSessionTitle(current)) return true;
  const firstUser = (Array.isArray(history) ? history : [])
    .find(m => m?.role === 'user' && !isSessionTitleCommandMessage(m) && !isInternalChatMessage(m));
  const firstUserTitle = normalizeSessionTitleText(firstUser?.content).slice(0, 60).trim();
  return !!firstUserTitle && current === firstUserTitle;
}

export function applyAutoSessionTitleOnce(session, history) {
  if (!session || !shouldAutoRefreshSessionTitle(session, history)) {
    return false;
  }
  const nextTitle = makeSessionTitle(history);
  if (!nextTitle || nextTitle === 'New chat') return false;
  const changed = session.title !== nextTitle;
  session.title = nextTitle;
  if (changed && String(session.id || '') === String(window.activeChatSessionId || '') && typeof syncChatTopbarTitle === 'function') {
    syncChatTopbarTitle();
  }
  return true;
}

export function applyServerSessionTitle(sessionId, title) {
  const sid = String(sessionId || '').trim();
  const nextTitle = String(title || '').replace(/\s+/g, ' ').trim();
  if (!sid || !nextTitle) return false;
  const session = getChatSessionById(sid);
  if (!session) return false;
  session.title = nextTitle;
  session.autoTitleLocked = true;
  if (sid === window.activeChatSessionId) window.chatTitle = nextTitle;
  if (sid === window.activeChatSessionId && typeof syncChatTopbarTitle === 'function') syncChatTopbarTitle();
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (typeof window.renderChannelSessionsList === 'function') window.renderChannelSessionsList();
  return true;
}
window.makeSessionTitle = makeSessionTitle;

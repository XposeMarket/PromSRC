// An approval as desktop pages place it: main chat, agent and team chats, and Tasks.
import { askEsc } from './ask-card.js';
import { renderApprovalAsk } from './approval-ask.js';

const js = (value) => askEsc(JSON.stringify(String(value)));
const GRANT = { approve_session: 'session', approve_always: 'always' };

/** `resolver` is the page's window function: (id, action, endpoint, grantScope). `boxed` is for anywhere without a dock. */
export function renderDesktopApproval(record, { resolver = 'resolveInlineApproval', boxed = false, count = '' } = {}) {
  const id = String(record?.id || record?.approvalId || '').trim();
  if (!id) return '';
  const act = (action) => {
    const endpoint = `/api/approvals/${encodeURIComponent(id)}/${action === 'deny' ? 'deny' : 'approve'}`;
    return `onclick="${resolver}(${js(id)}, ${js(action)}, ${js(endpoint)}${GRANT[action] ? `, ${js(GRANT[action])}` : ''})"`;
  };
  const card = renderApprovalAsk({ ...record, id }, act, { count, attrs: `data-approval-id="${askEsc(id)}"` });
  return boxed ? `<div class="ask-box">${card}</div>` : card;
}

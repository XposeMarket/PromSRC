// Approvals only the owner can give, such as running work on another computer.
import { api } from '../../api.js';

/**
 * Sends an approval. When the gateway asks for the owner, the desktop app opens its
 * own approval window (which reads the request from the gateway, not from this page)
 * and the approval is sent again with the proof that window returns.
 */
export async function sendApproval(endpoint, body = '{}') {
  try {
    return await api(endpoint, { method: 'POST', body });
  } catch (error) {
    const owner = window.prometheusOwnerConsent;
    if (error?.code !== 'OWNER_APPROVAL_REQUIRED' || !owner) throw error;
    const answer = await owner.request({ method: 'POST', path: endpoint, body });
    if (!answer?.approved) throw new Error('Not approved. Nothing was run.');
    return api(endpoint, { method: 'POST', body, headers: { 'X-Prom-Owner-Consent': answer.header } });
  }
}

/** Card text for another computer, or null for every other approval. */
export function remoteComputerCard(approval) {
  const card = approval?.approvalKind === 'remote_computer' ? approval.remoteComputer : null;
  if (!card) return null;
  return {
    title: String(card.title || 'Another computer'),
    summary: String(card.summary || ''),
    detail: String(card.detail || ''),
    label: { join: 'Check code', chat: 'First command' }[card.type] || 'Command',
    facts: (Array.isArray(card.facts) ? card.facts : []).map(String),
    files: (Array.isArray(card.files) ? card.files : []).map(String),
  };
}

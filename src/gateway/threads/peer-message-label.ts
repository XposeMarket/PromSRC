import { getSession, getSessionDisplayTitle, sessionExists } from '../session';

/** Label shown above a message another Prometheus chat sent into this one. */
export function peerMessageLabel(senderSessionId: string): string {
  const title = sessionExists(senderSessionId) ? getSessionDisplayTitle(getSession(senderSessionId)) : '';
  return `Message from ${String(title || 'another chat').replace(/\s+/g, ' ').trim().slice(0, 80)}`;
}

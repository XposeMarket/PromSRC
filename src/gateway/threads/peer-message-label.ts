import { getSession, getSessionDisplayTitle, sessionExists } from '../session';

const PEER_SOURCE = /^peer_session:(.+)$/;

/** Chat that sent this steer, or '' when the user (or the runtime) did. */
export function peerSteerSender(event: { source?: string }): string {
  return PEER_SOURCE.exec(String(event.source || ''))?.[1] || '';
}

/** Label shown above a message another Prometheus chat sent into this one. */
export function peerMessageLabel(senderSessionId: string): string {
  const title = sessionExists(senderSessionId) ? getSessionDisplayTitle(getSession(senderSessionId)) : '';
  return `Message from ${String(title || 'another chat').replace(/\s+/g, ' ').trim().slice(0, 80)}`;
}

/** Saved text as the model should read it: a peer chat's words never pass for the user's. */
export function attributedMessageContent(message: { role?: string; content?: any; channelLabel?: string; workflowLabel?: string; origin?: { source?: string } }): any {
  const fromPeer = message.role === 'user' && (message.channelLabel === 'peer_thread' || message.origin?.source === 'peer_session');
  if (!fromPeer || typeof message.content !== 'string') return message.content;
  return `[${message.workflowLabel || 'Message from another chat'}. Sent by another Prometheus chat, not by the user.]\n${message.content}`;
}

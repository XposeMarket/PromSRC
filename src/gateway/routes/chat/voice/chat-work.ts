// Preview only. Roll back by removing the process opt-in and reconnecting calls.
export const chatVoiceEnabled = process.env.PROM_VOICE_CHAT_PREVIEW === '1';
export const channelControls = new Set(['voice_set_wake_phrase', 'voice_enter_quiet_mode', 'voice_set_quiet_until']);
export const handoffName = 'send_to_prometheus_chat';
export const channelTools = new Set([...channelControls, handoffName, 'voice_lookup', 'voice_room_handoff']);

export const chatHandoff = {
  type: 'function', name: handoffName,
  description: 'Submit the current committed utterance to this chat for work. Never invent or rewrite the request. Wait for admission; never answer on behalf of the worker.',
  parameters: {
    type: 'object',
    properties: { intent: { type: 'string', enum: ['request', 'correction'], description: 'Use correction only to modify the work currently running in this call. Never submit a request to stop talking.' } },
    required: ['intent'], additionalProperties: false,
  },
};

type VoiceHistoryRow = import('../../../session').ChatMessage & {
  clientRequestId?: string;
  workflowPart?: string;
  workflowGroupId?: string;
};

export function voiceResult(sessionId: string, requestId: string, rows: readonly VoiceHistoryRow[], finalText: string) {
  const row = rows.find(item => item.role === 'assistant' && item.clientRequestId === requestId && (
    item.messageId === `assistant:${requestId}` || (item.workflowPart === 'interruption_response' && item.workflowGroupId && item.messageId === `${item.workflowGroupId}:continuation`)
  ));
  if (!row?.messageId || !finalText || row.content !== finalText) return;
  const text = finalText.split(/```|\[DURABLE_TURN_COMMENTARY\]|<tool_call>|<think>/i)[0]
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, '')
    .replace(/[*`#]/g, '').replace(/\s+/g, ' ').trim();
  if (!text || /(?:token|secret|password|api[ _-]?key|bearer|sk-[\w-]{10})/i.test(text)) return;
  const excerpt = text.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ');
  if (!excerpt || excerpt.length > 420 || !text.startsWith(excerpt)) return;
  return { sessionId, requestId, assistantId: row.messageId, text: excerpt };
}

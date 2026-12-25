import { requestWorkerStop, backgroundFollowUp, backgroundJoin, backgroundStatus, requestWorkerSteer, backgroundWait, compactBackgroundToolPayload, listBackgroundStatuses } from '../tasks/task-runner';

/** Both dispatch paths must enforce the same parent identity, never one supplied in arguments. */
export async function executeBackgroundControl(name: string, args: Record<string, any>, sessionId: string,
  deps: { toolCallId?: string; backgroundParentTurnId?: string }) {
  const reply = (value: unknown, error = false) => ({ name, args, error,
    result: typeof value === 'string' ? value : JSON.stringify(compactBackgroundToolPayload(value)) });
  const id = String(args.background_id || args.id || '').trim();
  const message = String(args.message || '').trim();
  const status = id ? backgroundStatus(id) : null;
  const missing = () => reply('No matching background agent in this session.', true);
  if (!sessionId || (id && status?.spawnerSessionId !== sessionId)) return missing();
  if (name === 'background_status' || name === 'background_progress') {
    if (status) return reply(status);
    const agents = listBackgroundStatuses().filter(s => s.spawnerSessionId === sessionId).slice(0, 20)
      .map(({ id, state, tags, model, startedAt, promptPreview, lastProgressAt, hostedRemotely, stopRequested }) =>
        ({ id, state, tags, model, startedAt, promptPreview, lastProgressAt, hostedRemotely, stopRequested }));
    return reply({ agents });
  }
  if (name === 'background_wait') {
    const ids: string[] = Array.isArray(args.background_ids) ? args.background_ids.map((v: unknown) => String(v).trim()).filter(Boolean) : [];
    if (ids.some(key => backgroundStatus(key)?.spawnerSessionId !== sessionId)) return missing();
    return reply(await backgroundWait({ backgroundId: id, backgroundIds: ids, spawnerSessionId: sessionId, timeoutMs: args.timeout_ms ?? args.wait_ms }));
  }
  if (!status) return missing();
  if (name === 'background_stop') {
    if (status.stopRequested || !['queued', 'in_progress'].includes(status.state)) return reply('Worker is stopping or terminal. Check status.', true);
    const { ok, error } = await requestWorkerStop(id);
    return reply({ id, stopRequested: ok, error }, !ok);
  }
  if (name === 'background_join') {
    const joined = await backgroundJoin({ backgroundId: id, joinPolicy: args.join_policy, timeoutMs: args.timeout_ms });
    return joined ? reply(joined, joined.state === 'failed') : missing();
  }
  if (name === 'background_steer') {
    if (status.state !== 'in_progress' || status.stopRequested) return reply('Steer requires a running worker. For a failed worker use restart.', true);
    const result = await requestWorkerSteer(id, message, { source: `background_ops_steer:${sessionId}` });
    return reply(result, !result.queued);
  }
  const result = backgroundFollowUp(id, message, { spawnerSessionId: sessionId, requestId: deps.toolCallId, parentTurnId: deps.backgroundParentTurnId }, name === 'background_restart');
  return reply(result, !result.queued);
}

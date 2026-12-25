import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

export interface ToolContext {
  abortSignal?: { aborted: boolean; signal?: AbortSignal };
  toolCallId?: string;
  sendSSE?: (event: string, data: any) => void;
}

type Progress = { progress: number; total?: number; message?: string };
export type ProgressMap = Map<string, (event: Progress) => void>;

export async function runMcpTool(
  action: string, params: Record<string, unknown>, timeoutMs: number, ctx: ToolContext,
  listeners: ProgressMap,
  request: (method: string, params: object, signal: AbortSignal) => Promise<any>,
  cancelTask: (taskId: string) => void,
) {
  const token = randomUUID();
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('MCP tool stopped'));
  const source = ctx.abortSignal;
  if (source?.aborted || source?.signal?.aborted) throw new Error('MCP tool stopped');
  source?.signal?.addEventListener('abort', stop, { once: true });
  const watcher = source && setInterval(() => { if (source.aborted) stop(); }, 100);
  const deadline = setTimeout(() => controller.abort(new Error('Request timeout: tools/call')), timeoutMs);
  const emit = (message: string, progress?: number, total?: number) => {
    ctx.sendSSE?.('tool_progress', { action, toolCallId: ctx.toolCallId, message, progress, total });
  };
  listeners.set(token, event => {
    if (!Number.isFinite(event.progress)) return;
    deadline.refresh();
    const total = Number.isFinite(event.total) && event.total! > 0 ? event.total : undefined;
    const amount = total ? `${Math.round(100 * event.progress / total)}%` : String(event.progress);
    const message = typeof event.message === 'string' ? event.message.slice(0, 160) : '';
    emit(`${message} ${amount}`.trim(), event.progress, total);
  });
  const { signal } = controller;
  let taskId: string | undefined;
  try {
    const result = await request('tools/call', { ...params, _meta: { progressToken: token } }, signal);
    let task = result?.task;
    if (!task) return result;
    if (!params.task) throw new Error('MCP server answered with a task that was not requested');
    if (typeof task.taskId !== 'string' || !task.taskId) throw new Error('Missing MCP task ID');
    taskId = task.taskId;
    deadline.refresh();
    let interval = 1000;
    let previous = '';
    while (task.status === 'working' || task.status === 'input_required') {
      const status = String(task.statusMessage || task.status).slice(0, 160);
      if (previous !== status) emit(status);
      previous = status;
      if (Number.isFinite(task.pollInterval)) interval = Math.max(50, Math.min(timeoutMs, task.pollInterval));
      await sleep(interval, undefined, { signal });
      task = await request('tasks/get', { taskId }, signal);
      if (task?.taskId !== taskId) throw new Error('Unexpected MCP task ID');
    }
    if (task.status === 'cancelled') throw new Error('MCP task cancelled');
    if (!['completed', 'failed'].includes(task.status)) throw new Error('Unknown MCP task status');
    taskId = undefined;
    return await request('tasks/result', { taskId: task.taskId }, signal);
  } catch (error) {
    if (signal.aborted && taskId) cancelTask(taskId);
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(deadline);
    clearInterval(watcher);
    listeners.delete(token);
    source?.signal?.removeEventListener('abort', stop);
  }
}

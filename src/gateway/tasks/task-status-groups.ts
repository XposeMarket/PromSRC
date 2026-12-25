import type { TaskStatus } from './task-store';

/**
 * What a task status means to the rest of the gateway. When TaskStatus gains a
 * value, decide here which groups it belongs to.
 */

/** Work that is still somebody's responsibility, including failed work. */
export const ACTIVE_TASK_STATUSES: TaskStatus[] = [
  'queued', 'running', 'paused', 'stalled',
  'needs_assistance', 'awaiting_user_input', 'failed', 'waiting_subagent',
];

/** A watcher or schedule stops waiting here: the task finished, or it needs somebody to act. */
export const SETTLED_TASK_STATUSES = new Set(['complete', 'failed', 'needs_assistance', 'awaiting_user_input', 'paused', 'stalled']);

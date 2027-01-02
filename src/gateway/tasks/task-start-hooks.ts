/** Lets other parts note what a task began with, without the task store knowing them. */
type Started = { id: string; subagentProfile?: string; teamSubagent?: { agentId?: string } };
const listeners = new Set<(task: Started) => void>();

export function onTaskCreated(listener: (task: Started) => void): void { listeners.add(listener); }
export function taskCreated(task: Started): void {
  for (const listener of listeners) try { listener(task); } catch (error) { console.warn('[tasks] a start listener failed:', error); }
}

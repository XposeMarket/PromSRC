/**
 * Which computer a piece of work belongs on. Rules only choose a place. They
 * give no permission, and a computer that is off is an error with choices, not a
 * reason to use another one.
 */
import { ComputerError } from './protocol';

export const TASKS = ['build', 'test', 'play', 'media', 'apple', 'other'] as const;
export type Task = typeof TASKS[number];
export const HOME = 'home';

/** `project` is a workspace folder and covers everything inside it. An empty field matches anything. */
export type Rule = { project?: string; task?: Task; deviceId: string };

const folder = (value: unknown): string => String(value || '').trim().replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '').toLowerCase();

export function readTask(value: unknown): Task {
  if (value === undefined || value === null || value === '') return 'other';
  const task = String(value).trim().toLowerCase();
  if (!(TASKS as readonly string[]).includes(task)) throw new ComputerError('bad_task', `task must be one of: ${TASKS.join(', ')}.`);
  return task as Task;
}

export function cleanRule(raw: any, deviceId: string): Rule {
  const project = folder(raw?.project);
  const task = raw?.task ? readTask(raw.task) : undefined;
  if (!project && !task) throw new ComputerError('bad_rule', 'A rule needs a project folder, a kind of task, or both.');
  if (project.split('/').includes('..') || /^[a-z]:/.test(project)) throw new ComputerError('bad_rule', 'The project must be a folder inside the workspace.');
  return { ...(project ? { project } : {}), ...(task ? { task } : {}), deviceId };
}

export const sameRule = (a: Rule, b: Rule): boolean => (a.project || '') === (b.project || '') && (a.task || '') === (b.task || '');

/** The most specific rule wins: the longest project folder first, then one that also names the task. */
export function pickRule(rules: Rule[], work: { project?: string; task: Task }): Rule | null {
  const project = folder(work.project);
  const fits = rules.filter((rule) => (!rule.task || rule.task === work.task) && (!rule.project || project === rule.project || project.startsWith(`${rule.project}/`)));
  // Apple work can only happen on a Mac, so a rule for it beats a rule about the project.
  const weight = (rule: Rule): number => (rule.task === 'apple' ? 1_000_000 : 0) + (rule.project?.length || 0) * 10 + (rule.task ? 1 : 0);
  return fits.sort((a, b) => weight(b) - weight(a))[0] || null;
}

export function describeRule(rule: Rule, name: (deviceId: string) => string): string {
  const what = [rule.task ? `${rule.task} work` : 'all work', rule.project ? `in ${rule.project}` : ''].filter(Boolean).join(' ');
  return `${what} runs on ${rule.deviceId === HOME ? 'this computer (Home)' : name(rule.deviceId)}`;
}

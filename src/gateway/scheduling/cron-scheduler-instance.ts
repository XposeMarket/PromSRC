/** The running scheduler, for code that must not import the scheduler itself (it imports teams and subagent context). */
import type { CronScheduler } from './cron-scheduler';

let _cronSchedulerInstance: CronScheduler | null = null;

export function setCronSchedulerInstance(scheduler: CronScheduler): void {
  _cronSchedulerInstance = scheduler;
}

export function getCronSchedulerInstance(): CronScheduler | null {
  return _cronSchedulerInstance;
}

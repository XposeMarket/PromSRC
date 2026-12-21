import type { RequestHandler, Router } from 'express';
import { getConfig } from '../../config/config';
import { newInventory, scanInventory } from '../../runtime/storage-inventory';
import { getPersistentBrowserProfileRoot } from '../browser/profiles';
import path from 'node:path';

export function registerStorageInventory(router: Router, auth: RequestHandler) {
  // A gateway and its paired devices share one local installation. Keep only
  // aggregate results, and discard them when the configured roots change.
  let current: { key: string; controller: AbortController; result: ReturnType<typeof newInventory>; failed: boolean } | undefined;
  let previous: typeof current;
  router.post('/api/settings/storage/:action', auth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const action = req.params.action;
    if (!['scan', 'status', 'cancel'].includes(action)) { res.sendStatus(404); return; }
    const runtime = getConfig().getConfigDir();
    const roots = {
      workspace: getConfig().getWorkspacePath(), runtime,
      browser: process.env.PROMETHEUS_PREVIEW_MODE === '1' ? path.join(runtime, 'chrome-profiles') : getPersistentBrowserProfileRoot(),
    };
    const key = JSON.stringify(roots);
    if (current && current.key !== key) { current.controller.abort(); current = previous = undefined; }
    if (action === 'scan' && (!current || current.result.finishedAt || current.controller.signal.aborted || current.failed)) {
      if (current?.result.finishedAt && !current.result.skipped) previous = current;
      const job = { key, controller: new AbortController(), result: newInventory(), failed: false };
      current = job;
      void scanInventory(roots, job.result, job.controller.signal).catch(() => { job.failed = true; });
    }
    if (action === 'cancel' && !current?.result.finishedAt) current?.controller.abort();
    const state = !current ? 'idle' : current.failed ? 'failed' : current.result.finishedAt ? 'complete' : current.controller.signal.aborted ? 'stopped' : 'running';
    res.json({ state, ...current?.result, previous: state === 'complete' && !current?.result.skipped ? previous?.result.bytes : undefined });
  });
}

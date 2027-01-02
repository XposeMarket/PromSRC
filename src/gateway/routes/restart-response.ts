import type { ServerResponse } from 'node:http';

// Let the acknowledgement flush before teardown. Retain a deadline for a
// stalled client, and never launch twice if the flush arrives late.
export function restartAfterResponse(res: ServerResponse, restart: () => void, fallbackMs = 300): void {
  let started = false;
  const launch = () => {
    if (started) return;
    started = true;
    clearTimeout(deadline);
    res.off('finish', launch);
    setImmediate(restart);
  };
  const deadline = setTimeout(launch, fallbackMs);
  if (res.writableFinished) launch();
  else res.once('finish', launch);
}

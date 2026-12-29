// Start once, after both listener grace and vault warm-up. Handoff can pause
// either wait and a failed handoff can resume it after listeners reopen.
export function deferredMcpStartup(connect: () => Promise<void>, delay = 5_000) {
  let deadline: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let warm = false, paused = false, started = false;
  function schedule() {
    if (started || paused || !warm || timer || deadline === undefined) return;
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      timer = setTimeout(() => { timer = undefined; schedule(); }, remaining);
      timer.unref();
      return;
    }
    started = true;
    void connect().catch(error => console.warn('[MCP] Startup error:', error?.message));
  }
  return {
    listen() { deadline ??= Date.now() + delay; schedule(); },
    warmed() { warm = true; schedule(); },
    pause() { paused = true; clearTimeout(timer); timer = undefined; },
    resume() { paused = false; schedule(); },
  };
}

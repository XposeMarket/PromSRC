/** Probes the local service behind a supervised command for process_status. */

export interface ServiceHealth {
  healthy: boolean;
  /** The service answered, but this probe cannot tell whether it is healthy. */
  responding?: boolean;
  url: string;
  status?: number;
  status_text?: string;
  latency_ms: number;
  error?: string;
  note?: string;
}

/**
 * `asked` is true when the caller named the health URL. With only a port, "/" is a guess: an API
 * without a page there, or a WebSocket server, answers 4xx while it works fine.
 */
export async function probeServiceHealth(url: string, asked: boolean, timeoutMs: number): Promise<ServiceHealth> {
  const started = Date.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    void response.body?.cancel().catch(() => {});
    const { status } = response;
    const websocketOnly = status === 426;
    const responding = !response.ok && status < 500 && (websocketOnly || !asked);
    return {
      healthy: response.ok, ...(responding ? { responding } : {}),
      url, status, status_text: response.statusText, latency_ms: Date.now() - started,
      ...(responding ? { note: websocketOnly
        ? 'It is listening and wants a protocol upgrade (usually WebSocket). An HTTP probe cannot tell more; check it with a client for that protocol.'
        : `It is listening and answered HTTP ${status} at "/". Pass health_url to probe a real endpoint.` } : {}),
    };
  } catch (error: any) {
    return { healthy: false, url, latency_ms: Date.now() - started, error: String(error?.cause?.message || error?.message || error) };
  }
}

export function serviceVerdict(state: string, health: ServiceHealth | null): string {
  if (state !== 'running') return `process_${state}`;
  if (!health) return 'running_unprobed';
  if (health.healthy) return 'running_and_healthy';
  return health.responding ? 'running_and_responding' : 'running_but_unhealthy';
}

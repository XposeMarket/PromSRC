// Load-time marks for the mobile chat route.

const MOBILE_LIFECYCLE_MARKS = Object.freeze({
  navigation: 'mobile_navigation',
  shellPaint: 'mobile_shell_paint',
  gatewayReady: 'mobile_gateway_ready',
  chatChunkRequested: 'mobile_chat_chunk_requested',
  chatRuntimeHydrated: 'mobile_chat_runtime_hydrated',
  firstTranscriptPaint: 'mobile_first_transcript_paint',
  composerInteractive: 'mobile_composer_interactive',
});

export function markMobileLifecycle(stage, details = {}) {
  const name = MOBILE_LIFECYCLE_MARKS[stage];
  if (!name) return 0;
  try { return window.__PROM_PERF_MARK?.(name, { surface: 'mobile', ...details }) || 0; } catch { return 0; }
}

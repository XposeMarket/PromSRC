// Bounds command output returned to the agent. Output over the limit keeps the
// start AND the end (errors and exit summaries usually sit at the end) with one
// marker line between them, so the agent can tell that output was cut.

export const DEFAULT_COMMAND_OUTPUT_CHARS = 4000;
export const MIN_COMMAND_OUTPUT_CHARS = 1000;
export const MAX_COMMAND_OUTPUT_CHARS = 100000;

export function formatCommandOutput(stdout: string, stderr: string, code: number | null | undefined): string {
  const output = [stdout, stderr].filter(Boolean).join('\n').trim();
  // A Windows shell or parent script can propagate rg's error as exit 1 or 2.
  if ((code === 1 || code === 2) && /^rg: [^\r\n]*[*?][^\r\n]*: [^\r\n]*\(os error 123\)\s*$/m.test(output)) {
    return `Windows rg path error. Pass the filename pattern with -g and a literal directory, e.g. rg -n -g "*.ts" -e "text" -- src\n${output}`;
  }
  return output;
}

// Same 1000-100000 clamp the git diff handler uses. Missing, zero or invalid values use the default.
export function resolveCommandOutputLimit(raw: unknown): number {
  const requested = raw == null || raw === '' ? Number.NaN : Number(raw);
  const value = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_COMMAND_OUTPUT_CHARS;
  return Math.max(MIN_COMMAND_OUTPUT_CHARS, Math.min(MAX_COMMAND_OUTPUT_CHARS, value));
}

function truncationMarker(total: number, omitted: number, runId?: string | null): string {
  const next = runId
    ? `full output: workspace_run(action:"log", runId:"${runId}", maxChars:${Math.min(MAX_COMMAND_OUTPUT_CHARS, total)})`
    : 'full output available through the gateway result continuation';
  return `\n...[output truncated: ${total} chars total, ${omitted} chars omitted; ${next}]\n`;
}

export function capCommandOutput(output: unknown, options: { maxChars?: unknown; runId?: string | null } = {}): string {
  const text = String(output ?? '');
  // Only honor an explicit preview when one log read can return the whole result.
  // Otherwise pass it intact to the session-protected gateway envelope.
  if (!options.runId || !(Number(options.maxChars) > 0) || text.length > MAX_COMMAND_OUTPUT_CHARS) return text;
  const limit = resolveCommandOutputLimit(options.maxChars);
  if (text.length <= limit) return text;
  const total = text.length;
  // Reserve room for the widest possible marker (omitted never exceeds total) so the result stays within the limit.
  const keep = limit - truncationMarker(total, total, options.runId).length;
  const head = Math.floor(keep * 0.4);
  const tail = keep - head;
  const omitted = total - keep;
  return `${text.slice(0, head)}${truncationMarker(total, omitted, options.runId)}${text.slice(total - tail)}`;
}

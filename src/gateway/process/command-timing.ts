// Monotonic, run-local diagnostics. Never include command text, paths or output.
// PowerShell has no Node 'ready' event; delimit its script body on the private
// stderr pipe. Consume markers before capture, logging, callbacks and batching.
export class CommandTiming {
  private readonly origin = performance.now();
  private launch = 0;
  private start?: number;
  private end?: number;
  private first?: number;
  private last?: number;
  private exit?: number;
  private close?: number;
  private carry = '';
  private readonly prefix: string;
  constructor(private readonly runId: string) {
    this.prefix = `\x01${runId}:`;
  }

  // No PowerShell variable or filesystem handoff. Save $? BEFORE the end marker.
  marker(kind: 'start' | 'end'): string {
    return `[Console]::Error.Write([string][char]1 + '${this.runId}:${kind === 'start' ? 'S' : 'E'}' + [char]2)`;
  }

  filterStderr(chunk: string): string {
    if (this.end !== undefined) return chunk;
    let text = this.carry + chunk;
    this.carry = '';
    let out = '';
    for (;;) {
      const index = text.indexOf('\x01');
      if (index < 0) return out + text;
      out += text.slice(0, index);
      text = text.slice(index);
      const token = this.prefix + (this.start === undefined ? 'S' : 'E') + '\x02';
      if (text.startsWith(token)) {
        text = text.slice(token.length);
        if (this.start === undefined) this.start = performance.now();
        else { this.end = performance.now(); return out + text; }
      } else if (token.startsWith(text)) {
        this.carry = text;
        return out;
      } else {
        out += text[0];
        text = text.slice(1);
      }
    }
  }

  flush(): string { const rest = this.carry; this.carry = ''; return rest; }
  launching(): void { this.launch = performance.now(); }
  output(): void { this.last = performance.now(); this.first ??= this.last; }
  exited(): void { this.exit = performance.now(); }
  closed(): void { this.close = performance.now(); }

  report(route: 'direct' | 'warm-ps' | 'cold-ps' | 'shell', forced: boolean) {
    const now = performance.now();
    const ms = (a?: number, b?: number) => a === undefined || b === undefined ? null : Math.round(Math.max(0, b - a) * 10) / 10;
    return {
      runId: this.runId, route, forced,
      setupMs: ms(this.origin, this.launch), shellReadyMs: ms(this.launch, this.start),
      scriptMs: ms(this.start, this.end), shellExitMs: ms(this.end, this.exit),
      firstOutputMs: ms(this.launch, this.first), lastOutputMs: ms(this.launch, this.last),
      launchToExitMs: ms(this.launch, this.exit), drainMs: ms(this.exit, this.close),
      finalizeMs: ms(this.close, now), totalMs: ms(this.origin, now),
    };
  }
}

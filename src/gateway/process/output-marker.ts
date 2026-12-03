/** Detect literal text across reads from one stdout stream without retaining its log. */
export class OutputMarker {
  private tail = '';
  private matched = false;
  private stopped = false;
  private listener?: () => void;

  constructor(private readonly text: string) {
    if (!text.trim() || text.length > 256) throw new Error('yield_on_output must be 1–256 characters of nonblank text');
  }

  push = (chunk: string): void => {
    if (this.matched || this.stopped) return;
    const window = this.tail + chunk;
    if (window.includes(this.text)) {
      this.matched = true;
      this.tail = '';
      this.listener?.();
    } else {
      this.tail = window.slice(Math.max(0, window.length - this.text.length + 1));
    }
  };

  observe(listener: () => void): () => void {
    this.listener = listener;
    if (this.matched) listener();
    return () => {
      this.stopped = true;
      this.tail = '';
      this.listener = undefined;
    };
  }
}

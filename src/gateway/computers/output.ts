/**
 * What a running job prints, on its way to Home. Every piece says where it ends,
 * counted in characters since the job started. So after a lost connection the last
 * part is sent again and Home takes only what it missed, and a gap is always known.
 */

/** On the computer that runs the job. */
export class LiveOutput {
  private recent = '';
  private total = 0;
  private sent = 0;
  constructor(private readonly keep = 256 * 1024) {}
  add(text: string): void {
    this.recent += text;
    this.total += text.length;
    if (this.recent.length > this.keep * 2) this.recent = this.recent.slice(-this.keep);
  }
  /** Home may have missed any of it. */
  again(): void { this.sent = this.total - this.recent.length; }
  next(most: number): { text: string; end: number } | null {
    const oldest = this.total - this.recent.length;
    const from = Math.max(this.sent, oldest);
    if (from >= this.total) return null;
    const text = this.recent.slice(from - oldest, from - oldest + most);
    this.sent = from + text.length;
    return { text, end: this.sent };
  }
}

type Part = { at: number; text: string };

/** At Home. Keeps the start and the end of long output; the middle is what gets dropped. */
export class SeenOutput {
  private readonly head: Part[] = [];
  private readonly tail: Part[] = [];
  private headSize = 0;
  private tailSize = 0;
  end = 0;
  constructor(private readonly most: number) {}

  /** Returns what was new in this piece. An older program does not say where a piece ends. */
  add(text: string, end = this.end + text.length): string {
    const start = end - text.length;
    if (start < 0 || end <= this.end) return '';
    const fresh = text.slice(Math.max(0, this.end - start));
    const part = { at: end - fresh.length, text: fresh };
    this.end = end;
    const inHead = !this.tail.length && this.headSize < this.most / 4;
    const parts = inHead ? this.head : this.tail;
    const last = parts.at(-1);
    if (last && last.at + last.text.length === part.at && last.text.length < 64 * 1024) last.text += fresh; else parts.push(part);
    if (inHead) this.headSize += fresh.length; else this.tailSize += fresh.length;
    while (this.tailSize > this.most * 0.75 && this.tail.length > 1) this.tailSize -= this.tail.shift()!.text.length;
    return fresh;
  }

  /** From that place on, with a note wherever something is missing. */
  text(from = 0): string {
    let out = '';
    let at = from;
    for (const part of [...this.head, ...this.tail]) {
      const end = part.at + part.text.length;
      if (end <= at) continue;
      if (part.at > at) out += `\n[... ${part.at - at} characters not shown here; the full output comes when it ends ...]\n`;
      out += part.text.slice(Math.max(0, at - part.at));
      at = end;
    }
    return out;
  }
}

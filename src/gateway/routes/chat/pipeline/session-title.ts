// Opt-in metadata on an already necessary assistant response. This module has
// no provider client, tools, timers or access to any session other than its owner.
import { autoNameSession, getLoadedSession } from '../../../session';

const PREFIX = '[[prom-title:';
const MAX_HEADER = 100;
export const TITLE_HINT = `Optional sidebar name: when the topic is clear, you may start your normal response with one line [[prom-title:Short Specific Topic]] then a newline. Use 3–7 words, no secrets or personal details. Skip for greetings, uncertainty, or exact-format output. Never send just a name or call a tool for it.`;

function titleValue(line: string): string {
  if (!line.endsWith(']]') || line.length > MAX_HEADER) return '';
  const title = line.slice(PREFIX.length, -2).trim().replace(/ +/g, ' ');
  if (!title || title.length > 60 || /[\p{C}\p{Zl}\p{Zp}<>\[\]@/\\]/u.test(title) || !/[\p{L}\p{N}]/u.test(title)) return '';
  if (/^(?:short specific topic|new chat|untitled|greeting|hello|hey|hi|conversation)$/i.test(title) || /\b(?:sk-|gh[pousr]_|AKIA)[\w-]{8,}/i.test(title)) return '';
  return title;
}

// Only the first line of an assistant item has authority. Ordinary tokens pass
// immediately on mismatch. Once the reserved prefix matches, consume its line
// even if malformed/truncated; never accumulate an unbounded invalid value.
class ItemHeader {
  private state: 'prefix' | 'header' | 'body' = 'prefix';
  private held = '';
  private oversized = false;
  reserved = false;
  title = '';
  push(text: string): string {
    if (!text || this.state === 'body') return text;
    if (this.state === 'prefix') {
      const need = PREFIX.length - this.held.length;
      const start = this.held + text.slice(0, need);
      if (!PREFIX.startsWith(start)) {
        this.state = 'body';
        return this.held + text;
      }
      this.held = start;
      if (start !== PREFIX) return '';
      this.state = 'header';
      this.reserved = true;
      text = text.slice(need);
    }
    const end = text.indexOf('\n');
    const length = end < 0 ? text.length : end;
    if (this.held.length + length > MAX_HEADER + 1) this.oversized = true;
    if (!this.oversized) this.held += text.slice(0, length);
    if (end < 0) return '';
    this.close();
    return text.slice(end + 1);
  }
  close(): string {
    if (this.state === 'prefix' && this.held.startsWith('[[prom-')) this.reserved = true;
    const tail = this.state === 'prefix' && !this.reserved ? this.held : '';
    if (this.state === 'header' && !this.oversized) this.title = titleValue(this.held.replace(/\r$/, ''));
    this.state = 'body';
    this.held = '';
    return tail;
  }
}

export class TitlePass {
  private item = new ItemHeader();
  private offsets: number[] = [];
  private length = 0;
  private streamedTitle = '';
  push(delta: string): string { this.length += delta.length; return this.item.push(delta); }
  endItem(): string {
    const tail = this.item.close();
    this.streamedTitle ||= this.item.title;
    return tail;
  }
  startItem(): string {
    const tail = this.endItem();
    if (this.length && this.offsets.at(-1) !== this.length) this.offsets.push(this.length);
    this.item = new ItemHeader();
    return tail;
  }
  finish(raw: string): { text: string; title: string; markerOnly: boolean } {
    // Some adapters return just the final item instead of all streamed items.
    // In that case it is its own item; never scan arbitrary body text for tags.
    const starts = raw.length === this.length ? [0, ...this.offsets] : [0];
    let text = '', title = '', reserved = false;
    for (let i = 0; i < starts.length; i++) {
      const item = new ItemHeader();
      text += item.push(raw.slice(starts[i], starts[i + 1])) + item.close();
      reserved ||= item.reserved;
      title ||= item.title;
    }
    return { text, title: title || this.streamedTitle, markerOnly: reserved && !text.trim() };
  }
}

export function beginChatTitle(sessionId: string, message: string) {
  const owner = getLoadedSession(sessionId);
  if (!owner || owner.autoTitleLocked || owner.externalAgent || owner.externalImport || message.includes(PREFIX)) return undefined;
  let candidate = '';
  return {
    offer(title: string) { candidate ||= title; },
    commit(): string | undefined {
      return candidate && autoNameSession(sessionId, candidate, owner) ? candidate : undefined;
    },
  };
}

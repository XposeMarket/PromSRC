/**
 * Chat Markdown -> Telegram HTML, plus the workspace media a reply embeds.
 * Input may mix Markdown with Telegram HTML (scheduled jobs add a `<b>` title),
 * so known tags and existing entities pass through and are balanced.
 */
import fs from 'fs';
import path from 'path';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm']);
const MAX_EMBEDS = 10;

// Code first: nothing inside it is Markdown. An unclosed fence or <pre> runs to the end.
const BLOCK_CODE_SOURCE = '```(?:[\\w+#.-]*[ \\t]*\\n)?([\\s\\S]*?)(?:```|$)|(<pre\\b[^>]*>[\\s\\S]*?(?:</pre>|$))';
const CODE_SOURCE = BLOCK_CODE_SOURCE + '|(<code\\b[^>]*>[\\s\\S]*?</code>)|`([^`\\n]+)`';
const EMBED_SOURCE = '!\\[([^\\[\\]\\n]{0,500})\\]\\(<?([^)>\\n]{1,1000}?)>?\\)';
const TAG_RE = /<(\/?)(b|strong|i|em|u|ins|s|strike|del|blockquote|a)((?:\s+(?:href="[^"<>]*"|expandable))?)\s*>/gi;

export interface TelegramEmbed {
  absPath: string;
  caption: string;
}

export function escapeTelegramHtml(text: string): string {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function telegramHtmlToPlain(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Run `fn` on everything outside code. */
function outsideCode(source: string, fn: (text: string) => string, code = CODE_SOURCE): string {
  const re = new RegExp(code, 'g');
  let out = '';
  let last = 0;
  for (const match of source.matchAll(re)) {
    if (!match[0]) continue;
    out += fn(source.slice(last, match.index)) + match[0];
    last = match.index! + match[0].length;
  }
  return out + fn(source.slice(last));
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/** Telegram has no tables: turn each row into one labelled bullet. */
function flattenTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const divider = lines[i + 1] || '';
    if (!lines[i].includes('|') || !divider.includes('|') || !tableCells(divider).every((cell) => /^:?-+:?$/.test(cell))) {
      out.push(lines[i]);
      continue;
    }
    const headers = tableCells(lines[i]);
    i += 2;
    for (; i < lines.length && lines[i].includes('|'); i++) {
      const [first, ...rest] = tableCells(lines[i]);
      const details = rest.map((cell, index) => cell && (headers[index + 1] ? `${headers[index + 1]}: ${cell}` : cell)).filter(Boolean);
      const label = first.replace(/\*\*/g, '');
      out.push(`- ${label ? `**${label}**` : ''}${label && details.length ? ' · ' : ''}${details.join(' · ')}`);
    }
    i--;
  }
  return out.join('\n');
}

/** Drop blocks only the Prometheus apps can draw and flatten tables. */
function prepareSource(raw: string): string {
  const source = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/^```followups[^\n]*\n[\s\S]*?(?:^```[ \t]*$|(?![\s\S]))/gm, '');
  return outsideCode(source, (text) => {
    // Hide inline code so a table row stays one row, even with a | inside the code.
    const code: string[] = [];
    const hidden = text
      .replace(/<code\b[^>\n]*>[^\n]*?<\/code>|`[^`\n]+`/g, (match) => `\uE002${code.push(match) - 1}\uE003`)
      .replace(/^[ \t]*\{\{card:[^}\n]*\}\}[ \t]*\n?/gm, '');
    return flattenTables(hidden).replace(/\uE002(\d+)\uE003/g, (_m, index) => code[Number(index)] ?? '');
  }, BLOCK_CODE_SOURCE).trim();
}

export function formatTelegramAiTextFromMarkdown(raw: string): string {
  const source = prepareSource(raw);
  if (!source) return '';
  const kept: string[] = [];
  // Private-use markers keep finished HTML away from the Markdown rules below.
  const keep = (html: string) => `\uE000${kept.push(html) - 1}\uE001`;

  let text = source.replace(new RegExp(CODE_SOURCE, 'g'), (all, fence, pre, code, inline) => {
    if (pre) return keep(/<\/pre>$/i.test(pre) ? pre : `<pre>${escapeTelegramHtml(telegramHtmlToPlain(pre))}</pre>`);
    if (code) return keep(code);
    if (inline !== undefined) return keep(`<code>${escapeTelegramHtml(inline)}</code>`);
    const body = String(fence || '').replace(/^\n+/, '').trimEnd();
    return all && body.trim() ? keep(`<pre>${escapeTelegramHtml(body)}</pre>`) : '';
  });

  text = text.replace(/<\/(?:pre|code)>/gi, ''); // left over from a message split inside one

  // Embeds are uploaded separately (see extractTelegramEmbeds); the text keeps their caption.
  text = text.replace(new RegExp(EMBED_SOURCE, 'g'), (_m, alt, target) => {
    const icon = VIDEO_EXTENSIONS.has(path.extname(target).toLowerCase()) ? '🎬' : '🖼';
    const label = alt.trim() || path.basename(target);
    return /^https?:/i.test(target) ? `${icon} [${label}](${target})` : `${icon} ${label}`;
  });
  text = text.replace(/\[([^[\]\n]{1,500})\]\(<?([^()\s>]*(?:\([^()\s]*\)[^()\s>]*)*)>?(?:\s+"[^"\n]*")?\)/g, (_m, label, url) => (
    /^(?:https?|tg|mailto):/i.test(url) ? `${keep(`<a href="${escapeTelegramHtml(url)}">`)}${label}${keep('</a>')}` : label
  ));

  // Balance HTML tags, so a message split inside one still parses.
  const open: string[] = [];
  text = text.replace(TAG_RE, (all, slash, rawName) => {
    const name = String(rawName).toLowerCase();
    if (!slash) {
      open.push(name);
      return keep(all);
    }
    if (open[open.length - 1] !== name) return '';
    open.pop();
    return keep(all);
  });
  const closers = open.reverse().map((name) => keep(`</${name}>`)).join('');

  text = text
    .replace(/https?:\/\/[^\s<>)\]*\uE000]+/g, (url) => keep(escapeTelegramHtml(url.replace(/&amp;/g, '&'))))
    .replace(/\\([*_`~[\]])/g, (_m, char) => keep(char))
    .replace(/&(?!(?:amp|lt|gt|quot|#39);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_m, title) => `<b>${title.replace(/\*\*/g, '')}</b>`)
    .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '———')
    .replace(/^([ \t]*)[-*+][ \t]+(?:\[([ xX])\][ \t]+)?/gm, (_m, indent, box) => (
      `${indent}${box ? (box === ' ' ? '☐' : '☑') : indent ? '◦' : '•'} `
    ))
    .replace(/\*\*\*(?=\S)([^\n]+?)\*\*\*/g, '<b><i>$1</i></b>')
    .replace(/\*\*(?=\S)([^\n]+?)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^\w_])__(?=\S)([^\n]+?)__(?![\w_])/gm, '$1<b>$2</b>')
    .replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/gm, '$1<i>$2</i>')
    .replace(/(^|[^\w_])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w_])/gm, '$1<i>$2</i>')
    .replace(/~~(?=\S)([^\n]+?)~~/g, '<s>$1</s>')
    .replace(/^(?:&gt;[^\n]*(?:\n|$))+/gm, (block) => (
      `<blockquote>${block.trimEnd().replace(/^&gt; ?/gm, '')}</blockquote>${block.endsWith('\n') ? '\n' : ''}`
    ))
    .replace(/\n{3,}/g, '\n\n');

  return `${text}${closers}`.replace(/\uE000(\d+)\uE001/g, (_m, index) => kept[Number(index)] ?? '').trim();
}

/** What to put before text cut out of a reply after `before`, so an open code block stays code. */
export function reopenCodeFence(before: string): string {
  return (before.match(/```/g) || []).length % 2 ? '```\n' : '';
}

/** Split the Markdown source (never the HTML), then render each part on its own. */
export function renderTelegramChunks(raw: string, split: (text: string) => string[]): string[] {
  const source = prepareSource(raw);
  if (!source) return [];
  let before = '';
  return split(source).map((chunk) => {
    const html = formatTelegramAiTextFromMarkdown(reopenCodeFence(before) + chunk);
    before += chunk;
    return html;
  }).filter(Boolean);
}

/**
 * Pull `![caption](workspace/file.mp4)` embeds out of a reply. Only existing
 * image and video files whose real path is inside the workspace qualify;
 * anything else stays in the text as its caption.
 */
export function extractTelegramEmbeds(raw: string, workspaceRoot: string): { text: string; embeds: TelegramEmbed[] } {
  const embeds: TelegramEmbed[] = [];
  let root = '';
  try { root = fs.realpathSync(workspaceRoot); } catch { return { text: raw, embeds }; }
  const text = outsideCode(String(raw || '').replace(/\r\n/g, '\n'), (part) => part.replace(new RegExp(EMBED_SOURCE, 'g'), (all, alt, target) => {
    const absPath = resolveEmbedPath(String(target).trim(), root);
    if (!absPath) return all;
    if (!embeds.some((embed) => embed.absPath === absPath)) {
      if (embeds.length >= MAX_EMBEDS) return all;
      embeds.push({ absPath, caption: alt.trim() });
    }
    return '';
  }));
  return { text: embeds.length ? text.trim() : raw, embeds };
}

function resolveEmbedPath(target: string, root: string): string {
  const extension = path.extname(target).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension) && !VIDEO_EXTENSIONS.has(extension)) return '';
  let decoded = target;
  try { decoded = decodeURIComponent(target); } catch { /* a literal % in the name */ }
  for (const candidate of new Set([target, decoded])) {
    try {
      const real = fs.realpathSync(path.resolve(root, candidate));
      const relative = path.relative(root, real);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      if (fs.statSync(real).isFile()) return real;
    } catch { /* missing file, or a URL */ }
  }
  return '';
}

/** HTML previews of PDF, Word, spreadsheet, slide and video files for the canvas. */
import fs from 'fs';
import path from 'path';
import { guessContentType } from './canvas-files';

type CanvasDocumentPreviewKind = 'pdf' | 'docx' | 'spreadsheet' | 'presentation' | 'video' | 'unsupported';

export function escapePreviewHtml(value: any): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeXmlEntities(value: string): string {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&#39;/g, '\'')
    .replace(/&amp;/g, '&');
}

function formatDocumentSize(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 bytes';
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${size} bytes`;
}

export function getCanvasDocumentPreviewKind(filePath: string): CanvasDocumentPreviewKind {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.pdf':
      return 'pdf';
    case '.docx':
      return 'docx';
    case '.xlsx':
    case '.xls':
      return 'spreadsheet';
    case '.pptx':
      return 'presentation';
    case '.mp4':
    case '.m4v':
    case '.mov':
    case '.webm':
      return 'video';
    default:
      return 'unsupported';
  }
}

export function buildCanvasDocumentShell(options: {
  title: string;
  eyebrow: string;
  summary: string;
  bodyHtml: string;
  metaHtml?: string;
  extraHead?: string;
  footerHtml?: string;
}): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapePreviewHtml(options.title)}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #eef3fb;
      --panel: rgba(255,255,255,0.82);
      --panel-strong: #ffffff;
      --line: #d7e1ef;
      --line-strong: #c5d3e6;
      --text: #17243b;
      --muted: #5f6f86;
      --accent: #2e6bff;
      --accent-soft: rgba(46,107,255,0.12);
      --shadow: 0 18px 48px rgba(23, 36, 59, 0.12);
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; }
    body {
      font-family: "Segoe UI", Inter, system-ui, sans-serif;
      color: var(--text);
      background:
        radial-gradient(circle at top left, rgba(46,107,255,0.12), transparent 34%),
        radial-gradient(circle at top right, rgba(22,163,74,0.08), transparent 26%),
        linear-gradient(180deg, #f7faff 0%, var(--bg) 100%);
    }
    .preview-shell {
      min-height: 100vh;
      padding: 28px clamp(18px, 4vw, 36px) 42px;
    }
    .preview-header {
      position: sticky;
      top: 0;
      z-index: 5;
      display: grid;
      gap: 10px;
      margin: 0 auto 22px;
      max-width: 1200px;
      padding: 16px 18px;
      border: 1px solid rgba(215,225,239,0.92);
      border-radius: 22px;
      background: rgba(255,255,255,0.78);
      backdrop-filter: blur(12px);
      box-shadow: 0 10px 36px rgba(23,36,59,0.08);
    }
    .eyebrow {
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
    }
    .preview-title {
      margin: 0;
      font-size: clamp(22px, 3vw, 30px);
      line-height: 1.15;
      word-break: break-word;
    }
    .preview-summary {
      margin: 0;
      color: var(--muted);
      line-height: 1.6;
      max-width: 920px;
    }
    .preview-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    .preview-meta-item {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      border-radius: 999px;
      border: 1px solid var(--line);
      background: var(--accent-soft);
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
    }
    .preview-meta-item strong {
      color: var(--text);
      font-weight: 800;
    }
    .preview-content {
      margin: 0 auto;
      max-width: 1200px;
    }
    .stack {
      display: grid;
      gap: 18px;
    }
    .panel-card {
      background: var(--panel-strong);
      border: 1px solid var(--line);
      border-radius: 22px;
      box-shadow: var(--shadow);
    }
    .docx-page {
      width: min(920px, calc(100vw - 36px));
      margin: 0 auto;
      padding: clamp(22px, 5vw, 44px);
      line-height: 1.75;
      color: var(--text);
      background: var(--panel-strong);
      border: 1px solid var(--line);
      border-radius: 22px;
      box-shadow: var(--shadow);
    }
    .docx-page > :first-child { margin-top: 0; }
    .docx-page h1, .docx-page h2, .docx-page h3, .docx-page h4 { line-height: 1.2; margin: 1.2em 0 0.45em; }
    .docx-page p, .docx-page li { margin: 0.6em 0; }
    .docx-page table {
      width: 100%;
      border-collapse: collapse;
      margin: 18px 0;
      font-size: 14px;
    }
    .docx-page th, .docx-page td {
      border: 1px solid var(--line);
      padding: 8px 10px;
      vertical-align: top;
    }
    .docx-page img {
      max-width: 100%;
      height: auto;
      border-radius: 14px;
      display: block;
      margin: 16px auto;
      box-shadow: 0 12px 24px rgba(23,36,59,0.12);
    }
    .docx-page blockquote {
      margin: 18px 0;
      padding: 12px 16px;
      border-left: 4px solid var(--accent);
      background: rgba(46,107,255,0.06);
      border-radius: 0 16px 16px 0;
      color: var(--muted);
    }
    .sheet-nav {
      position: sticky;
      top: 112px;
      z-index: 4;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 14px;
      padding: 14px;
      border-radius: 18px;
      border: 1px solid var(--line);
      background: rgba(255,255,255,0.86);
      backdrop-filter: blur(10px);
    }
    .sheet-tab {
      border: 1px solid var(--line);
      background: var(--panel-strong);
      color: var(--muted);
      border-radius: 999px;
      padding: 9px 14px;
      font-size: 12px;
      font-weight: 800;
      cursor: pointer;
      transition: all 0.16s ease;
    }
    .sheet-tab:hover,
    .sheet-tab.active {
      border-color: rgba(46,107,255,0.35);
      background: var(--accent-soft);
      color: var(--accent);
    }
    .sheet-panel {
      padding: 18px;
    }
    .sheet-panel[hidden] { display: none; }
    .sheet-panel h2 {
      margin: 0 0 14px;
      font-size: 20px;
    }
    .sheet-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
      background: #ffffff;
    }
    .sheet-table th,
    .sheet-table td {
      min-width: 72px;
      border: 1px solid var(--line);
      padding: 8px 10px;
      vertical-align: top;
      white-space: pre-wrap;
    }
    .sheet-table tr:nth-child(even) td {
      background: rgba(95,111,134,0.04);
    }
    .pptx-toc {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 18px;
    }
    .pptx-toc a {
      text-decoration: none;
      color: var(--accent);
      background: var(--accent-soft);
      border: 1px solid rgba(46,107,255,0.22);
      border-radius: 999px;
      padding: 8px 12px;
      font-size: 12px;
      font-weight: 800;
    }
    .pptx-slide {
      scroll-margin-top: 130px;
      padding: 22px;
      aspect-ratio: 16 / 9;
      min-height: 320px;
      display: grid;
      gap: 16px;
      align-content: start;
      background:
        linear-gradient(180deg, rgba(255,255,255,0.98) 0%, rgba(247,250,255,0.98) 100%);
      border: 1px solid var(--line);
      border-radius: 24px;
      box-shadow: var(--shadow);
    }
    .pptx-slide-header {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 16px;
    }
    .pptx-slide-header span {
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
    }
    .pptx-slide h2 {
      margin: 0;
      font-size: clamp(22px, 3vw, 30px);
      line-height: 1.18;
    }
    .pptx-images {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 14px;
    }
    .pptx-images img {
      width: 100%;
      height: 100%;
      min-height: 140px;
      object-fit: contain;
      border-radius: 16px;
      background: #f7faff;
      border: 1px solid var(--line);
      padding: 10px;
    }
    .pptx-copy {
      display: grid;
      gap: 10px;
      color: var(--text);
      line-height: 1.65;
    }
    .pptx-copy p {
      margin: 0;
      font-size: 15px;
    }
    .preview-empty {
      padding: 32px;
      text-align: center;
      color: var(--muted);
    }
    .preview-notice {
      margin-top: 18px;
      padding: 16px 18px;
      border-radius: 18px;
      border: 1px dashed var(--line-strong);
      background: rgba(95,111,134,0.05);
      color: var(--muted);
      line-height: 1.6;
    }
    .preview-notice ul {
      margin: 10px 0 0;
      padding-left: 18px;
    }
    .preview-notice li {
      margin: 6px 0;
    }
  </style>
  ${options.extraHead || ''}
</head>
<body>
  <main class="preview-shell">
    <section class="preview-header">
      <div class="eyebrow">${escapePreviewHtml(options.eyebrow)}</div>
      <h1 class="preview-title">${escapePreviewHtml(options.title)}</h1>
      <p class="preview-summary">${escapePreviewHtml(options.summary)}</p>
      ${options.metaHtml ? `<div class="preview-meta">${options.metaHtml}</div>` : ''}
    </section>
    <section class="preview-content">
      ${options.bodyHtml}
      ${options.footerHtml || ''}
    </section>
  </main>
</body>
</html>`;
}

function stripWorkbookHtmlShell(html: string): string {
  const bodyMatch = String(html || '').match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return bodyMatch ? bodyMatch[1] : String(html || '');
}

function getXmlAttribute(rawAttributes: string, name: string): string {
  const match = String(rawAttributes || '').match(new RegExp(`${name}=(["'])(.*?)\\1`, 'i'));
  return match?.[2] || '';
}

function parseXmlRelationships(xml: string): Map<string, string> {
  const relations = new Map<string, string>();
  const pattern = /<Relationship\b([^>]*?)\/?>/gi;
  let match: RegExpExecArray | null = null;
  while ((match = pattern.exec(String(xml || ''))) !== null) {
    const attrs = match[1] || '';
    const id = getXmlAttribute(attrs, 'Id');
    const target = getXmlAttribute(attrs, 'Target');
    if (id && target) relations.set(id, target);
  }
  return relations;
}

function normalizeZipTargetPath(basePath: string, relativeTarget: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(basePath), relativeTarget));
}

export async function buildDocxPreviewHtml(absPath: string, stat: fs.Stats): Promise<string> {
  const mammoth: any = require('mammoth');
  const result = await mammoth.convertToHtml(
    { path: absPath },
    {
      convertImage: mammoth.images.imgElement((image: any) => image.read('base64').then((base64: string) => ({
        src: `data:${String(image.contentType || 'image/png')};base64,${base64}`,
      }))),
    },
  );
  const notices = Array.isArray(result?.messages) ? result.messages : [];
  const metaHtml = [
    `<div class="preview-meta-item"><strong>Type</strong> DOCX document</div>`,
    `<div class="preview-meta-item"><strong>Size</strong> ${escapePreviewHtml(formatDocumentSize(stat.size))}</div>`,
  ].join('');
  const footerHtml = notices.length
    ? `<section class="preview-notice">
         Some Word formatting may not map perfectly into the canvas preview.
         <ul>${notices.slice(0, 6).map((message: any) => `<li>${escapePreviewHtml(String(message?.message || message || 'Formatting notice'))}</li>`).join('')}</ul>
       </section>`
    : '';
  const bodyHtml = result?.value && String(result.value).trim()
    ? `<article class="docx-page">${result.value}</article>`
    : `<div class="panel-card preview-empty">This document did not contain previewable body content.</div>`;
  return buildCanvasDocumentShell({
    title: path.basename(absPath),
    eyebrow: 'Word Document',
    summary: 'Converted into a scrollable reading view for the canvas.',
    metaHtml,
    bodyHtml,
    footerHtml,
  });
}

export async function buildSpreadsheetPreviewHtml(absPath: string, stat: fs.Stats): Promise<string> {
  const XLSX: any = require('xlsx');
  const workbook = XLSX.readFile(absPath, { cellHTML: true, cellNF: true, cellStyles: true });
  const sheetNames = Array.isArray(workbook?.SheetNames) ? workbook.SheetNames : [];
  const metaHtml = [
    `<div class="preview-meta-item"><strong>Type</strong> Spreadsheet</div>`,
    `<div class="preview-meta-item"><strong>Sheets</strong> ${escapePreviewHtml(String(sheetNames.length))}</div>`,
    `<div class="preview-meta-item"><strong>Size</strong> ${escapePreviewHtml(formatDocumentSize(stat.size))}</div>`,
  ].join('');
  if (!sheetNames.length) {
    return buildCanvasDocumentShell({
      title: path.basename(absPath),
      eyebrow: 'Spreadsheet',
      summary: 'This workbook does not contain any sheets that can be previewed.',
      metaHtml,
      bodyHtml: '<div class="panel-card preview-empty">No sheets were found in this workbook.</div>',
    });
  }
  const tabsHtml = sheetNames.map((sheetName: string, index: number) => (
    `<button class="sheet-tab${index === 0 ? ' active' : ''}" data-sheet-target="sheet-${index}">${escapePreviewHtml(sheetName)}</button>`
  )).join('');
  const panelsHtml = sheetNames.map((sheetName: string, index: number) => {
    const sheet = workbook.Sheets?.[sheetName];
    const rawHtml = sheet ? String(XLSX.utils.sheet_to_html(sheet)) : '';
    const tableHtml = stripWorkbookHtmlShell(rawHtml).replace(/<table\b/i, '<table class="sheet-table"');
    return `<section class="panel-card sheet-panel" data-sheet-panel="sheet-${index}"${index === 0 ? '' : ' hidden'}>
      <h2>${escapePreviewHtml(sheetName)}</h2>
      <div style="overflow:auto">${tableHtml || '<div class="preview-empty">This sheet does not contain previewable cells.</div>'}</div>
    </section>`;
  }).join('');
  return buildCanvasDocumentShell({
    title: path.basename(absPath),
    eyebrow: 'Spreadsheet',
    summary: 'Switch between sheets and scroll through the workbook directly in the canvas.',
    metaHtml,
    bodyHtml: `<div class="sheet-nav">${tabsHtml}</div><div class="stack">${panelsHtml}</div>`,
    extraHead: `<script>
      window.addEventListener('DOMContentLoaded', () => {
        const buttons = Array.from(document.querySelectorAll('[data-sheet-target]'));
        const panels = Array.from(document.querySelectorAll('[data-sheet-panel]'));
        const activate = (target) => {
          panels.forEach((panel) => { panel.hidden = panel.dataset.sheetPanel !== target; });
          buttons.forEach((button) => { button.classList.toggle('active', button.dataset.sheetTarget === target); });
        };
        buttons.forEach((button) => button.addEventListener('click', () => activate(button.dataset.sheetTarget)));
        if (buttons[0]) activate(buttons[0].dataset.sheetTarget);
      });
    </script>`,
  });
}

export async function buildPptxPreviewHtml(absPath: string, stat: fs.Stats): Promise<string> {
  const JSZip: any = require('jszip');
  const zip = await JSZip.loadAsync(fs.readFileSync(absPath));
  const readZipText = async (entryPath: string): Promise<string> => {
    const file = zip.file(entryPath);
    return file ? String(await file.async('string')) : '';
  };
  const presentationXml = await readZipText('ppt/presentation.xml');
  const presentationRelsXml = await readZipText('ppt/_rels/presentation.xml.rels');
  const presentationRels = parseXmlRelationships(presentationRelsXml);
  const orderedSlidePaths: string[] = [];
  const slideRefPattern = /<p:sldId\b([^>]*?)\/?>/gi;
  let slideRefMatch: RegExpExecArray | null = null;
  while ((slideRefMatch = slideRefPattern.exec(presentationXml)) !== null) {
    const relationId = getXmlAttribute(slideRefMatch[1] || '', 'r:id');
    const target = relationId ? presentationRels.get(relationId) : '';
    if (!target) continue;
    orderedSlidePaths.push(normalizeZipTargetPath('ppt/presentation.xml', target));
  }
  if (!orderedSlidePaths.length) {
    zip.forEach((entryPath: string) => {
      if (/^ppt\/slides\/slide\d+\.xml$/i.test(entryPath)) orderedSlidePaths.push(entryPath);
    });
    orderedSlidePaths.sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  }

  const slides = [] as Array<{ title: string; paragraphs: string[]; images: string[] }>;
  for (const slidePath of orderedSlidePaths) {
    const slideXml = await readZipText(slidePath);
    if (!slideXml) continue;
    const relsPath = path.posix.join(path.posix.dirname(slidePath), '_rels', `${path.posix.basename(slidePath)}.rels`);
    const slideRels = parseXmlRelationships(await readZipText(relsPath));

    const paragraphPattern = /<a:p\b[\s\S]*?<\/a:p>/gi;
    const paragraphs: string[] = [];
    let paragraphMatch: RegExpExecArray | null = null;
    while ((paragraphMatch = paragraphPattern.exec(slideXml)) !== null) {
      const textRuns = Array.from(paragraphMatch[0].matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi))
        .map((match) => decodeXmlEntities(match[1] || ''))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      if (textRuns) paragraphs.push(textRuns);
    }
    const uniqueParagraphs = Array.from(new Set(paragraphs));

    const imageIds = Array.from(slideXml.matchAll(/<a:blip\b[^>]*r:embed=(["'])([^"']+)\1/gi))
      .map((match) => match[2])
      .filter(Boolean);
    const images: string[] = [];
    for (const imageId of imageIds) {
      const target = slideRels.get(imageId);
      if (!target) continue;
      const assetPath = normalizeZipTargetPath(slidePath, target);
      const file = zip.file(assetPath);
      if (!file) continue;
      const base64 = await file.async('base64');
      const mimeType = String(guessContentType(assetPath) || 'application/octet-stream').split(';')[0];
      images.push(`data:${mimeType};base64,${base64}`);
    }
    slides.push({
      title: uniqueParagraphs[0] || `Slide ${slides.length + 1}`,
      paragraphs: uniqueParagraphs.length > 1 ? uniqueParagraphs.slice(1) : [],
      images,
    });
  }

  const metaHtml = [
    `<div class="preview-meta-item"><strong>Type</strong> Slide deck</div>`,
    `<div class="preview-meta-item"><strong>Slides</strong> ${escapePreviewHtml(String(slides.length))}</div>`,
    `<div class="preview-meta-item"><strong>Size</strong> ${escapePreviewHtml(formatDocumentSize(stat.size))}</div>`,
  ].join('');
  if (!slides.length) {
    return buildCanvasDocumentShell({
      title: path.basename(absPath),
      eyebrow: 'Slide Deck',
      summary: 'The presentation was uploaded successfully, but no slide preview data could be extracted.',
      metaHtml,
      bodyHtml: '<div class="panel-card preview-empty">No slide previews were available for this presentation.</div>',
    });
  }
  const tocHtml = `<nav class="pptx-toc">${slides.map((slide, index) => (
    `<a href="#slide-${index + 1}">${escapePreviewHtml(`Slide ${index + 1}`)}</a>`
  )).join('')}</nav>`;
  const slidesHtml = slides.map((slide, index) => `
    <section id="slide-${index + 1}" class="pptx-slide">
      <div class="pptx-slide-header">
        <span>Slide ${index + 1}</span>
      </div>
      <h2>${escapePreviewHtml(slide.title)}</h2>
      ${slide.images.length ? `<div class="pptx-images">${slide.images.map((src) => `<img src="${src}" alt="Slide ${index + 1} image">`).join('')}</div>` : ''}
      <div class="pptx-copy">
        ${(slide.paragraphs.length ? slide.paragraphs : ['This slide contains layout or media content without extractable body text.'])
          .map((paragraph) => `<p>${escapePreviewHtml(paragraph)}</p>`).join('')}
      </div>
    </section>
  `).join('');
  return buildCanvasDocumentShell({
    title: path.basename(absPath),
    eyebrow: 'Slide Deck',
    summary: 'Slides are stacked in a scrollable deck so you can skim titles, body copy, and embedded images in the canvas.',
    metaHtml,
    bodyHtml: `${tocHtml}<div class="stack">${slidesHtml}</div>`,
    footerHtml: `<section class="preview-notice">This preview focuses on readable slide content and embedded media. Advanced positioning, animations, and some shapes may not map perfectly.</section>`,
  });
}

export function buildUnsupportedDocumentPreviewHtml(absPath: string, stat: fs.Stats): string {
  const ext = path.extname(absPath).toLowerCase() || 'binary';
  const metaHtml = [
    `<div class="preview-meta-item"><strong>Type</strong> ${escapePreviewHtml(ext.replace(/^\./, '').toUpperCase())}</div>`,
    `<div class="preview-meta-item"><strong>Size</strong> ${escapePreviewHtml(formatDocumentSize(stat.size))}</div>`,
  ].join('');
  return buildCanvasDocumentShell({
    title: path.basename(absPath),
    eyebrow: 'Binary File',
    summary: 'This file is pinned to the canvas, but that format does not have an inline renderer yet.',
    metaHtml,
    bodyHtml: `<div class="panel-card preview-empty">
      <div>
        The assistant can still work with this file by exact workspace path.
      </div>
      <div style="margin-top:12px;font-family:Cascadia Code,Consolas,monospace;font-size:12px;color:#51627c">
        ${escapePreviewHtml(absPath)}
      </div>
    </div>`,
  });
}

export function buildVideoDocumentPreviewHtml(absPath: string, stat: fs.Stats, relPath: string): string {
  const ext = path.extname(absPath).toLowerCase() || '.mp4';
  const fileName = path.basename(absPath);
  const inlineUrl = `/api/canvas/inline?path=${encodeURIComponent(relPath)}`;
  const mimeType = guessContentType(absPath) || 'video/mp4';
  const metaHtml = [
    `<div class="preview-meta-item"><strong>Type</strong> ${escapePreviewHtml(String(mimeType))}</div>`,
    `<div class="preview-meta-item"><strong>Size</strong> ${escapePreviewHtml(formatDocumentSize(stat.size))}</div>`,
    `<div class="preview-meta-item"><strong>Extension</strong> ${escapePreviewHtml(ext.replace(/^\./, '').toUpperCase())}</div>`,
  ].join('');
  return buildCanvasDocumentShell({
    title: fileName,
    eyebrow: 'Video Export',
    summary: 'This MP4/Web video is loaded as playable media in the canvas.',
    metaHtml,
    bodyHtml: `<div class="panel-card" style="padding:0;overflow:hidden;background:#050816">
      <video
        src="${escapePreviewHtml(inlineUrl)}"
        controls
        playsinline
        preload="metadata"
        style="display:block;width:100%;max-height:72vh;background:#050816;object-fit:contain"
      ></video>
    </div>
    <div class="panel-card" style="margin-top:14px">
      <div style="font-family:Cascadia Code,Consolas,monospace;font-size:12px;color:#51627c;word-break:break-word">
        ${escapePreviewHtml(absPath)}
      </div>
    </div>`,
  });
}

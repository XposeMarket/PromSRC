import { renderMd } from '../utils.js';

export const isCanvasMarkdown = ext => ext === 'md' || ext === 'markdown';

// The Canvas iframe is its own document: chat's table wrapper and styles don't reach it.
export const canvasTableStyle = `
  .md-table-scroll{max-width:100%;overflow-x:auto;margin:1em 0;overscroll-behavior-x:contain}
  table{border-collapse:collapse;min-width:100%;font-size:.94em;line-height:1.5}
  th,td{min-width:8ch;max-width:36ch;padding:8px 10px;border:1px solid #dbe3ee;
    vertical-align:top;overflow-wrap:normal;word-break:normal}
  th{font-weight:650} th:not([align]){text-align:start}
`;

export function renderCanvasMarkdown(content) {
  // Only wrap actual, sanitized tables (never table-like text inside a code sample).
  const template = document.createElement('template');
  template.innerHTML = renderMd(String(content || ''));
  for (const table of template.content.querySelectorAll('table')) {
    const wrap = document.createElement('div');
    wrap.className = 'md-table-scroll'; wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', 'Scrollable table');
    table.replaceWith(wrap); wrap.append(table);
  }
  return template.innerHTML;
}

export const canvasDocumentStyle = `
  html,body{margin:0;height:auto}
  body{font-family:system-ui,-apple-system,sans-serif;line-height:1.7;padding:18px 18px 64px;color:#17243b;-webkit-text-size-adjust:100%;word-wrap:break-word;overflow-wrap:anywhere}
  h1,h2,h3{font-weight:700;margin:16px 0 8px;line-height:1.3}
  code{background:#f0f4fb;padding:2px 6px;border-radius:4px;font-size:0.88em}
  pre{background:#f0f4fb;padding:14px;border-radius:8px;overflow-x:auto}
  pre code{background:none;padding:0}
  blockquote{border-left:3px solid #3b82f6;padding-left:14px;color:#64748b;margin:10px 0}
  ${canvasTableStyle}
  a{color:#1668e3} hr{border:none;border-top:1px solid #dbe3ee;margin:16px 0}
  img{max-width:100%;height:auto}
  .code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:1.55;padding:8px 0 64px;margin:0}
  .ln{display:flex;white-space:pre}
  .ln .g{flex:0 0 auto;min-width:38px;padding:0 10px 0 14px;text-align:right;color:#9aa6b8;user-select:none;border-right:1px solid #e6ecf5}
  .ln .t{flex:1 1 auto;padding:0 14px;white-space:pre;overflow-wrap:normal}
  .ln.changed{background:#eaf5ec}
  .ln.changed .g{color:#2f9e54;font-weight:600;box-shadow:inset 2px 0 0 #2f9e54}
  .gap{padding:6px 14px;color:#8a93a3;font-size:11px;background:#f6f8fc;border-top:1px solid #eef2f8;border-bottom:1px solid #eef2f8}
  .tk-c{color:#7e8aa0;font-style:italic} .tk-s{color:#1f8a4c} .tk-n{color:#b5651d}
  .tk-k{color:#9326c9;font-weight:600} .tk-f{color:#1668e3}
  @media (prefers-color-scheme:dark){
    body{color:#e6ebf5;background:#16181d} code,pre{background:#23262e}
    th,td{border-color:#2c313b} blockquote{color:#9aa4b5} hr{border-top-color:#2c313b}
    .ln .g{color:#5b6678;border-right-color:#262b35} .ln.changed{background:#16271c} .ln.changed .g{color:#56d98a;box-shadow:inset 2px 0 0 #2f9e54}
    .gap{color:#7c8696;background:#1b1e25;border-color:#262b35}
    .tk-c{color:#6b7686} .tk-s{color:#5fd38a} .tk-n{color:#e0a86a} .tk-k{color:#c98bf0} .tk-f{color:#6aa9ff}
  }`;

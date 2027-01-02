// A real browser page that runs the shipped web UI modules and styles, with no gateway behind it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './page-source.cjs';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web-ui/src');
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

/** One function out of a page, for the parts that are not exported. */
export function pageFunction(source, name) {
  const start = source.search(new RegExp(`^( *)(?:export )?(?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`missing function ${name}`);
  const indent = /^ */.exec(source.slice(start))[0];
  return source.slice(start, source.indexOf(`\n${indent}}`, start) + indent.length + 2).replace(/^ *export /, '');
}
export const pageSource = (file) => readPageSource(path.join(src, file));

/** `modules` are loaded for real and every export becomes a page global. `api(request)` answers /api calls. */
export async function askPage(browser, { phone = false, viewport, body = '', styles = [], modules = [], api, context = {} }) {
  const page = await browser.newPage({ viewport: viewport || (phone ? { width: 390, height: 844 } : { width: 1200, height: 800 }), ...context });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const html = `<!doctype html><html data-theme="dark"><head><meta name="viewport" content="width=device-width">${[...styles, 'ask-card.css'].map((name) => `<link rel="stylesheet" href="/styles/${name}">`).join('')}</head><body${phone ? ' class="pm-mobile-active"' : ''}>${body}</body></html>`;
  await page.route('http://ask.test/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(await api?.(route.request(), url) ?? { success: true }) });
    const file = path.join(src, decodeURIComponent(url.pathname));
    if (!file.startsWith(src + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: TYPES[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
  });
  await page.goto('http://ask.test/');
  await page.evaluate(async (files) => { for (const file of files) for (const [name, value] of Object.entries(await import(file))) window[name] = value; }, modules.map((name) => `/${name}`));
  return { page, errors };
}

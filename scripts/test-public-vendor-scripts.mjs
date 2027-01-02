// The editor and the QR decoder ship minified. They must do what the published source does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import QRCode from 'qrcode';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shippedRoot = path.join(root, 'generated/public-web-ui/vendor');
const modes = ['xml', 'css', 'javascript', 'htmlmixed', 'python', 'markdown']; // index.html's order
const files = [
  ['codemirror/lib/codemirror.js', 'codemirror/codemirror.min.js'],
  ...modes.map((mode) => [`codemirror/mode/${mode}/${mode}.js`, `codemirror/mode/${mode}/${mode}.min.js`]),
  ['jsqr/dist/jsQR.js', 'jsqr/jsQR.js'],
];
const styles = [
  ['codemirror/lib/codemirror.css', 'codemirror/codemirror.min.css'],
  ['codemirror/theme/material-darker.css', 'codemirror/theme/material-darker.min.css'],
];
const published = (file) => path.join(root, 'node_modules', file);
const shipped = (file) => path.join(shippedRoot, file);

for (const [source, output] of files) {
  const before = fs.readFileSync(published(source), 'utf8');
  const after = fs.readFileSync(shipped(output), 'utf8');
  assert.ok(after.length < before.length * 0.75, `${output} ships minified (${after.length} of ${before.length})`);
  if (source.startsWith('codemirror')) assert.match(after, /^\/\/ CodeMirror, copyright \(c\).*\n\/\/ Distributed under an MIT license/, `${output} keeps its license`);
}

const samples = {
  'text/javascript': 'export const f = async (a, ...b) => { /* c */ return `x ${a?.b ?? 1}` + /[/]\\d+/g.test("—"); } // end',
  'text/typescript': 'interface A<T> { readonly b?: T } enum C { D = 1 }',
  'text/css': '@media (min-width: 1px) { .a > #b::before { color: #fff; margin: calc(1px + var(--x)) } }',
  'text/html': '<!doctype html><style>a{color:red}</style><script>let a = 1 < 2;</script><p class="x">&amp;</p>',
  'text/x-python': 'def f(a: int = 1) -> str:\n    """doc"""\n    return f"{a!r}" if a else None',
  'text/x-markdown': '# Title\n\n- [x] **bold** `code` [link](https://example.test)\n\n```js\nconst a = 1;\n```',
};
const qr = QRCode.create('https://example.test/?pair=1#fixture', { errorCorrectionLevel: 'M' }).modules;

const browser = await chromium.launch();
try {
  const observe = async (locate, index) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setContent('<!doctype html><body><div id="host"></div>');
    for (const pair of styles) await page.addStyleTag({ path: locate(pair[index]) });
    for (const pair of files) await page.addScriptTag({ path: locate(pair[index]) });
    const result = await page.evaluate(({ samples, qr }) => {
      const editor = window.CodeMirror(document.getElementById('host'), { lineNumbers: true, theme: 'material-darker', lineWrapping: true });
      const tokens = {};
      for (const [mode, text] of Object.entries(samples)) {
        editor.setOption('mode', mode);
        editor.setValue(text);
        editor.replaceRange('x\n', { line: 0, ch: 0 });
        editor.undo();
        tokens[mode] = Array.from({ length: editor.lineCount() }, (_, line) => editor.getLineTokens(line).map((token) => [token.string, token.type]));
      }
      const look = [...document.querySelectorAll('.CodeMirror, .CodeMirror-gutters, .CodeMirror-linenumber, .CodeMirror-line span')].map((node) => {
        const style = getComputedStyle(node);
        return [node.className, style.color, style.backgroundColor, style.padding, node.offsetWidth, node.offsetHeight].join(' ');
      });
      // One QR code, dark on light and light on dark, as the pairing camera hands it over.
      const scale = 4, quiet = 4, size = (qr.size + quiet * 2) * scale;
      const read = (invert) => {
        const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
          const row = Math.floor(y / scale) - quiet, column = Math.floor(x / scale) - quiet;
          const dark = row >= 0 && column >= 0 && row < qr.size && column < qr.size && qr.data[row * qr.size + column];
          pixels.fill(!!dark === invert ? 255 : 0, (y * size + x) * 4, (y * size + x) * 4 + 3);
        }
        return window.jsQR(pixels, size, size, { inversionAttempts: 'attemptBoth' })?.data;
      };
      return { tokens, look, codes: [read(false), read(true)] };
    }, { samples, qr: { size: qr.size, data: [...qr.data] } });
    await page.close();
    return { ...result, errors };
  };
  const expected = await observe(published, 0);
  const actual = await observe(shipped, 1);
  assert.deepEqual(expected.errors, []);
  assert.ok(expected.tokens['text/html'].flat().some(([, type]) => type === 'keyword'), 'nested modes are exercised');
  assert.ok(expected.look.length > 10);
  assert.deepEqual(expected.codes, Array(2).fill('https://example.test/?pair=1#fixture'));
  assert.deepEqual(actual, expected, 'the shipped files highlight, look and decode like the published source');
} finally {
  await browser.close();
}
console.log('public vendor scripts regression passed');

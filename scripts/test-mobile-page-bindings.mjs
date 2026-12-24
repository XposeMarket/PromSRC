import assert from 'node:assert/strict';
import { Linter } from 'eslint';
import { readPageSource } from './lib/page-source.cjs';

const root = new URL('../web-ui/src/mobile/', import.meta.url);
const linter = new Linter();
for (const name of ['mobile-pages.js', 'mobile-chat-page-runtime.js', 'mobile-voice-page.js']) {
  const source = readPageSource(new URL(name, root));
  const findings = linter.verify(source, {
    env: { browser: true, es2022: true },
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    rules: { 'no-undef': 'error' },
  });
  assert.deepEqual(findings.map(item => name + ':' + item.line + ' ' + item.message), []);
}
console.log('Mobile chat and voice pages resolve their runtime bindings.');

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { Linter } from 'eslint';

const root = new URL('../web-ui/src/mobile/', import.meta.url);
const linter = new Linter();
// Each file on its own: joining the chat modules would hide a missing import.
const chatModules = readdirSync(new URL('chat/', root), { recursive: true })
  .map((name) => `chat/${name.replaceAll('\\', '/')}`).filter((name) => name.endsWith('.js'));
assert.ok(chatModules.length > 0, 'the mobile chat modules must exist');
for (const name of ['mobile-pages.js', ...chatModules, 'mobile-chat-page-runtime.js', 'mobile-chat-renderer-runtime.js', 'mobile-voice-page.js']) {
  const source = readFileSync(new URL(name, root), 'utf8');
  const findings = linter.verify(source, {
    env: { browser: true, es2022: true },
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    rules: { 'no-undef': 'error' },
  });
  assert.deepEqual(findings.map(item => name + ':' + item.line + ' ' + item.message), []);
}
console.log('Mobile chat and voice pages resolve their runtime bindings.');

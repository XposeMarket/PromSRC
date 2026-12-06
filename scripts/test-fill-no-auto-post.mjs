import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../src/gateway/browser-tools.ts', import.meta.url), 'utf8');
const section = src.match(/if \(!fastAck\) \{\s*await broadcastBrowserViewportUpdate\(\s*sessionId,\s*session,\s*'browser_fill',[\s\S]*?let result = `Filled \$\{resultLabel\}/)?.[0];
assert.ok(section, 'fill observations and acknowledgement remain');
assert.doesNotMatch(section, /\.click\(|tweetButton|clicked Post button/);
console.log('PASS: fill acknowledgment does not click Post');

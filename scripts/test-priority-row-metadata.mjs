import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../web-ui/src/legacy-desktop-bootstrap.js', import.meta.url), 'utf8');
const metadata = source.match(/<div class="priority-chat-meta">([\s\S]*?)<\/div>/)?.[1];
assert.ok(metadata, 'Priority row metadata must still be rendered');
assert.match(metadata, /priority-chat-model/);
assert.match(metadata, /priorityStatus/);
assert.match(metadata, /projectLabel/);
assert.match(metadata, /\$\{branch\}/);
assert.doesNotMatch(metadata, /messageCount|\bmessages?\b/i);
assert.doesNotMatch(metadata, /^\s*<span aria-hidden="true">·<\/span>/m, 'No standalone count separator');
console.log('Priority row metadata contract passed');

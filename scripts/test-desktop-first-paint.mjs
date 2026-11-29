// Desktop first paint: the remembered composer decision, plus one icon size in the sidebar rail.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MINIMAL_COMPOSER_KEY,
  minimalComposerDecision,
  rememberedMinimalComposer,
} from '../web-ui/src/chat/composer-first-paint.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const memory = (initial) => {
  const data = new Map(initial ? Object.entries(initial) : []);
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), data };
};

// First-ever load: nothing remembered -> legacy composer (unchanged behavior).
assert.equal(rememberedMinimalComposer(memory()), false);
assert.equal(minimalComposerDecision({ agentsLoaded: false, selectableCount: 3, bound: false }, memory()), false,
  'before the list loads, an unknown visit never guesses minimal');

// Should fire: remembered minimal composer paints at once, and a premature render before the
// agent list has loaded keeps it (no flip back to legacy).
const seen = memory({ [MINIMAL_COMPOSER_KEY]: '1' });
assert.equal(rememberedMinimalComposer(seen), true);
assert.equal(minimalComposerDecision({ agentsLoaded: false, selectableCount: 0, bound: false }, seen), true,
  'pre-load renders keep the remembered composer');
assert.equal(seen.data.get(MINIMAL_COMPOSER_KEY), '1', 'pre-load renders never overwrite the memory');

// Should not fire: once the list has loaded, the live answer wins and is remembered.
assert.equal(minimalComposerDecision({ agentsLoaded: true, selectableCount: 0, bound: false }, seen), false,
  'harnesses removed since last visit -> legacy composer after load');
assert.equal(seen.data.get(MINIMAL_COMPOSER_KEY), '0');
assert.equal(minimalComposerDecision({ agentsLoaded: true, selectableCount: 0, bound: true }, seen), true, 'a bound chat keeps the minimal composer');
assert.equal(minimalComposerDecision({ agentsLoaded: true, selectableCount: 2, bound: false }, seen), true);
assert.equal(seen.data.get(MINIMAL_COMPOSER_KEY), '1');

// Blocked storage (private mode) degrades to today's behavior instead of throwing.
const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
assert.equal(rememberedMinimalComposer(blocked), false);
assert.equal(minimalComposerDecision({ agentsLoaded: true, selectableCount: 1, bound: false }, blocked), true);

// The desktop module mounts from memory before the first gateway answer.
const desktop = read('web-ui/src/chat/external-agent-desktop.js');
const mountAt = desktop.indexOf('mountMinimalAgentComposer(rememberedMinimalComposer())');
const loadAt = desktop.indexOf('loadExternalAgents().then(');
assert.ok(mountAt > 0 && loadAt > mountAt, 'remembered composer mounts before the agent list request');
assert.match(desktop, /ui\.agentsLoaded = true/, 'live decisions start only after the list has loaded');

// One icon size in the rail: header buttons, Prom Bot and nav items are all 16px.
const themes = read('web-ui/src/styles/themes.css');
assert.match(themes, /\.sidebar-header-btn svg \{\s*width: 16px;\s*height: 16px;/);
assert.match(themes, /:is\(\.nav-item, \.more-popover-item, \.new-chat\) \.nav-icon svg,[^{]*\{\s*width: 16px !important;\s*height: 16px !important;/);
const promBot = read('web-ui/src/prom-bot.js');
assert.match(promBot, /#\$\{PROM_BOT_BUTTON_ID\} svg \{ width: 16px; height: 16px; \}/, 'Prom Bot toggle renders at the rail size');
assert.doesNotMatch(promBot, /#\$\{PROM_BOT_BUTTON_ID\} svg \{ width: 20px/, 'no upscaled robot glyph');

console.log('desktop first-paint checks passed');

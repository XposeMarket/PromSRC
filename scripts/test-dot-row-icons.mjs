// Dot-row icons ("More" / overflow ellipsis) must read as three separate dots.
// Dec 2026: the desktop sidebar "More" icon drew filled r=1.2 circles that ALSO got a
// 1.8 stroke, so each dot painted 2.1 units out from its center while the centers were
// only 4 apart: the dots touched and looked hand-drawn (called out publicly on X).
// This scans every inline SVG in index.html and web-ui/src for a row of 3+ circles on
// one line and checks the painted gap between neighbors (radius + half the stroke when
// a stroke paints) is at least 35% of the spacing, the ratio a standard ellipsis
// icon uses (Lucide's is 3/7 = 43%).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const files = [path.join(root, 'web-ui', 'index.html')];
(function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (/\.(js|html)$/.test(ent.name) && !/\.min\.js$/.test(ent.name)) files.push(p);
  }
})(path.join(root, 'web-ui', 'src'));

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? m[1] : null;
};
const MIN_GAP_RATIO = 0.35;
let rows = 0;
const failures = [];
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  for (const svg of text.match(/<svg\b[^>]*>[\s\S]*?<\/svg>/g) || []) {
    const open = svg.match(/<svg\b[^>]*>/)[0];
    const svgStroke = attr(open, 'stroke');
    const svgWidth = Number(attr(open, 'stroke-width') || 1);
    const circles = (svg.match(/<circle\b[^>]*>/g) || []).map((tag) => {
      const stroke = attr(tag, 'stroke') ?? svgStroke;
      const paints = stroke != null && stroke !== 'none';
      const sw = Number(attr(tag, 'stroke-width') || svgWidth);
      return { cx: Number(attr(tag, 'cx')), cy: Number(attr(tag, 'cy')), r: Number(attr(tag, 'r')), paint: paints ? sw / 2 : 0 };
    }).filter((c) => [c.cx, c.cy, c.r].every(Number.isFinite));
    const byRow = new Map();
    for (const c of circles) byRow.set(c.cy, [...(byRow.get(c.cy) || []), c]);
    for (const row of byRow.values()) {
      if (row.length < 3) continue;
      row.sort((a, b) => a.cx - b.cx);
      const same = row.every((c) => c.r === row[0].r);
      if (!same || row[0].r > 3) continue; // a row of equal small dots only
      rows += 1;
      for (let i = 1; i < row.length; i++) {
        const pitch = row[i].cx - row[i - 1].cx;
        const gap = pitch - (row[i].r + row[i].paint) - (row[i - 1].r + row[i - 1].paint);
        if (gap / pitch < MIN_GAP_RATIO) {
          failures.push(`${path.relative(root, file)}: dots at cx ${row[i - 1].cx}/${row[i].cx} paint a ${gap.toFixed(2)} gap on a ${pitch} pitch (${(gap / pitch * 100).toFixed(0)}% < ${MIN_GAP_RATIO * 100}%)`);
        }
      }
    }
  }
}
assert.ok(rows >= 2, `expected to find the dot-row icons (desktop More + mobile dots), found ${rows}`);
assert.deepEqual(failures, [], `dot-row icons whose dots touch:\n${failures.join('\n')}`);
console.log(`dot-row icons (${rows} rows checked, dots never touch): OK`);

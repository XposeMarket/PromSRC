import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractMemoryClaims } from './claim-extractor';
import { consolidateMemory, reviewMemoryClaim } from './runner';
import { readConsolidationStore, writeConsolidationStore } from './store';

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-evidence-'));
try {
  const dir = path.join(ws, 'audit/chats/sessions'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'background_bg_fixture.md'), '## Assistant\nCorrection: the fixture notebook is a different color.\nUser preference: proposed notebook color is amber.');
  const rows = extractMemoryClaims(ws);
  assert.equal(rows.some(c => c.type === 'user_correction'), false);
  assert.equal(rows.find(c => c.type === 'preference')?.authority, 'raw_evidence');
  const proposed = consolidateMemory(ws).claims[0]; assert.ok(proposed);
  const store = readConsolidationStore(ws);
  const old = { ...proposed, id: 'claim_1111111111111111', type: 'user_correction' as const, authority: 'user_correction', confidence: 0.94 };
  store.claims[old.id] = old; writeConsolidationStore(ws, store);
  assert.equal(consolidateMemory(ws, { autoAccept: true }).accepted, 0, 'no promotion of an unverified legacy proposal');
  assert.notEqual(readConsolidationStore(ws).claims[old.id].status, 'accepted');
  assert.equal(reviewMemoryClaim(ws, proposed.id, 'accept').ok, true, 'explicit review still works');
  console.log('claim evidence regression passed');
} finally { fs.rmSync(ws, { recursive: true, force: true }); }

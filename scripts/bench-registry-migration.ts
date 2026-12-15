// Run with tsx. Real store, synthetic data only. No gateway or user registry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createResourceStore } from '../src/gateway/resources/resource-store.js';
const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-bench-'));
try {
  const registry = path.join(rootDir, 'registry.json');
  const resources = Array.from({length: 7500}, (_, i) => ({ id: `res_bench${String(i).padStart(10,'0')}`, kind: 'link', title: 'Synthetic', locator: {type:'url',url:`https://example.org/${i}`}, metadata: {note:'a '.repeat(1940)} }));
  fs.writeFileSync(registry, JSON.stringify({schemaVersion:1, resources, versions:[], links:[], provenance:[]}));
  const bytes = fs.statSync(registry).size;
  const stores = [0,1].map(i => createResourceStore({rootDir, workspacePath:path.join(rootDir,`w${i}`)}));
  let scans = 0, scrubMs = 0;
  for (const store of stores) {
    const original = store.sanitizePersistedState.bind(store);
    store.sanitizePersistedState = () => { const start = performance.now(); scans++; try { return original(); } finally { scrubMs += performance.now()-start; } };
  }
  const ms = Array.from({length:6}, (_, i) => {
    const store = stores[i%2], start = performance.now();
    const result = store.migrateLegacyHistory(`agent_${i}`, [{content:`https://example.com/brief/${i}`,attachmentPreviews:[{name:'note',preview:'synthetic brief'}]}]);
    assert.equal(result.attached,2);
    store.flushSync();
    return Math.round(performance.now()-start);
  });
  const saved = JSON.parse(fs.readFileSync(registry,'utf8'));
  assert.equal(saved.links.length,12); assert.equal(saved.resources.length,7512);
  console.log({bytes, scans, scrubMs:Math.round(scrubMs), ms, warmTotalMs:ms.slice(1).reduce((a,b)=>a+b,0)});
} finally { fs.rmSync(rootDir,{recursive:true,force:true}); }

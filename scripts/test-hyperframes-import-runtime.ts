import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { importHyperframesComponent, listHyperframesCatalogItems } from '../src/gateway/creative/hyperframes-catalog';

async function test() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-runtime-'));
  const storage = { workspacePath: root, rootAbsPath: root, rootRelPath: '.', creativeDir: root };
  const original = https.get;
  try {
    let html = '', snippet = false;
    // Exercise the real importer and persistence. Only the external registry is replaced.
    https.get = ((url: string, cb: Function) => {
      const body = url.endsWith('/registry-item.json') ? JSON.stringify({ files: [{ path: 'fixture.html', type: snippet ? 'snippet' : 'composition' }] }) : html;
      cb(Object.assign(Readable.from([body]), { statusCode: 200 }));
      return new EventEmitter();
    }) as typeof original;
    for (const mode of ['template', 'animated-block', 'plain-block']) {
      snippet = mode !== 'template';
      const item = listHyperframesCatalogItems().find(x => x.importKind === (snippet ? 'block' : 'template'))!;
      html = snippet ? '<div id="fixture">example</div>' + (mode === 'animated-block' ? '<script>window.gsap.set("#fixture",{opacity:1})</script>' : '') : '<html data-composition-id="fixture"><head></head><body><main id="stage">test</main></body></html>';
      const result = await importHyperframesComponent(storage, item.id);
      const output = (result.template || result.block)!.html;
      assert.equal(result.importedAs, snippet ? 'block' : 'template');
      assert.equal(output.includes('data-runtime-source="hyperframes-core"'), mode !== 'plain-block');
      assert.match(output, /fixture/);
      console.log(mode, createHash('sha256').update(output).digest('hex'));
    }
    await assert.rejects(importHyperframesComponent(storage, 'not-an-item'), /Unknown HyperFrames component/);
  } finally {
    https.get = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
test().catch(e => { console.error(e.message); process.exitCode = 1; });

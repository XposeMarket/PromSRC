// In-app click-and-download through the real gateway function against a fake
// desktop-app RPC: a missing structured snapshot is denied before anything is
// created; an allowed export lands in the workspace with a "File saved"
// receipt; a final-action control is left for the user; refs are whole numbers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { runWithWorkspace } from '../src/tools/workspace-context.js';
import { browserClickAndDownload } from '../src/gateway/browser-tools.js';
import { upsertInHouseSession } from '../src/gateway/browser/inhouse-sessions.js';
import { rememberInAppSnapshotElements } from '../src/gateway/browser/sessions.js';

async function check() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-gateway-qa-'));
  let calls = 0, spool = '';
  const bodies: any[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === '/capabilities') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, result: { finalAction: { version: 1, strictRefs: true, opOnce: true, opStatus: true, scopedDialogs: true, identity: false } } }));
    }
    if (req.url !== '/click-download') { res.writeHead(404); return res.end(); }
    calls++; bodies.push(body); spool = path.join(os.tmpdir(), body.spool);
    fs.writeFileSync(path.join(spool, 'payload'), 'expected');
    res.end(JSON.stringify({ ok: true, result: { filename: 'report.txt' } }));
  });
  const tmpSpools = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('prom-download-')).length;
  try {
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const addr = server.address(); assert.ok(addr && typeof addr !== 'string');
    process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL = `http://127.0.0.1:${addr.port}`;
    process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN = 'synthetic';
    delete process.env.PROMETHEUS_FINAL_ACTION_GATE;
    upsertInHouseSession('main', { profile: 'main', activeTabId: 't1' } as any);
    await runWithWorkspace(workspace, async () => {
      // Missing structured snapshot: denied before any spool or request.
      const spoolsBefore = tmpSpools();
      assert.match(await browserClickAndDownload('main', 1), /^ERROR: STALE \(observe again\): @1 is not in the browser snapshot rows you were shown/);
      assert.equal(calls, 0);
      assert.equal(tmpSpools(), spoolsBefore, 'no spool directory was created');
      // Allowed export.
      rememberInAppSnapshotElements('main', { tabId: 't1', url: 'http://127.0.0.1/reports', elements: [
        { ref: 1, role: 'button', name: 'Export report', isInput: false },
        { ref: 2, role: 'button', name: 'Buy and download', isInput: false },
      ] });
      for (const filename of ['report.txt', 'report_1.txt']) {
        const result = await browserClickAndDownload('main', 1);
        assert.match(result, /^File saved: /, result);
        assert.ok(result.includes(`downloads/${filename} (8 bytes)`), result);
        assert.equal(fs.readFileSync(path.join(workspace, 'downloads', filename), 'utf8'), 'expected');
        assert.equal(fs.existsSync(spool), false);
      }
      assert.match(String(bodies[0].opId), /^op_/, 'its own operation id');
      assert.deepEqual(bodies[0].expect.targets, [{ ref: 1, role: 'button', name: 'Export report', isInput: false, frame: '' }]);
      // A final-action control is left for the user; a bad ref never reaches the desktop app.
      assert.match(await browserClickAndDownload('main', 2), /^ERROR: BLOCKED \(manual only\): Prometheus stopped at button "Buy and download"/);
      assert.match(await browserClickAndDownload('main', 1.5), /^ERROR: UNSUPPORTED FORM: ref must be a whole number/);
      assert.match(await browserClickAndDownload('main', 1, { output_dir: '..' }), /^ERROR/);
      assert.equal(calls, 2);
    });
    console.log('PASS real gateway action: missing-snapshot denial, workspace bytes, "File saved" receipt, collision, cleanup, protected control manual, strict ref, rejected outside directory before click.');
  } finally { server.close(); fs.rmSync(workspace, { recursive: true, force: true }); }
}
check().catch(e => { console.error(e); process.exitCode = 1; });

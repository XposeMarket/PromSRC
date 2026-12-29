import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// This telemetry log had no limit and reached 1.3 GB on one computer.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-log-'));
process.env.PROMETHEUS_DATA_DIR = root;

async function main(): Promise<void> {
  const { appendRuntimePromptManifest } = require('./prompt-manifest') as typeof import('./prompt-manifest');
  const { getConfig } = require('../config/config') as typeof import('../config/config');
  const file = path.join(getConfig().getConfigDir(), 'prompt-manifests.jsonl');
  assert.ok(path.resolve(file).startsWith(path.resolve(root)), 'the test must not touch a real log');
  const manifest = (id: string): any => ({ id, instructionResolution: { decisions: [] }, stage4InstructionRouting: { decisions: [] } });
  const settle = async (ready: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  const text = (): string => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

  appendRuntimePromptManifest(manifest('first'));
  await settle(() => text().includes('"first"'));
  appendRuntimePromptManifest(manifest('second'));
  await settle(() => text().includes('"second"'));
  assert.equal(text().trim().split('\n').length, 2, 'a small log is only appended to');
  assert.equal(fs.existsSync(`${file}.1`), false);

  fs.truncateSync(file, 129 * 1024 * 1024);
  appendRuntimePromptManifest(manifest('third'));
  await settle(() => fs.existsSync(`${file}.1`) && fs.statSync(file).size < 10_000);
  assert.ok(fs.existsSync(`${file}.1`), 'a full log is set aside');
  assert.match(text(), /"third"/);
  assert.equal(text().trim().split('\n').length, 1);
  console.log('PASS the prompt manifest log is capped');
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => fs.rmSync(root, { recursive: true, force: true }));

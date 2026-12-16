// Regression entry points only. Gateway modules may bind data paths on import.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-test-env-'));
process.env.PROMETHEUS_DATA_DIR = sandbox;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(sandbox, 'workspace');
process.env.PROMETHEUS_REQUIRE_ACCOUNT = '0';
process.once('exit', () => {
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* Windows may still hold a native SQLite handle. */
  }
});

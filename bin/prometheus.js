#!/usr/bin/env node
const { spawnSync } = require('child_process');
const path = require('path');
const root = path.join(__dirname, '..');
const entry = path.join(root, 'src', 'cli', 'index.ts');
const result = spawnSync(process.execPath, [require.resolve('tsx/cli'), entry, ...process.argv.slice(2)], {
  stdio: 'inherit',
  cwd: root,
  env: { ...process.env, PROMETHEUS_CLI_INVOKING_DIR: process.cwd() },
});

if (result.error) {
  console.error('[prom] Failed to launch:', result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);

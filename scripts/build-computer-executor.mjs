#!/usr/bin/env node
// Bundles the program another computer runs (src/gateway/computers/executor-cli.ts) into one file.
// The gateway serves it to a computer that is joining, so it must not need node_modules.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function buildComputerExecutor(outfile = path.join(root, 'dist', 'gateway', 'computers', 'executor-bundle.cjs')) {
  await build({
    entryPoints: [path.join(root, 'src', 'gateway', 'computers', 'executor-cli.ts')], outfile, absWorkingDir: root,
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', legalComments: 'none', logLevel: 'warning',
    // Optional native speedups for ws. It works without them.
    external: ['bufferutil', 'utf-8-validate'],
  });
  return outfile;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await buildComputerExecutor();

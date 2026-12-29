import fs from 'node:fs';
import { inspectGate, loadManifest } from './run-regressions.mjs';

const paths = fs.readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
console.log(JSON.stringify(inspectGate(loadManifest(), paths, process.argv[3])));

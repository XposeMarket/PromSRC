'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { dependencies } = require('./package.json');
const version = dependencies['onnxruntime-node'];
const modules = path.join(__dirname, 'node_modules');
const native = 'bin/napi-v6/darwin/x64';

function isIntelMac(platform = process.platform, arch = process.arch) {
  return platform === 'darwin' && arch === 'x64';
}

// A one-element ONNX Identity graph, opset 13, float[1] -> float[1]. This
// exercises actual CPU inference, not just dlopen or a JS Tensor constructor.
async function infer(ort) {
  const graph = Buffer.from('08083a370a100a015812015922084964656e746974791201675a0f0a0158120a0a08080112040a020801620f0a0159120a0a08080112040a0208014202100d', 'hex');
  const session = await ort.InferenceSession.create(graph, {
    executionProviders: ['cpu'], intraOpNumThreads: 1, interOpNumThreads: 1,
  });
  try {
    const { Y } = await session.run({ X: new ort.Tensor('float32', Float32Array.of(42), [1]) });
    if (Y.data[0] !== 42) throw new Error('Unexpected ONNX CPU result');
  } finally { await session.release(); }
}

function probe(node, moduleDir) {
  const script = `
    const ort = require(process.argv[1]);
    if (process.platform !== 'darwin' || process.arch !== 'x64' ||
        ort.env.versions.common !== process.argv[2] || ort.env.versions.node !== process.argv[2]) {
      throw new Error('Intel ONNX runtime or architecture mismatch');
    }
    (${infer.toString()})(ort).then(() => console.log('intel-cpu-ok'), e => {console.error(e);process.exitCode=1});
  `;
  const output = execFileSync(node, ['-e', script, moduleDir, version], { encoding: 'utf8', timeout: 30000 });
  if (!output.split(/\r?\n/).includes('intel-cpu-ok')) throw new Error('ONNX CPU check did not finish');
}

function install() {
  if (!isIntelMac()) return;
  execFileSync('npm', ['ci', '--prefix', __dirname, '--workspaces=false', '--ignore-scripts',
    '--no-fund', '--no-audit', '--prefer-offline'], { cwd: __dirname, stdio: 'inherit', timeout: 180000 });
  probe(process.execPath, path.join(modules, 'onnxruntime-node'));
  console.log(`[intel-mac-onnx] ${version} CPU inference passed`);
}

// Only replace the module inside the unpacked output. Never rewrite the checkout
// or splice a different native library into the current JS bindings. Keep the
// matching common package private so unrelated consumers retain their version.
function stage(resources) {
  if (!isIntelMac()) throw new Error('Intel Mac packaging requires a native x64 runner');
  const base = fs.realpathSync(resources);
  if (path.basename(base) !== 'Resources' || path.basename(path.dirname(base)) !== 'Contents') {
    throw new Error('Expected an unpacked macOS Contents/Resources directory');
  }
  const app = path.join(base, 'app');
  const target = path.join(app, 'node_modules', 'onnxruntime-node');
  if (fs.realpathSync(target) !== target || JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')).prometheusBuild !== 'public') {
    throw new Error('Expected a public, non-symlinked app module directory');
  }
  const temp = fs.mkdtempSync(path.join(path.dirname(target), '.intel-onnx-'));
  try {
    for (const pkg of ['onnxruntime-node', 'onnxruntime-common']) {
      const dest = pkg === 'onnxruntime-node' ? temp : path.join(temp, 'node_modules', pkg);
      const files = ['package.json', 'README.md', 'dist'];
      if (pkg === 'onnxruntime-node') files.push(native);
      for (const file of files) fs.cpSync(path.join(modules, pkg, file), path.join(dest, file), { recursive: true });
    }
    probe(path.join(base, 'node', 'node'), temp);
    fs.rmSync(target, { recursive: true });
    fs.renameSync(temp, target);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  console.log(`[intel-mac-onnx] Staged matched ${version} JS, common, binding and dylib; bundled Node CPU check passed`);
}

module.exports = { isIntelMac, install, stage, infer };
if (require.main === module) install();

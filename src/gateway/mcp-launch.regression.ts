import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCPManager } from './mcp-manager.js';
import { resolveStdioLaunch } from './mcp-launch.js';

async function main() {
  const dir = fs.mkdtempSync(join(tmpdir(), 'mcp-launch-'));
  const manager = new MCPManager(dir);
  try {
    for (const name of ['cmd.exe', 'powershell', 'powershell.ps1', 'bad&name/npx.cmd']) {
      assert.equal(MCPManager.validateStdioCommand(name).valid, false);
    }
    if (process.platform === 'win32') {
      const bin = join(dir, 'bin');
      const npm = join(bin, 'node_modules/npm/bin');
      fs.mkdirSync(npm, { recursive: true });
      const entry = join(npm, 'npx-cli.js');
      fs.writeFileSync(entry, '');
      fs.writeFileSync(join(npm, 'npm-prefix.js'), '');
      const shim = join(bin, 'npx.cmd');
      fs.writeFileSync(shim, '"%~dp0/node_modules/npm/bin/npm-prefix.js"\n"%dp0%/node_modules/npm/bin/npx-cli.js"');
      for (const name of ['npx', 'npx.cmd', shim]) {
        assert.ok(MCPManager.validateStdioCommand(name).valid);
        const launch = resolveStdioLaunch(name, { PATH: bin });
        assert.equal(launch.command, process.execPath);
        assert.deepEqual(launch.args, [entry]);
      }
      fs.writeFileSync(join(dir, 'outside.js'), '');
      fs.writeFileSync(shim, '"%dp0%/../outside.js"');
      assert.throws(() => resolveStdioLaunch('npx', { PATH: bin }), /not found on PATH/);
      fs.writeFileSync(join(bin, 'cmd.exe'), '');
      fs.writeFileSync(shim, '"%dp0%/cmd.exe"');
      assert.throws(() => resolveStdioLaunch(shim, {}));
      fs.writeFileSync(join(bin, 'npx.exe'), '');
      assert.equal(resolveStdioLaunch('npx', { PATH: bin }).command, join(bin, 'npx.exe'));
    } else assert.deepEqual(resolveStdioLaunch('npx', {}), { command: 'npx', args: [] });

    const script = join(dir, 'slow.cjs');
    fs.writeFileSync(script, `
      require('fs').appendFileSync(process.argv[2], 'x');
      require('readline').createInterface({input: process.stdin}).on('line', line => {
        const {id, method} = JSON.parse(line);
        if (!id) return;
        const result = method === 'initialize' ? {} : {tools: [{name:'ready'}]};
        setTimeout(() => console.log(JSON.stringify({jsonrpc:'2.0', id, result})), method === 'initialize' ? 20000 : 0);
      });`);
    const cfg = { id: 'slow', name: 'Slow', enabled: true, transport: 'stdio' as const, command: 'node', args: [script, join(dir, 'slow'), '& private'] };
    assert.equal(MCPManager.normalizeConfig({ ...cfg, startupTimeoutSec: 700 })?.startupTimeoutSec, 600);
    manager.upsertConfig(cfg);
    manager.upsertConfig({ ...cfg, id: 'short', startupTimeoutSec: 1, args: [script, join(dir, 'short'), '& private'] });
    assert.equal(manager.getConfigs()[1].startupTimeoutSec, 5);
    const [slow, short] = await Promise.all([manager.connect('slow'), manager.connect('short')]);
    assert.ok(slow.success, slow.error);
    assert.equal(slow.tools?.length, 1);
    assert.equal(short.success, false);
    assert.match(short.error || '', /Connection timeout \(10s on retry\)\nStarted:/);
    assert.doesNotMatch(short.error || '', /private/);
    assert.equal(fs.readFileSync(join(dir, 'short'), 'utf8'), 'xx');
    assert.equal(fs.readFileSync(join(dir, 'slow'), 'utf8'), 'x');
    assert.match(fs.readFileSync(join(process.cwd(), 'src/gateway/mcp-manager.ts'), 'utf8'), /spawn\(launch\.command,[^;]*shell: false/);
  } finally {
    await manager.disconnectAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

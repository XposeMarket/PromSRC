import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { externalAgentEnv } from './child-env';
import { isStdinVaultKeyMode } from '../../security/vault-key-bootstrap';

const managed = { ...process.env, PROMETHEUS_ELECTRON_MANAGED: '1' };
delete (managed as any).PROMETHEUS_VAULT_KEY_STDIN;

/** Loads the vault key module in a child whose stdin stays open and silent, like an agent's shell. */
function loadsWithin(env: any, ms: number): Promise<boolean> {
  const script = `require(${JSON.stringify(path.resolve(__dirname, '../../security/vault-key-bootstrap.ts'))}); process.stdout.write('loaded'); process.exit(0)`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], { env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    let out = '';
    const timer = setTimeout(() => child.kill(), ms);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', reject);
    child.on('exit', () => { clearTimeout(timer); resolve(out.includes('loaded')); });
  });
}

async function main() {
  // The gateway and its workers still take the key from stdin.
  assert.equal(isStdinVaultKeyMode(managed), true);
  assert.equal(isStdinVaultKeyMode({ PROMETHEUS_VAULT_KEY_STDIN: '1' }), true);
  assert.equal(isStdinVaultKeyMode({}), false);
  // An agent keeps the rest of the environment, without the wait.
  const env = externalAgentEnv({ ...managed, KEEP: 'yes' });
  assert.equal(env.KEEP, 'yes');
  assert.equal(env.PROMETHEUS_ELECTRON_MANAGED, '1');
  assert.equal(isStdinVaultKeyMode(env as any), false);
  const [agent, gateway] = await Promise.all([loadsWithin(env, 30_000), loadsWithin(managed, 8_000)]);
  assert.equal(agent, true, 'a script in an agent shell must not wait for a key');
  assert.equal(gateway, false, 'the managed gateway does wait for its key');
  console.log('external agent env regression: ok');
}
main().catch((error) => { console.error(error); process.exit(1); });

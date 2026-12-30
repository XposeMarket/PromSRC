/**
 * Environment for a coding agent Prometheus launches. The desktop gateway runs with
 * PROMETHEUS_ELECTRON_MANAGED=1, which makes any process that loads the vault wait for the master
 * key on stdin. The agent's own shells inherit that, but nobody sends them a key: a Prometheus
 * test or script run there hung until its timeout. "0" turns that wait off.
 */
export function externalAgentEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return { ...env, PROMETHEUS_VAULT_KEY_STDIN: '0' };
}

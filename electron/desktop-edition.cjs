'use strict';

// A distribution identity is NOT an updater preference. The installed public app
// can still opt into its existing beta feed. Side-by-side previews are immutable.
const path = require('node:path');
const EDITIONS = Object.freeze({
  stable: Object.freeze({ id: 'com.prometheus.desktop', name: 'Prometheus' }),
  beta: Object.freeze({ id: 'com.prometheus.desktop.beta', name: 'Prometheus Beta' }),
  dev: Object.freeze({ id: 'com.prometheus.desktop.dev', name: 'Prometheus Dev' }),
});

function desktopEdition({ packaged, metadata, env, appData }) {
  // Never let a shell variable remap an installed preview onto the real profile.
  const channel = packaged ? (metadata.prometheusEdition ?? 'stable') : (env.PROMETHEUS_SOURCE_EDITION ?? 'stable');
  if (typeof channel !== 'string' || !Object.hasOwn(EDITIONS, channel)) {
    throw new Error('Unknown Prometheus desktop edition; refusing to open a profile.');
  }
  const { id, name } = EDITIONS[channel];
  const isolated = channel !== 'stable';
  const override = isolated ? '' : String(env.PROMETHEUS_ELECTRON_DATA_DIR || env.PROMETHEUS_INSTANCE_DATA_DIR || '').trim();
  const root = override ? path.resolve(override) : path.join(appData, name);
  return Object.freeze({ channel, id, name, root, isolated, customProfile: !!override || isolated });
}

function isolatePreviewEnvironment(edition, env) {
  if (!edition.isolated) return;
  // A preview may be launched from a shell owned by another gateway. Do not
  // inherit its pinned listener, migration source, browser profile or workspace.
  for (const key of [
    'GATEWAY_PORT', 'PROMETHEUS_GATEWAY_PORT', 'PROMETHEUS_GATEWAY_PUBLIC_PORT',
    'PROMETHEUS_GATEWAY_INTERNAL_PORT', 'PROMETHEUS_GATEWAY_PORT_PRECHECK',
    'PROMETHEUS_INSTANCE_DATA_DIR', 'PROMETHEUS_RUNTIME_DIR', 'PROMETHEUS_STORAGE_LAYOUT',
    'PROMETHEUS_STORAGE_MIGRATION_AUTO', 'PROMETHEUS_CONFIG_DIR', 'PROMETHEUS_CONFIG_PATH',
    'PROMETHEUS_APP_ROOT', 'PROMETHEUS_ELECTRON_BROWSER_RPC_URL', 'PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN',
  ]) delete env[key];
  Object.assign(env, {
    PROMETHEUS_ELECTRON_DATA_DIR: edition.root,
    PROMETHEUS_APP_DATA_DIR: edition.root,
    PROMETHEUS_DATA_DIR: edition.root,
    PROMETHEUS_WORKSPACE_DIR: path.join(edition.root, 'workspace'),
    PROMETHEUS_DISABLE_UPDATE_CHECK: '1',
  });
}

module.exports = { EDITIONS, desktopEdition, isolatePreviewEnvironment };

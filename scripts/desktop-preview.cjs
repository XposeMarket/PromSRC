'use strict';

// Explicit config for --dir only. Never publish or generate an update feed from
// CI previews. Keep the exact same distribution exclusions and native ABI as public.
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { EDITIONS } = require('../electron/desktop-edition.cjs');
const root = path.join(__dirname, '..');
const channel = process.env.PREVIEW_EDITION;
if (!['dev', 'beta'].includes(channel)) throw new Error('PREVIEW_EDITION must be dev or beta');
const sha = process.env.GITHUB_SHA;
if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new Error('Expected a full Git commit SHA');
const base = yaml.load(fs.readFileSync(path.join(root, 'electron-builder-public.yml'), 'utf8'));
if (base.asar !== false || base.npmRebuild !== false || base.extraMetadata?.prometheusBuild !== 'public') {
  throw new Error('Review desktop preview layout before changing the public package contract');
}
const { name, id } = EDITIONS[channel];
module.exports = {
  ...base,
  appId: id,
  productName: name,
  extraMetadata: {
    ...base.extraMetadata,
    name: `prometheus-${channel}`,
    productName: name,
    prometheusEdition: channel,
    prometheusRevision: sha,
  },
  directories: { ...base.directories, output: `release-preview/${channel}` },
  publish: null,
  mac: { ...base.mac, target: 'dir', identity: null, forceCodeSigning: false, notarize: false },
  win: { ...base.win, target: 'dir' },
  nsis: { ...base.nsis, shortcutName: name },
};

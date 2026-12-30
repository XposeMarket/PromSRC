'use strict';
// Pauses every desktop_* tool in the gateway while the owner types a plugin key in
// the protected form (gateway side: src/security/secure-access-consent.ts). The
// report is signed with the per-launch owner token. No form opens if the gateway
// does not accept it, or while Chromium remote debugging is enabled.
const crypto = require('crypto');

function createProtectedEntryLock({ app, ownerToken, getGatewayUrl }) {
  const key = crypto.createHmac('sha256', ownerToken).update('prometheus-owner-consent-v1').digest();
  const supported = () => !app.commandLine.hasSwitch('remote-debugging-port') && !app.commandLine.hasSwitch('remote-debugging-pipe');
  let open = false;
  let lastTs = 0;

  async function report(active) {
    const ts = Math.max(Date.now(), lastTs + 1); lastTs = ts;
    const mac = crypto.createHmac('sha256', key).update(`lock|${active ? 1 : 0}|${ts}`).digest('hex');
    try {
      const res = await fetch(`${getGatewayUrl()}/api/owner-consent/lock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ active, ts, mac }) });
      return res.ok;
    } catch { return false; }
  }

  return async function withDesktopToolsPaused(fn) {
    if (open) throw new Error('Another protected form is already open.');
    open = true;
    try {
      if (!supported() || !(await report(true))) throw new Error('Protected entry unavailable.');
      try { return await fn(); } finally { await report(false); }
    } finally { open = false; }
  };
}

module.exports = { createProtectedEntryLock };

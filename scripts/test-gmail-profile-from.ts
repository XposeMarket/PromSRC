import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initConnectorRegistry, getConnector } from '../src/integrations/connector-registry.js';
import { buildConnectorOAuthBridges } from '../src/connections/connector-oauth-bridges.js';
import type { GmailConnector } from '../src/integrations/connectors/gmail.js';

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-profile-'));
  const original = globalThis.fetch;
  let emailAddress: string | undefined = 'selected@example.org';
  const sent: string[] = [];
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/users/me/profile')) return Response.json({emailAddress, messagesTotal: 4});
      assert.equal(String(url), 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
      assert.equal(init?.method, 'POST');
      sent.push(Buffer.from(JSON.parse(String(init.body)).raw, 'base64url').toString().split('\r\n\r\n')[0]);
      return Response.json({id: 'mock', threadId: 'thread'});
    };
    initConnectorRegistry(dir);
    const gmail = getConnector('gmail') as GmailConnector;
    Object.assign(gmail, { getValidAccessToken: async () => 'mock', isConnected: () => true });
    const verified = await buildConnectorOAuthBridges().gmail.verify!();
    assert.equal(verified.account?.email, emailAddress);
    for (const address of ['selected@example.org', 'other@example.org']) {
      emailAddress = address;
      await gmail.sendEmail('to@example.org', 'Test', 'Body');
      assert.deepEqual(sent.at(-1)?.split('\r\n').filter(h => /^From:/i.test(h)), [`From: ${address}`]);
    }
    for (emailAddress of [undefined, ' ', 'a@example.org\r\nCc: b@example.org']) {
      await assert.rejects(gmail.sendEmail('to@example.org', 'Test', 'Body'), /sender address/);
    }
    assert.equal(sent.length, 2);
    console.log('PASS Gmail verification, sender selection and no POST on missing/invalid profile');
  } finally {
    globalThis.fetch = original;
    rmSync(dir, {recursive:true, force:true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

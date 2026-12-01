import assert from 'node:assert/strict';
import { prepareRestProfile, probeTarget, type RestProfile } from './definition.js';
import { verifyRestProfile, type BoundProbe } from './verification.js';

const fal: RestProfile = { version: 1, id: 'fal', aliases: ['fal.ai'], docs: 'https://fal.ai/docs/platform-apis/v1/models/pricing', origin: 'https://api.fal.ai', auth: 'Key',
  probe: { path: '/v1/models/pricing', query: [{ name: 'endpoint_id', value: 'fal-ai/flux/dev' }], arrayField: 'prices', itemId: 'endpoint_id', matchId: 'fal-ai/flux/dev' } };
const deepgram: RestProfile = { version: 1, id: 'deepgram', aliases: [], docs: 'https://developers.deepgram.com/reference/manage/projects/list', origin: 'https://api.deepgram.com', auth: 'Token',
  probe: { path: '/v1/projects', query: [], arrayField: 'projects', itemId: 'project_id' } };

const prepared = (p: unknown) => prepareRestProfile(p, []);
function testDrafts() {
  assert.equal(prepared(fal).toolName, 'connector_fal_api_request');
  assert.equal(probeTarget(fal), 'https://api.fal.ai/v1/models/pricing?endpoint_id=fal-ai%2Fflux%2Fdev');
  const aliases = ['fal.ai', 'fal api'];
  assert.equal(prepared({ ...fal, aliases }).digest, prepared({ ...fal, aliases: [...aliases].reverse() }).digest);
  const base = prepared(fal);
  for (const other of [{ ...fal, auth: 'Bearer' }, deepgram, { ...fal, origin: 'https://other.example.com' }, { ...fal, probe: { ...fal.probe, path: '/other' } }]) assert.notEqual(prepared(other).digest, base.digest);
  for (const extra of ['headers', 'key', 'credentialRef', 'entrypoint', 'approvedDigest', 'officialSource', 'tools', 'script']) {
    assert.throws(() => prepared({ ...fal, [extra]: 'not-from-draft' }), /^Error: INVALID_REST_PROFILE$/);
  }
  for (const origin of ['http://api.example.com', 'https://example.com:444', 'https://example.com/x', 'https://example.com?', 'https://example.com#x', 'https://a:b@example.com', 'https://localhost', 'https://a.internal', 'https://127.0.0.1']) {
    assert.throws(() => prepared({ ...fal, origin }), /INVALID_REST_PROFILE/);
  }
  for (const path of ['//other.example.com/read', '/a/../b', '/a%2fb', '/a?q=x', '/a#b', '/a\\b']) assert.throws(() => prepared({ ...fal, probe: { ...fal.probe, path } }), /INVALID_REST_PROFILE/);
  for (const name of ['api_key', 'accessToken', 'Authorization', 'client_secret']) assert.throws(() => prepared({ ...fal, probe: { ...fal.probe, query: [{ name, value: 'fixture' }] } }), /INVALID_REST_PROFILE/);
  assert.throws(() => prepareRestProfile(fal, ['FAL-AI']), /ID_CONFLICT/);
  assert.throws(() => prepared({ ...fal, aliases: ['f.a.l'] }), /ID_CONFLICT/);
  assert.throws(() => prepared({ ...fal, probe: { ...fal.probe, query: [{ name: 'x', value: 'one' }, { name: 'X', value: 'two' }] } }), /INVALID_REST_PROFILE/);
  assert.throws(() => prepared({ ...fal, probe: { ...fal.probe, method: 'POST' } }), /INVALID_REST_PROFILE/);
}

type Reply = Awaited<ReturnType<BoundProbe['read']>>;
async function check(p: RestProfile, anon: Reply, account: Reply | Error, expected: string, legs: string[], digest = prepared(p).digest) {
  const calls: string[] = [];
  const result = await verifyRestProfile(p, { approvedDigest: digest, async read(target, leg) {
    assert.equal(target, probeTarget(p)); calls.push(leg);
    if (leg === 'anonymous') return anon;
    if (account instanceof Error) throw account;
    return account;
  } });
  assert.deepEqual(calls, legs); assert.equal(result, expected);
}
async function main() {
  testDrafts();
  const denied = { status: 401 }; const both = ['anonymous', 'account'];
  for (const p of [fal, deepgram]) {
    const valid = { status: 200, contentType: 'application/json; charset=UTF-8', json: { [p.probe.arrayField]: [{ [p.probe.itemId]: p.probe.matchId || 'project-one' }] } };
    await check(p, denied, valid, 'private_read_ok', both);
    for (const s of [200, 301, 403, 404]) await check(p, { status: s }, valid, 'public_or_inconclusive', ['anonymous']);
    await check(p, { status: 429 }, valid, 'rate_limited', ['anonymous']);
    await check(p, { status: 503 }, valid, 'service_unavailable', ['anonymous']);
    await check(p, denied, { status: 401 }, 'incorrect_key', both);
    await check(p, denied, { status: 403 }, 'insufficient_scope', both);
    await check(p, denied, { status: 429 }, 'rate_limited', both);
    await check(p, denied, { status: 502 }, 'service_unavailable', both);
    await check(p, denied, { ...valid, contentType: 'text/html' }, 'unexpected_response', both);
    await check(p, denied, { ...valid, json: { error: 'body must not enter receipt' } }, 'unexpected_response', both);
    await check(p, denied, { ...valid, json: { [p.probe.arrayField]: [null] } }, 'unexpected_response', both);
    await check(p, denied, new Error('opaque upstream payload'), 'service_unavailable', both);
    await check(p, denied, valid, 'approval_mismatch', [], 'stale');
  }
  await check(fal, denied, { status: 200, contentType: 'application/json', json: { prices: [{ endpoint_id: 'wrong-model' }] } }, 'unexpected_response', both);
  console.log('PASS: profile admission, identity, revision and two-service verification matrix (in-memory only; no account connected).');
}
main().catch(err => { console.error(err); process.exitCode = 1; });

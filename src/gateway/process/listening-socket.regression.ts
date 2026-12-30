import assert from 'node:assert/strict';
import net from 'node:net';
import { parseListeningSocket, portAccepts, probeListeningSocket, waitForPort } from './listening-socket';

const port = 17417;
const win = '  TCP    0.0.0.0:17417   127.0.0.1:4000   ESTABLISHED  82\r\n' +
  '  TCP    [::1]:17417     [::]:0   LISTENING  73\r\n';
const expected = { LocalAddress: '::1', LocalPort: port, OwningProcess: 73 };
assert.deepEqual(parseListeningSocket(win, port, true), expected);
assert.deepEqual(parseListeningSocket('p80\nf5\nn*:1741\np73\nf7\nn[::1]:17417\n', port, false), expected);
assert.deepEqual(parseListeningSocket('p42\nf4\nn*:17417\n', port, false),
  { LocalAddress: '*', LocalPort: port, OwningProcess: 42 });
for (const text of ['', 'n*:17417', 'p0\nn*:17417', 'p54\nn127.0.0.1:4242->127.0.0.1:17417', 'p54\nn*:1741']) {
  assert.equal(parseListeningSocket(text, port, false), null);
}
void (async () => {
  for (const invalid of [0, -1, NaN, Infinity, 1.5, 65536]) assert.equal(await probeListeningSocket(invalid), null);
  // workspace_run start waits on this, so a server that binds late is ready for the next call.
  const server = net.createServer();
  const open = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
  assert.equal(await portAccepts(open), true);
  await new Promise((resolve) => server.close(resolve));
  const closedAt = Date.now();
  assert.equal(await portAccepts(open), false);
  console.log(`closed port answered in ${Date.now() - closedAt} ms`);
  const late = net.createServer();
  setTimeout(() => late.listen(open, '127.0.0.1'), 400);
  assert.equal(await waitForPort(open, () => false), 'listening');
  await new Promise((resolve) => late.close(resolve));
  assert.equal(await waitForPort(open, () => true), 'ended');
  assert.equal(await waitForPort(open, () => false, 0), 'timeout');
  console.log('PASS listening socket records, state filtering, PID matching, invalid ports');
})();

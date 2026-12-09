import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { syncHttpRequest } from '../src/services/syncHttpRequest.js';

test('stalled sync request times out and a later request can succeed', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/stall') return;
    if (req.url === '/trickle') {
      const timer = setInterval(() => res.write('x'), 10);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(syncHttpRequest(`${base}/stall`, {}, null, 50), /timed out/);
  await assert.rejects(syncHttpRequest(`${base}/trickle`, {}, null, 50));
  const response = await syncHttpRequest(`${base}/ok`, {}, null, 1000);
  assert.deepEqual(await response.json(), { ok: true });
});

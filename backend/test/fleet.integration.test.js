import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mysql from 'mysql2/promise';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { requireSyncKey } from '../src/middleware/auth.js';
import { ingestUncertainBatch } from '../src/services/uncertainArchiveSync.js';
import { authorizationScopeDigest } from '../src/services/acceptanceRecord.js';
import { forwardGatewayCommand } from '../src/services/gatewayCommandTransport.js';
import { verifyGatewayCommand } from '../src/services/gatewayCommandAuth.js';
import { prepareStation } from '../../deploy/prepare-station.mjs';

test('40 independent stations authenticate, persist and replay through loopback HTTP and disposable MySQL', {
  skip: process.env.REP_IOT_DISPOSABLE_MYSQL_PORT !== '49663'
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-fleet-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const opts = { host: '127.0.0.1', port: 49663, user: 'root', password: '' };
  const admin = await mysql.createConnection(opts);
  const [[server]] = await admin.query('SELECT @@datadir AS dir');
  assert.match(server.dir.replaceAll('\\', '/'), /\/build-check\/mysql-disposable\/$/i);
  const schema = 'fleet_test_' + randomBytes(8).toString('hex');
  await admin.query('CREATE DATABASE ' + schema);
  const pool = mysql.createPool({ ...opts, database: schema, connectionLimit: 8 });
  t.after(async () => { await pool.end(); await admin.query('DROP DATABASE ' + schema); await admin.end(); });
  for (const file of ['001_uncertain_pulse_events', '002_uncertain_clock_candidate', '005_uncertain_clock_evidence']) {
    await pool.query(await readFile(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8'));
  }
  const firmwareBuildId = 'a'.repeat(64);
  const image = Buffer.concat([Buffer.from([0xe9]), Buffer.from(firmwareBuildId)]);
  const bin = join(dir, 'fixture.bin');
  await writeFile(bin, image);
  process.env.FLEET_PROFILE_DIR = dir;
  t.after(() => { delete process.env.FLEET_PROFILE_DIR; });
  const app = express();
  app.use(express.json());
  app.post('/sync/uncertain-pulses', requireSyncKey, async (req, res) => {
    res.json(await ingestUncertainBatch(pool, req.body.events));
  });
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + listener.address().port + '/sync/uncertain-pulses';
  async function enroll(i) {
    const id = 'fixture-' + i;
    const spec = { machineId: id, controlUrl: 'https://pi-' + i + '.invalid', centralUrl: 'https://central.invalid',
      serialPort: '/dev/ttyUSB0', firmwareBuildId, firmwareSha256: createHash('sha256').update(image).digest('hex') };
    const stage = await prepareStation(spec, bin, dir);
    const profile = await readFile(join(stage, id + '.json'));
    await writeFile(join(dir, id + '.json'), profile, { flag: 'wx' });
    const env = await readFile(join(stage, 'edge.env.fragment'), 'utf8');
    const key = /^SYNC_API_KEY=(\w+)$/m.exec(env)[1];
    const event = { machineId: id, version: 2, eventId: randomBytes(16).toString('hex'), monotonicMs: 10, cycleTime: 3 };
    return { key, event, control: JSON.parse(profile) };
  }
  const first = await enroll(0);
  const digest = () => authorizationScopeDigest(undefined, { FLEET_PROFILE_DIR: dir }, first.event.machineId);
  const initial = await digest();
  const stations = [first, ...await Promise.all(Array.from({ length: 39 }, (_, i) => enroll(i + 1)))];
  assert.equal(await digest(), initial);
  async function post(key, events) {
    const r = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-key': key },
      body: JSON.stringify({ events }) });
    await r.text();
    return r.status;
  }
  for (let round = 0; round < 2; ++round) {
    const replies = await Promise.all(stations.map(({ key, event }) => post(key, [event])));
    assert.ok(replies.every(code => code === 200));
  }
  assert.equal(await post(first.key, [stations[1].event]), 401);
  assert.equal(await post(first.key, [first.event, stations[1].event]), 401);
  await Promise.all(stations.map(async ({ event, control }) => {
    const result = await forwardGatewayCommand({ machineId: event.machineId, command: 'stop', actor: 'fixture',
      env: { FLEET_PROFILE_DIR: dir, GATEWAY_CONTROL_ENABLE: 'true' },
      request: async (url, options, payload) => {
        assert.equal(new URL(url).origin, control.controlUrl);
        if (url.endsWith('/challenge')) return { ok: true, json: async () => ({ challenge: 'c'.repeat(64) }) };
        assert.equal(verifyGatewayCommand(payload, { machineId: event.machineId, key: control.controlKey }), true);
        return { ok: true, json: async () => ({ id: payload.id, status: 'acknowledged' }) };
      } });
    assert.equal(result.status, 'acknowledged');
  }));
  const [rows] = await pool.query('SELECT machine_id,COUNT(*) AS n FROM uncertain_pulse_events GROUP BY machine_id');
  assert.equal(rows.length, 40);
  assert.ok(rows.every(r => r.n === 1));
});

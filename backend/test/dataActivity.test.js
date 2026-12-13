import test from 'node:test';
import assert from 'node:assert/strict';
import { noteVerifiedDataActivity } from '../src/services/dataActivity.js';

test('fresh verified activity updates reporting state without a hardware command', async () => {
  const writes = [];
  const c = { async query(sql, args) {
    if (sql.startsWith('SELECT status,')) return [[{ status: 'Stopped', ideal_cycle_time: 20 }]];
    if (sql.startsWith('SELECT start_time')) return [[{ start_time: new Date(0) }]];
    writes.push({ sql, args }); return [{}];
  } };
  assert.equal(await noteVerifiedDataActivity(c, { machineId: 'TEST', eventTimeMs: 99000, uncertaintyMs: 1000, nowMs: 100000 }), true);
  assert.equal(writes.length, 3);
  assert.equal(writes[0].args[0].getTime(), 100000);
});

test('old replay and impossible future capture do not change activity', async () => {
  const c = { async query(sql) {
    assert.ok(sql.startsWith('SELECT status,'));
    return [[{ status: 'Stopped', ideal_cycle_time: 20 }]];
  } };
  for (const eventTimeMs of [0, 400000]) assert.equal(await noteVerifiedDataActivity(c,
    { machineId: 'TEST', eventTimeMs, uncertaintyMs: 1000, nowMs: 200000 }), false);
});

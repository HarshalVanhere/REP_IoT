import test from 'node:test';
import assert from 'node:assert/strict';
import { syncVerifiedPulse } from '../src/services/syncVerifiedPulse.js';

const timestamp = new Date('2026-06-01T12:00:00Z');
const event = { event_id: '0123456789abcdef0123456789abcdef', event_timestamp_ms: timestamp.getTime(), event_uncertainty_ms: 200, machine_id: '1313', timestamp, cycle_time: 12.5, is_good: 1, part_schedule_id: 4 };
function db({ prior = null, segment = '2026-06-01T11:00:00Z', schedule = 4, fail = false, snapshots = [] } = {}) {
  const calls = [];
  return { calls, async query(sql, params) {
    calls.push({ sql, params });
    if (prior && sql.startsWith('INSERT INTO pulses')) {
      throw Object.assign(new Error('Duplicate event'), { code: 'ER_DUP_ENTRY' });
    }
    if (sql.startsWith('SELECT machine_id')) return [prior ? [prior] : []];
    if (sql.startsWith('SELECT segment_start')) return [[{ segment_start: new Date(segment), active_schedule_id: schedule }]];
    if (sql.startsWith('SELECT id, part_name')) return [snapshots];
    if (fail && sql.startsWith('UPDATE')) throw new Error('DB failure');
    return [{ affectedRows: 1 }];
  } };
}
test('verified pulse inserts event ID and increments current segment once', async () => {
  const c = db(); assert.equal(await syncVerifiedPulse(c, event, timestamp), true);
  assert.equal(c.calls.filter(c => c.sql.startsWith('INSERT')).length, 1);
  assert.equal(c.calls.filter(c => c.sql.startsWith('UPDATE')).length, 1);
});
test('legacy seconds field is truncated while original milliseconds are preserved', async () => {
  const c = db(), precise = new Date(timestamp.getTime() + 875);
  await syncVerifiedPulse(c, { ...event, timestamp, event_timestamp_ms: precise.getTime() }, precise);
  const insert = c.calls.find(call => call.sql.startsWith('INSERT INTO pulses'));
  assert.equal(insert.params[1].getTime(), timestamp.getTime());
  assert.equal(insert.params[6], precise.getTime());
});
test('matching retry does not increment', async () => {
  const c = db({ prior: event }); assert.equal(await syncVerifiedPulse(c, event, timestamp), false);
  assert.equal(c.calls.some(x => x.sql.startsWith('UPDATE machines')), false);
});
test('ID collision and historical or mismatched segments fail closed', async () => {
  for (const c of [db({ prior: { ...event, machine_id: 'other' } }), db({ segment: '2026-06-01T13:00:00Z' }), db({ schedule: 5 })]) {
    await assert.rejects(syncVerifiedPulse(c, event, timestamp));
    assert.equal(c.calls.some(x => x.sql.startsWith('UPDATE machines') || x.sql.startsWith('INSERT INTO production_records')), false);
  }
});
test('failed counter update propagates for caller transaction rollback', async () => {
  const c = db({ fail: true }); await assert.rejects(syncVerifiedPulse(c, event, timestamp));
});
test('rejects inconsistent legacy timestamp and v2 original time', async () => {
  const c = db();
  await assert.rejects(syncVerifiedPulse(c, { ...event, timestamp: new Date(timestamp.getTime() + 2000) }, timestamp));
  assert.equal(c.calls.length, 0);
});
test('historical sync appends one adjustment without changing live counters', async () => {
  const c = db({ segment: '2026-06-01T13:00:00Z', snapshots: [{ id: 10, part_name: 'A', operator: 'op', shift: 'Shift A', schedule_id: 4 }] });
  assert.equal(await syncVerifiedPulse(c, event, timestamp), true);
  assert.equal(c.calls.filter(x => x.sql.startsWith('INSERT INTO production_records')).length, 1);
  assert.equal(c.calls.filter(x => x.sql.startsWith('UPDATE machines')).length, 0);
  const history = c.calls.find(x => x.sql.startsWith('SELECT id, part_name'));
  assert.equal(history.params[2].getTime(), timestamp.getTime() - 200);
  assert.equal(history.params[3].getTime(), timestamp.getTime() + 200);
});
test('rejects missing time bounds and avoids counting a boundary-crossing event in the live segment', async () => {
  await assert.rejects(syncVerifiedPulse(db(), { ...event, event_uncertainty_ms: null }, timestamp));
  const c = db({ segment: '2026-06-01T11:59:59.900Z' });
  await assert.rejects(syncVerifiedPulse(c, event, timestamp));
  assert.equal(c.calls.some(x => x.sql.startsWith('UPDATE machines') || x.sql.startsWith('INSERT INTO production_records')), false);
});
test('same ID with a conflicting uncertainty bound is rejected', async () => {
  const c = db({ prior: { ...event, event_uncertainty_ms: 201 } });
  await assert.rejects(syncVerifiedPulse(c, event, timestamp));
  assert.equal(c.calls.some(x => x.sql.startsWith('UPDATE machines') || x.sql.startsWith('INSERT INTO production_records')), false);
});

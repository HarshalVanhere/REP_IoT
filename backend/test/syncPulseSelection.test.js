import test from 'node:test';
import assert from 'node:assert/strict';
import { selectPendingPulses } from '../src/services/syncPulseSelection.js';

test('preserves event IDs when schema is migrated', async () => {
  const db = { async query(sql) { assert.match(sql, /event_id/); return [[{ id: 1, event_id: 'abc' }]]; } };
  const [rows] = await selectPendingPulses(db); assert.equal(rows[0].event_id, 'abc');
});
test('falls back only when event_id column is missing', async () => {
  let count = 0;
  const db = { async query(sql) {
    if (++count === 1) throw Object.assign(new Error("Unknown column 'event_id' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
    assert.doesNotMatch(sql, /event_id/); return [[{ id: 1 }]];
  } };
  const [rows] = await selectPendingPulses(db); assert.equal(rows[0].id, 1); assert.equal(count, 2);
});
test('migration without uncertainty column retains the old selection shape', async () => {
  let count = 0;
  const db = { async query(sql) {
    if (++count === 1) throw Object.assign(new Error("Unknown column 'event_uncertainty_ms'"), { code: 'ER_BAD_FIELD_ERROR' });
    assert.match(sql, /event_id/); assert.doesNotMatch(sql, /event_uncertainty_ms/); return [[{ id: 1 }]];
  } };
  await selectPendingPulses(db); assert.equal(count, 2);
});
test('does not hide unrelated schema or connection failures', async () => {
  for (const error of [Object.assign(new Error('unknown other'), { code: 'ER_BAD_FIELD_ERROR' }), new Error('offline')]) {
    await assert.rejects(selectPendingPulses({ async query() { throw error; } }));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseClockAligned, auditClockIncidentBatch } from '../src/services/clockIncidentLedger.js';

test('database clock comparison fails closed on drift and database failure', async () => {
  assert.equal(await databaseClockAligned({ async query() { return [[{ utc_ms: Date.now() }]]; } }), true);
  assert.equal(await databaseClockAligned({ async query() { return [[{ utc_ms: Date.now() + 10000 }]]; } }), false);
  assert.equal(await databaseClockAligned({ async query() { return [[{ utc_ms: Date.now() - 10000 }]]; } }), false);
  assert.equal(await databaseClockAligned({ async query() { throw Error('offline'); } }), false);
});

test('an audit write failure rolls back the cursor and keeps the incident pending', async () => {
  let committed = 0, rolledBack = 0, released = 0;
  const incidentId = 'a'.repeat(32), eventId = 'b'.repeat(32);
  const db = { async getConnection() { return {
    async beginTransaction() {}, async commit() { ++committed; }, async rollback() { ++rolledBack; }, release() { ++released; },
    async query(sql) {
      if (sql.startsWith('SELECT * FROM v2_clock_incidents')) return [[{ incident_id: incidentId, machine_id: '1313', audit_state: 'pending', audit_cursor: '' }]];
      if (sql.startsWith('SELECT event_id,event_timestamp_ms')) return [[{ event_id: eventId, event_timestamp_ms: 1770000000000, event_uncertainty_ms: 200, event_drift_ppm: 431, part_schedule_id: 7 }]];
      if (sql.startsWith('SELECT boot_id')) return [[]];
      if (sql.startsWith('INSERT IGNORE INTO v2_clock_event_audits')) throw Error('database write failed');
      throw Error(`Unexpected query ${sql}`);
    }
  }; } };
  await assert.rejects(auditClockIncidentBatch(db, incidentId));
  assert.equal(committed, 0); assert.equal(rolledBack, 1); assert.equal(released, 1);
});

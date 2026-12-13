import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileSimulatedPulse, startSimulatedReconciliation } from '../src/services/pulseReconciliation.js';
import { selectPendingPulses } from '../src/services/syncPulseSelection.js';
import { syncVerifiedPulse } from '../src/services/syncVerifiedPulse.js';
import { deliverV2Pulse } from '../src/services/pulseV2Delivery.js';
process.env.NODE_ENV = 'test';

const utc = Date.parse('2026-06-01T05:00:00Z'); // Shift A, Asia/Kolkata
const id = '0123456789abcdef0123456789abcdef';
function fixture({ status = 'Running', uncertainty = 200, failUpdate = false, eventTime = utc, segment = eventTime - 60000, historySegment = segment, schedule = 7, noCoverage = false, transition = false, ambiguous = false, snapshot = false, noProof = false, historyOperator = 'op', startEmpty = false, proofAge = 10000 } = {}) {
  const state = { resolution: 'uncertain', pulses: [], count: 0, corrections: 0, exists: !startEmpty };
  const event = { event_id: id, machine_id: '1313', resolution: 'uncertain', utc_candidate_ms: eventTime,
    uncertainty_ms: uncertainty, boot_id: '1234567890abcdef1234567890abcdef', sync_id: 'abcdef0123456789abcdef0123456789', monotonic_ms: 60000, monotonic64_ms: Math.max(60000, proofAge), cycle_time: 12.5 };
  const db = { isMock: false, state, async query() { return [[{ machine_id: '1313' }]]; }, async getConnection() {
    let staged = {};
    return { async beginTransaction() {}, async query(sql, params) {
      if (sql.startsWith('SELECT * FROM v2_clock')) return [noProof ? [] : [{ anchor_monotonic_ms: event.monotonic64_ms - proofAge, sent_utc_ms: eventTime - proofAge, ntp_uncertainty_ms: 3, round_trip_ms: 12 }]];
      if (sql.startsWith('INSERT INTO uncertain_pulse_events')) {
        if (state.exists) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' });
        staged.event = true; return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('SELECT machine_id, monotonic_ms')) return [[event]];
      if (sql.startsWith('SELECT *')) return [[{ ...event, resolution: state.resolution }]];
      if (sql.startsWith('SELECT segment')) return [[{ segment_start: new Date(segment), active_schedule_id: schedule }]];
      if (sql.includes("source IN ('baseline','created')")) return [noCoverage ? [] : [{ id: 1 }]];
      if (sql.startsWith('SELECT id, effective_at')) {
        const anchor = { id: 2, effective_at: new Date(eventTime - 30000), observed_status: status, schedule_id: 7, segment_start: new Date(historySegment), part_name: 'A', operator_name: historyOperator };
        return [ambiguous ? [anchor, { ...anchor, id: 1 }] : [anchor]];
      }
      if (sql.startsWith('SELECT id FROM v2_machine_history')) return [transition ? [{ id: 3 }] : []];
      if (sql.startsWith('SELECT id, part_name')) return [snapshot ? [{ id: 11, part_name: 'A', operator: 'op', shift: 'Shift A', schedule_id: 7 }] : []];
      if (sql.startsWith('INSERT INTO pulses')) { staged.pulse = { machine_id: params[0], timestamp: params[1], cycle_time: params[2], is_good: 1, part_schedule_id: params[3], event_id: params[4], event_timestamp_ms: params[5], event_uncertainty_ms: params[6] }; return [{ affectedRows: 1 }]; }
      if (sql.startsWith('INSERT INTO production_records')) { staged.correction = true; return [{ affectedRows: 1 }]; }
      if (sql.startsWith('UPDATE machines')) { if (failUpdate) throw Error('failed'); staged.count = true; return [{ affectedRows: 1 }]; }
      if (sql.startsWith('UPDATE uncertain')) { staged.resolution = sql.includes("'stopped'") ? 'stopped' : 'counted'; return [{ affectedRows: 1 }]; }
      throw Error(`Unexpected SQL ${sql}`);
    }, async commit() { if (staged.event) state.exists = true; if (staged.pulse) state.pulses.push(staged.pulse); if (staged.count) ++state.count; if (staged.correction) ++state.corrections; if (staged.resolution) state.resolution = staged.resolution; staged = {}; },
    async rollback() { staged = {}; }, release() {} };
  } };
  return db;
}
test('lost serial ACK, replay, attribution, and central retry preserve one identified count', async () => {
  const pi = fixture({ startEmpty: true });
  const wire = { version: 2, eventId: id, monotonicMs: 60000, cycleTime: 12.5,
    utcCandidateMs: utc, bootId: '1234567890abcdef1234567890abcdef',
    syncId: 'abcdef0123456789abcdef0123456789', monotonic64Ms: 60000, uncertaintyMs: 200 };
  const delivery = { db: pi, machineId: '1313', event: wire, negotiated: true };
  await assert.rejects(deliverV2Pulse({ ...delivery, send: async () => { throw Error('lost ACK'); } }));
  let ack; await deliverV2Pulse({ ...delivery, send: async value => { ack = value; } });
  assert.equal(ack.eventId, id); assert.equal(pi.state.exists, true);
  assert.equal(await reconcileSimulatedPulse(pi, id, 5000, 200), 'counted');
  assert.equal(await reconcileSimulatedPulse(pi, id, 5000, 200), 'already_processed');
  const [events] = await selectPendingPulses({ async query() { return [pi.state.pulses]; } });
  let saved = null, count = 0;
  const central = { async query(sql, args) {
    if (sql.startsWith('SELECT machine_id')) return [saved ? [saved] : []];
    if (sql.startsWith('SELECT segment_start')) return [[{ segment_start: new Date(utc - 60000), active_schedule_id: 7 }]];
    if (sql.startsWith('INSERT')) {
      if (saved) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' });
      saved = { machine_id: args[0], event_timestamp_ms: args[6], cycle_time: args[2], is_good: args[3], part_schedule_id: args[4], event_uncertainty_ms: args[7] };
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE')) { ++count; return [{ affectedRows: 1 }]; }
    throw Error(`Unexpected SQL ${sql}`);
  } };
  assert.equal(await syncVerifiedPulse(central, events[0], new Date(utc)), true);
  assert.equal(await syncVerifiedPulse(central, events[0], new Date(utc)), false);
  assert.equal(pi.state.pulses.length, 1); assert.equal(pi.state.count, 1); assert.equal(count, 1);
});
test('simulated verified event is inserted and counted once across retries', async () => {
  const db = fixture(); assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'counted');
  assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'already_processed');
  assert.equal(db.state.count, 1); assert.equal(db.state.pulses[0].event_id, id);
});
test('clock evidence older than 120 seconds cannot promote a delayed event', async () => {
  const atLimit = fixture({ proofAge: 120000 });
  assert.equal(await reconcileSimulatedPulse(atLimit, id, 5000, 200), 'counted');
  const expired = fixture({ proofAge: 120001 });
  assert.equal(await reconcileSimulatedPulse(expired, id, 5000, 200), 'uncertain');
  assert.equal(expired.state.count, 0);
  assert.equal(expired.state.pulses.length, 0);
});
test('simulated Pi promotion is selected for central sync and a retry is idempotent', async () => {
  const pi = fixture(); await reconcileSimulatedPulse(pi, id, 5000, 200);
  const [pending] = await selectPendingPulses({ async query() { return [pi.state.pulses]; } });
  const event = pending[0]; let saved = null, centralCount = 0;
  const central = { async query(sql, args) {
    if (sql.startsWith('SELECT machine_id')) return [saved ? [saved] : []];
    if (sql.startsWith('SELECT segment_start')) return [[{ segment_start: new Date(utc - 60000), active_schedule_id: 7 }]];
    if (sql.startsWith('INSERT')) {
      if (saved) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' });
      saved = { machine_id: args[0], event_timestamp_ms: args[6], cycle_time: args[2], is_good: args[3], part_schedule_id: args[4], event_uncertainty_ms: args[7] };
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE')) { ++centralCount; return [{ affectedRows: 1 }]; }
    throw Error(`Unexpected SQL ${sql}`);
  } };
  assert.equal(await syncVerifiedPulse(central, event, new Date(event.event_timestamp_ms)), true);
  assert.equal(await syncVerifiedPulse(central, event, new Date(event.event_timestamp_ms)), false);
  assert.equal(centralCount, 1); assert.equal(pi.state.count, 1);
});
test('stopped event is retained without a count', async () => {
  const db = fixture({ status: 'Stopped' }); assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'stopped');
  assert.equal(db.state.count, 0); assert.equal(db.state.resolution, 'stopped');
});
test('uncertain or historical segment is not promoted', async () => {
  for (const options of [{ uncertainty: 0xffffffff }, { uncertainty: 1 }, { noProof: true }, { segment: utc + 1000 }, { schedule: 9 }, { noCoverage: true }, { transition: true }, { ambiguous: true }]) {
    const db = fixture(options); assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'uncertain');
    assert.equal(db.state.count, 0); assert.equal(db.state.resolution, 'uncertain');
  }
});
test('failed counter update rolls back insertion and resolution', async () => {
  const db = fixture({ failUpdate: true }); await assert.rejects(reconcileSimulatedPulse(db, id, 5000, 200));
  assert.equal(db.state.count, 0); assert.equal(db.state.pulses.length, 0); assert.equal(db.state.resolution, 'uncertain');
});
test('uncertainty overlapping plant shift or midnight remains unresolved', async () => {
  for (const boundary of ['2026-06-01T01:30:00.000Z', '2026-06-01T10:00:00.000Z', '2026-06-01T18:30:00.000Z']) {
    const crossing = fixture({ eventTime: Date.parse(boundary) - 100 });
    assert.equal(await reconcileSimulatedPulse(crossing, id, 5000, 200), 'uncertain');
    assert.equal(crossing.state.count, 0);
    const safelyBefore = fixture({ eventTime: Date.parse(boundary) - 1000 });
    assert.equal(await reconcileSimulatedPulse(safelyBefore, id, 5000, 200), 'counted');
  }
});
test('closed segment receives one append-only adjustment without changing live count', async () => {
  const db = fixture({ segment: utc + 60000, historySegment: utc - 60000, schedule: 8, snapshot: true });
  assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'counted');
  assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'already_processed');
  assert.equal(db.state.count, 0); assert.equal(db.state.corrections, 1); assert.equal(db.state.pulses.length, 1);
});
test('closed segment with inconsistent historical operator stays uncertain', async () => {
  const db = fixture({ segment: utc + 60000, historySegment: utc - 60000, schedule: 8, snapshot: true, historyOperator: 'other' });
  assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'uncertain');
  assert.equal(db.state.corrections, 0); assert.equal(db.state.pulses.length, 0);
});
test('historical Pi correction propagates with one central correction across retries', async () => {
  const pi = fixture({ segment: utc + 60000, historySegment: utc - 60000, schedule: 8, snapshot: true });
  assert.equal(await reconcileSimulatedPulse(pi, id, 5000, 200), 'counted');
  const [pending] = await selectPendingPulses({ async query() { return [pi.state.pulses]; } });
  const event = pending[0]; let saved = null, corrections = 0, liveCount = 0;
  const central = { async query(sql, args) {
    if (sql.startsWith('SELECT machine_id')) return [saved ? [saved] : []];
    if (sql.startsWith('SELECT segment_start')) return [[{ segment_start: new Date(utc + 60000), active_schedule_id: 8 }]];
    if (sql.startsWith('SELECT id, part_name')) return [[{ id: 10, part_name: 'A', operator: 'op', shift: 'Shift A', schedule_id: 7 }]];
    if (sql.startsWith('INSERT INTO pulses')) {
      if (saved) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' });
      saved = { machine_id: args[0], event_timestamp_ms: args[6], cycle_time: args[2], is_good: args[3], part_schedule_id: args[4], event_uncertainty_ms: args[7] };
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO production_records')) { ++corrections; return [{ affectedRows: 1 }]; }
    if (sql.startsWith('UPDATE machines')) { ++liveCount; return [{ affectedRows: 1 }]; }
    throw Error(`Unexpected SQL ${sql}`);
  } };
  assert.equal(await syncVerifiedPulse(central, event, new Date(event.event_timestamp_ms)), true);
  assert.equal(await syncVerifiedPulse(central, event, new Date(event.event_timestamp_ms)), false);
  assert.equal(pi.state.corrections, 1); assert.equal(corrections, 1); assert.equal(liveCount, 0);
});
test('production cannot start simulated reconciliation', () => {
  const prior = process.env.NODE_ENV;
  try { process.env.NODE_ENV = 'production'; assert.equal(startSimulatedReconciliation({}, {}), null); }
  finally { if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior; }
});
test('simulation is rejected when runtime mode is missing or mis-capitalized', async () => {
  const prior = process.env.NODE_ENV;
  try {
    delete process.env.NODE_ENV; await assert.rejects(reconcileSimulatedPulse(fixture(), id, 5000, 200));
    process.env.NODE_ENV = 'Production'; await assert.rejects(reconcileSimulatedPulse(fixture(), id, 5000, 200));
  } finally { process.env.NODE_ENV = prior; }
});

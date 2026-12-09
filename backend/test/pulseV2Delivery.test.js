import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverV2Pulse } from '../src/services/pulseV2Delivery.js';
import { startPiClockSync } from '../src/services/piClockSync.js';
import { clearLivePulseEvidence, noteLiveClockAnchor, noteCommittedLivePulse, livePulseAgeMs } from '../src/services/livePulseEvidence.js';

const event = { type: 'pulse_event', version: 2, eventId: '0123456789abcdef0123456789abcdef', monotonicMs: 23, cycleTime: 12.25 };
function createDatabase() {
  const records = new Map();
  let failCommit = false;
  return { records, setFailCommit(value) { failCommit = value; }, isMock: false,
    async getConnection() {
      let staged;
      return {
        async beginTransaction() {},
        async query(sql, p) {
          if (sql.startsWith('INSERT')) {
            if (records.has(p[0])) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
            staged = [p[0], { machine_id: p[1], monotonic_ms: p[2], cycle_time: p[3], utc_candidate_ms: p[4], boot_id: p[5], sync_id: p[6], monotonic64_ms: p[7], uncertainty_ms: p[8] }];
            return [{ affectedRows: 1 }];
          }
          return [[records.get(p[0])].filter(Boolean)];
        },
        async commit() { if (failCommit) throw new Error('commit failed'); if (staged) records.set(...staged); },
        async rollback() { staged = undefined; }, release() {}
      };
    }
  };
}
test('lost ACK followed by retry commits one record and returns matching ACK', async () => {
  const db = createDatabase();
  const args = { db, machineId: '1313', event, negotiated: true };
  const inserted = [];
  const onCommitted = result => inserted.push(result.inserted);
  await assert.rejects(deliverV2Pulse({ ...args, onCommitted, send: async () => { throw Error('disconnected'); } }));
  assert.equal(db.records.size, 1);
  let ack;
  await deliverV2Pulse({ ...args, onCommitted, send: async value => { ack = value; } });
  assert.deepEqual(inserted, [true, false]);
  assert.equal(db.records.size, 1);
  assert.deepEqual(ack, { command: 'pulse_ack', version: 2, eventId: event.eventId });
});
test('commit failure sends no ACK and retains no record', async () => {
  const db = createDatabase(); db.setFailCommit(true);
  let sent = false;
  await assert.rejects(deliverV2Pulse({ db, machineId: '1313', event, negotiated: true, send: async () => { sent = true; } }));
  assert.equal(sent, false); assert.equal(db.records.size, 0);
});
test('unnegotiated delivery neither commits nor acknowledges', async () => {
  const db = createDatabase(); let sent = false;
  await assert.rejects(deliverV2Pulse({ db, machineId: '1313', event, negotiated: false, send: async () => { sent = true; } }));
  assert.equal(sent, false); assert.equal(db.records.size, 0);
});
test('candidate time survives retry and a conflicting candidate is rejected', async () => {
  const db = createDatabase();
  const timed = { ...event, utcCandidateMs: 1770000000000 };
  const args = { db, machineId: '1313', event: timed, negotiated: true, send: async () => {} };
  await deliverV2Pulse(args);
  await deliverV2Pulse(args);
  assert.equal(db.records.get(event.eventId).utc_candidate_ms, timed.utcCandidateMs);
  await assert.rejects(deliverV2Pulse({ ...args, event: { ...timed, utcCandidateMs: timed.utcCandidateMs + 1 } }));
  assert.equal(db.records.size, 1);
});
test('clock evidence survives commit and duplicate replay without alteration', async () => {
  const db = createDatabase();
  const evidenced = { ...event, utcCandidateMs: 1770000000000,
    bootId: '1234567890abcdef1234567890abcdef', syncId: 'abcdef0123456789abcdef0123456789',
    monotonic64Ms: 4294967302, uncertaintyMs: 1250 };
  const args = { db, machineId: '1313', event: evidenced, negotiated: true, send: async () => {} };
  await deliverV2Pulse(args); await deliverV2Pulse(args);
  const saved = db.records.get(event.eventId);
  assert.equal(saved.boot_id, evidenced.bootId); assert.equal(saved.sync_id, evidenced.syncId);
  assert.equal(saved.monotonic64_ms, evidenced.monotonic64Ms); assert.equal(saved.uncertainty_ms, evidenced.uncertaintyMs);
  await assert.rejects(deliverV2Pulse({ ...args, event: { ...evidenced, uncertaintyMs: 1251 } }));
  assert.equal(db.records.size, 1);
});
test('partial or invalid clock evidence is never acknowledged', async () => {
  const db = createDatabase(); let sent = false;
  await assert.rejects(deliverV2Pulse({ db, machineId: '1313', negotiated: true,
    event: { ...event, bootId: '1234567890abcdef1234567890abcdef' }, send: async () => { sent = true; } }));
  assert.equal(sent, false); assert.equal(db.records.size, 0);
});

test('confirmed serial anchor and durable event yield bounded live evidence; lost ACK retry does not refresh it', async () => {
  const db = createDatabase(), machineId = '1313';
  const bootId = 'a'.repeat(32), syncId = 'b'.repeat(32), writes = [];
  let tick = 100;
  clearLivePulseEvidence(machineId);
  const port = { isOpen: true, write(data, done) { writes.push(JSON.parse(data)); done(); } };
  const stop = startPiClockSync(port, () => port.isOpen, { check: async () => true,
    quality: async () => ({ uncertaintyMs: 3 }), now: () => 1770000000000 + tick - 100,
    monotonic: () => tick, initialNonce: 0, intervalMs: 60000, newSyncId: () => syncId,
    persistEvidence: async () => {}, onRoundTrip: proof => noteLiveClockAnchor(machineId, proof) });
  try {
    await new Promise(resolve => setImmediate(resolve));
    tick = 112;
    assert.equal(await stop.handleReply({ type: 'clock_sync_ack', nonce: 1, bootId, syncId, anchorMonoMs: 500 }), true);
    const actual = { ...event, bootId, syncId, monotonicMs: 600, monotonic64Ms: 600, uncertaintyMs: 10 };
    const args = { db, machineId, event: actual, negotiated: true,
      onCommitted: ({ inserted }) => noteCommittedLivePulse(machineId, actual, inserted, { now: tick, maxRatePpm: 50000 }) };
    tick = 215;
    await assert.rejects(deliverV2Pulse({ ...args, send: async () => { throw Error('lost ACK'); } }));
    const age = livePulseAgeMs(machineId, tick);
    assert.ok(age > 19 && age < 21);
    tick = 1215;
    await deliverV2Pulse({ ...args, send: async () => {} });
    assert.equal(livePulseAgeMs(machineId, tick), age + 1000);
  } finally { stop(); clearLivePulseEvidence(machineId); }
});

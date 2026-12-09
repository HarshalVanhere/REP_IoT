import test from 'node:test';
import assert from 'node:assert/strict';
import { readNtpSynchronized, startPiClockSync, parseChronyTracking } from '../src/services/piClockSync.js';

test('only synchronized timedatectl result is accepted', async () => {
  assert.equal(await readNtpSynchronized((file, args, options, cb) => cb(null, 'yes\n')), true);
  assert.equal(await readNtpSynchronized((file, args, options, cb) => cb(null, 'no\n')), false);
  assert.equal(await readNtpSynchronized((file, args, options, cb) => cb(new Error('unavailable'), 'yes')), false);
});
test('sends synchronized UTC and stops after disconnect', async () => {
  const writes = [];
  const port = { isOpen: true, write(data, done) { writes.push(JSON.parse(data)); done(); } };
  const syncId = '0123456789abcdef0123456789abcdef';
  const stop = startPiClockSync(port, () => port.isOpen, { check: async () => true, quality: async () => ({ uncertaintyMs: 3 }), now: () => 1770000000000, intervalMs: 10, initialNonce: 0, newSyncId: () => syncId });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(writes.length >= 1);
  assert.deepEqual(writes[0], { command: 'clock_sync', utcMs: 1770000000000, ntpUncertaintyMs: 3, nonce: 1, syncId });
  stop(); const count = writes.length;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(writes.length, count);
});
test('round-trip accepts only the current nonce and nonnegative bounded duration', async () => {
  let tick = 100;
  const writes = []; const reports = [];
  const port = { isOpen: true, write(data, done) { writes.push(JSON.parse(data)); done(); } };
  const syncId = '0123456789abcdef0123456789abcdef';
  const stop = startPiClockSync(port, () => true, { check: async () => true, quality: async () => ({ uncertaintyMs: 3 }),
    now: () => 1770000000000 + tick - 100, monotonic: () => tick, intervalMs: 60000, onRoundTrip: r => reports.push(r), initialNonce: 0, newSyncId: () => syncId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await stop.handleReply({ type: 'clock_sync_ack', nonce: 2 }), false);
  tick += 12;
  assert.equal(await stop.handleReply({ type: 'clock_sync_ack', nonce: writes[0].nonce }), true);
  assert.deepEqual(reports, [{ rttMs: 12, ntpUncertaintyMs: 3 }]);
  assert.deepEqual(writes[1], { command: 'clock_confirm', nonce: 1, syncId, roundTripMs: 12, ntpUncertaintyMs: 3 });
  assert.equal(await stop.handleReply({ type: 'clock_sync_ack', nonce: writes[0].nonce }), false);
  stop();
});
test('a wall-clock correction during the serial exchange invalidates evidence', async () => {
  for (const correction of [-1000, 1000]) {
    let tick = 0, wall = 1770000000000; const writes = []; const reports = [];
    const port = { isOpen: true, write(data, done) { writes.push(JSON.parse(data)); done(); } };
    const stop = startPiClockSync(port, () => true, { check: async () => true, quality: async () => ({ uncertaintyMs: 3 }),
      now: () => wall, monotonic: () => tick, intervalMs: 60000, onRoundTrip: r => reports.push(r) });
    await new Promise(resolve => setImmediate(resolve)); tick = 10; wall += correction;
    assert.equal(await stop.handleReply({ type: 'clock_sync_ack', nonce: writes[0].nonce }), false);
    assert.equal(reports.length, 0); stop();
  }
});
test('disconnect, wall correction or failed confirmation after proof never renews coverage', async () => {
  for (const failure of ['disconnect', 'wall-step', 'write-error']) {
    let tick = 100, wall = 1770000000000; const writes = [], reports = [];
    const syncId = '0123456789abcdef0123456789abcdef', bootId = 'abcdef0123456789abcdef0123456789';
    const port = { isOpen: true, write(data, done) {
      writes.push(JSON.parse(data)); done(failure === 'write-error' && writes.length === 2 ? Error('write failed') : null);
    } };
    const stop = startPiClockSync(port, () => port.isOpen, { check: async () => true, quality: async () => ({ uncertaintyMs: 3 }),
      now: () => wall, monotonic: () => tick, intervalMs: 60000, initialNonce: 0, newSyncId: () => syncId,
      onRoundTrip: value => reports.push(value), persistEvidence: async () => {
        if (failure === 'disconnect') port.isOpen = false;
        if (failure === 'wall-step') wall -= 1000;
      } });
    await new Promise(resolve => setImmediate(resolve)); tick += 12; wall += 12;
    assert.equal(await stop.handleReply({ type: 'clock_sync_ack', nonce: 1, syncId, bootId, anchorMonoMs: 500 }), false);
    assert.equal(reports.length, 0); stop();
  }
});
test('a clock reply arriving after the allowed round-trip is not persisted or confirmed', async () => {
  let tick = 0, wall = 1770000000000, stored = false; const writes = [];
  const syncId = '0123456789abcdef0123456789abcdef', bootId = 'abcdef0123456789abcdef0123456789';
  const port = { isOpen: true, write(data, done) { writes.push(JSON.parse(data)); done(); } };
  const stop = startPiClockSync(port, () => true, { check: async () => true, quality: async () => ({ uncertaintyMs: 3 }),
    now: () => wall, monotonic: () => tick, intervalMs: 60000, initialNonce: 0, newSyncId: () => syncId,
    persistEvidence: async () => { stored = true; } });
  await new Promise(resolve => setImmediate(resolve)); tick = 5001; wall += 5001;
  assert.equal(await stop.handleReply({ type: 'clock_sync_ack', nonce: 1, syncId, bootId, anchorMonoMs: 500 }), false);
  assert.equal(stored, false); assert.equal(writes.length, 1); stop();
});
test('v2 clock proof is committed before confirmation and failures fail closed', async () => {
  for (const fail of [false, true]) {
    let tick = 100; const writes = []; const proofs = []; const reports = [];
    const syncId = '0123456789abcdef0123456789abcdef', bootId = 'abcdef0123456789abcdef0123456789';
    const port = { isOpen: true, write(data, done) { writes.push(JSON.parse(data)); done(); } };
    const stop = startPiClockSync(port, () => true, { check: async () => true, quality: async () => ({ uncertaintyMs: 3 }),
      now: () => 1770000000000 + tick - 100, monotonic: () => tick, intervalMs: 60000, initialNonce: 0, newSyncId: () => syncId,
      onRoundTrip: value => reports.push(value), persistEvidence: async proof => { if (fail) throw Error('database'); proofs.push(proof); } });
    await new Promise(resolve => setImmediate(resolve)); tick += 12;
    const result = await stop.handleReply({ type: 'clock_sync_ack', nonce: 1, syncId, bootId, anchorMonoMs: 500 });
    assert.equal(result, !fail); assert.equal(writes.length, fail ? 1 : 2);
    if (!fail) { assert.equal(proofs[0].bootId, bootId); assert.equal(proofs[0].anchorMonoMs, 500); assert.equal(reports[0].v2Evidence, true); }
    else assert.equal(reports.length, 0);
    stop();
  }
});
test('chrony bounds reject stale, unsynchronized, and malformed evidence', () => {
  const sample = 'Stratum : 3\nRef time (UTC) : Thu Jan 01 00:00:00 2026\nRoot delay : 0.010 seconds\nRoot dispersion : 0.003 seconds\nSystem time : 0.001 seconds fast of NTP time\nSkew : 0.000 ppm\nLeap status : Normal\n';
  const ref = Date.parse('2026-01-01T00:00:00Z');
  assert.deepEqual(parseChronyTracking(sample, ref + 1000), { uncertaintyMs: 1009, referenceAgeMs: 1000 });
  assert.equal(parseChronyTracking(sample, ref + 120001), null);
  assert.equal(parseChronyTracking(sample.replace('Normal', 'Not synchronised'), ref + 1000), null);
  assert.equal(parseChronyTracking(sample.replace('0.003 seconds', 'unknown'), ref + 1000), null);
});
test('no clock update is sent without error-bound evidence', async () => {
  let count = 0;
  const stop = startPiClockSync({ isOpen: true, write() { ++count; } }, () => true,
    { check: async () => true, quality: async () => null, intervalMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 20)); stop();
  assert.equal(count, 0);
});
test('unsynchronized clock is never sent', async () => {
  let count = 0;
  const stop = startPiClockSync({ isOpen: true, write() { ++count; } }, () => true, { check: async () => false, intervalMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 20)); stop();
  assert.equal(count, 0);
});

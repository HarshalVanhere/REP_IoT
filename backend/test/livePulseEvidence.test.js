import test from 'node:test';
import assert from 'node:assert/strict';
import { clearLivePulseEvidence, noteLiveClockAnchor, noteCommittedLivePulse, livePulseAgeMs, cycleTimeoutReferenceMs } from '../src/services/livePulseEvidence.js';

const machine = '1313', bootId = 'a'.repeat(32), syncId = 'b'.repeat(32);
const anchor = () => noteLiveClockAnchor(machine, { bootId, syncId, anchorMonoMs: 1000, sentMonotonic: 5000 });
const event = (mono = 2000) => ({ bootId, syncId, monotonic64Ms: mono });
const accept = (value, inserted = true, now = 6100) => noteCommittedLivePulse(machine, value, inserted, { now, maxRatePpm: 50000 });

test('only newly committed events with bounded recent capture refresh live evidence', () => {
  clearLivePulseEvidence(machine); anchor();
  assert.equal(accept(event(), false), false);
  assert.equal(livePulseAgeMs(machine, 6100), null);
  assert.equal(accept(event()), true);
  const age = livePulseAgeMs(machine, 6100);
  assert.ok(age > 147 && age < 149);
  assert.equal(accept(event(), true, 6200), false);
  assert.equal(livePulseAgeMs(machine, 6200), age + 100);
  assert.equal(accept(event(2100), true, 10000), false);
});

test('old boot, prior sync, pre-anchor capture and expired anchors fail closed', () => {
  clearLivePulseEvidence(machine); anchor();
  assert.equal(accept({ ...event(), bootId: 'c'.repeat(32) }), false);
  assert.equal(accept({ ...event(), syncId: 'd'.repeat(32) }), false);
  assert.equal(accept(event(999)), false);
  assert.equal(accept(event(120000), true, 125001), false);
  assert.equal(noteCommittedLivePulse(machine, event(), true, { now: 6100 }), false);
  assert.equal(livePulseAgeMs(machine, 6100), null);
  clearLivePulseEvidence(machine);
  assert.equal(accept(event()), false);
});

test('new boot clears prior evidence; disconnect clears all evidence', () => {
  clearLivePulseEvidence(machine); anchor(); assert.equal(accept(event()), true);
  noteLiveClockAnchor(machine, { bootId: 'c'.repeat(32), syncId, anchorMonoMs: 1, sentMonotonic: 6100 });
  assert.equal(livePulseAgeMs(machine, 6200), null);
  clearLivePulseEvidence(machine);
  assert.equal(livePulseAgeMs(machine, 6200), null);
});

test('historical promotion cannot extend the live watchdog but legacy behavior is unchanged', () => {
  const running = '2030-01-01T00:00:00Z', counted = '2030-01-01T00:02:00Z';
  const machine = { running_since: running, last_pulse: counted };
  assert.equal(cycleTimeoutReferenceMs(machine, true), Date.parse(running));
  assert.equal(cycleTimeoutReferenceMs(machine, false), Date.parse(counted));
});

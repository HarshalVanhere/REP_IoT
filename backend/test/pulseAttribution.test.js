import test from 'node:test';
import assert from 'node:assert/strict';
import { attributePulse } from '../src/services/pulseAttribution.js';

const base = { earliestMs: 100, latestMs: 200, historyComplete: true,
  schedules: [{ id: 5, startMs: 0, endMs: 300 }], statuses: [{ status: 'Running', startMs: 0, endMs: 300 }] };
test('only a single complete historical running schedule is countable', () => {
  assert.deepEqual(attributePulse(base), { kind: 'countable', scheduleId: 5 });
});
test('a historical stop is kept separate from counts', () => {
  assert.deepEqual(attributePulse({ ...base, statuses: [{ status: 'Stopped', startMs: 0, endMs: 300 }] }), { kind: 'stopped' });
});

test('data-only cycle evidence is independent of isolated permit state but still requires a schedule', () => {
  const dataOnly = { ...base, requireRunningState: false, statuses: [{ status: 'Stopped', startMs: 0, endMs: 300 }] };
  assert.deepEqual(attributePulse(dataOnly), { kind: 'countable', scheduleId: 5 });
  assert.deepEqual(attributePulse({ ...dataOnly, schedules: [] }), { kind: 'uncertain' });
  assert.deepEqual(attributePulse({ ...dataOnly, historyComplete: false }), { kind: 'uncertain' });
});
test('incomplete history, boundaries and overlaps remain uncertain', () => {
  for (const change of [
    { historyComplete: false },
    { schedules: [{ id: 5, startMs: 0, endMs: 150 }, { id: 6, startMs: 150, endMs: 300 }] },
    { statuses: [{ status: 'Running', startMs: 0, endMs: 300 }, { status: 'Stopped', startMs: 150, endMs: 250 }] },
    { earliestMs: 200, latestMs: 100 },
    { schedules: [] },
    { statuses: [...base.statuses, { status: 'Stopped', startMs: null, endMs: 250 }] }
  ]) assert.deepEqual(attributePulse({ ...base, ...change }), { kind: 'uncertain' });
});

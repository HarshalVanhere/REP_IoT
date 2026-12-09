import test from 'node:test';
import assert from 'node:assert/strict';
import { getShiftForTimestamp, toDateOnlyString, getShiftWindow, buildPlantDateTime } from '../src/config/shifts.js';

test('Asia/Kolkata shift and calendar boundaries are exact UTC instants', () => {
  for (const [instant, shift, date] of [
    ['2026-05-31T18:29:59.999Z', 'Shift B', '2026-05-31'],
    ['2026-05-31T18:30:00.000Z', 'Shift C', '2026-06-01'],
    ['2026-06-01T01:29:59.999Z', 'Shift C', '2026-06-01'],
    ['2026-06-01T01:30:00.000Z', 'Shift A', '2026-06-01'],
    ['2026-06-01T09:59:59.999Z', 'Shift A', '2026-06-01'],
    ['2026-06-01T10:00:00.000Z', 'Shift B', '2026-06-01']
  ]) {
    assert.equal(getShiftForTimestamp(new Date(instant)), shift);
    assert.equal(toDateOnlyString(new Date(instant)), date);
  }
  assert.equal(getShiftWindow('2026-06-01', 'Shift C').start.toISOString(), '2026-05-31T18:30:00.000Z');
  assert.equal(getShiftWindow('2026-06-01', 'Shift A').start.toISOString(), '2026-06-01T01:30:00.000Z');
  assert.equal(getShiftWindow('2026-06-01', 'Shift B').start.toISOString(), '2026-06-01T10:00:00.000Z');
  assert.equal(buildPlantDateTime('2026-06-01', '00:00:00').toISOString(), '2026-05-31T18:30:00.000Z');
});

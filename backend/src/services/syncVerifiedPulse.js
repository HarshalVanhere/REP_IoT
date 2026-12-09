import { getShiftForTimestamp } from '../config/shifts.js';

// Called inside the central batch transaction. The event must already have been
// verified and counted at the gateway; this does not infer historical attribution.
export async function syncVerifiedPulse(connection, pulse, pulseTime) {
  if (!/^[0-9a-f]{32}$/.test(pulse.event_id || '') || typeof pulse.machine_id !== 'string' ||
      !pulse.machine_id || !Number.isFinite(pulseTime.getTime()) || !Number.isSafeInteger(Number(pulse.event_timestamp_ms)) ||
      Number(pulse.event_timestamp_ms) < 1577836800000 || Number(pulse.event_timestamp_ms) >= 4102444800000 ||
      Number(pulse.event_timestamp_ms) !== pulseTime.getTime() ||
      !Number.isFinite(new Date(pulse.timestamp).getTime()) ||
      Math.floor(new Date(pulse.timestamp).getTime() / 1000) !== Math.floor(pulseTime.getTime() / 1000) ||
      !Number.isFinite(Number(pulse.cycle_time)) ||
      pulse.event_uncertainty_ms == null || !Number.isSafeInteger(Number(pulse.event_uncertainty_ms)) ||
      Number(pulse.event_uncertainty_ms) < 0 || Number(pulse.event_uncertainty_ms) > 60000 ||
      ((pulse.event_firmware_build_id != null || pulse.event_drift_ppm != null) &&
        (!/^[a-f0-9]{64}$/.test(pulse.event_firmware_build_id || '') || !Number.isSafeInteger(Number(pulse.event_drift_ppm)) ||
         Number(pulse.event_drift_ppm) <= 0 || Number(pulse.event_drift_ppm) > 1000000)) ||
      ![0, 1, true, false].includes(pulse.is_good) || !Number.isSafeInteger(Number(pulse.part_schedule_id)) ||
      Number(pulse.part_schedule_id) <= 0) throw new Error('Invalid verified pulse');
  // Serialize same-machine sync across processes before checking the event key.
  // The unique event index remains the final guard against cross-machine ID collisions.
  const [machines] = await connection.query('SELECT segment_start, active_schedule_id FROM machines WHERE id = ? FOR UPDATE', [pulse.machine_id]);
  const uncertainty = Number(pulse.event_uncertainty_ms);
  const earliest = new Date(pulseTime.getTime() - uncertainty), latest = new Date(pulseTime.getTime() + uncertainty);
  // Let the unique event index arbitrate concurrent inserts. A locking read
  // for an absent event would hold a gap lock against unrelated gateways.
  try {
    await connection.query('INSERT INTO pulses (machine_id, timestamp, cycle_time, is_good, part_schedule_id, synced, event_id, event_timestamp_ms, event_uncertainty_ms, event_firmware_build_id, event_drift_ppm) VALUES (?, ?, ?, ?, ?, TRUE, ?, ?, ?, ?, ?)',
      [pulse.machine_id, new Date(Math.floor(pulseTime.getTime() / 1000) * 1000), pulse.cycle_time, pulse.is_good, pulse.part_schedule_id, pulse.event_id, pulse.event_timestamp_ms, uncertainty,
        pulse.event_firmware_build_id ?? null, pulse.event_drift_ppm ?? null]);
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY') throw error;
    const [existing] = await connection.query('SELECT machine_id, event_timestamp_ms, cycle_time, is_good, part_schedule_id, event_uncertainty_ms, event_firmware_build_id, event_drift_ppm FROM pulses WHERE event_id = ? FOR UPDATE', [pulse.event_id]);
    if (!existing.length) throw error;
    const row = existing[0];
    if (row.machine_id !== pulse.machine_id || Number(row.event_timestamp_ms) !== pulseTime.getTime() ||
        Number(row.cycle_time) !== Number(pulse.cycle_time) || Number(row.is_good) !== Number(pulse.is_good) ||
        Number(row.part_schedule_id) !== Number(pulse.part_schedule_id) ||
        row.event_uncertainty_ms == null || Number(row.event_uncertainty_ms) !== uncertainty ||
        (row.event_firmware_build_id ?? null) !== (pulse.event_firmware_build_id ?? null) ||
        (row.event_drift_ppm == null ? null : Number(row.event_drift_ppm)) !== (pulse.event_drift_ppm == null ? null : Number(pulse.event_drift_ppm))) throw new Error('Verified pulse ID collision');
    return false;
  }
  const machine = machines[0];
  const segmentStart = machine?.segment_start ? new Date(machine.segment_start).getTime() : NaN;
  if (!Number.isFinite(segmentStart)) throw new Error('Verified pulse requires historical segment reconciliation');
  const current = earliest.getTime() >= segmentStart && Number(machine.active_schedule_id) === Number(pulse.part_schedule_id);
  let snapshot = null;
  if (!current) {
    // Never change a closed snapshot or the current live counter. An append-only
    // adjustment is allowed only if exactly one existing snapshot proves the
    // historical schedule and interval. No snapshot or overlap remains pending.
    const [snapshots] = await connection.query(
      "SELECT id, part_name, operator, shift, schedule_id FROM production_records WHERE machine_id = ? AND schedule_id = ? AND start_time <= ? AND end_time > ? AND reset_reason <> 'v2_correction' FOR UPDATE",
      [pulse.machine_id, pulse.part_schedule_id, earliest, latest]);
    if (snapshots.length !== 1) throw new Error('Verified pulse requires historical segment reconciliation');
    snapshot = snapshots[0];
  }
  if (!current) {
    await connection.query(
      "INSERT INTO production_records (machine_id, part_name, operator, shift, target, production_count, good_count, scrap_count, reset_reason, reset_by, start_time, end_time, schedule_id) VALUES (?, ?, ?, ?, 0, 1, ?, ?, 'v2_correction', 'system', ?, ?, ?)",
      [pulse.machine_id, snapshot.part_name, snapshot.operator, getShiftForTimestamp(pulseTime), pulse.is_good ? 1 : 0,
        pulse.is_good ? 0 : 1, pulseTime, pulseTime, snapshot.schedule_id]);
    return true;
  }
  const field = pulse.is_good ? 'good_count' : 'scrap_count';
  const [result] = await connection.query(`UPDATE machines SET production_count = production_count + 1, ${field} = ${field} + 1, last_pulse = CASE WHEN last_pulse IS NULL OR last_pulse < ? THEN ? ELSE last_pulse END WHERE id = ?`,
    [pulseTime, pulseTime, pulse.machine_id]);
  if (result.affectedRows !== 1) throw new Error('Verified pulse machine update failed');
  return true;
}

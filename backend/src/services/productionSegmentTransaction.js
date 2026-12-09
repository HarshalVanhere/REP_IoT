import { getShiftForTimestamp } from '../config/shifts.js';

// The caller owns the transaction. Locking the machine row serializes this
// snapshot/reset with other processes that count pulses using the same row lock.
export async function closeProductionSegment(connection, machineId, reason, resetBy, auditFields = {}) {
  const { scheduleId = null, nextPartName = null, changeTrigger = null, changeReason = null } = auditFields;
  const [rows] = await connection.query(
    'SELECT status, target, production_count, good_count, scrap_count, active_part_name, assigned_operator, segment_start FROM machines WHERE id = ? FOR UPDATE',
    [machineId]);
  if (!rows.length) return null;
  const machine = rows[0];
  if (machine.production_count === 0) {
    await connection.query('UPDATE machines SET segment_start = NOW() WHERE id = ?', [machineId]);
    return null;
  }
  await connection.query(
    `INSERT INTO production_records
      (machine_id, part_name, operator, shift, target, production_count, good_count, scrap_count, reset_reason, reset_by, start_time,
       schedule_id, previous_part_name, next_part_name, changed_by, change_trigger, change_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [machineId, machine.active_part_name, machine.assigned_operator, getShiftForTimestamp(new Date()), machine.target,
      machine.production_count, machine.good_count, machine.scrap_count, reason, resetBy, machine.segment_start, scheduleId,
      machine.active_part_name, nextPartName, resetBy, changeTrigger, changeReason]);
  await connection.query('UPDATE machines SET production_count = 0, good_count = 0, scrap_count = 0, segment_start = NOW() WHERE id = ?', [machineId]);
  return machine;
}

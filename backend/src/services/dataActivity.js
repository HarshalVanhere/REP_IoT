// Data-only installations observe completed cycles, not the isolated permit
// relay. This updates reporting state only and never sends a hardware command.
// Called after a new verified event is inserted, inside its transaction.
export async function noteVerifiedDataActivity(connection, { machineId, eventTimeMs, uncertaintyMs, nowMs = Date.now() }) {
  const [rows] = await connection.query('SELECT status, ideal_cycle_time FROM machines WHERE id=? FOR UPDATE', [machineId]);
  const machine = rows[0];
  if (!machine || machine.status === 'Running') return false;
  const timeoutMs = (Math.max(0, Number(machine.ideal_cycle_time) || 0) + 120) * 1000;
  // Use the same cycle+120s activity horizon as the existing reporting watchdog.
  // A delayed replay outside this interval cannot make the display Running.
  if (!Number.isFinite(eventTimeMs) || !Number.isFinite(uncertaintyMs) || uncertaintyMs < 0 ||
      nowMs < eventTimeMs - uncertaintyMs || nowMs - (eventTimeMs - uncertaintyMs) > timeoutMs) return false;
  const observedAt = new Date(Math.floor(nowMs / 1000) * 1000);
  const [open] = await connection.query('SELECT start_time FROM status_logs WHERE machine_id=? AND end_time IS NULL FOR UPDATE', [machineId]);
  if (open.some(row => new Date(row.start_time).getTime() > observedAt.getTime())) return false;
  await connection.query('UPDATE status_logs SET end_time=?, synced=FALSE WHERE machine_id=? AND end_time IS NULL', [observedAt, machineId]);
  await connection.query("INSERT INTO status_logs (machine_id,status,start_time,end_time) VALUES (?,'Running',?,NULL)", [machineId, observedAt]);
  await connection.query("UPDATE machines SET status='Running' WHERE id=?", [machineId]);
  return true;
}

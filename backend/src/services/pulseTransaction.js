// Keep the pulse row and its counter update together. The caller decides whether the
// pulse is eligible; this helper deliberately does not change production policy.
export async function recordCountedPulse(db, pulse) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query(
      'INSERT INTO pulses (machine_id, timestamp, cycle_time, is_good, part_schedule_id) VALUES (?, ?, ?, ?, ?)',
      [pulse.machineId, pulse.timestamp, pulse.cycleTime, pulse.isGood, pulse.scheduleId]
    );
    const countField = pulse.isGood ? 'good_count' : 'scrap_count';
    const [result] = await connection.query(
      `UPDATE machines SET production_count = production_count + 1, ${countField} = ${countField} + 1, last_pulse = ? WHERE id = ?`,
      [pulse.timestamp, pulse.machineId]
    );
    if (result.affectedRows !== 1) throw new Error(`Machine ${pulse.machineId} was not updated`);
    await connection.commit();
  } catch (error) {
    try { await connection.rollback(); } catch { /* preserve the original failure */ }
    throw error;
  } finally {
    connection.release();
  }
}

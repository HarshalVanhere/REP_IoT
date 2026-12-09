// During a staged migration, preserve legacy behavior until the optional event ID
// column exists. Unexpected database errors must never be mistaken for old schema.
export async function selectPendingPulses(db, machineId = null) {
  const base = 'FROM pulses WHERE synced = 0' + (machineId ? ' AND machine_id = ?' : '') + ' ORDER BY id ASC LIMIT 50';
  const common = 'id, machine_id, timestamp, cycle_time, is_good, part_schedule_id';
  const shapes = [
    `${common}, event_id, event_timestamp_ms, event_uncertainty_ms, event_firmware_build_id, event_drift_ppm`,
    `${common}, event_id, event_timestamp_ms, event_uncertainty_ms`,
    `${common}, event_id, event_timestamp_ms`, common
  ];
  const optional = /event_id|event_timestamp_ms|event_uncertainty_ms|event_firmware_build_id|event_drift_ppm/;
  for (let i = 0; i < shapes.length; ++i) {
    try { return await db.query(`SELECT ${shapes[i]} ${base}`, machineId ? [machineId] : []); }
    catch (error) {
      if (i === shapes.length - 1 || error.code !== 'ER_BAD_FIELD_ERROR' || !optional.test(String(error.message))) throw error;
      const message = String(error.message);
      if (/event_id|event_timestamp_ms/.test(message)) i = Math.max(i, 2);
      else if (message.includes('event_uncertainty_ms')) i = Math.max(i, 1);
    }
  }
}

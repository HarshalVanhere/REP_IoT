import { storeUncertainPulse } from './uncertainPulseEvents.js';

export async function ingestUncertainBatch(db, events) {
  if (!Array.isArray(events) || events.length > 50) throw new Error('Invalid archive batch');
  for (const entry of events) {
    if (!entry || typeof entry.machineId !== 'string' || !entry.machineId.trim() || entry.machineId.length > 50) throw new Error('Invalid machine ID');
    await storeUncertainPulse(db, entry.machineId, entry);
  }
  return { success: true, count: events.length };
}

export async function syncUncertainBatch(db, post, machineId = process.env.GATEWAY_MACHINE_ID) {
  if (db.isMock) throw new Error('Durable archive sync requires MySQL');
  const [rows] = await db.query("SELECT event_id, machine_id, monotonic_ms, cycle_time, utc_candidate_ms, boot_id, sync_id, monotonic64_ms, uncertainty_ms FROM uncertain_pulse_events WHERE archive_synced = FALSE AND resolution = 'uncertain'" + (machineId ? ' AND machine_id = ?' : '') + " ORDER BY received_at, event_id LIMIT 50", machineId ? [machineId] : []);
  if (!rows.length) return 0;
  const events = rows.map(row => ({ version: 2, eventId: row.event_id, machineId: row.machine_id,
    monotonicMs: Number(row.monotonic_ms), cycleTime: Number(row.cycle_time), utcCandidateMs: Number(row.utc_candidate_ms),
    bootId: row.boot_id ?? null, syncId: row.sync_id ?? null,
    monotonic64Ms: row.monotonic64_ms == null ? null : Number(row.monotonic64_ms),
    uncertaintyMs: row.uncertainty_ms == null ? null : Number(row.uncertainty_ms) }));
  const result = await post(events);
  if (!result || result.success !== true || result.count !== events.length) throw new Error('Unconfirmed archive batch');
  await db.query('UPDATE uncertain_pulse_events SET archive_synced = TRUE WHERE event_id IN (?)', [events.map(event => event.eventId)]);
  return events.length;
}

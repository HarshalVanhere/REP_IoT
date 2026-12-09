// Protocol v2 events have no verified wall-clock or historical schedule yet.
// Store separately from pulses so they cannot alter production counts or OEE.
export async function storeUncertainPulse(db, machineId, event) {
  if (db.isMock) throw new Error('Durable event storage requires MySQL');
  const utcCandidateMs = event.utcCandidateMs ?? 0;
  const bootId = event.bootId ?? null;
  const syncId = event.syncId ?? null;
  const monotonic64Ms = event.monotonic64Ms ?? null;
  const uncertaintyMs = event.uncertaintyMs ?? null;
  const hasEvidence = [bootId, syncId, monotonic64Ms, uncertaintyMs].some(value => value !== null);
  if (event.version !== 2 || !/^[0-9a-f]{32}$/.test(event.eventId || '') ||
      !Number.isInteger(event.monotonicMs) || event.monotonicMs < 0 || event.monotonicMs > 0xffffffff ||
      typeof event.cycleTime !== 'number' || !Number.isFinite(event.cycleTime) || event.cycleTime < 0 || event.cycleTime > 3600 ||
      !Number.isSafeInteger(utcCandidateMs) || utcCandidateMs < 0 || utcCandidateMs >= 4102444800000 ||
      (hasEvidence && (!/^[0-9a-f]{32}$/.test(bootId || '') || !/^[0-9a-f]{32}$/.test(syncId || '') ||
        !Number.isSafeInteger(monotonic64Ms) || monotonic64Ms < 0 || !Number.isSafeInteger(uncertaintyMs) ||
        uncertaintyMs < 0 || uncertaintyMs > 0xffffffff))) {
    throw new Error('Invalid v2 pulse event');
  }
  const connection = await db.getConnection();
  let inserted = true;
  try {
    await connection.beginTransaction();
    try {
      await connection.query(
        'INSERT INTO uncertain_pulse_events (event_id, machine_id, monotonic_ms, cycle_time, utc_candidate_ms, boot_id, sync_id, monotonic64_ms, uncertainty_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [event.eventId, machineId, event.monotonicMs, event.cycleTime, utcCandidateMs, bootId, syncId, monotonic64Ms, uncertaintyMs]
      );
    } catch (error) {
      if (error.code !== 'ER_DUP_ENTRY') throw error;
      inserted = false;
      const [rows] = await connection.query('SELECT machine_id, monotonic_ms, cycle_time, utc_candidate_ms, boot_id, sync_id, monotonic64_ms, uncertainty_ms FROM uncertain_pulse_events WHERE event_id = ?', [event.eventId]);
      const prior = rows[0];
      if (!prior || prior.machine_id !== machineId || Number(prior.monotonic_ms) !== event.monotonicMs || Number(prior.cycle_time) !== event.cycleTime || Number(prior.utc_candidate_ms) !== utcCandidateMs ||
          (prior.boot_id ?? null) !== bootId || (prior.sync_id ?? null) !== syncId ||
          (prior.monotonic64_ms == null ? null : Number(prior.monotonic64_ms)) !== monotonic64Ms ||
          (prior.uncertainty_ms == null ? null : Number(prior.uncertainty_ms)) !== uncertaintyMs) {
        throw new Error('Event ID collision or mismatched replay');
      }
    }
    await connection.commit();
    return { inserted };
  } catch (error) {
    try { await connection.rollback(); } catch { /* preserve original failure */ }
    throw error;
  } finally {
    connection.release();
  }
}

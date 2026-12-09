import { runTransaction } from './transactionRetry.js';
import { getShiftForTimestamp } from '../config/shifts.js';
import { syncVerifiedPulse } from './syncVerifiedPulse.js';

const id = /^[a-f0-9]{32}$/;
export function validateProductionCorrection(value) {
  if (!value || !id.test(value.correctionId || '') || !id.test(value.eventId || '') ||
      !/^[A-Za-z0-9_-]{1,50}$/.test(value.machineId || '') ||
      !['exclude', 'restore'].includes(value.action) || typeof value.reason !== 'string' ||
      value.reason.trim() !== value.reason || value.reason.length < 8 || value.reason.length > 500 ||
      typeof value.authorizedBy !== 'string' || !value.authorizedBy.trim() || value.authorizedBy.length > 100)
    throw new Error('Invalid production correction');
  return value;
}

// The event is never removed. A correction changes inclusion exactly once and
// writes its authorization and counter adjustment in the same transaction.
// No arbitrary part is invented: only an identified, previously counted event
// can be excluded or restored. Uncertain events remain in their existing queue.
export async function applyProductionCorrection(db, correction, { central = false, originalPulse = null } = {}) {
  validateProductionCorrection(correction);
  return runTransaction(db, async c => {
    const [machines] = await c.query('SELECT id,segment_start,active_schedule_id,production_count,good_count,scrap_count FROM machines WHERE id=? FOR UPDATE', [correction.machineId]);
    if (machines.length !== 1) throw new Error('Correction machine not found');
    const [prior] = await c.query('SELECT * FROM v2_production_corrections WHERE correction_id=? FOR UPDATE', [correction.correctionId]);
    if (prior.length) {
      const p = prior[0];
      if (p.event_id !== correction.eventId || p.machine_id !== correction.machineId || p.action !== correction.action ||
          p.reason !== correction.reason || p.authorized_by !== correction.authorizedBy) throw new Error('Correction ID collision');
      return { duplicate: true };
    }
    let [pulses] = await c.query('SELECT event_id,machine_id,event_timestamp_ms,event_uncertainty_ms,part_schedule_id,is_good,correction_excluded FROM pulses WHERE event_id=? FOR UPDATE', [correction.eventId]);
    // A clock review can block the original central insertion before the
    // operator decides to exclude it. In that case preserve the verified
    // original and exclude it in the same central transaction; never expose a
    // temporary count or bypass review for an unexcluded event.
    if (central) {
      if (!originalPulse || originalPulse.event_id !== correction.eventId || originalPulse.machine_id !== correction.machineId)
        throw new Error('Correction original event identity is unavailable');
      if (!pulses.length && correction.action !== 'exclude') throw new Error('Original event must be excluded before restoration');
      // This also compares all immutable pulse evidence when the event already
      // exists, rejecting same-ID collisions instead of correcting another event.
      await syncVerifiedPulse(c, originalPulse, new Date(Number(originalPulse.event_timestamp_ms)));
      if (!pulses.length) [pulses] = await c.query('SELECT event_id,machine_id,event_timestamp_ms,event_uncertainty_ms,part_schedule_id,is_good,correction_excluded FROM pulses WHERE event_id=? FOR UPDATE', [correction.eventId]);
    }
    if (pulses.length !== 1 || pulses[0].machine_id !== correction.machineId) throw new Error('Identified counted event is unavailable');
    const p = pulses[0], excluded = Number(p.correction_excluded) === 1;
    if (excluded !== (correction.action === 'restore')) throw new Error('Correction action does not match current event state');
    const time = Number(p.event_timestamp_ms), u = Number(p.event_uncertainty_ms);
    if (!Number.isSafeInteger(time) || time < 1577836800000 || p.event_uncertainty_ms == null || !Number.isSafeInteger(u) || u < 0 || !p.part_schedule_id)
      throw new Error('Event has insufficient historical attribution');
    const machine = machines[0], segmentStart = new Date(machine.segment_start).getTime();
    if (!Number.isFinite(segmentStart)) throw new Error('Production segment history unavailable');
    const current = time - u >= segmentStart && Number(machine.active_schedule_id) === Number(p.part_schedule_id);
    const delta = correction.action === 'exclude' ? -1 : 1;
    const field = Number(p.is_good) === 1 ? 'good_count' : 'scrap_count';
    if (current) {
      const [updated] = await c.query(`UPDATE machines SET production_count=production_count+?, ${field}=${field}+? WHERE id=? AND production_count+?>=0 AND ${field}+?>=0`,
        [delta, delta, correction.machineId, delta, delta]);
      if (updated.affectedRows !== 1) throw new Error('Production counter cannot be corrected safely');
    } else {
      const [snapshots] = await c.query("SELECT part_name,operator,shift,schedule_id FROM production_records WHERE machine_id=? AND schedule_id=? AND start_time<=? AND end_time>? AND reset_reason<>'v2_correction' FOR UPDATE",
        [correction.machineId, p.part_schedule_id, new Date(time-u), new Date(time+u)]);
      if (snapshots.length !== 1) throw new Error('Unique closed production segment unavailable');
      const s = snapshots[0];
      await c.query("INSERT INTO production_records (machine_id,part_name,operator,shift,target,production_count,good_count,scrap_count,reset_reason,reset_by,start_time,end_time,schedule_id) VALUES (?,?,?,?,0,?,?,?,'v2_correction',?,?,?,?)",
        [correction.machineId, s.part_name, s.operator, getShiftForTimestamp(new Date(time)), delta,
          Number(p.is_good) === 1 ? delta : 0, Number(p.is_good) === 1 ? 0 : delta, correction.authorizedBy, new Date(time), new Date(time), s.schedule_id]);
    }
    await c.query('UPDATE pulses SET correction_excluded=? WHERE event_id=?', [delta === -1, correction.eventId]);
    await c.query('INSERT INTO v2_production_corrections (correction_id,event_id,machine_id,action,reason,authorized_by,central_synced) VALUES (?,?,?,?,?,?,?)',
      [correction.correctionId, correction.eventId, correction.machineId, correction.action, correction.reason, correction.authorizedBy, central]);
    return { duplicate: false };
  });
}

// Send in commit order, one at a time. Lost responses retry the same immutable ID.
export async function syncProductionCorrections(db, send, machineId = process.env.GATEWAY_MACHINE_ID) {
  const [rows] = await db.query('SELECT * FROM v2_production_corrections WHERE central_synced=FALSE' + (machineId ? ' AND machine_id = ?' : '') + ' ORDER BY sequence_id LIMIT 50', machineId ? [machineId] : []);
  for (const row of rows) {
    const correction = { correctionId: row.correction_id, eventId: row.event_id, machineId: row.machine_id,
      action: row.action, reason: row.reason, authorizedBy: row.authorized_by };
    const [original] = await db.query('SELECT machine_id,timestamp,cycle_time,is_good,part_schedule_id,event_id,event_timestamp_ms,event_uncertainty_ms,event_firmware_build_id,event_drift_ppm FROM pulses WHERE event_id=?', [row.event_id]);
    if (original.length !== 1) throw new Error('Correction original event unavailable');
    const result = await send({ ...correction, originalPulse: original[0] });
    if (!result || result.success !== true || result.correctionId !== correction.correctionId) throw new Error('Correction commit not confirmed');
    await db.query('UPDATE v2_production_corrections SET central_synced=TRUE WHERE correction_id=?', [correction.correctionId]);
  }
}

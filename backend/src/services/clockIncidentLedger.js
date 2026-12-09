import { randomBytes } from 'node:crypto';
import { runTransaction } from './transactionRetry.js';
import { getShiftForTimestamp, toDateOnlyString } from '../config/shifts.js';
import { enqueueClockIncident, readClockIncidentSpool, removeClockIncidentSpool, verifyClockIncidentSpoolWritable } from './clockIncidentSpool.js';

const ID = /^[a-f0-9]{32}$/;
const newId = () => randomBytes(16).toString('hex');

// Bounded request/response comparison. This detects a database host that is
// visibly out of alignment with the application; it cannot prove that either
// clock is correct or catch a rapid step and reversal between samples.
export async function databaseClockAligned(db, toleranceMs = 100) {
  const beforeWall = Date.now(), beforeMono = performance.now();
  try {
    const [[row]] = await db.query('SELECT UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS utc_ms');
    const afterWall = Date.now(), elapsed = performance.now() - beforeMono, dbMs = Number(row?.utc_ms);
    return Number.isFinite(dbMs) && Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 5000 &&
      Math.abs((afterWall - beforeWall) - elapsed) <= 20 && dbMs >= beforeWall - toleranceMs && dbMs <= afterWall + toleranceMs;
  } catch { return false; }
}

// Existing open sessions are conservatively treated as interrupted after a
// process restart. The machine row serializes session ownership across writers.
export async function startClockSession(db, { machineId, bootId, syncId, trustedUtcMs }) {
  if (!machineId || !ID.test(bootId || '') || !ID.test(syncId || '') || !Number.isSafeInteger(trustedUtcMs) || trustedUtcMs < 1577836800000)
    throw new Error('Invalid clock session evidence');
  await flushClockIncidentSpool(db);
  verifyClockIncidentSpoolWritable();
  const sessionId = newId();
  await runTransaction(db, async c => {
    const [machines] = await c.query('SELECT id FROM machines WHERE id=? FOR UPDATE', [machineId]);
    if (machines.length !== 1) throw new Error('Unknown clock session machine');
    const [proof] = await c.query('SELECT sent_utc_ms FROM v2_clock_sync_evidence WHERE machine_id=? AND boot_id=? AND sync_id=? FOR UPDATE', [machineId, bootId, syncId]);
    if (proof.length !== 1 || Number(proof[0].sent_utc_ms) !== trustedUtcMs) throw new Error('Clock session proof is unavailable');
    const [open] = await c.query("SELECT * FROM v2_clock_sessions WHERE machine_id=? AND state='open' FOR UPDATE", [machineId]);
    for (const prior of open) {
      await c.query("INSERT IGNORE INTO v2_clock_incidents (incident_id,session_id,machine_id,boot_id,sync_id,reason,last_trusted_utc_ms,detected_wall_ms,affected_from_ms,affected_to_ms) VALUES (?,?,?,?,?,'unclean_restart',?,?,0,NULL)",
        [prior.session_id, prior.session_id, machineId, prior.boot_id, prior.sync_id, prior.last_trusted_utc_ms, Date.now()]);
      await c.query("UPDATE v2_clock_sessions SET state='incident' WHERE session_id=? AND state='open'", [prior.session_id]);
    }
    await c.query("INSERT INTO v2_clock_sessions (session_id,machine_id,boot_id,sync_id,started_utc_ms,last_trusted_utc_ms,state) VALUES (?,?,?,?,?,?,'open')",
      [sessionId, machineId, bootId, syncId, trustedUtcMs, trustedUtcMs]);
  });
  return sessionId;
}

export async function renewClockSession(db, sessionId, { bootId, syncId, trustedUtcMs }) {
  if (!ID.test(sessionId || '') || !ID.test(bootId || '') || !ID.test(syncId || '') || !Number.isSafeInteger(trustedUtcMs)) throw new Error('Invalid clock renewal');
  const [result] = await db.query("UPDATE v2_clock_sessions SET boot_id=?,sync_id=?,last_trusted_utc_ms=? WHERE session_id=? AND state='open'", [bootId, syncId, trustedUtcMs, sessionId]);
  if (result.affectedRows !== 1) throw new Error('Clock session is no longer open');
}

export function queueClockSessionIncident(sessionId, reason, detectedWallMs = Date.now()) {
  if (!ID.test(sessionId || '') || !/^[a-z_]{1,48}$/.test(reason || '')) throw new Error('Invalid clock incident');
  return enqueueClockIncident({ kind: 'session', id: sessionId, reason, detectedWallMs });
}

async function persistSpooledIncident(db, item) {
  const { id: sessionId, reason, detectedWallMs } = item;
  await runTransaction(db, async c => {
    if (item.kind === 'external') {
      const [machines] = await c.query('SELECT id FROM machines WHERE id=? FOR UPDATE', [item.machineId]);
      if (machines.length !== 1) throw new Error('Clock incident machine is unavailable');
      const unknown = '0'.repeat(32);
      await c.query("INSERT IGNORE INTO v2_clock_sessions (session_id,machine_id,boot_id,sync_id,started_utc_ms,last_trusted_utc_ms,state) VALUES (?,?,?,?,0,0,'incident')", [sessionId, item.machineId, unknown, unknown]);
    }
    const [sessions] = await c.query('SELECT * FROM v2_clock_sessions WHERE session_id=? FOR UPDATE', [sessionId]);
    const s = sessions[0]; if (!s) throw new Error('Clock session is missing');
    if (item.kind === 'external' && s.machine_id !== item.machineId) throw new Error('Clock incident session ID collision');
    // Unknown clock steps can affect any existing attribution. A zero lower
    // bound and open upper bound intentionally avoid guessing the interval.
    const wall = Number.isSafeInteger(detectedWallMs) && detectedWallMs >= 0 ? detectedWallMs : null;
    await c.query('INSERT IGNORE INTO v2_clock_incidents (incident_id,session_id,machine_id,boot_id,sync_id,reason,last_trusted_utc_ms,detected_wall_ms,affected_from_ms,affected_to_ms) VALUES (?,?,?,?,?,?,?,?,0,NULL)',
      [sessionId, sessionId, s.machine_id, s.boot_id, s.sync_id, reason, s.last_trusted_utc_ms, wall]);
    await c.query("UPDATE v2_clock_sessions SET state='incident' WHERE session_id=? AND state='open'", [sessionId]);
  });
}

let spoolFlush;
export async function flushClockIncidentSpool(db) {
  if (spoolFlush) return spoolFlush;
  spoolFlush = (async () => {
    for (;;) {
      const items = readClockIncidentSpool();
      if (!items.length) break;
      for (const item of items) {
        await persistSpooledIncident(db, item);
        removeClockIncidentSpool(item.id);
      }
    }
  })();
  try { await spoolFlush; } finally { spoolFlush = null; }
}
export async function recordClockIncident(db, sessionId, reason, detectedWallMs = Date.now()) {
  queueClockSessionIncident(sessionId, reason, detectedWallMs);
  await flushClockIncidentSpool(db);
}

export function startClockIncidentSpoolRecovery(db, logger, intervalMs = 5000) {
  if (process.env.NODE_ENV !== 'production' || process.env.PULSE_V2_PRODUCTION_ENABLE !== 'true') return null;
  const run = () => void flushClockIncidentSpool(db).catch(error => logger.error(`Clock incident local storage/recovery failure: ${error.message}`));
  run();
  const timer = setInterval(run, intervalMs); timer.unref?.(); return timer;
}

// Central has no trustworthy Pi boot/sync context for a local database-clock
// failure. All-zero identifiers and last-trusted time 0 explicitly mean unknown.
const activeExternalIncidents = new Map();
const externalSessions = new Map(), externalSessionStarts = new Map(), pendingExternalFaults = new Map();
export function clearExternalClockIncident(machineId) { activeExternalIncidents.delete(machineId); }

export async function ensureExternalClockSession(db, machineId) {
  await flushClockIncidentSpool(db);
  if (pendingExternalFaults.has(machineId)) await recordExternalClockIncident(db, machineId, pendingExternalFaults.get(machineId).reason);
  if (externalSessions.has(machineId)) return externalSessions.get(machineId);
  if (externalSessionStarts.has(machineId)) return externalSessionStarts.get(machineId);
  verifyClockIncidentSpoolWritable();
  const start = (async () => {
    const id = newId(), unknown = '0'.repeat(32);
    await runTransaction(db, async c => {
      const [machines] = await c.query('SELECT id FROM machines WHERE id=? FOR UPDATE', [machineId]);
      if (machines.length !== 1) throw new Error('Clock session machine is unavailable');
      const [open] = await c.query("SELECT * FROM v2_clock_sessions WHERE machine_id=? AND state='open' FOR UPDATE", [machineId]);
      for (const prior of open) {
        await c.query("INSERT IGNORE INTO v2_clock_incidents (incident_id,session_id,machine_id,boot_id,sync_id,reason,last_trusted_utc_ms,detected_wall_ms,affected_from_ms,affected_to_ms) VALUES (?,?,?,?,?,'unclean_restart',?,?,0,NULL)",
          [prior.session_id, prior.session_id, machineId, prior.boot_id, prior.sync_id, prior.last_trusted_utc_ms, Date.now()]);
        await c.query("UPDATE v2_clock_sessions SET state='incident' WHERE session_id=? AND state='open'", [prior.session_id]);
      }
      // Central lacks direct evidence of the ESP32 boot/sync and UTC bound.
      await c.query("INSERT INTO v2_clock_sessions (session_id,machine_id,boot_id,sync_id,started_utc_ms,last_trusted_utc_ms,state) VALUES (?,?,?,?,0,0,'open')", [id, machineId, unknown, unknown]);
    });
    externalSessions.set(machineId, id); return id;
  })();
  externalSessionStarts.set(machineId, start);
  try { return await start; } finally { externalSessionStarts.delete(machineId); }
}

export async function lockExternalClockSession(connection, machineId) {
  const id = externalSessions.get(machineId);
  if (!id) throw new Error('Central clock session is unavailable');
  const [rows] = await connection.query('SELECT state FROM v2_clock_sessions WHERE session_id=? FOR UPDATE', [id]);
  if (rows.length !== 1 || rows[0].state !== 'open') { externalSessions.delete(machineId); throw new Error('Central clock session is no longer open'); }
}

export async function recordExternalClockIncident(db, machineId, reason) {
  if (!/^[A-Za-z0-9_-]{1,50}$/.test(machineId || '') || !/^[a-z_]{1,48}$/.test(reason || '')) throw new Error('Invalid external clock incident');
  if (activeExternalIncidents.has(machineId)) return activeExternalIncidents.get(machineId);
  const activeSession = externalSessions.get(machineId);
  const id = activeSession || pendingExternalFaults.get(machineId)?.id || newId();
  const detectedWallMs = pendingExternalFaults.get(machineId)?.detectedWallMs ?? Date.now();
  pendingExternalFaults.set(machineId, { id, reason, detectedWallMs });
  if (activeSession) queueClockSessionIncident(id, reason, detectedWallMs);
  else enqueueClockIncident({ kind: 'external', id, machineId, reason, detectedWallMs });
  await flushClockIncidentSpool(db);
  externalSessions.delete(machineId);
  pendingExternalFaults.delete(machineId); activeExternalIncidents.set(machineId, id);
  return id;
}

// Re-audit is intentionally non-correcting: an incident makes chronology
// ambiguous, so even matching historical evidence is flagged for human review.
// Cursor and (incident,event) primary key make interruption and retries safe.
export async function auditClockIncidentBatch(db, incidentId, limit = 50) {
  if (!ID.test(incidentId || '') || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid audit request');
  return runTransaction(db, async c => {
    const [incidents] = await c.query('SELECT * FROM v2_clock_incidents WHERE incident_id=? FOR UPDATE', [incidentId]);
    const incident = incidents[0]; if (!incident || incident.audit_state !== 'pending') return 0;
    const [events] = await c.query('SELECT event_id,event_timestamp_ms,event_uncertainty_ms,event_firmware_build_id,event_drift_ppm,part_schedule_id FROM pulses WHERE machine_id=? AND event_id IS NOT NULL AND event_id>? ORDER BY event_id LIMIT ?',
      [incident.machine_id, incident.audit_cursor, limit]);
    for (const event of events) {
      const [raw] = await c.query('SELECT boot_id,sync_id,monotonic64_ms,utc_candidate_ms,uncertainty_ms FROM uncertain_pulse_events WHERE event_id=? AND machine_id=?', [event.event_id, incident.machine_id]);
      const e = raw[0]; let details = 'Clock incident: chronology requires review';
      const time = Number(event.event_timestamp_ms), u = Number(event.event_uncertainty_ms), drift = Number(event.event_drift_ppm);
      if (!e || event.event_timestamp_ms == null || event.event_uncertainty_ms == null || event.event_drift_ppm == null ||
          !Number.isSafeInteger(time) || time < 1577836800000 || time >= 4102444800000 ||
          !Number.isSafeInteger(u) || u < 0 || u > 60000 || !Number.isSafeInteger(drift) || drift <= 0 || drift > 1000000 ||
          Number(e.utc_candidate_ms) !== time || Number(e.uncertainty_ms) !== u || !event.part_schedule_id) {
        details = 'Clock, event or schedule evidence is missing or conflicting';
      } else {
        const [proof] = await c.query('SELECT sent_utc_ms,anchor_monotonic_ms,ntp_uncertainty_ms,round_trip_ms,firmware_build_id,firmware_drift_ppm FROM v2_clock_sync_evidence WHERE machine_id=? AND boot_id=? AND sync_id=?', [incident.machine_id, e.boot_id, e.sync_id]);
        const [history] = await c.query('SELECT effective_at,observed_status,schedule_id,segment_start,part_name,operator_name FROM v2_machine_history WHERE machine_id=? AND effective_at<=? ORDER BY effective_at DESC,id DESC LIMIT 2', [incident.machine_id, new Date(time - u)]);
        const [changes] = await c.query('SELECT id FROM v2_machine_history WHERE machine_id=? AND effective_at>? AND effective_at<=? LIMIT 1', [incident.machine_id, new Date(time - u), new Date(time + u)]);
        const age = Number(e.monotonic64_ms) - Number(proof[0]?.anchor_monotonic_ms);
        const p = proof[0], h = history[0];
        let valid = !!p && Number.isSafeInteger(age) && age >= 0 && age <= 86400000 &&
          Number(p.sent_utc_ms) + age === time && p.firmware_build_id === event.event_firmware_build_id && Number(p.firmware_drift_ppm) === drift &&
          u >= Number(p.ntp_uncertainty_ms) + Number(p.round_trip_ms) + 100 + Math.ceil(age * drift / 1000000) &&
          getShiftForTimestamp(new Date(time - u)) === getShiftForTimestamp(new Date(time + u)) &&
          toDateOnlyString(new Date(time - u)) === toDateOnlyString(new Date(time + u));
        if (!valid ||
            !history.length || history[0].observed_status !== 'Running' || Number(history[0].schedule_id) !== Number(event.part_schedule_id) ||
            !h.segment_start || new Date(h.segment_start).getTime() > time - u || changes.length ||
            (history.length > 1 && new Date(history[0].effective_at).getTime() === new Date(history[1].effective_at).getTime())) valid = false;
        if (valid) {
          const [machines] = await c.query('SELECT segment_start,active_schedule_id FROM machines WHERE id=?', [incident.machine_id]);
          const current = machines[0] && new Date(machines[0].segment_start).getTime() === new Date(h.segment_start).getTime() &&
            Number(machines[0].active_schedule_id) === Number(event.part_schedule_id);
          if (!current) {
            const [snapshots] = await c.query("SELECT part_name,operator FROM production_records WHERE machine_id=? AND schedule_id=? AND start_time=? AND end_time>? AND reset_reason<>'v2_correction'", [incident.machine_id, event.part_schedule_id, h.segment_start, new Date(time + u)]);
            valid = snapshots.length === 1 && (snapshots[0].part_name ?? null) === (h.part_name ?? null) && (snapshots[0].operator ?? null) === (h.operator_name ?? null);
          }
        }
        if (!valid) details = 'Clock, machine state, schedule or segment evidence requires review';
      }
      await c.query("INSERT IGNORE INTO v2_clock_event_audits (incident_id,event_id,machine_id,outcome,details) VALUES (?,?,?,'needs_review',?)",
        [incidentId, event.event_id, incident.machine_id, details]);
    }
    const cursor = events.length ? events[events.length - 1].event_id : incident.audit_cursor;
    await c.query('UPDATE v2_clock_incidents SET audit_cursor=?,audit_state=? WHERE incident_id=?',
      [cursor, events.length < limit ? 'review_required' : 'pending', incidentId]);
    return events.length;
  });
}

export function startCentralClockIncidentAudit(db, logger, intervalMs = 5000) {
  if (process.env.NODE_ENV !== 'production' || process.env.IS_EDGE_GATEWAY === 'true' || process.env.PULSE_V2_PRODUCTION_ENABLE !== 'true') return null;
  let running = false;
  return setInterval(async () => {
    if (running) return; running = true;
    try {
      const [rows] = await db.query("SELECT incident_id FROM v2_clock_incidents WHERE audit_state='pending' ORDER BY created_at LIMIT 1");
      if (rows.length) await auditClockIncidentBatch(db, rows[0].incident_id);
    } catch (error) { logger.warn(`Central clock incident audit failed: ${error.message}`); }
    finally { running = false; }
  }, intervalMs);
}

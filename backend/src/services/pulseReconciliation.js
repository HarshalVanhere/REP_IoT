import { attributePulse } from './pulseAttribution.js';
import { getShiftForTimestamp, toDateOnlyString } from '../config/shifts.js';
import { withMachineLock } from '../utils/machineLock.js';
import { runTransaction } from './transactionRetry.js';
import { productionPulsePolicy } from './productionPulsePolicy.js';
import { noteVerifiedDataActivity } from './dataActivity.js';
import { logger } from '../utils/logger.js';
import { startClockSession, renewClockSession, recordClockIncident, queueClockSessionIncident, flushClockIncidentSpool, auditClockIncidentBatch, databaseClockAligned } from './clockIncidentLedger.js';

// An application state carried across a process restart is not proof that the
// CNC remained in that state during the gap. Production attribution requires a
// fresh state observation recorded during this process lifetime.
let productionObservationStartMs = null;
let productionClockWallMs = null, productionClockMonoMs = null, productionClockLastSyncMonoMs = null;
let productionClockSessionId = null;
let productionClockBootId = null;
const pendingClockIncidents = new Map();
let incidentFlush = null;
const PRODUCTION_CLOCK_COVERAGE_MS = 120000;

function productionClockContinuous() {
  if (productionObservationStartMs === null) return false;
  const wall = Date.now(), mono = performance.now();
  const wallDelta = wall - productionClockWallMs, monoDelta = mono - productionClockMonoMs;
  const expired = mono - productionClockLastSyncMonoMs > PRODUCTION_CLOCK_COVERAGE_MS;
  const discontinuity = monoDelta < 0 || Math.abs(wallDelta - monoDelta) > 20;
  if (expired || discontinuity) {
    logger.warn(discontinuity
      ? 'Production clock continuity lost; new events remain uncertain and recent attribution requires review.'
      : 'Production clock synchronization expired; new events remain uncertain until fresh evidence and state observation.');
    invalidateProductionClockCoverage(discontinuity ? 'wall_clock_discontinuity' : 'synchronization_expired'); return false;
  }
  return true;
}

// Called after a synchronized clock exchange has been durably recorded in the
// current process. A saved status or an unsynchronized startup clock alone must
// never establish coverage after restart.
export async function flushProductionClockIncidents(db) {
  if (incidentFlush) return incidentFlush;
  incidentFlush = (async () => {
    for (const [sessionId, incident] of pendingClockIncidents) {
      await recordClockIncident(db, sessionId, incident.reason, incident.detectedWallMs);
      pendingClockIncidents.delete(sessionId);
    }
    await flushClockIncidentSpool(db);
  })();
  try { await incidentFlush; } finally { incidentFlush = null; }
}

export async function noteProductionClockReady(db, evidence) {
  if (process.env.NODE_ENV !== 'production') return false;
  if (!db || !evidence || typeof evidence.isCurrent !== 'function' || !evidence.isCurrent()) return false;
  if (productionClockBootId && productionClockBootId !== evidence.bootId) invalidateProductionClockCoverage('firmware_restart');
  if (productionObservationStartMs !== null) productionClockContinuous();
  if (!await databaseClockAligned(db)) {
    invalidateProductionClockCoverage('database_clock_invalid'); await flushProductionClockIncidents(db); return false;
  }
  await flushProductionClockIncidents(db);
  if (!evidence.isCurrent()) return false;
  const context = { bootId: evidence.bootId, syncId: evidence.syncId, trustedUtcMs: evidence.trustedUtcMs };
  if (productionObservationStartMs === null) {
    const sessionId = await startClockSession(db, { machineId: evidence.machineId, ...context });
    productionClockSessionId = sessionId;
    if (!evidence.isCurrent()) { invalidateProductionClockCoverage('serial_interruption'); await flushProductionClockIncidents(db); return false; }
    productionObservationStartMs = Date.now();
    productionClockBootId = evidence.bootId;
    productionClockWallMs = productionObservationStartMs; productionClockMonoMs = performance.now();
  } else {
    await renewClockSession(db, productionClockSessionId, context);
    if (!evidence.isCurrent()) { invalidateProductionClockCoverage('serial_interruption'); await flushProductionClockIncidents(db); return false; }
  }
  productionClockLastSyncMonoMs = performance.now();
  return true;
}
export function invalidateProductionClockCoverage(reason = 'serial_interruption') {
  if (process.env.NODE_ENV === 'production') {
    const hadSession = !!productionClockSessionId;
    if (productionClockSessionId && !pendingClockIncidents.has(productionClockSessionId)) {
      const incident = { reason, detectedWallMs: Date.now() };
      pendingClockIncidents.set(productionClockSessionId, incident);
      try { queueClockSessionIncident(productionClockSessionId, reason, incident.detectedWallMs); }
      catch (error) { logger.error(`Clock incident local storage failure; production attribution blocked: ${error.message}`); }
    }
    productionClockSessionId = null;
    productionClockBootId = null;
    productionObservationStartMs = null; productionClockWallMs = null; productionClockMonoMs = null; productionClockLastSyncMonoMs = null;
    return hadSession;
  }
  return false;
}

// The common transaction is reached through either the explicitly isolated
// simulation wrapper or the production wrapper that verifies signed acceptance.
async function reconcilePulse(db, eventId, maxUncertaintyMs, driftPpm, productionPolicy = null) {
  if (process.env.NODE_ENV === 'production' && !productionPolicy) throw new Error('Production acceptance is required');
  if (db.isMock) throw new Error('Reconciliation requires transactional MySQL');
  const [lookup] = await db.query('SELECT machine_id FROM uncertain_pulse_events WHERE event_id = ?', [eventId]);
  if (!lookup.length) return 'missing';
  return withMachineLock(lookup[0].machine_id, async () => {
    return runTransaction(db, async c => {
      if (productionPolicy && !productionClockContinuous()) return 'uncertain';
      if (productionPolicy) {
        const [sessions] = await c.query('SELECT state FROM v2_clock_sessions WHERE session_id=? FOR UPDATE', [productionClockSessionId]);
        if (sessions.length !== 1 || sessions[0].state !== 'open') {
          invalidateProductionClockCoverage('clock_session_invalid'); return 'uncertain';
        }
      }
      const [rows] = await c.query('SELECT * FROM uncertain_pulse_events WHERE event_id = ? FOR UPDATE', [eventId]);
      const e = rows[0];
      if (!e || e.resolution !== 'uncertain') return 'already_processed';
      const utc = Number(e.utc_candidate_ms), uncertainty = Number(e.uncertainty_ms);
      if (!e.boot_id || !e.sync_id || /^0+$/.test(e.sync_id) || !Number.isSafeInteger(utc) || utc < 1577836800000 ||
          e.uncertainty_ms == null || !Number.isSafeInteger(uncertainty) || uncertainty < 0 || uncertainty > maxUncertaintyMs ||
          !Number.isSafeInteger(driftPpm) || driftPpm <= 0 || driftPpm > 1000000) {
        return 'uncertain';
      }
      const [proofs] = await c.query('SELECT * FROM v2_clock_sync_evidence WHERE sync_id = ? AND machine_id = ? AND boot_id = ? FOR UPDATE',
        [e.sync_id, e.machine_id, e.boot_id]);
      const proof = proofs[0];
      const mono = Number(e.monotonic64_ms), anchorMono = Number(proof?.anchor_monotonic_ms), sent = Number(proof?.sent_utc_ms);
      const ntp = Number(proof?.ntp_uncertainty_ms), rtt = Number(proof?.round_trip_ms), age = mono - anchorMono;
      if (!proof || (productionPolicy && (proof.firmware_build_id !== productionPolicy.firmwareBuildId ||
          Number(proof.firmware_drift_ppm) !== productionPolicy.driftPpm)) ||
          ![mono, anchorMono, sent, ntp, rtt].every(Number.isSafeInteger) || age < 0 || age > PRODUCTION_CLOCK_COVERAGE_MS ||
          ntp < 0 || ntp > 10000 || rtt < 0 || rtt > 5000 || utc !== sent + age ||
          uncertainty < ntp + rtt + 100 + Math.ceil(age * driftPpm / 1000000)) {
        return 'uncertain';
      }
      const earliest = utc - uncertainty, latest = utc + uncertainty;
      if (getShiftForTimestamp(new Date(earliest)) !== getShiftForTimestamp(new Date(latest)) ||
          toDateOnlyString(new Date(earliest)) !== toDateOnlyString(new Date(latest))) {
        return 'uncertain';
      }
      const [machineRows] = await c.query('SELECT segment_start, active_schedule_id FROM machines WHERE id = ? FOR UPDATE', [e.machine_id]);
      const machine = machineRows[0];
      const segmentStart = machine?.segment_start ? new Date(machine.segment_start).getTime() : NaN;
      if (!Number.isFinite(segmentStart)) return 'uncertain';
      // The Pi mirrors the active schedule but does not populate part_schedules.
      // Only the migration-backed gateway observation history is usable here.
      // Its baseline is an explicit coverage boundary, never historical proof.
      const [coverage] = await c.query("SELECT id FROM v2_machine_history WHERE machine_id = ? AND source IN ('baseline','created') AND effective_at <= ? ORDER BY effective_at LIMIT 1 FOR UPDATE",
        [e.machine_id, new Date(earliest)]);
      const [before] = await c.query('SELECT id, effective_at, observed_status, schedule_id, segment_start, part_name, operator_name FROM v2_machine_history WHERE machine_id = ? AND effective_at <= ? ORDER BY effective_at DESC, id DESC LIMIT 2 FOR UPDATE',
        [e.machine_id, new Date(earliest)]);
      const [during] = await c.query('SELECT id FROM v2_machine_history WHERE machine_id = ? AND effective_at > ? AND effective_at <= ? LIMIT 1 FOR UPDATE',
        [e.machine_id, new Date(earliest), new Date(latest)]);
      const anchor = before[0];
      const anchorMs = anchor?.effective_at ? new Date(anchor.effective_at).getTime() : NaN;
      const sameTime = before.length > 1 && new Date(before[1].effective_at).getTime() === anchorMs;
      const historicSegmentStart = anchor?.segment_start ? new Date(anchor.segment_start).getTime() : NaN;
      // Data-only mode trusts complete durable PPC history, not relay status
      // continuity across restart. Event clock proof is still process-current.
      const needsFreshStatusObservation = productionPolicy?.interlockValidated !== false;
      if (!coverage.length || !anchor || !Number.isFinite(anchorMs) || sameTime || during.length ||
          (productionPolicy && needsFreshStatusObservation &&
            (productionObservationStartMs === null || anchorMs < productionObservationStartMs)) ||
          !Number.isFinite(historicSegmentStart) || earliest < historicSegmentStart) {
        return 'uncertain';
      }
      const result = attributePulse({ earliestMs: earliest, latestMs: latest, historyComplete: true,
        requireRunningState: productionPolicy?.interlockValidated !== false,
        statuses: [{ status: anchor.observed_status, startMs: anchorMs, endMs: latest + 1 }],
        schedules: anchor.schedule_id == null ? [] : [{ id: Number(anchor.schedule_id), startMs: anchorMs, endMs: latest + 1 }] });
      if (result.kind === 'stopped') {
        await c.query("UPDATE uncertain_pulse_events SET resolution = 'stopped' WHERE event_id = ? AND resolution = 'uncertain'", [eventId]);
        if (productionPolicy && !productionClockContinuous()) throw new Error('Clock continuity lost before commit');
        return 'stopped';
      }
      if (result.kind !== 'countable') {
        return 'uncertain';
      }
      const current = historicSegmentStart === segmentStart && earliest >= segmentStart &&
        Number(machine.active_schedule_id) === result.scheduleId;
      let snapshot = null;
      if (!current) {
        const [snapshots] = await c.query("SELECT id, part_name, operator, shift, schedule_id FROM production_records WHERE machine_id = ? AND schedule_id = ? AND start_time = ? AND end_time > ? AND reset_reason <> 'v2_correction' FOR UPDATE",
          [e.machine_id, result.scheduleId, new Date(historicSegmentStart), new Date(latest)]);
        if (snapshots.length !== 1 || (snapshots[0].part_name ?? null) !== (anchor.part_name ?? null) ||
            (snapshots[0].operator ?? null) !== (anchor.operator_name ?? null)) {
          return 'uncertain';
        }
        snapshot = snapshots[0];
      }
      await c.query('INSERT INTO pulses (machine_id, timestamp, cycle_time, is_good, part_schedule_id, synced, event_id, event_timestamp_ms, event_uncertainty_ms, event_firmware_build_id, event_drift_ppm) VALUES (?, ?, ?, TRUE, ?, FALSE, ?, ?, ?, ?, ?)',
        [e.machine_id, new Date(Math.floor(utc / 1000) * 1000), e.cycle_time, result.scheduleId, eventId, utc, uncertainty,
          productionPolicy?.firmwareBuildId ?? null, productionPolicy?.driftPpm ?? null]);
      if (current) {
        const [updated] = await c.query('UPDATE machines SET production_count = production_count + 1, good_count = good_count + 1, last_pulse = CASE WHEN last_pulse IS NULL OR last_pulse < ? THEN ? ELSE last_pulse END WHERE id = ?',
          [new Date(utc), new Date(utc), e.machine_id]);
        if (updated.affectedRows !== 1) throw new Error('Machine counter update failed');
        if (productionPolicy?.interlockValidated === false)
          await noteVerifiedDataActivity(c, { machineId: e.machine_id, eventTimeMs: utc, uncertaintyMs: uncertainty });
      } else {
        await c.query("INSERT INTO production_records (machine_id, part_name, operator, shift, target, production_count, good_count, scrap_count, reset_reason, reset_by, start_time, end_time, schedule_id) VALUES (?, ?, ?, ?, 0, 1, 1, 0, 'v2_correction', 'system', ?, ?, ?)",
          [e.machine_id, snapshot.part_name, snapshot.operator, getShiftForTimestamp(new Date(utc)), new Date(utc), new Date(utc), snapshot.schedule_id]);
      }
      await c.query("UPDATE uncertain_pulse_events SET resolution = 'counted' WHERE event_id = ? AND resolution = 'uncertain'", [eventId]);
      if (productionPolicy && !productionClockContinuous()) throw new Error('Clock continuity lost before commit');
      return 'counted';
    });
  });
}

export async function reconcileSimulatedPulse(db, eventId, maxUncertaintyMs = 5000, driftPpm = 0) {
  if (!['test', 'development'].includes(process.env.NODE_ENV)) throw new Error('Simulated reconciliation requires explicit test or development mode');
  return reconcilePulse(db, eventId, maxUncertaintyMs, driftPpm);
}

export async function reconcileProductionPulse(db, eventId) {
  if (process.env.NODE_ENV !== 'production') throw new Error('Production reconciliation requires production mode');
  if (productionObservationStartMs !== null && !productionClockContinuous()) { await flushProductionClockIncidents(db); return 'uncertain'; }
  if (!await databaseClockAligned(db)) { invalidateProductionClockCoverage('database_clock_invalid'); await flushProductionClockIncidents(db); return 'uncertain'; }
  await flushProductionClockIncidents(db);
  const [events] = await db.query('SELECT machine_id FROM uncertain_pulse_events WHERE event_id = ?', [eventId]);
  if (!events.length) return 'missing';
  const policy = await productionPulsePolicy(db, events[0].machine_id);
  if (!policy) {
    if (productionObservationStartMs !== null) logger.warn('Production v2 readiness lost; clock coverage cleared and events remain uncertain.');
    invalidateProductionClockCoverage(); return 'uncertain';
  }
  try { return await reconcilePulse(db, eventId, policy.maxUncertaintyMs, policy.driftPpm, policy); }
  finally { await flushProductionClockIncidents(db); }
}

export async function reconcileSimulatedBatch(db, limit = 50, afterId = '', onCounted = async () => {}, maxUncertaintyMs = 5000, driftPpm = 0) {
  // A cursor prevents permanently uncertain early records starving later ones.
  const [events] = await db.query("SELECT event_id, machine_id FROM uncertain_pulse_events WHERE resolution = 'uncertain' AND event_id > ? ORDER BY event_id LIMIT ?", [afterId, limit]);
  for (const e of events) if (await reconcileSimulatedPulse(db, e.event_id, maxUncertaintyMs, driftPpm) === 'counted') await onCounted(e.machine_id);
  return events.length === limit ? events[events.length - 1].event_id : '';
}

export function startSimulatedReconciliation(db, logger, intervalMs = 5000, onCounted = async () => {}) {
  if (!['test', 'development'].includes(process.env.NODE_ENV) || process.env.IS_EDGE_GATEWAY !== 'true' ||
      process.env.PULSE_V2_ARCHIVE_TEST !== 'true' || process.env.PULSE_V2_SIMULATED_TRUST !== 'true') return null;
  const maxUncertaintyMs = Number(process.env.PULSE_V2_TEST_MAX_UNCERTAINTY_MS ?? 5000);
  const driftPpm = Number(process.env.PULSE_V2_TEST_DRIFT_PPM ?? 0);
  if (!Number.isSafeInteger(maxUncertaintyMs) || maxUncertaintyMs < 0 || maxUncertaintyMs > 60000 ||
      !Number.isSafeInteger(driftPpm) || driftPpm <= 0 || driftPpm > 1000000) {
    logger.error('Invalid simulated v2 uncertainty limit; reconciliation disabled.');
    return null;
  }
  let running = false;
  let cursor = '';
  return setInterval(async () => {
    if (running) return;
    running = true;
    try { cursor = await reconcileSimulatedBatch(db, 50, cursor, onCounted, maxUncertaintyMs, driftPpm); }
    catch (error) { logger.warn(`Simulated v2 reconciliation failed: ${error.message}`); }
    finally { running = false; }
  }, intervalMs);
}

// The worker is wired into the backend but performs no counting without a
// current signed machine acceptance, matching clock proof and migrated schema.
export function startProductionReconciliation(db, logger, intervalMs = 5000, onCounted = async () => {}) {
  if (process.env.NODE_ENV !== 'production' || process.env.IS_EDGE_GATEWAY !== 'true' ||
      process.env.PULSE_V2_PRODUCTION_ENABLE !== 'true') return null;
  let running = false, cursor = '';
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      if (productionObservationStartMs !== null) productionClockContinuous();
      if (productionObservationStartMs !== null && !await databaseClockAligned(db)) invalidateProductionClockCoverage('database_clock_invalid');
      await flushProductionClockIncidents(db);
      const [incidents] = await db.query("SELECT incident_id FROM v2_clock_incidents WHERE audit_state='pending' ORDER BY created_at LIMIT 1");
      if (incidents.length) await auditClockIncidentBatch(db, incidents[0].incident_id);
      // Old unqualified events cannot meet this process's coverage boundary.
      // Keep them intact, but do not let their UUID order delay fresh counting.
      if (productionObservationStartMs === null) return;
      const [events] = await db.query("SELECT event_id,machine_id FROM uncertain_pulse_events WHERE resolution='uncertain' AND utc_candidate_ms >= ? AND event_id > ? ORDER BY event_id LIMIT 50", [productionObservationStartMs, cursor]);
      for (const e of events) if (await reconcileProductionPulse(db, e.event_id) === 'counted') await onCounted(e.machine_id);
      cursor = events.length === 50 ? events[events.length - 1].event_id : '';
    } catch (error) { logger.warn(`Production v2 reconciliation failed: ${error.message}`); }
    finally { running = false; }
  }, intervalMs);
}

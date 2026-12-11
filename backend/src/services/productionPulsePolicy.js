import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { authorizationScopeDigest, verifyAcceptanceSignature } from './acceptanceRecord.js';

// A production activation requires an independently signed hardware acceptance
// record and explicit configuration. No test flag or test drift is accepted.
// The trusted key and records are operational credentials, not shipped defaults.
export async function productionPulsePolicy(db, machineId) {
  if (process.env.NODE_ENV !== 'production' || process.env.PULSE_V2_PRODUCTION_ENABLE !== 'true' ||
      process.env.PULSE_V2_ARCHIVE_TEST === 'true' || process.env.PULSE_V2_SIMULATED_TRUST === 'true' ||
      Number(process.env.PULSE_V2_TEST_DRIFT_PPM || 0) !== 0 || !(process.env.SYNC_API_KEY || (process.env.IS_EDGE_GATEWAY === 'false' && process.env.FLEET_PROFILE_DIR)) || db.isMock ||
      !/^[A-Za-z0-9_-]{1,50}$/.test(machineId || '') || !process.env.PULSE_V2_ACCEPTANCE_DIR ||
      !process.env.PULSE_V2_ACCEPTANCE_PUBLIC_KEY) return null;
  try {
    const [raw, key] = await Promise.all([
      readFile(join(process.env.PULSE_V2_ACCEPTANCE_DIR, `${machineId}.json`), 'utf8'),
      readFile(process.env.PULSE_V2_ACCEPTANCE_PUBLIC_KEY, 'utf8')
    ]);
    const record = JSON.parse(raw), p = record.payload;
    if (!p || ![1, 2].includes(p.version) || p.machineId !== machineId || !/^[a-f0-9]{64}$/.test(p.firmwareBuildId || '') ||
        !Number.isSafeInteger(p.driftPpm) || p.driftPpm <= 0 || p.driftPpm > 1000000 ||
        !Number.isSafeInteger(p.maxUncertaintyMs) || p.maxUncertaintyMs < 100 || p.maxUncertaintyMs > 60000 ||
        p.clockValidated !== true || p.journalValidated !== true || typeof p.interlockValidated !== 'boolean' ||
        typeof p.acceptanceId !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(p.acceptanceId) ||
        !verifyAcceptanceSignature(record, key)) return null;
    if (p.version === 1 && (typeof p.expiresAt !== 'string' || !Number.isFinite(Date.parse(p.expiresAt)) || Date.parse(p.expiresAt) <= Date.now())) return null;
    if (p.version === 2) {
      if (p.expiresAt !== null || p.reviewPolicy !== 'change-controlled' || typeof p.issuedAt !== 'string' ||
          !Number.isFinite(Date.parse(p.issuedAt)) || Date.parse(p.issuedAt) > Date.now() ||
          !/^[a-f0-9]{64}$/.test(p.edgeScopeSha256 || '') || !/^[a-f0-9]{64}$/.test(p.centralScopeSha256 || '') ||
          !['true', 'false'].includes(process.env.IS_EDGE_GATEWAY)) return null;
      const expected = process.env.IS_EDGE_GATEWAY === 'true' ? p.edgeScopeSha256 : p.centralScopeSha256;
      if (await authorizationScopeDigest(undefined, process.env, machineId) !== expected) return null;
    }
    const [tables] = await db.query("SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('machines','pulses','production_records','uncertain_pulse_events','v2_clock_sync_evidence','v2_machine_history','v2_clock_sessions','v2_clock_incidents','v2_clock_event_audits','v2_production_corrections')");
    if (tables.length !== 10 || tables.some(t => String(t.ENGINE).toUpperCase() !== 'INNODB')) return null;
    const [keys] = await db.query("SELECT INDEX_NAME,COLUMN_NAME,NON_UNIQUE,SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='pulses' AND INDEX_NAME='uniq_pulses_event_id') OR (TABLE_NAME='uncertain_pulse_events' AND INDEX_NAME='PRIMARY')) ORDER BY INDEX_NAME,SEQ_IN_INDEX");
    if (keys.length !== 2 || keys.some(k => k.COLUMN_NAME !== 'event_id' || Number(k.NON_UNIQUE) !== 0 || Number(k.SEQ_IN_INDEX) !== 1)) return null;
    const [auditKeys] = await db.query("SELECT COLUMN_NAME,NON_UNIQUE,SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='v2_clock_event_audits' AND INDEX_NAME='PRIMARY' ORDER BY SEQ_IN_INDEX");
    if (auditKeys.length !== 3 || auditKeys.some((k, i) => k.COLUMN_NAME !== ['incident_id','event_id','source'][i] || Number(k.NON_UNIQUE) !== 0 || Number(k.SEQ_IN_INDEX) !== i + 1)) return null;
    const [triggers] = await db.query("SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='machines' AND TRIGGER_NAME IN ('v2_machines_history_after_insert','v2_machines_history_after_update')");
    if (triggers.length !== 2) return null;
    const [[session]] = await db.query('SELECT @@session.time_zone AS time_zone');
    if (session?.time_zone !== '+00:00') return null;
    await db.query('SELECT event_id,event_timestamp_ms,event_uncertainty_ms,event_firmware_build_id,event_drift_ppm,correction_excluded FROM pulses LIMIT 0');
    const [correctionKeys] = await db.query("SELECT COLUMN_NAME,NON_UNIQUE,SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='v2_production_corrections' AND INDEX_NAME='uniq_v2_correction_id' ORDER BY SEQ_IN_INDEX");
    if (correctionKeys.length !== 1 || correctionKeys[0].COLUMN_NAME !== 'correction_id' || Number(correctionKeys[0].NON_UNIQUE) !== 0 || Number(correctionKeys[0].SEQ_IN_INDEX) !== 1) return null;
    await db.query('SELECT sync_id,boot_id,firmware_build_id,firmware_drift_ppm FROM v2_clock_sync_evidence LIMIT 0');
    await db.query('SELECT machine_id,effective_at,observed_status,schedule_id,segment_start FROM v2_machine_history LIMIT 0');
    await db.query('SELECT event_id,machine_id,resolution,boot_id,sync_id,monotonic64_ms,uncertainty_ms FROM uncertain_pulse_events LIMIT 0');
    await db.query('SELECT session_id,machine_id,boot_id,sync_id,started_utc_ms,last_trusted_utc_ms,state FROM v2_clock_sessions LIMIT 0');
    await db.query('SELECT incident_id,session_id,machine_id,boot_id,sync_id,reason,audit_state,central_synced FROM v2_clock_incidents LIMIT 0');
    await db.query('SELECT incident_id,event_id,machine_id,outcome,source,central_synced FROM v2_clock_event_audits LIMIT 0');
    const [baseline] = await db.query("SELECT id FROM v2_machine_history WHERE machine_id=? AND source IN ('baseline','created') LIMIT 1", [machineId]);
    if (!baseline.length) return null;
    return p;
  } catch { return null; }
}

// Data acceptance is not permission to energize the CNC interface.
export async function physicalControlPolicy(db, machineId) {
  if (process.env.GATEWAY_CONTROL_ENABLE !== 'true') return null;
  const policy = await productionPulsePolicy(db, machineId);
  return policy?.interlockValidated === true ? policy : null;
}

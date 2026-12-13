import { productionPulsePolicy } from './productionPulsePolicy.js';

// Observation is not acceptance. Retain the device's advertised identity so
// clock qualification can precede authorization, rather than depend on it.
export function observedClockIdentity(hello) {
  if (hello?.version !== 2 || !/^[a-f0-9]{64}$/.test(hello.firmwareBuildId || '') ||
      !Number.isSafeInteger(hello.clockDriftPpm) || hello.clockDriftPpm <= 0 || hello.clockDriftPpm > 1000000) return null;
  return { firmwareBuildId: hello.firmwareBuildId, driftPpm: hello.clockDriftPpm };
}

// Compatibility reports explicitly distinguish archival readiness from counting.
// Do not advertise production-ready until time, history and reconciliation exist.
export async function pulseProtocolCapabilities(db, { eventIngestEnabled = false } = {}) {
  // Archive ingestion is independently enabled. It is deliberately not a
  // production-attribution or machine-control authorization: every accepted
  // frame stays in uncertain_pulse_events until the separate acceptance and
  // clock evidence gates succeed.
  if (!eventIngestEnabled) return { version: 2, ready: false, productionReady: false };
  if (db.isMock) return { version: 2, ready: false, productionReady: false };
  try {
    const [tables] = await db.query("SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'uncertain_pulse_events'");
    const [keys] = await db.query("SELECT COLUMN_NAME, NON_UNIQUE, SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'uncertain_pulse_events' AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX");
    const [columns] = await db.query("SELECT event_id, machine_id, monotonic_ms, cycle_time, utc_candidate_ms, boot_id, sync_id, monotonic64_ms, uncertainty_ms, resolution FROM uncertain_pulse_events LIMIT 0");
    void columns;
    const ready = tables.length === 1 && String(tables[0].ENGINE).toUpperCase() === 'INNODB' && keys.length === 1 && keys[0].COLUMN_NAME === 'event_id' && Number(keys[0].NON_UNIQUE) === 0;
    return { version: 2, ready, productionReady: false };
  } catch {
    return { version: 2, ready: false, productionReady: false };
  }
}
// Device identification is checked against the signed acceptance on every
// hello; a mismatch never permits v2 delivery or clock proof confirmation.
export async function negotiateProductionPulse(db, machineId, hello, policyReader = productionPulsePolicy) {
  const denied = { policy: null, capabilities: { version: 2, ready: false, productionReady: false } };
  if (hello?.version !== 2) return denied;
  const policy = await policyReader(db, machineId);
  if (!policy || hello.firmwareBuildId !== policy.firmwareBuildId || hello.clockDriftPpm !== policy.driftPpm) return denied;
  // The installed firmware uses productionReady to permit Resume. Keep that
  // wire flag false for data-only acceptance; archival delivery still carries
  // the timestamp evidence needed for separately authorized counting.
  const controlReady = policy.interlockValidated === true && process.env.GATEWAY_CONTROL_ENABLE === 'true';
  return { policy, capabilities: { version: 2, ready: true, productionReady: controlReady } };
}


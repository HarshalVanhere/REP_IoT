import { runTransaction } from './transactionRetry.js';

const ID = /^[a-f0-9]{32}$/;
const MACHINE = /^[A-Za-z0-9_-]{1,50}$/;
const REASON = /^[a-z_]{1,48}$/;
const fields = ['session_id','machine_id','boot_id','sync_id','reason','last_trusted_utc_ms','detected_wall_ms','affected_from_ms','affected_to_ms'];
const canonical = value => value == null ? null : String(value);

export async function ingestClockIncidents(db, body) {
  const incidents = body?.incidents, audits = body?.audits;
  if (!Array.isArray(incidents) || !Array.isArray(audits) || incidents.length > 50 || audits.length > 50) throw new Error('Invalid clock incident batch');
  for (const i of incidents) {
    if (!ID.test(i.incident_id || '') || !ID.test(i.session_id || '') || !ID.test(i.boot_id || '') || !ID.test(i.sync_id || '') ||
        !MACHINE.test(i.machine_id || '') || !REASON.test(i.reason || '') ||
        i.last_trusted_utc_ms == null || !Number.isSafeInteger(Number(i.last_trusted_utc_ms)) || Number(i.last_trusted_utc_ms) < 0 ||
        i.affected_from_ms == null || !Number.isSafeInteger(Number(i.affected_from_ms)) || Number(i.affected_from_ms) < 0 ||
        (i.detected_wall_ms != null && (!Number.isSafeInteger(Number(i.detected_wall_ms)) || Number(i.detected_wall_ms) < 0)) ||
        (i.affected_to_ms != null && (!Number.isSafeInteger(Number(i.affected_to_ms)) || Number(i.affected_to_ms) < Number(i.affected_from_ms))))
      throw new Error('Invalid clock incident');
  }
  for (const a of audits) if (!ID.test(a.incident_id || '') || !ID.test(a.event_id || '') || !MACHINE.test(a.machine_id || '') ||
      a.outcome !== 'needs_review' || typeof a.details !== 'string' || !a.details || a.details.length > 255) throw new Error('Invalid clock audit');
  return runTransaction(db, async c => {
    for (const i of incidents) {
      try {
        await c.query('INSERT INTO v2_clock_incidents (incident_id,session_id,machine_id,boot_id,sync_id,reason,last_trusted_utc_ms,detected_wall_ms,affected_from_ms,affected_to_ms,central_synced) VALUES (?,?,?,?,?,?,?,?,?,?,TRUE)',
          [i.incident_id, ...fields.map(k => i[k] ?? null)]);
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
        const [rows] = await c.query('SELECT * FROM v2_clock_incidents WHERE incident_id=? FOR UPDATE', [i.incident_id]);
        if (!rows.length || fields.some(k => canonical(rows[0][k]) !== canonical(i[k]))) throw new Error('Clock incident ID collision');
      }
    }
    for (const a of audits) {
      const [incidentsForAudit] = await c.query('SELECT machine_id FROM v2_clock_incidents WHERE incident_id=? FOR UPDATE', [a.incident_id]);
      if (!incidentsForAudit.length || incidentsForAudit[0].machine_id !== a.machine_id) throw new Error('Clock audit incident missing');
      try {
        await c.query("INSERT INTO v2_clock_event_audits (incident_id,event_id,machine_id,outcome,details,source,central_synced) VALUES (?,?,?,?,?,'gateway',TRUE)",
          [a.incident_id, a.event_id, a.machine_id, a.outcome, a.details]);
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
        const [rows] = await c.query("SELECT machine_id,outcome,details FROM v2_clock_event_audits WHERE incident_id=? AND event_id=? AND source='gateway' FOR UPDATE", [a.incident_id, a.event_id]);
        if (!rows.length || ['machine_id','outcome','details'].some(k => rows[0][k] !== a[k])) throw new Error('Clock audit ID collision');
      }
    }
    return { success: true, incidents: incidents.length, audits: audits.length };
  });
}

export async function syncClockIncidents(db, post, machineId = process.env.GATEWAY_MACHINE_ID) {
  if (db.isMock) throw new Error('Clock incident synchronization requires MySQL');
  const [incidents] = await db.query('SELECT incident_id,session_id,machine_id,boot_id,sync_id,reason,last_trusted_utc_ms,detected_wall_ms,affected_from_ms,affected_to_ms FROM v2_clock_incidents WHERE central_synced=FALSE' + (machineId ? ' AND machine_id = ?' : '') + ' ORDER BY created_at,incident_id LIMIT 50', machineId ? [machineId] : []);
  // Send audits only after their incident is known to have committed centrally.
  const [audits] = await db.query("SELECT a.incident_id,a.event_id,a.machine_id,a.outcome,a.details FROM v2_clock_event_audits a JOIN v2_clock_incidents i ON i.incident_id=a.incident_id WHERE a.source='local' AND a.central_synced=FALSE AND i.central_synced=TRUE" + (machineId ? ' AND a.machine_id = ?' : '') + " ORDER BY a.incident_id,a.event_id LIMIT 50", machineId ? [machineId] : []);
  if (!incidents.length && !audits.length) return 0;
  const ack = await post({ incidents, audits });
  if (!ack || ack.success !== true || ack.incidents !== incidents.length || ack.audits !== audits.length) throw new Error('Clock incident sync was not confirmed');
  await runTransaction(db, async c => {
    if (incidents.length) await c.query('UPDATE v2_clock_incidents SET central_synced=TRUE WHERE incident_id IN (?)', [incidents.map(i => i.incident_id)]);
    for (const a of audits) await c.query("UPDATE v2_clock_event_audits SET central_synced=TRUE WHERE incident_id=? AND event_id=? AND source='local'", [a.incident_id, a.event_id]);
  });
  return incidents.length + audits.length;
}

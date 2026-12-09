import db from '../config/db.js';
import { logger } from '../utils/logger.js';
import { handleStatusMessage } from './mqttService.js';
import { withMachineLock } from '../utils/machineLock.js';
import { runTransaction } from './transactionRetry.js';
import { closeProductionSegment } from './productionSegmentTransaction.js';

/**
 * Snapshots a machine's current live production counters into the permanent
 * production_records table, then resets those counters to 0 so the next part/shift starts
 * clean. production_records is append-only - this never touches the pulses/status_logs
 * history that real OEE/report calculations are based on, it only closes out the live
 * "current run" tally shown on the operator terminal.
 *
 * production_records doubles as the part-change audit trail (requirement: previous part, new
 * part, who changed it, why) - `auditFields` carries the extra context a schedule-driven
 * reset needs; plain shift_change/manual_reset callers can omit it entirely.
 *
 * @param {string} machineId
 * @param {'shift_change'|'part_change'|'manual_reset'} reason
 * @param {string|null} resetBy - loginId of who triggered this (or 'system' for automatic), else null
 * @param {{scheduleId?: number|null, nextPartName?: string|null, changeTrigger?: string|null, changeReason?: string|null}} auditFields
 */
export async function resetProductionCounters(machineId, reason, resetBy = null, auditFields = {}) {
  return withMachineLock(machineId, async () => {
  const machine = await runTransaction(db, connection => closeProductionSegment(connection, machineId, reason, resetBy, auditFields));
  if (!machine) return;

  logger.info(`📦 Production record closed for machine ${machineId} (${reason}): ${machine.production_count} pcs of "${machine.active_part_name}"`);

  // Recompute OEE and broadcast so connected screens reflect the reset counters immediately.
  await handleStatusMessage(machineId, machine.status);
  });
}

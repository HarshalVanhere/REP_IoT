import { verifyGatewayCommand } from './gatewayCommandAuth.js';

// The durable receipt precedes any serial write. An interrupted or ambiguous
// execution stays unknown; retries never send another physical command.
export async function executeGatewayCommand({ db, command, machineId, key, withLock, authorizeResume, send, onAcknowledged, deadline, monotonic, now = Date.now, maxClockSkewMs = 0 }) {
  if (db.isMock) return { status: 'rejected' };
  const verify = () => Number.isFinite(deadline) && typeof monotonic === 'function' && monotonic() < deadline && verifyGatewayCommand(command, { machineId, key, now: now(), maxClockSkewMs });
  if (!verify()) return { status: 'rejected' };
  return withLock(machineId, async () => {
    if (!verify()) return { status: 'rejected' };
    if (command.command === 'resume' && !await authorizeResume(command)) return { status: 'rejected' };
    // No retry on an ambiguous database result: uncertainty must not cause a
    // second command after a receipt was committed.
    try {
      await db.query("INSERT INTO gateway_command_receipts (command_id,machine_id,command_kind,outcome) VALUES (?,?,?,'executing')", [command.id, machineId, command.command]);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return { status: 'unknown' };
      return { status: 'rejected' };
    }
    let status = 'unknown';
    try {
      if (!verify()) status = 'rejected';
      else {
        await send(machineId, command.command, { deadline, monotonic, id: command.id.replaceAll('-', '') });
        await onAcknowledged(command);
        status = 'acknowledged';
      }
    } catch { status = 'unknown'; }
    try { await db.query('UPDATE gateway_command_receipts SET outcome=? WHERE command_id=? AND machine_id=?', [status, command.id, machineId]); }
    catch { return { status: 'unknown' }; }
    return { status };
  });
}

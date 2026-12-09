import { randomUUID } from 'node:crypto';

// Volatile commands are intentionally discarded on a central restart: an old
// operator request must never be replayed after a communication interruption.
export function createGatewayCommandBroker({ now = Date.now, createId = randomUUID } = {}) {
  const active = new Map();
  function expire(machineId) {
    const item = active.get(machineId);
    if (item && now() >= item.expiresAt) {
      active.delete(machineId);
      item.resolve({ status: item.dispatched ? 'unknown' : 'expired' });
    }
  }
  function submit(machineId, command, payload, timeoutMs = 15000) {
    if (!/^[A-Za-z0-9_-]{1,50}$/.test(machineId) || !['stop', 'resume'].includes(command) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) throw Error('Invalid gateway command');
    expire(machineId);
    if (active.has(machineId)) throw Error('A machine command is already pending');
    let resolve;
    const result = new Promise(r => { resolve = r; });
    const item = { id: createId(), machineId, command, payload, expiresAt: now() + timeoutMs, dispatched: false, resolve };
    active.set(machineId, item);
    const timer = setTimeout(() => expire(machineId), timeoutMs);
    timer.unref?.();
    return { id: item.id, result: result.finally(() => clearTimeout(timer)) };
  }
  function claim(machineId) {
    expire(machineId);
    const item = active.get(machineId);
    if (!item || item.dispatched) return null;
    item.dispatched = true;
    return { id: item.id, machineId: item.machineId, command: item.command, payload: item.payload, expiresAt: item.expiresAt };
  }
  function acknowledge(machineId, id, status) {
    expire(machineId);
    const item = active.get(machineId);
    if (!item || !item.dispatched || item.id !== id || !['acknowledged', 'rejected', 'unknown'].includes(status)) return false;
    active.delete(machineId);
    item.resolve({ status });
    return true;
  }
  return { submit, claim, acknowledge };
}

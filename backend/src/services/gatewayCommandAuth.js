import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

const MACHINE = /^[A-Za-z0-9_-]{1,50}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const canonical = c => JSON.stringify([c.id, c.machineId, c.command, c.reason, c.operatorId, c.actor, c.issuedAt, c.expiresAt, c.challenge, c.scheduleId]);
const sign = (key, c) => createHmac('sha256', key).update(canonical(c)).digest('hex');

export function createSignedGatewayCommand({ machineId, command, reason = null, operatorId = null, actor, key, challenge, scheduleId = null, now = Date.now() }) {
  const c = { id: randomUUID(), machineId, command, reason, operatorId, actor, issuedAt: now, expiresAt: now + 10000, challenge, scheduleId };
  if (!valid(c) || typeof key !== 'string' || Buffer.byteLength(key) < 32) throw Error('Invalid command or gateway credential');
  return { ...c, signature: sign(key, c) };
}

function valid(c) {
  return c && /^[a-f0-9]{64}$/.test(c.challenge || '') && ID.test(c.id || '') && MACHINE.test(c.machineId || '') && ['stop', 'resume'].includes(c.command) &&
    typeof c.actor === 'string' && c.actor.length > 0 && c.actor.length <= 100 &&
    (c.reason === null || (typeof c.reason === 'string' && c.reason.length > 0 && c.reason.length <= 255)) &&
    (c.operatorId === null || (typeof c.operatorId === 'string' && c.operatorId.length <= 100)) &&
    (c.command !== 'resume' || !!c.reason) && Number.isSafeInteger(c.issuedAt) && Number.isSafeInteger(c.expiresAt) &&
    c.expiresAt > c.issuedAt && c.expiresAt - c.issuedAt <= 10000;
}

export function verifyGatewayCommand(c, { machineId, key, now = Date.now(), maxClockSkewMs = 0 }) {
  if (!valid(c) || c.machineId !== machineId || typeof key !== 'string' || Buffer.byteLength(key) < 32 ||
      !Number.isSafeInteger(maxClockSkewMs) || maxClockSkewMs < 0 || maxClockSkewMs > 2000 ||
      now + maxClockSkewMs < c.issuedAt || now + maxClockSkewMs >= c.expiresAt || !/^[a-f0-9]{64}$/.test(c.signature || '')) return false;
  return timingSafeEqual(Buffer.from(c.signature, 'hex'), Buffer.from(sign(key, c), 'hex'));
}

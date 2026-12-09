import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export function challengeProof(machineId, key) {
  if (!/^[A-Za-z0-9_-]{1,50}$/.test(machineId || '') || typeof key !== 'string' || Buffer.byteLength(key) < 32) throw Error('Invalid gateway credential');
  return createHmac('sha256', key).update(`gateway-challenge:${machineId}`).digest('hex');
}

export function createGatewayChallengeStore({ now = () => performance.now(), random = () => randomBytes(32).toString('hex') } = {}) {
  let current = null;
  return {
    issue(machineId, key, proof) {
      const expected = challengeProof(machineId, key);
      if (!/^[a-f0-9]{64}$/.test(proof || '') || !timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(expected, 'hex'))) return null;
      current = { nonce: random(), deadline: now() + 3000 };
      return current.nonce;
    },
    consume(nonce) {
      const value = current;
      current = null;
      if (!value || value.nonce !== nonce || now() >= value.deadline) return null;
      return value.deadline;
    }
  };
}

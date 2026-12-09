import test from 'node:test';
import assert from 'node:assert/strict';
import { createSignedGatewayCommand, verifyGatewayCommand } from '../src/services/gatewayCommandAuth.js';

test('gateway command signature binds identity, safety arguments, machine and expiry', () => {
  const key = 'x'.repeat(32), now = 100000;
  const command = createSignedGatewayCommand({ machineId: '1313', command: 'resume', reason: 'Setup', operatorId: 'OP-1', actor: 'operator', key, challenge: 'a'.repeat(64), now });
  const verify = (c, options = {}) => verifyGatewayCommand(c, { machineId: '1313', key, now: now + 1, ...options });
  assert.equal(verify(command), true);
  assert.equal(verify({ ...command, reason: 'Other' }), false);
  assert.equal(verify({ ...command, command: 'stop' }), false);
  assert.equal(verify(command, { machineId: '1314' }), false);
  assert.equal(verify(command, { key: 'y'.repeat(32) }), false);
  assert.equal(verify(command, { now: now + 10000 }), false);
  assert.equal(verify(command, { now: now + 9500, maxClockSkewMs: 500 }), false);
  assert.equal(verify(command, { now: now + 500, maxClockSkewMs: 500 }), true);
  assert.equal(verify(command, { now: now - 501, maxClockSkewMs: 500 }), false);
  assert.equal(verify(command, { now: now - 1 }), false);
  assert.throws(() => createSignedGatewayCommand({ machineId: '1313', command: 'resume', actor: 'a', key, now }));
});

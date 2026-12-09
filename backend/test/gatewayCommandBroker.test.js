import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayCommandBroker } from '../src/services/gatewayCommandBroker.js';

test('command delivery is machine-bound, single-claim, and acknowledgement-bound', async () => {
  let now = 1000;
  const broker = createGatewayCommandBroker({ now: () => now, createId: () => 'id1' });
  const command = broker.submit('1313', 'stop', {}, 1000);
  assert.equal(broker.claim('other'), null);
  assert.equal(broker.acknowledge('1313', 'id1', 'acknowledged'), false);
  assert.equal(broker.claim('1313').id, 'id1');
  assert.equal(broker.claim('1313'), null);
  assert.equal(broker.acknowledge('1313', 'wrong', 'acknowledged'), false);
  assert.equal(broker.acknowledge('1313', 'id1', 'acknowledged'), true);
  assert.deepEqual(await command.result, { status: 'acknowledged' });
  const delayed = broker.submit('1313', 'resume', {}, 1000);
  broker.claim('1313'); now += 1000;
  assert.equal(broker.acknowledge('1313', 'id1', 'acknowledged'), false);
  assert.deepEqual(await delayed.result, { status: 'unknown' });
  const unclaimed = broker.submit('1313', 'stop', {}, 1000); now += 1000;
  assert.equal(broker.claim('1313'), null);
  assert.deepEqual(await unclaimed.result, { status: 'expired' });
});

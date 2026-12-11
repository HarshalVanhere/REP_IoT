import test from 'node:test';
import assert from 'node:assert/strict';
import { pulseProtocolCapabilities, negotiateProductionPulse } from '../src/services/pulseProtocol.js';

function db({ mock = false, engine = 'InnoDB', keys = [{ COLUMN_NAME: 'event_id', NON_UNIQUE: 0 }], fail = false } = {}) {
  return { isMock: mock, async query(sql) {
    if (fail) throw new Error('missing schema');
    if (sql.includes('information_schema.TABLES')) return [[{ ENGINE: engine }]];
    if (sql.includes('information_schema.STATISTICS')) return [keys];
    return [[]];
  } };
}
test('production handshake requires matching accepted firmware and drift', async () => {
  const policy = { firmwareBuildId: 'a'.repeat(64), driftPpm: 431, interlockValidated: true };
  const hello = { version: 2, firmwareBuildId: policy.firmwareBuildId, clockDriftPpm: policy.driftPpm };
  const reader = async () => policy;
  const old = process.env.GATEWAY_CONTROL_ENABLE;
  try {
    process.env.GATEWAY_CONTROL_ENABLE = 'true';
    assert.equal((await negotiateProductionPulse({}, '1313', hello, reader)).capabilities.productionReady, true);
    const dataOnly = await negotiateProductionPulse({}, '1313', hello, async () => ({ ...policy, interlockValidated: false }));
    assert.ok(dataOnly.policy);
    assert.deepEqual(dataOnly.capabilities, { version: 2, ready: true, productionReady: false });
    process.env.GATEWAY_CONTROL_ENABLE = 'false';
    const isolated = await negotiateProductionPulse({}, '1313', hello, reader);
    assert.ok(isolated.policy);
    assert.equal(isolated.capabilities.productionReady, false);
  } finally { if (old === undefined) delete process.env.GATEWAY_CONTROL_ENABLE; else process.env.GATEWAY_CONTROL_ENABLE = old; }
  for (const invalid of [{ ...hello, version: 1 }, { ...hello, firmwareBuildId: 'b'.repeat(64) }, { ...hello, clockDriftPpm: 200 }]) {
    assert.equal((await negotiateProductionPulse({}, '1313', invalid, reader)).capabilities.ready, false);
  }
  assert.equal((await negotiateProductionPulse({}, '1313', hello, async () => null)).capabilities.ready, false);
});
test('only advertises uncertain archival readiness for compatible InnoDB schema', async () => {
  assert.deepEqual(await pulseProtocolCapabilities(db(), { eventIngestEnabled: true }), { version: 2, ready: true, productionReady: false });
});
test('archive test is disabled by default', async () => {
  assert.equal((await pulseProtocolCapabilities(db())).ready, false);
});
for (const option of [{ mock: true }, { engine: 'MyISAM' }, { keys: [] }, { keys: [{ COLUMN_NAME: 'machine_id', NON_UNIQUE: 0 }] }, { fail: true }]) {
  test(`refuses readiness: ${JSON.stringify(option)}`, async () => {
    assert.equal((await pulseProtocolCapabilities(db(option), { eventIngestEnabled: true })).ready, false);
  });
}

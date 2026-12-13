import test from 'node:test';
import assert from 'node:assert/strict';
import { pulseProtocolCapabilities, negotiateProductionPulse, observedClockIdentity } from '../src/services/pulseProtocol.js';

test('clock identity can be observed before acceptance without granting production readiness', async () => {
  const hello = { version: 2, firmwareBuildId: 'a'.repeat(64), clockDriftPpm: 100 };
  assert.deepEqual(observedClockIdentity(hello), { firmwareBuildId: hello.firmwareBuildId, driftPpm: 100 });
  const result = await negotiateProductionPulse({}, '1313', hello, async () => null);
  assert.equal(result.policy, null);
  assert.equal(result.capabilities.productionReady, false);
  for (const invalid of [null, { ...hello, version: 1 }, { ...hello, firmwareBuildId: 'unknown' },
    { ...hello, clockDriftPpm: 0 }, { ...hello, clockDriftPpm: -1 }, { ...hello, clockDriftPpm: '100' },
    { ...hello, clockDriftPpm: 1.5 }, { ...hello, clockDriftPpm: 1000001 }]) {
    assert.equal(observedClockIdentity(invalid), null);
  }
});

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

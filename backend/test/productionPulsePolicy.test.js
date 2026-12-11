import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { productionPulsePolicy, physicalControlPolicy } from '../src/services/productionPulsePolicy.js';
import { authorizationScopeDigest, canonicalAcceptance } from '../src/services/acceptanceRecord.js';

test('production readiness requires an explicit signed, current machine acceptance and migrated database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-v2-policy-'));
  const keys = ['NODE_ENV','PULSE_V2_PRODUCTION_ENABLE','PULSE_V2_ARCHIVE_TEST','PULSE_V2_SIMULATED_TRUST',
    'PULSE_V2_TEST_DRIFT_PPM','SYNC_API_KEY','PULSE_V2_ACCEPTANCE_DIR','PULSE_V2_ACCEPTANCE_PUBLIC_KEY','IS_EDGE_GATEWAY','PULSE_V2_LIVE_CLOCK_MAX_RATE_PPM','GATEWAY_CONTROL_ENABLE'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const payload = { version: 1, machineId: '1313', firmwareBuildId: 'a'.repeat(64), driftPpm: 431,
    maxUncertaintyMs: 5000, clockValidated: true, journalValidated: true, interlockValidated: true,
    acceptanceId: 'isolated-test-only', expiresAt: '2099-01-01T00:00:00Z' };
  const store = async p => writeFile(join(dir, '1313.json'), JSON.stringify({ payload: p,
    signature: sign(null, Buffer.from(JSON.stringify(p)), privateKey).toString('base64') }));
  const db = { isMock: false, async query(sql) {
    if (sql.includes('information_schema.TABLES')) return [Array.from({ length: 10 }, () => ({ ENGINE: 'InnoDB' }))];
    if (sql.includes('information_schema.STATISTICS') && sql.includes('v2_production_corrections')) return [[{ COLUMN_NAME: 'correction_id', NON_UNIQUE: 0, SEQ_IN_INDEX: 1 }]];
    if (sql.includes('information_schema.STATISTICS') && sql.includes('v2_clock_event_audits')) return [[
      { COLUMN_NAME: 'incident_id', NON_UNIQUE: 0, SEQ_IN_INDEX: 1 }, { COLUMN_NAME: 'event_id', NON_UNIQUE: 0, SEQ_IN_INDEX: 2 },
      { COLUMN_NAME: 'source', NON_UNIQUE: 0, SEQ_IN_INDEX: 3 }]];
    if (sql.includes('information_schema.STATISTICS')) return [[{ COLUMN_NAME: 'event_id', NON_UNIQUE: 0, SEQ_IN_INDEX: 1 },
      { COLUMN_NAME: 'event_id', NON_UNIQUE: 0, SEQ_IN_INDEX: 1 }]];
    if (sql.includes('information_schema.TRIGGERS')) return [[{}, {}]];
    if (sql.includes('@@session.time_zone')) return [[{ time_zone: '+00:00' }]];
    if (sql.includes("source IN ('baseline','created')")) return [[{ id: 1 }]];
    return [[]];
  } };
  try {
    await writeFile(join(dir, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' })); await store(payload);
    Object.assign(process.env, { NODE_ENV: 'production', PULSE_V2_PRODUCTION_ENABLE: 'true', PULSE_V2_ARCHIVE_TEST: 'false',
      PULSE_V2_SIMULATED_TRUST: 'false', PULSE_V2_TEST_DRIFT_PPM: '0', SYNC_API_KEY: 'test',
      PULSE_V2_ACCEPTANCE_DIR: dir, PULSE_V2_ACCEPTANCE_PUBLIC_KEY: join(dir, 'public.pem') });
    assert.deepEqual(await productionPulsePolicy(db, '1313'), payload);
    process.env.PULSE_V2_TEST_DRIFT_PPM = '200'; assert.equal(await productionPulsePolicy(db, '1313'), null);
    process.env.PULSE_V2_TEST_DRIFT_PPM = '0'; process.env.PULSE_V2_SIMULATED_TRUST = 'true';
    assert.equal(await productionPulsePolicy(db, '1313'), null);
    process.env.PULSE_V2_SIMULATED_TRUST = 'false'; process.env.PULSE_V2_PRODUCTION_ENABLE = 'false';
    assert.equal(await productionPulsePolicy(db, '1313'), null);
    process.env.PULSE_V2_PRODUCTION_ENABLE = 'true'; await store({ ...payload, interlockValidated: false });
    assert.deepEqual(await productionPulsePolicy(db, '1313'), { ...payload, interlockValidated: false });
    process.env.GATEWAY_CONTROL_ENABLE = 'true';
    assert.equal(await physicalControlPolicy(db, '1313'), null);
    await store(payload);
    assert.deepEqual(await physicalControlPolicy(db, '1313'), payload);
    process.env.GATEWAY_CONTROL_ENABLE = 'false';
    assert.equal(await physicalControlPolicy(db, '1313'), null);
    await store({ ...payload, clockValidated: false });
    assert.equal(await productionPulsePolicy(db, '1313'), null);
    await store({ ...payload, journalValidated: false });
    assert.equal(await productionPulsePolicy(db, '1313'), null);
    await store({ ...payload, expiresAt: '2000-01-01T00:00:00Z' }); assert.equal(await productionPulsePolicy(db, '1313'), null);
    await store(payload); assert.equal(await productionPulsePolicy({ ...db, isMock: true }, '1313'), null);
    assert.equal(await productionPulsePolicy(db, '../1313'), null);
    const altered = JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, '1313.json'), 'utf8'));
    altered.payload.driftPpm = 432; await writeFile(join(dir, '1313.json'), JSON.stringify(altered));
    assert.equal(await productionPulsePolicy(db, '1313'), null);

    // Non-expiring records require an explicit new signature and match to the
    // actual backend source/configuration. No old trial is promoted implicitly.
    process.env.IS_EDGE_GATEWAY = 'true';
    const digest = await authorizationScopeDigest();
    const permanent = { ...payload, version: 2, expiresAt: null, issuedAt: '2026-01-01T00:00:00Z',
      reviewPolicy: 'change-controlled', edgeScopeSha256: digest, centralScopeSha256: 'b'.repeat(64) };
    const storePermanent = async p => writeFile(join(dir, '1313.json'), JSON.stringify({ payload: p,
      signature: sign(null, Buffer.from(canonicalAcceptance(p)), privateKey).toString('base64') }));
    await storePermanent(permanent);
    assert.deepEqual(await productionPulsePolicy(db, '1313'), permanent);
    process.env.PULSE_V2_LIVE_CLOCK_MAX_RATE_PPM = '50000';
    assert.equal(await productionPulsePolicy(db, '1313'), null);
    delete process.env.PULSE_V2_LIVE_CLOCK_MAX_RATE_PPM;
    await storePermanent({ ...permanent, reviewPolicy: 'automatic' });
    assert.equal(await productionPulsePolicy(db, '1313'), null);
    await storePermanent({ ...permanent, issuedAt: '2999-01-01T00:00:00Z' });
    assert.equal(await productionPulsePolicy(db, '1313'), null);
  } finally {
    for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    await rm(dir, { recursive: true, force: true });
  }
});

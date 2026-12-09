import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizationScopeDigest } from '../src/services/acceptanceRecord.js';

test('authorization scope detects source and safety configuration changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-scope-'));
  try {
    await mkdir(join(dir, 'services'));
    await writeFile(join(dir, 'services', 'watchdog.js'), 'original');
    const env = { NODE_ENV: 'production', IS_EDGE_GATEWAY: 'true', PULSE_V2_PRODUCTION_ENABLE: 'true' };
    const original = await authorizationScopeDigest(dir, env);
    assert.equal(original, await authorizationScopeDigest(dir, { ...env, UNRELATED: 'value' }));
    assert.notEqual(original, await authorizationScopeDigest(dir, { ...env, PULSE_V2_LIVE_WATCHDOG_ENABLE: 'true' }));
    await writeFile(join(dir, 'services', 'watchdog.js'), 'changed');
    assert.notEqual(original, await authorizationScopeDigest(dir, env));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

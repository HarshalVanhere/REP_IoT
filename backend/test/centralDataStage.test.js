import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { authorizationScopeDigest } from '../src/services/acceptanceRecord.js';

test('central cutover preflight accepts matching scope and rejects changed source or enabled control', async () => {
  const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  // Place fixture beneath backend so its dotenv dependency resolves normally.
  const fixture = fs.mkdtempSync(path.join(backendRoot, '.scope-test-'));
  try {
    const stage = path.join(fixture, 'stage'), backend = path.join(fixture, 'backend');
    fs.mkdirSync(path.join(stage, 'src/services'), { recursive: true });
    fs.mkdirSync(backend);
    fs.writeFileSync(path.join(backend, 'package.json'), '{}');
    fs.writeFileSync(path.join(stage, 'package.json'), '{"type":"module"}');
    for (const name of ['acceptanceRecord.js', 'fleetProfile.js']) {
      fs.copyFileSync(path.join(backendRoot, 'src/services', name), path.join(stage, 'src/services', name));
    }
    const environment = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      !/^(PULSE_|SERIAL_|GATEWAY_|DB_|NODE_|IS_EDGE_GATEWAY$|CLOUD_BACKEND_URL$|SYNC_API_KEY$|FLEET_PROFILE_DIR$|PROGRAMDATA$)/i.test(k)));
    environment.ProgramData = path.join(fixture, 'programdata');
    const target = path.join(environment.ProgramData, 'REP_IoT', 'acceptance-data-100ppm');
    const settings = { NODE_ENV: 'production', IS_EDGE_GATEWAY: 'false', GATEWAY_CONTROL_ENABLE: 'false',
      PULSE_V2_LIVE_WATCHDOG_ENABLE: 'false', PULSE_V2_PRODUCTION_ENABLE: 'true',
      PULSE_V2_ACCEPTANCE_DIR: target, PULSE_V2_ACCEPTANCE_PUBLIC_KEY: path.join(target, 'public.pem') };
    fs.writeFileSync(path.join(backend, '.env'), 'NODE_ENV=production\nIS_EDGE_GATEWAY=false\n');
    const scope = await authorizationScopeDigest(path.join(stage, 'src'), { ...environment, ...settings }, '1313');
    fs.writeFileSync(path.join(stage, 'scope.json'), JSON.stringify({ machineId: '1313', centralScopeSha256: scope,
      acceptanceDirectory: target, controlEnabled: false }));
    const run = () => spawnSync(process.execPath, [path.resolve(backendRoot, '../deploy/verify-central-data-stage.cjs'), backend, stage],
      { env: environment, encoding: 'utf8' });
    const valid = run();
    assert.equal(valid.status, 0, valid.stderr || valid.stdout);
    fs.appendFileSync(path.join(backend, '.env'), 'GATEWAY_CONTROL_ENABLE=true\n');
    assert.match(run().stderr, /control already disabled/);
    fs.writeFileSync(path.join(backend, '.env'), 'NODE_ENV=production\nIS_EDGE_GATEWAY=false\n');
    fs.writeFileSync(path.join(stage, 'src/extra.js'), '// unexpected source\n');
    assert.match(run().stderr, /scope or configuration changed/);
  } finally {
    assert.ok(fixture.startsWith(path.join(backendRoot, '.scope-test-')));
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

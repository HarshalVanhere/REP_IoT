// Read-only check of the staged source and intended data-only authorization scope.
const fs = require('node:fs'), path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
(async () => {
  const [backend, stage] = process.argv.slice(2);
  const local = createRequire(path.join(backend, 'package.json'));
  const env = { ...local('dotenv').parse(fs.readFileSync(path.join(backend, '.env'))), ...process.env };
  if (env.NODE_ENV !== 'production' || env.IS_EDGE_GATEWAY !== 'false') throw Error('Central role mismatch');
  if (env.GATEWAY_CONTROL_ENABLE === 'true' || env.PULSE_V2_LIVE_WATCHDOG_ENABLE === 'true')
    throw Error('This source-only deployment requires machine control already disabled');
  const saved = JSON.parse(fs.readFileSync(path.join(stage, 'scope.json')));
  const target = path.join(process.env.ProgramData, 'REP_IoT', 'acceptance-data-100ppm');
  Object.assign(env, { GATEWAY_CONTROL_ENABLE: 'false', PULSE_V2_LIVE_WATCHDOG_ENABLE: 'false',
    PULSE_V2_PRODUCTION_ENABLE: 'true', PULSE_V2_ACCEPTANCE_DIR: target,
    PULSE_V2_ACCEPTANCE_PUBLIC_KEY: path.join(target, 'public.pem') });
  const { authorizationScopeDigest } = await import(pathToFileURL(path.join(stage, 'src/services/acceptanceRecord.js')));
  const scope = await authorizationScopeDigest(path.join(stage, 'src'), env, saved.machineId);
  if (scope !== saved.centralScopeSha256 || saved.acceptanceDirectory !== target || saved.controlEnabled !== false)
    throw Error('Staged authorization scope or configuration changed');
  console.log(JSON.stringify({ centralScopeSha256: scope, sourceOnly: true, controlEnabled: false }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });

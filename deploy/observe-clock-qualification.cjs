// Bounded, read-only clock observation. Does not sign acceptance or change flags.
// node observe-clock-qualification.cjs BACKEND OUTPUT_DIR FIRMWARE_SHA PPM [--watch]
const fs = require('node:fs'), path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const [backend, output, firmware, limit, watch] = process.argv.slice(2);
if (!backend || !output || !/^[a-f0-9]{64}$/.test(firmware || '') ||
    !/^[1-9][0-9]*$/.test(limit || '') || Number(limit) > 1000000 || (watch && watch !== '--watch')) {
  console.error('Expected BACKEND OUTPUT_DIR FIRMWARE_SHA PPM [--watch]'); process.exit(1);
}
const local = createRequire(path.join(path.resolve(backend), 'package.json'));
const env = { ...local('dotenv').parse(fs.readFileSync(path.join(backend, '.env'))), ...process.env };
if (env.NODE_ENV !== 'production' || env.IS_EDGE_GATEWAY !== 'true') throw Error('Expected production edge gateway');
if (!/^[A-Za-z0-9_-]{1,50}$/.test(env.GATEWAY_MACHINE_ID || '')) throw Error('GATEWAY_MACHINE_ID is required');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
function save(name, value) {
  const target = path.join(output, name), temporary = target + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, target);
}
async function observe() {
  const db = await local('mysql2/promise').createConnection({ host: env.DB_HOST,
    port: Number(env.DB_PORT || 3306), user: env.DB_USER, password: env.DB_PASSWORD,
    database: env.DB_NAME, connectTimeout: 5000 });
  try {
    const [rows] = await db.execute({ sql: 'SELECT boot_id,firmware_build_id,firmware_drift_ppm,sent_utc_ms,anchor_monotonic_ms,ntp_uncertainty_ms,round_trip_ms FROM v2_clock_sync_evidence WHERE machine_id=? AND firmware_build_id=? AND firmware_drift_ppm=? ORDER BY sent_utc_ms', timeout: 10000 },
      [env.GATEWAY_MACHINE_ID, firmware, Number(limit)]);
    const now = new Date().toISOString();
    save('evidence.json', { collectedAt: now, firmwareBuildId: firmware, rows });
    if (!rows.length) {
      save('status.json', { observedAt: now, state: 'waiting-for-identified-samples', productionAuthorized: false });
      return false;
    }
    const child = spawnSync('python3', [path.join(__dirname, 'validate-clock-evidence.py'),
      path.join(output, 'evidence.json'), path.join(output, 'assessment.json'), '--limit-ppm', limit],
      { encoding: 'utf8', timeout: 30000 });
    if (child.status !== 0) throw Error('Clock assessment failed');
    const report = JSON.parse(fs.readFileSync(path.join(output, 'assessment.json')));
    const status = { observedAt: now, firmwareBuildId: firmware, comparisonLimitPpm: Number(limit),
      sampleCount: rows.length, state: report.observedAverageRateSupported ? 'observed-rate-supported' : 'collecting-or-inconclusive',
      windowCounts: report.windowCounts, productionAuthorized: false, environmentalQualificationClaimed: false };
    if (report.windowCounts.outside) status.state = 'observed-rate-outside-limit';
    save('status.json', status); console.log(JSON.stringify(status));
    return report.observedAverageRateSupported || !!report.windowCounts.outside;
  } finally { await db.end(); }
}
(async () => {
  const deadline = Date.now() + 24 * 60 * 60 * 1000;
  do {
    try { if (await observe()) return; }
    catch (error) {
      save('status.json', { observedAt: new Date().toISOString(), state: 'observation-error',
        error: error.code || 'collection-or-assessment-failed', productionAuthorized: false });
      if (!watch) throw error;
    }
    if (!watch || Date.now() >= deadline) return;
    await new Promise(resolve => setTimeout(resolve, 10 * 60 * 1000));
  } while (Date.now() < deadline);
})().catch(() => { console.error('Clock observation failed; see protected status.json'); process.exitCode = 1; });

// Prepare/verify a signed data-only activation. No database writes or service control.
const fs = require('node:fs'), path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
(async () => {
  const [mode, backend, source, bundle, output] = process.argv.slice(2);
  if (!['prepare', 'verify'].includes(mode) || ![backend, source, bundle, output].every(p => p && path.isAbsolute(p)))
    throw Error('Expected prepare|verify BACKEND SOURCE BUNDLE OUTPUT, all absolute paths');
  const local = createRequire(path.join(backend, 'package.json'));
  const original = fs.readFileSync(path.join(backend, '.env'));
  let runtime = process.env;
  if (process.platform !== 'win32') {
    const pid = execFileSync('systemctl', ['show', 'cnc-backend', '-p', 'MainPID', '--value'], { encoding: 'utf8' }).trim();
    if (!/^[1-9][0-9]*$/.test(pid)) throw Error('Backend is not running');
    runtime = Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
      .filter(x => x.includes('=')).map(x => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]));
  }
  const env = { ...local('dotenv').parse(original), ...runtime };
  if (env.NODE_ENV !== 'production' || !['true', 'false'].includes(env.IS_EDGE_GATEWAY)) throw Error('Production role mismatch');
  const edge = env.IS_EDGE_GATEWAY === 'true';
  const target = edge ? '/home/rep/rep-iot-stage/acceptance-data-100ppm' : path.join(process.env.ProgramData, 'REP_IoT', 'acceptance-data-100ppm');
  const settings = { GATEWAY_CONTROL_ENABLE: 'false', PULSE_V2_LIVE_WATCHDOG_ENABLE: 'false',
    PULSE_V2_PRODUCTION_ENABLE: 'true', PULSE_V2_ACCEPTANCE_DIR: target,
    PULSE_V2_ACCEPTANCE_PUBLIC_KEY: path.join(target, 'public.pem') };
  if (mode === 'verify' && Object.entries(settings).some(([k, v]) => env[k] !== v)) throw Error('Active environment differs from data-only settings');
  Object.assign(env, settings);
  const raw = fs.readFileSync(path.join(bundle, 'acceptance.json')), key = fs.readFileSync(path.join(bundle, 'public.pem'));
  const record = JSON.parse(raw), p = record.payload;
  const { verifyAcceptanceSignature, authorizationScopeDigest } = await import(pathToFileURL(path.join(source, 'services/acceptanceRecord.js')));
  if (!verifyAcceptanceSignature(record, key) || !/^[A-Za-z0-9_-]{1,50}$/.test(p.machineId || '') || p.version !== 2 || p.interlockValidated !== false ||
      p.expiresAt !== null || p.reviewPolicy !== 'change-controlled' || p.clockValidated !== true || p.journalValidated !== true)
    throw Error('Invalid signed data-only acceptance');
  const scope = await authorizationScopeDigest(source, env, p.machineId);
  if (scope !== (edge ? p.edgeScopeSha256 : p.centralScopeSha256)) throw Error('Signed source/configuration scope differs');
  if (mode === 'prepare') {
    fs.mkdirSync(output, { recursive: true, mode: 0o700 });
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const [name, bytes] of [['public.pem', key], [`${p.machineId}.json`, raw]]) {
      const destination = path.join(target, name);
      if (fs.existsSync(destination)) {
        if (!fs.readFileSync(destination).equals(bytes)) throw Error('Existing acceptance material differs; preserved');
      } else {
        const temporary = path.join(target, '.' + randomUUID());
        try {
          const fd = fs.openSync(temporary, 'wx', 0o600);
          try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          fs.linkSync(temporary, destination);
        } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
      }
    }
  }
  Object.assign(process.env, env);
  const db = await local('mysql2/promise').createConnection({ host: env.DB_HOST, port: Number(env.DB_PORT || 3306),
    user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME, connectTimeout: 5000 });
  try {
    await db.query("SET SESSION time_zone='+00:00'");
    const { productionPulsePolicy, physicalControlPolicy } = await import(pathToFileURL(path.join(source, 'services/productionPulsePolicy.js')));
    const policy = await productionPulsePolicy(db, p.machineId);
    if (!policy || await physicalControlPolicy(db, p.machineId)) throw Error('Data policy/schema verification failed');
  } finally { await db.end(); }
  if (mode === 'prepare') {
    let text = original.toString('utf8');
    for (const name of Object.keys(settings)) text = text.replace(new RegExp('^[ \\t]*(?:export[ \\t]+)?' + name + '[ \\t]*=.*(?:\\r?\\n|$)', 'gm'), '');
    text += '\n' + Object.entries(settings).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
    fs.writeFileSync(path.join(output, 'env.before'), original, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(output, 'env.next'), text, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(output, 'activation.json'), JSON.stringify({ scope, acceptanceId: p.acceptanceId,
      originalEnvironmentSha256: createHash('sha256').update(original).digest('hex'),
      candidateEnvironmentSha256: createHash('sha256').update(text).digest('hex') }, null, 2));
  }
  console.log(JSON.stringify({ mode, policyAccepted: true, controlEnabled: false, scope, acceptanceId: p.acceptanceId }));
})().catch(error => { console.error('STOP:', error.message); process.exitCode = 1; });

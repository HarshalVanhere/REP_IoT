import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, fork, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { randomBytes, generateKeyPairSync, sign } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import mysql from 'mysql2/promise';
import { deliverV2Pulse } from '../src/services/pulseV2Delivery.js';
import { reconcileSimulatedPulse, reconcileProductionPulse, startProductionReconciliation, noteProductionClockReady, invalidateProductionClockCoverage, flushProductionClockIncidents } from '../src/services/pulseReconciliation.js';
import { selectPendingPulses } from '../src/services/syncPulseSelection.js';
import { closeProductionSegment } from '../src/services/productionSegmentTransaction.js';
import { runTransaction } from '../src/services/transactionRetry.js';
import { getShiftForTimestamp, toDateOnlyString } from '../src/config/shifts.js';
import { negotiateProductionPulse } from '../src/services/pulseProtocol.js';
import { auditClockIncidentBatch, recordExternalClockIncident, flushClockIncidentSpool } from '../src/services/clockIncidentLedger.js';
import { syncClockIncidents } from '../src/services/clockIncidentSync.js';
import { syncProductionCorrections, applyProductionCorrection } from '../src/services/productionCorrection.js';
import { syncUncertainBatch } from '../src/services/uncertainArchiveSync.js';
import { authorizationScopeDigest, canonicalAcceptance } from '../src/services/acceptanceRecord.js';
import { productionPulsePolicy } from '../src/services/productionPulsePolicy.js';

test('full application schema: serial event to central HTTP dashboard and historical correction',
  { skip: process.env.REP_IOT_DISPOSABLE_MYSQL_PORT !== '49663', timeout: 60000 }, async () => {
    const root = await mysql.createConnection({ host: '127.0.0.1', port: 49663, user: 'root', password: '' });
    const suffix = randomBytes(6).toString('hex');
    const piName = `rep_full_${suffix}_pi`, centralName = `rep_full_${suffix}_central`;
    const user = `rep_${suffix}`, password = randomBytes(16).toString('hex');
    const schemas = []; let userCreated = false, pi, central, child, piChild, wire, acceptanceDir, workerTimer, spoolDir;
    const envKeys = ['NODE_ENV','PULSE_V2_PRODUCTION_ENABLE','PULSE_V2_ARCHIVE_TEST','PULSE_V2_SIMULATED_TRUST',
      'PULSE_V2_TEST_DRIFT_PPM','SYNC_API_KEY','PULSE_V2_ACCEPTANCE_DIR','PULSE_V2_ACCEPTANCE_PUBLIC_KEY','IS_EDGE_GATEWAY','PULSE_CLOCK_INCIDENT_SPOOL_DIR'];
    const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
    process.env.NODE_ENV = 'test';
    const env = { ...process.env, NODE_ENV: 'test', DB_HOST: '127.0.0.1', DB_PORT: '49663', DB_USER: user,
      DB_PASSWORD: password, DB_SSL: 'false', JWT_SECRET: 'disposable-test-only-secret', SYNC_API_KEY: 'disposable-sync-key',
      PULSE_V2_ARCHIVE_TEST: 'true', PULSE_V2_SIMULATED_TRUST: 'true', PULSE_V2_EVENT_INGEST_ENABLE: 'true', IS_EDGE_GATEWAY: 'false' };
    try {
      spoolDir = await mkdtemp(join(tmpdir(), 'rep-v2-incident-spool-'));
      process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR = spoolDir;
      const [[server]] = await root.query('SELECT @@port AS port, @@datadir AS data_dir');
      assert.equal(server.port, 49663);
      assert.match(server.data_dir.replaceAll('\\', '/').toLowerCase(), /\/build-check\/mysql-disposable\/$/);
      await new Promise((resolve, reject) => {
        const script = fileURLToPath(new URL('../../firmware/tests/run_production_wire_build.ps1', import.meta.url));
        const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = ''; proc.stdout.on('data', b => { output += b; }); proc.stderr.on('data', b => { output += b; });
        proc.on('error', reject); proc.on('exit', code => code === 0 ? resolve() : reject(Error(`Firmware harness build failed: ${output}`)));
      });
      for (const name of [piName, centralName]) { await root.query(`CREATE DATABASE \`${name}\``); schemas.push(name); }
      await root.query(`CREATE USER '${user}'@'localhost' IDENTIFIED BY '${password}'`); userCreated = true;
      for (const name of schemas) await root.query(`GRANT ALL PRIVILEGES ON \`${name}\`.* TO '${user}'@'localhost'`);
      for (const name of schemas) {
        await new Promise((resolve, reject) => {
          const proc = spawn(process.execPath, ['src/config/db-setup.js'], { cwd: fileURLToPath(new URL('..', import.meta.url)),
            env: { ...env, DB_NAME: name }, stdio: ['ignore', 'pipe', 'pipe'] });
          let output = ''; proc.stdout.on('data', b => { output += b; }); proc.stderr.on('data', b => { output += b; });
          proc.on('error', reject); proc.on('exit', code => code === 0 ? resolve() : reject(Error(`Schema setup failed: ${output}`)));
        });
        const conn = await mysql.createConnection({ host: '127.0.0.1', port: 49663, user, password, database: name, multipleStatements: true });
        try {
          for (const file of ['001_uncertain_pulse_events.sql', '002_uncertain_clock_candidate.sql', '003_uncertain_archive_sync.sql',
            '004_pulse_event_identity.sql', '005_uncertain_clock_evidence.sql', '006_v2_machine_history.sql', '007_v2_clock_evidence.sql', '008_pulse_uncertainty.sql', '009_v2_firmware_evidence.sql', '010_v2_clock_incidents.sql', '011_v2_authorized_corrections.sql'])
            await conn.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
        } finally { await conn.end(); }
      }
      const pool = name => {
        const p = mysql.createPool({ host: '127.0.0.1', port: 49663, user, password, database: name, timezone: 'Z', dateStrings: ['DATE'] });
        p.on('connection', c => c.query("SET time_zone = '+00:00'")); return p;
      };
      pi = pool(piName); central = pool(centralName);
      await pi.query("INSERT INTO machines (id,name,department) VALUES ('spool-test','Spool test','test')");
      const offline = { async getConnection() { throw Error('database offline'); } };
      await assert.rejects(recordExternalClockIncident(offline, 'spool-test', 'database_clock_invalid'));
      await flushClockIncidentSpool(pi);
      const [[spooled]] = await pi.query("SELECT COUNT(*) AS count FROM v2_clock_incidents WHERE machine_id='spool-test'");
      assert.equal(spooled.count, 1);
      await recordExternalClockIncident(pi, 'spool-test', 'database_clock_invalid');
      const [[spooledAgain]] = await pi.query("SELECT COUNT(*) AS count FROM v2_clock_incidents WHERE machine_id='spool-test'");
      assert.equal(spooledAgain.count, 1);
      await pi.query("UPDATE v2_clock_incidents SET central_synced=TRUE,audit_state='review_required' WHERE machine_id='spool-test'");
      const date = toDateOnlyString(), shift = getShiftForTimestamp(new Date());
      for (const p of [pi, central]) {
        await p.query("UPDATE machines SET status='Running', active_schedule_id=7, segment_start=NOW()-INTERVAL 1 MINUTE, active_part_name='A', assigned_operator='op', production_count=0, good_count=0, scrap_count=0, iot_enabled=1 WHERE id='1313'");
        await p.query("INSERT INTO part_schedules (id,machine_id,plan_date,shift,sequence,part_name,target,ideal_cycle_time,operator,planned_start,planned_end,status) VALUES (7,'1313',?,?,1,'A',100,12,'op','00:00:00','23:59:59','Running')", [date, shift]);
      }
      child = fork(fileURLToPath(new URL('./fullSchemaHttp.fixture.js', import.meta.url)), [],
        { env: { ...env, DB_NAME: centralName }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      let output = ''; child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
      const port = await new Promise((resolve, reject) => {
        child.once('message', msg => resolve(msg.port)); child.once('error', reject);
        child.once('exit', code => reject(Error(`HTTP fixture exited ${code}: ${output}`)));
      });
      const url = `http://127.0.0.1:${port}`;
      const login = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ loginId: 'ADMIN', password: '1234' }) });
      assert.equal(login.status, 200); const { token } = await login.json();
      const headers = { authorization: `Bearer ${token}` };
      const db = { isMock: false, query: (...args) => pi.query(...args), getConnection: () => pi.getConnection() };
      const provisional = { version: 2, eventId: randomBytes(16).toString('hex'), monotonicMs: 100, cycleTime: 12.5 };
      const provisionalArgs = { db, machineId: '1313', event: provisional, negotiated: true };
      await assert.rejects(deliverV2Pulse({ ...provisionalArgs, send: async () => { throw Error('lost ACK'); } }));
      let deliveredAck;
      await deliverV2Pulse({ ...provisionalArgs, send: async ack => { deliveredAck = ack; } });
      assert.equal(deliveredAck.eventId, provisional.eventId);
      const postArchive = async events => {
        const response = await fetch(`${url}/api/sync/uncertain-pulses`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-key': env.SYNC_API_KEY }, body: JSON.stringify({ events }) });
        assert.equal(response.status, 200); return response.json();
      };
      assert.equal(await syncUncertainBatch(db, postArchive), 1);
      await postArchive([{ ...provisional, machineId: '1313' }]);
      const provisionalMachines = await (await fetch(`${url}/api/machines`, { headers })).json();
      assert.equal(provisionalMachines.find(m => m.id === '1313').provisional_count, 1);
      assert.equal(provisionalMachines.find(m => m.id === '1313').production_count, 0);
      const [[piRaw]] = await pi.query('SELECT COUNT(*) AS n FROM uncertain_pulse_events WHERE event_id=?', [provisional.eventId]);
      const [[centralRaw]] = await central.query('SELECT COUNT(*) AS n FROM uncertain_pulse_events WHERE event_id=?', [provisional.eventId]);
      assert.equal(piRaw.n, 1); assert.equal(centralRaw.n, 1);
      const disabledChild = fork(fileURLToPath(new URL('./fullSchemaHttp.fixture.js', import.meta.url)), [], {
        env: { ...env, DB_NAME: centralName, NODE_ENV: 'production', REP_IOT_PRODUCTION_PATH_TEST: 'true',
          PULSE_V2_PRODUCTION_ENABLE: 'false', PULSE_V2_ARCHIVE_TEST: 'false', PULSE_V2_SIMULATED_TRUST: 'false', PULSE_V2_TEST_DRIFT_PPM: '0' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
      });
      try {
        let disabledOutput = ''; disabledChild.stdout.on('data', b => { disabledOutput += b; }); disabledChild.stderr.on('data', b => { disabledOutput += b; });
        const disabledPort = await new Promise((resolve, reject) => {
          disabledChild.once('message', msg => resolve(msg.port)); disabledChild.once('error', reject);
          disabledChild.once('exit', code => reject(Error(`Disabled production fixture exited ${code}: ${disabledOutput}`)));
        });
        const disabledUrl = `http://127.0.0.1:${disabledPort}`;
        const archived = await fetch(`${disabledUrl}/api/sync/uncertain-pulses`, { method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sync-key': env.SYNC_API_KEY },
          body: JSON.stringify({ events: [{ ...provisional, machineId: '1313' }] }) });
        assert.equal(archived.status, 200);
        const disabledMachines = await (await fetch(`${disabledUrl}/api/machines`, { headers })).json();
        assert.equal(disabledMachines.find(m => m.id === '1313').provisional_count, 1);
        assert.equal(disabledMachines.find(m => m.id === '1313').production_count, 0);
      } finally {
        if (disabledChild.connected) disabledChild.send('shutdown');
        if (disabledChild.exitCode == null) await new Promise(resolve => { disabledChild.once('exit', resolve); setTimeout(() => { disabledChild.kill(); resolve(); }, 3000).unref(); });
      }
      const utc = Date.now() + 2000, id = randomBytes(16).toString('hex'), boot = randomBytes(16).toString('hex'), sync = randomBytes(16).toString('hex');
      await pi.query('INSERT INTO v2_clock_sync_evidence (sync_id,machine_id,boot_id,sent_utc_ms,anchor_monotonic_ms,ntp_uncertainty_ms,round_trip_ms) VALUES (?,?,?,?,?,?,?)', [sync, '1313', boot, utc - 10000, 50000, 3, 12]);
      const event = { version: 2, eventId: id, monotonicMs: 60000, cycleTime: 12.5, utcCandidateMs: utc,
        bootId: boot, syncId: sync, monotonic64Ms: 60000, uncertaintyMs: 200 };
      const args = { db, machineId: '1313', event, negotiated: true };
      await assert.rejects(deliverV2Pulse({ ...args, send: async () => { throw Error('lost ACK'); } }));
      await deliverV2Pulse({ ...args, send: async () => {} });
      assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'counted');
      const [selected] = await selectPendingPulses(db); const original = selected.find(e => e.event_id === id); assert.ok(original);
      const send = pulse => fetch(`${url}/api/sync/data`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-key': env.SYNC_API_KEY }, body: JSON.stringify({ pulses: [pulse], statusLogs: [] }) });
      assert.equal((await send(original)).status, 200); assert.equal((await send(original)).status, 200);
      const machines = await (await fetch(`${url}/api/machines`, { headers })).json();
      assert.equal(machines.find(m => m.id === '1313').production_count, 1);
      await new Promise(resolve => setTimeout(resolve, 4000));
      for (const p of [pi, central]) {
        await runTransaction(p, c => closeProductionSegment(c, '1313', 'shift_change', 'test', { scheduleId: 7 }));
        await p.query("UPDATE machines SET active_schedule_id=8 WHERE id='1313'");
      }
      const lateId = randomBytes(16).toString('hex');
      await deliverV2Pulse({ ...args, event: { ...event, eventId: lateId }, send: async () => {} });
      assert.equal(await reconcileSimulatedPulse(db, lateId, 5000, 200), 'counted');
      const [lateEvents] = await selectPendingPulses(db); const late = lateEvents.find(e => e.event_id === lateId); assert.ok(late);
      assert.equal((await send(late)).status, 200); assert.equal((await send(late)).status, 200);
      const after = await (await fetch(`${url}/api/machines`, { headers })).json();
      assert.equal(after.find(m => m.id === '1313').production_count, 0);
      const reportRes = await fetch(`${url}/api/reports/production-summary?date=${date}&groupBy=machine`, { headers });
      assert.equal(reportRes.status, 200); const report = await reportRes.json();
      assert.equal(report.rows.find(row => row.key.includes('1313')).production_count, 2);
      const oeeRes = await fetch(`${url}/api/reports/oee-summary?machineId=1313&startDate=${date}&endDate=${date}`, { headers });
      assert.equal(oeeRes.status, 200); const oee = await oeeRes.json(); assert.equal(oee.kpis.totalCount, 2);
      const [[centralRows]] = await central.query("SELECT COUNT(*) AS count FROM pulses WHERE machine_id='1313' AND event_id IS NOT NULL");
      assert.equal(centralRows.count, 2);
      // The application's observed stop is recorded as a raw event without a
      // production pulse; no claim is made about a separate physical sensor.
      await pi.query("UPDATE machines SET status='Stopped' WHERE id='1313'");
      const stoppedUtc = Date.now() + 2000, stoppedId = randomBytes(16).toString('hex');
      const stoppedMono = 60000 + stoppedUtc - utc;
      await deliverV2Pulse({ ...args, event: { ...event, eventId: stoppedId, utcCandidateMs: stoppedUtc,
        monotonicMs: stoppedMono, monotonic64Ms: stoppedMono }, send: async () => {} });
      assert.equal(await reconcileSimulatedPulse(db, stoppedId, 5000, 200), 'stopped');
      const [[stoppedRow]] = await pi.query('SELECT resolution FROM uncertain_pulse_events WHERE event_id=?', [stoppedId]);
      assert.equal(stoppedRow.resolution, 'stopped');
      const [[piRows]] = await pi.query("SELECT COUNT(*) AS count FROM pulses WHERE machine_id='1313' AND event_id IS NOT NULL");
      assert.equal(piRows.count, 2);
      // Exercise the actual production worker and central HTTP branch with a
      // temporary test key and synthetic acceptance, never a real approval.
      child.send('shutdown'); await new Promise(resolve => child.once('exit', resolve));
      acceptanceDir = await mkdtemp(join(tmpdir(), 'rep-v2-acceptance-'));
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const accepted = { version: 1, machineId: '1313', firmwareBuildId: 'a'.repeat(64), driftPpm: 431,
        maxUncertaintyMs: 5000, clockValidated: true, journalValidated: true, interlockValidated: false,
        acceptanceId: 'isolated-software-test', expiresAt: '2099-01-01T00:00:00Z' };
      await writeFile(join(acceptanceDir, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
      await writeFile(join(acceptanceDir, '1313.json'), JSON.stringify({ payload: accepted,
        signature: sign(null, Buffer.from(JSON.stringify(accepted)), privateKey).toString('base64') }));
      const prodEnv = { ...env, NODE_ENV: 'production', REP_IOT_PRODUCTION_PATH_TEST: 'true', DB_NAME: centralName,
        PULSE_V2_PRODUCTION_ENABLE: 'true', PULSE_V2_ARCHIVE_TEST: 'false', PULSE_V2_SIMULATED_TRUST: 'false',
        PULSE_V2_TEST_DRIFT_PPM: '0', PULSE_V2_ACCEPTANCE_DIR: acceptanceDir,
        PULSE_V2_ACCEPTANCE_PUBLIC_KEY: join(acceptanceDir, 'public.pem') };
      child = fork(fileURLToPath(new URL('./fullSchemaHttp.fixture.js', import.meta.url)), [],
        { env: prodEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      let prodOutput = ''; child.stdout.on('data', b => { prodOutput += b; }); child.stderr.on('data', b => { prodOutput += b; });
      const prodPort = await new Promise((resolve, reject) => {
        child.once('message', msg => resolve(msg.port)); child.once('error', reject);
        child.once('exit', code => reject(Error(`Production HTTP fixture exited ${code}: ${prodOutput}`)));
      });
      Object.assign(process.env, prodEnv, { IS_EDGE_GATEWAY: 'true' });
      // Exercise change-controlled authorization against the complete real
      // migrated schema. All keys and records here are disposable test data.
      const scope = await authorizationScopeDigest();
      const changeControlled = { ...accepted, version: 2, expiresAt: null, issuedAt: '2020-01-01T00:00:00Z',
        reviewPolicy: 'change-controlled', edgeScopeSha256: scope, centralScopeSha256: 'b'.repeat(64) };
      await writeFile(join(acceptanceDir, '1313.json'), JSON.stringify({ payload: changeControlled,
        signature: sign(null, Buffer.from(canonicalAcceptance(changeControlled)), privateKey).toString('base64') }));
      assert.deepEqual(await productionPulsePolicy(db, '1313'), changeControlled);
      process.env.PULSE_V2_SCOPE_CHANGE_TEST = 'changed';
      assert.equal(await productionPulsePolicy(db, '1313'), null);
      delete process.env.PULSE_V2_SCOPE_CHANGE_TEST;
      await writeFile(join(acceptanceDir, '1313.json'), JSON.stringify({ payload: accepted,
        signature: sign(null, Buffer.from(JSON.stringify(accepted)), privateKey).toString('base64') }));
      const prodUtc = Date.now() + 2000, prodId = randomBytes(16).toString('hex'), prodBoot = randomBytes(16).toString('hex'), prodSync = randomBytes(16).toString('hex');
      await pi.query('INSERT INTO v2_clock_sync_evidence (sync_id,machine_id,boot_id,sent_utc_ms,anchor_monotonic_ms,ntp_uncertainty_ms,round_trip_ms,firmware_build_id,firmware_drift_ppm) VALUES (?,?,?,?,?,?,?,?,?)',
        [prodSync, '1313', prodBoot, prodUtc - 10000, 50000, 3, 12, accepted.firmwareBuildId, accepted.driftPpm]);
      const abandonedSession = randomBytes(16).toString('hex');
      await pi.query("INSERT INTO v2_clock_sessions (session_id,machine_id,boot_id,sync_id,started_utc_ms,last_trusted_utc_ms,state) VALUES (?,'1313',?,?,?,?,'open')",
        [abandonedSession, prodBoot, prodSync, prodUtc - 20000, prodUtc - 10000]);
      const ready = () => noteProductionClockReady(db, { machineId: '1313', bootId: prodBoot, syncId: prodSync,
        trustedUtcMs: prodUtc - 10000, isCurrent: () => true });
      assert.equal(await ready(), true);
      const [[recovered]] = await pi.query('SELECT reason,boot_id,sync_id FROM v2_clock_incidents WHERE session_id=?', [abandonedSession]);
      assert.equal(recovered.reason, 'unclean_restart'); assert.equal(recovered.boot_id, prodBoot); assert.equal(recovered.sync_id, prodSync);
      for (const p of [pi, central]) await p.query("UPDATE machines SET status='Running',active_schedule_id=7,segment_start=NOW(),production_count=0,good_count=0,scrap_count=0 WHERE id='1313'");
      const prodEvent = { ...event, eventId: prodId, utcCandidateMs: prodUtc, bootId: prodBoot, syncId: prodSync };
      // The harness executes the sketch's actual production hello, event
      // serializer and ACK parser; its filesystem and GPIO are host shims.
      wire = spawn(fileURLToPath(new URL('../../build-check/production_wire.exe', import.meta.url)), [], { stdio: ['pipe', 'pipe', 'pipe'] });
      const queue = [], waiters = [];
      const lines = createInterface({ input: wire.stdout });
      lines.on('line', line => { const value = JSON.parse(line); if (waiters.length) waiters.shift()(value); else queue.push(value); });
      const nextFrame = () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Firmware protocol harness timed out')), 5000);
        waiters.push(value => { clearTimeout(timeout); resolve(value); });
      });
      const sendWire = message => wire.stdin.write(`${JSON.stringify(message)}\n`);
      const hello = await nextFrame(); const negotiation = await negotiateProductionPulse(db, '1313', hello);
      assert.equal(negotiation.capabilities.productionReady, process.env.GATEWAY_CONTROL_ENABLE === 'true');
      sendWire({ command: 'protocol_capabilities', ...negotiation.capabilities });
      sendWire({ test: 'load', ...prodEvent }); assert.equal((await nextFrame()).test, 'loaded');
      sendWire({ test: 'emit' }); const firstFrame = await nextFrame(); assert.equal((await nextFrame()).test, 'emit_done');
      assert.equal(firstFrame.eventId, prodId);
      await assert.rejects(deliverV2Pulse({ ...args, event: firstFrame, send: async () => { throw Error('lost ACK'); } }));
      sendWire({ test: 'emit' }); const retryFrame = await nextFrame(); assert.equal((await nextFrame()).test, 'emit_done');
      assert.deepEqual(retryFrame, firstFrame);
      sendWire({ command: 'pulse_ack', version: 2, eventId: '0'.repeat(32) }); assert.equal((await nextFrame()).offset, 0);
      await deliverV2Pulse({ ...args, event: retryFrame, send: async ack => sendWire(ack) });
      assert.ok((await nextFrame()).offset > 0);
      sendWire({ test: 'emit' }); assert.equal((await nextFrame()).test, 'emit_done');
      await assert.rejects(reconcileSimulatedPulse(db, prodId, 5000, 200));
      process.env.PULSE_V2_TEST_DRIFT_PPM = '200'; assert.equal(await reconcileProductionPulse(db, prodId), 'uncertain');
      process.env.PULSE_V2_TEST_DRIFT_PPM = '0';
      await ready();
      const realNow = Date.now;
      for (const correction of [-10000, 10000]) {
        try {
          Date.now = () => realNow() + correction;
          assert.equal(await reconcileProductionPulse(db, prodId), 'uncertain');
        } finally { Date.now = realNow; }
        await ready();
      }
      const realMono = performance.now.bind(performance);
      try {
        Object.defineProperty(performance, 'now', { configurable: true, value: () => realMono() + 120001 });
        Date.now = () => realNow() + 120001;
        assert.equal(await reconcileProductionPulse(db, prodId), 'uncertain');
      } finally { delete performance.now; Date.now = realNow; }
      await ready();
      invalidateProductionClockCoverage(); assert.equal(await reconcileProductionPulse(db, prodId), 'uncertain');
      await ready();
      const [initialIncidents] = await pi.query("SELECT reason FROM v2_clock_incidents WHERE machine_id='1313'");
      assert.ok(initialIncidents.filter(row => row.reason === 'wall_clock_discontinuity').length >= 2);
      assert.ok(initialIncidents.some(row => row.reason === 'synchronization_expired'));
      assert.ok(initialIncidents.some(row => row.reason === 'serial_interruption'));
      await pi.query("UPDATE machines SET status='Stopped' WHERE id='1313'");
      await new Promise(resolve => setTimeout(resolve, 5));
      await pi.query("UPDATE machines SET status='Stopped' WHERE id='1313'");
      await pi.query("UPDATE v2_machine_history SET effective_at=effective_at-INTERVAL 1 DAY WHERE machine_id='1313'");
      assert.equal(await reconcileProductionPulse(db, prodId), 'uncertain');
      await pi.query("UPDATE v2_machine_history SET effective_at=effective_at+INTERVAL 1 DAY WHERE machine_id='1313'");
      await new Promise(resolve => setTimeout(resolve, Math.max(0, prodUtc - Date.now() + 500)));
      let broadcastCount = 0;
      workerTimer = startProductionReconciliation(db, { warn() {} }, 25, async () => { ++broadcastCount; });
      for (let i = 0; i < 100 && broadcastCount === 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
      clearInterval(workerTimer); workerTimer = null; assert.equal(broadcastCount, 1);
      const [[dataActivity]] = await pi.query("SELECT status FROM machines WHERE id='1313'");
      assert.equal(dataActivity.status, 'Running');
      await auditClockIncidentBatch(db, abandonedSession);
      const [[restartAudit]] = await pi.query('SELECT outcome FROM v2_clock_event_audits WHERE incident_id=? AND event_id=?', [abandonedSession, id]);
      assert.equal(restartAudit.outcome, 'needs_review');
      const [prodPending] = await selectPendingPulses(db); const productionPulse = prodPending.find(p => p.event_id === prodId); assert.ok(productionPulse);
      assert.equal(productionPulse.event_firmware_build_id, accepted.firmwareBuildId);
      const prodSend = () => fetch(`http://127.0.0.1:${prodPort}/api/sync/data`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sync-key': prodEnv.SYNC_API_KEY }, body: JSON.stringify({ pulses: [productionPulse], statusLogs: [] }) });
      const wrongFirmware = await fetch(`http://127.0.0.1:${prodPort}/api/sync/data`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sync-key': prodEnv.SYNC_API_KEY },
        body: JSON.stringify({ pulses: [{ ...productionPulse, event_firmware_build_id: 'f'.repeat(64) }], statusLogs: [] }) });
      assert.equal(wrongFirmware.status, 500);
      assert.equal((await prodSend()).status, 200); assert.equal((await prodSend()).status, 200);
      const [[prodCount]] = await central.query("SELECT production_count FROM machines WHERE id='1313'");
      assert.equal(prodCount.production_count, 1);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, prodUtc - Date.now() + 250)));
      const oeeUrl = `http://127.0.0.1:${prodPort}/api/reports/oee-summary?machineId=1313&startDate=${date}&endDate=${date}`;
      const oeeBeforeCorrection = (await (await fetch(oeeUrl, { headers })).json()).kpis.totalCount;
      // Use the actual gateway authorization and central sync endpoints. The
      // fixture has synthetic, disposable acceptance credentials only.
      piChild = fork(fileURLToPath(new URL('./fullSchemaHttp.fixture.js', import.meta.url)), [],
        { env: { ...prodEnv, DB_NAME: piName, IS_EDGE_GATEWAY: 'true', GATEWAY_MACHINE_ID: '1313' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      let piOutput = ''; piChild.stdout.on('data', b => { piOutput += b; }); piChild.stderr.on('data', b => { piOutput += b; });
      const piPort = await new Promise((resolve, reject) => { piChild.once('message', msg => resolve(msg.port)); piChild.once('error', reject);
        piChild.once('exit', code => reject(Error(`Gateway HTTP fixture exited ${code}: ${piOutput}`))); });
      const deniedResume = await fetch(`http://127.0.0.1:${piPort}/api/machines/1313/resume`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Setup', operatorId: 'op' }) });
      assert.equal(deniedResume.status, 403);
      const correctionUrl = `http://127.0.0.1:${piPort}/api/machines/1313/production-corrections`;
      const correctionId = randomBytes(16).toString('hex');
      const correctionBody = { correctionId, eventId: prodId, action: 'exclude', reason: 'Confirmed duplicate cycle signal', confirm: true };
      const conflictingOriginal = await fetch(`http://127.0.0.1:${prodPort}/api/sync/production-correction`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sync-key': prodEnv.SYNC_API_KEY },
        body: JSON.stringify({ correctionId: randomBytes(16).toString('hex'), eventId: prodId, machineId: '1313',
          action: 'exclude', reason: 'Conflicting original evidence', authorizedBy: 'ADMIN', originalPulse: { ...productionPulse, cycle_time: 999 } }) });
      assert.equal(conflictingOriginal.status, 409);
      const failingDb = { async getConnection() {
        const connection = await pi.getConnection();
        return new Proxy(connection, { get(target, key) {
          if (key === 'query') return async (sql, ...args) => {
            if (sql.startsWith('INSERT INTO v2_production_corrections')) throw Error('simulated audit write failure');
            return target.query(sql, ...args);
          };
          const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
        } });
      } };
      await assert.rejects(applyProductionCorrection(failingDb, { ...correctionBody, machineId: '1313', authorizedBy: 'ADMIN' }));
      const [[rolledBack]] = await pi.query('SELECT correction_excluded FROM pulses WHERE event_id=?', [prodId]); assert.equal(rolledBack.correction_excluded, 0);
      const [[countAfterRollback]] = await pi.query("SELECT production_count FROM machines WHERE id='1313'"); assert.equal(countAfterRollback.production_count, 1);
      const correct = (body, auth = true) => fetch(correctionUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? headers : {}) }, body: JSON.stringify(body) });
      assert.equal((await correct(correctionBody, false)).status, 401);
      assert.equal((await correct({ ...correctionBody, confirm: false })).status, 400);
      assert.equal((await correct({ ...correctionBody, reason: '' })).status, 409);
      const [firstCorrection, duplicateCorrection] = await Promise.all([correct(correctionBody), correct(correctionBody)]);
      assert.equal(firstCorrection.status, 200); assert.equal(duplicateCorrection.status, 200);
      assert.equal((await correct({ ...correctionBody, reason: 'Different collision reason' })).status, 409);
      assert.equal((await correct({ ...correctionBody, correctionId: randomBytes(16).toString('hex') })).status, 409);
      const [[piCorrected]] = await pi.query("SELECT production_count FROM machines WHERE id='1313'"); assert.equal(piCorrected.production_count, 0);
      // Simulate the central event having been blocked by a review flag before
      // insertion. The reviewed exclusion must still reach central atomically.
      await central.query('DELETE FROM pulses WHERE event_id=?', [prodId]);
      await central.query("UPDATE machines SET production_count=0,good_count=0 WHERE id='1313'");
      await central.query("INSERT INTO v2_clock_event_audits (incident_id,event_id,machine_id,outcome,details) VALUES (?,?,'1313','needs_review','Pending clock review')", [randomBytes(16).toString('hex'), prodId]);
      assert.equal((await prodSend()).status, 500);
      const postCorrection = async payload => {
        const response = await fetch(`http://127.0.0.1:${prodPort}/api/sync/production-correction`, { method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sync-key': prodEnv.SYNC_API_KEY }, body: JSON.stringify(payload) });
        assert.equal(response.status, 200); return response.json();
      };
      await assert.rejects(syncProductionCorrections(db, async payload => { await postCorrection(payload); throw Error('lost correction response'); }));
      await syncProductionCorrections(db, postCorrection);
      const [[centralCorrected]] = await central.query("SELECT production_count FROM machines WHERE id='1313'"); assert.equal(centralCorrected.production_count, 0);
      const oeeAfterCorrection = (await (await fetch(oeeUrl, { headers })).json()).kpis.totalCount;
      assert.equal(oeeAfterCorrection, oeeBeforeCorrection - 1);
      const [[preserved]] = await central.query('SELECT event_id,correction_excluded FROM pulses WHERE event_id=?', [prodId]);
      assert.equal(preserved.event_id, prodId); assert.equal(preserved.correction_excluded, 1);
      const restored = { ...correctionBody, correctionId: randomBytes(16).toString('hex'), action: 'restore', reason: 'Review confirmed original cycle' };
      assert.equal((await correct(restored)).status, 200); await syncProductionCorrections(db, postCorrection);
      const [[centralRestored]] = await central.query("SELECT production_count FROM machines WHERE id='1313'"); assert.equal(centralRestored.production_count, 1);
      const history = await (await fetch(correctionUrl, { headers })).json(); assert.equal(history.length, 2);
      await new Promise(resolve => setTimeout(resolve, 4000));
      for (const p of [pi, central]) {
        await runTransaction(p, c => closeProductionSegment(c, '1313', 'shift_change', 'test', { scheduleId: 7 }));
        await p.query("UPDATE machines SET active_schedule_id=8 WHERE id='1313'");
      }
      const productionLateId = randomBytes(16).toString('hex');
      await deliverV2Pulse({ ...args, event: { ...prodEvent, eventId: productionLateId }, send: async () => {} });
      assert.equal(await reconcileProductionPulse(db, productionLateId), 'counted');
      assert.equal(await reconcileProductionPulse(db, productionLateId), 'already_processed');
      const [productionEvents] = await selectPendingPulses(db);
      const productionLate = productionEvents.find(p => p.event_id === productionLateId); assert.ok(productionLate);
      const prodLateSend = () => fetch(`http://127.0.0.1:${prodPort}/api/sync/data`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sync-key': prodEnv.SYNC_API_KEY }, body: JSON.stringify({ pulses: [productionLate], statusLogs: [] }) });
      assert.equal((await prodLateSend()).status, 200); assert.equal((await prodLateSend()).status, 200);
      const [[afterProd]] = await central.query("SELECT production_count FROM machines WHERE id='1313'");
      assert.equal(afterProd.production_count, 0);
      const [[prodLateRow]] = await central.query('SELECT COUNT(*) AS count FROM pulses WHERE event_id=?', [productionLateId]);
      assert.equal(prodLateRow.count, 1);
      const closedCorrection = { correctionId: randomBytes(16).toString('hex'), eventId: productionLateId,
        action: 'exclude', reason: 'Review confirmed false detection', confirm: true };
      assert.equal((await correct(closedCorrection)).status, 200);
      await syncProductionCorrections(db, postCorrection);
      const [[closedLive]] = await central.query("SELECT production_count FROM machines WHERE id='1313'"); assert.equal(closedLive.production_count, 0);
      const [[closedExcluded]] = await central.query('SELECT correction_excluded FROM pulses WHERE event_id=?', [productionLateId]); assert.equal(closedExcluded.correction_excluded, 1);
      const closedRestore = { ...closedCorrection, correctionId: randomBytes(16).toString('hex'), action: 'restore', reason: 'Review confirmed valid cycle' };
      assert.equal((await correct(closedRestore)).status, 200); await syncProductionCorrections(db, postCorrection);
      const [[openSession]] = await pi.query("SELECT session_id FROM v2_clock_sessions WHERE machine_id='1313' AND state='open'");
      invalidateProductionClockCoverage('wall_clock_discontinuity');
      await assert.rejects(flushProductionClockIncidents({ async getConnection() { throw Error('database unavailable'); } }));
      assert.equal(await reconcileProductionPulse(db, prodId), 'uncertain');
      const [[incident]] = await pi.query('SELECT * FROM v2_clock_incidents WHERE session_id=?', [openSession.session_id]);
      assert.equal(incident.reason, 'wall_clock_discontinuity'); assert.equal(incident.boot_id, prodBoot); assert.equal(incident.sync_id, prodSync);
      assert.equal(Number(incident.affected_from_ms), 0); assert.equal(incident.affected_to_ms, null);
      await pi.query('UPDATE v2_clock_sync_evidence SET sent_utc_ms=sent_utc_ms+1 WHERE sync_id=?', [prodSync]);
      workerTimer = startProductionReconciliation(db, { warn() {} }, 25, async () => {});
      let auditState = 'pending';
      for (let i = 0; i < 200 && auditState === 'pending'; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
        const [[row]] = await pi.query('SELECT audit_state FROM v2_clock_incidents WHERE incident_id=?', [incident.incident_id]); auditState = row.audit_state;
      }
      clearInterval(workerTimer); workerTimer = null; assert.equal(auditState, 'review_required');
      const [audits] = await pi.query('SELECT event_id,outcome,details FROM v2_clock_event_audits WHERE incident_id=? AND event_id IN (?,?)', [incident.incident_id, prodId, productionLateId]);
      assert.equal(audits.length, 2); assert.ok(audits.every(a => a.outcome === 'needs_review'));
      assert.ok(audits.every(a => a.details.includes('evidence requires review')));
      assert.equal(await auditClockIncidentBatch(db, incident.incident_id), 0);
      const [[auditAfter]] = await pi.query('SELECT COUNT(*) AS count FROM v2_clock_event_audits WHERE incident_id=? AND event_id IN (?,?)', [incident.incident_id, prodId, productionLateId]);
      assert.equal(auditAfter.count, 2);
      const flaggedId = randomBytes(16).toString('hex');
      await pi.query("INSERT INTO v2_clock_event_audits (incident_id,event_id,machine_id,outcome,details) VALUES (?,?,'1313','needs_review','Synthetic pending review')", [incident.incident_id, flaggedId]);
      const [[noCorrection]] = await central.query("SELECT production_count FROM machines WHERE id='1313'"); assert.equal(noCorrection.production_count, 0);
      const postIncidents = async payload => {
        const response = await fetch(`http://127.0.0.1:${prodPort}/api/sync/clock-incidents`, { method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sync-key': prodEnv.SYNC_API_KEY }, body: JSON.stringify(payload) });
        assert.equal(response.status, 200); return response.json();
      };
      let firstIncidentPayload;
      await assert.rejects(syncClockIncidents(db, async payload => { firstIncidentPayload = payload; await postIncidents(payload); throw Error('lost response'); }));
      assert.ok(await syncClockIncidents(db, postIncidents) > 0);
      assert.ok(await syncClockIncidents(db, postIncidents) > 0);
      const flaggedResponse = await fetch(`http://127.0.0.1:${prodPort}/api/sync/data`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sync-key': prodEnv.SYNC_API_KEY },
        body: JSON.stringify({ pulses: [{ ...productionPulse, event_id: flaggedId }], statusLogs: [] }) });
      assert.equal(flaggedResponse.status, 500);
      const [[flaggedPulse]] = await central.query('SELECT COUNT(*) AS count FROM pulses WHERE event_id=?', [flaggedId]);
      assert.equal(flaggedPulse.count, 0);
      assert.equal((await prodLateSend()).status, 200); // An already-counted retry remains idempotent.
      const collided = { incidents: [{ ...firstIncidentPayload.incidents[0], reason: 'tampered_reason' }], audits: [] };
      const collisionResponse = await fetch(`http://127.0.0.1:${prodPort}/api/sync/clock-incidents`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sync-key': prodEnv.SYNC_API_KEY }, body: JSON.stringify(collided) });
      assert.equal(collisionResponse.status, 500);
      const [centralAudits] = await central.query('SELECT event_id,outcome FROM v2_clock_event_audits WHERE incident_id=? AND event_id IN (?,?)', [incident.incident_id, prodId, productionLateId]);
      assert.equal(centralAudits.length, 2); assert.ok(centralAudits.every(a => a.outcome === 'needs_review'));
      const readIncidents = await fetch(`http://127.0.0.1:${prodPort}/api/clock-incidents/1313`, { headers });
      assert.equal(readIncidents.status, 200); assert.ok((await readIncidents.json()).some(i => i.incident_id === incident.incident_id));
      await pi.query('UPDATE v2_clock_sync_evidence SET sent_utc_ms=sent_utc_ms-1 WHERE sync_id=?', [prodSync]);
      await ready();
      const [[dbSession]] = await pi.query("SELECT session_id FROM v2_clock_sessions WHERE machine_id='1313' AND state='open'");
      const skewDb = { ...db, async query(sql, values) {
        if (sql.includes('UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))')) return [[{ utc_ms: Date.now() + 10000 }]];
        return pi.query(sql, values);
      } };
      assert.equal(await reconcileProductionPulse(skewDb, prodId), 'uncertain');
      const [[dbIncident]] = await pi.query('SELECT reason FROM v2_clock_incidents WHERE session_id=?', [dbSession.session_id]);
      assert.equal(dbIncident.reason, 'database_clock_invalid');
      await ready();
      // Retain the controlled-machine stop semantics in this separate fixture phase.
      const controlledAcceptance = { ...accepted, interlockValidated: true };
      await writeFile(join(acceptanceDir, '1313.json'), JSON.stringify({ payload: controlledAcceptance,
        signature: sign(null, Buffer.from(JSON.stringify(controlledAcceptance)), privateKey).toString('base64') }));
      // A status transition committed while reconciliation waits on the machine
      // row must be observed before deciding whether this event can count.
      await pi.query("UPDATE machines SET status='Running',active_schedule_id=7,segment_start=NOW() WHERE id='1313'");
      const raceUtc = Date.now() + 3000, raceId = randomBytes(16).toString('hex'), raceMono = 60000 + raceUtc - prodUtc;
      await deliverV2Pulse({ ...args, event: { ...prodEvent, eventId: raceId, utcCandidateMs: raceUtc,
        monotonicMs: raceMono, monotonic64Ms: raceMono }, send: async () => {} });
      const lock = await pi.getConnection();
      try {
        await lock.beginTransaction(); await lock.query("SELECT id FROM machines WHERE id='1313' FOR UPDATE");
        const reconciliation = reconcileProductionPulse(db, raceId);
        await new Promise(resolve => setTimeout(resolve, 50));
        await lock.query("UPDATE machines SET status='Stopped' WHERE id='1313'"); await lock.commit();
        assert.equal(await reconciliation, 'stopped');
      } finally { lock.release(); }
      const [[raceRows]] = await pi.query('SELECT COUNT(*) AS count FROM pulses WHERE event_id=?', [raceId]);
      assert.equal(raceRows.count, 0);
      await writeFile(join(acceptanceDir, '1313.json'), JSON.stringify({ payload: accepted,
        signature: sign(null, Buffer.from(JSON.stringify(accepted)), privateKey).toString('base64') }));
      // Concurrent close and delayed event: the old segment receives a single
      // correction while the newly opened live segment stays at zero.
      await pi.query("UPDATE machines SET status='Running',active_schedule_id=7,segment_start=NOW(),production_count=1,good_count=1 WHERE id='1313'");
      await new Promise(resolve => setTimeout(resolve, 1200));
      const resetUtc = Date.now() - 500, resetId = randomBytes(16).toString('hex'), resetMono = 60000 + resetUtc - prodUtc;
      await deliverV2Pulse({ ...args, event: { ...prodEvent, eventId: resetId, utcCandidateMs: resetUtc,
        monotonicMs: resetMono, monotonic64Ms: resetMono }, send: async () => {} });
      await new Promise(resolve => setTimeout(resolve, 1200));
      const [[beforeCorrections]] = await pi.query("SELECT COUNT(*) AS count FROM production_records WHERE machine_id='1313' AND reset_reason='v2_correction'");
      const resetLock = await pi.getConnection();
      try {
        await resetLock.beginTransaction(); await resetLock.query("SELECT id FROM machines WHERE id='1313' FOR UPDATE");
        const reconciliation = reconcileProductionPulse(db, resetId);
        await new Promise(resolve => setTimeout(resolve, 50));
        await closeProductionSegment(resetLock, '1313', 'manual_reset', 'test', { scheduleId: 7 });
        await resetLock.query("UPDATE machines SET active_schedule_id=8 WHERE id='1313'");
        await resetLock.commit(); assert.equal(await reconciliation, 'counted');
      } finally { resetLock.release(); }
      const [[afterCorrections]] = await pi.query("SELECT COUNT(*) AS count FROM production_records WHERE machine_id='1313' AND reset_reason='v2_correction'");
      const [[newSegment]] = await pi.query("SELECT production_count,active_schedule_id FROM machines WHERE id='1313'");
      const [[resetPulse]] = await pi.query('SELECT part_schedule_id FROM pulses WHERE event_id=?', [resetId]);
      assert.equal(afterCorrections.count, beforeCorrections.count + 1); assert.equal(newSegment.production_count, 0);
      assert.equal(newSegment.active_schedule_id, 8); assert.equal(resetPulse.part_schedule_id, 7);
      const frozenNow = Date.now;
      try {
        const sample = frozenNow(); Date.now = () => sample;
        const centralIncident = await recordExternalClockIncident(central, '1313', 'database_clock_invalid');
        assert.equal(await recordExternalClockIncident(central, '1313', 'database_clock_invalid'), centralIncident);
        assert.ok(await auditClockIncidentBatch(central, centralIncident) >= 2);
        const [[flagged]] = await central.query('SELECT COUNT(*) AS count FROM v2_clock_event_audits WHERE incident_id=? AND event_id IN (?,?)', [centralIncident, prodId, productionLateId]);
        assert.equal(flagged.count, 2);
      } finally { Date.now = frozenNow; }
      const [[beforeBoot]] = await pi.query("SELECT session_id FROM v2_clock_sessions WHERE machine_id='1313' AND state='open'");
      const nextBoot = randomBytes(16).toString('hex'), nextSync = randomBytes(16).toString('hex'), nextUtc = Date.now();
      await pi.query('INSERT INTO v2_clock_sync_evidence (sync_id,machine_id,boot_id,sent_utc_ms,anchor_monotonic_ms,ntp_uncertainty_ms,round_trip_ms,firmware_build_id,firmware_drift_ppm) VALUES (?,?,?,?,?,?,?,?,?)',
        [nextSync, '1313', nextBoot, nextUtc, 500, 3, 12, accepted.firmwareBuildId, accepted.driftPpm]);
      assert.equal(await noteProductionClockReady(db, { machineId: '1313', bootId: nextBoot, syncId: nextSync,
        trustedUtcMs: nextUtc, isCurrent: () => true }), true);
      const [[bootIncident]] = await pi.query('SELECT reason,boot_id,sync_id FROM v2_clock_incidents WHERE session_id=?', [beforeBoot.session_id]);
      assert.equal(bootIncident.reason, 'firmware_restart'); assert.equal(bootIncident.boot_id, prodBoot); assert.equal(bootIncident.sync_id, prodSync);
      // Exercise the real routes, TLS client, receipt table, serial listener and
      // compiled firmware parser together. Only USB and GPIO are simulated.
      await pi.query(await readFile(new URL('../migrations/012_gateway_commands.sql', import.meta.url), 'utf8'));
      const cert = join(acceptanceDir, 'tls.crt'), tlsKey = join(acceptanceDir, 'tls.key');
      execFileSync('C:/Program Files/Git/usr/bin/openssl.exe', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',tlsKey,'-out',cert], {stdio:'ignore'});
      const readyPort = proc => new Promise((resolve, reject) => {
        proc.once('message', msg => resolve(msg.port)); proc.once('exit', code => reject(Error('Control fixture exited ' + code)));
      });
      for (const proc of [child, piChild]) { const done = new Promise(r => proc.once('exit',r)); proc.send('shutdown'); await done; }
      const fixture = fileURLToPath(new URL('./fullSchemaHttp.fixture.js', import.meta.url));
      // Only the isolated control phase receives synthetic interlock approval.
      accepted.interlockValidated = true;
      await writeFile(join(acceptanceDir, '1313.json'), JSON.stringify({ payload: accepted,
        signature: sign(null, Buffer.from(JSON.stringify(accepted)), privateKey).toString('base64') }));
      const sharedKey = randomBytes(32).toString('hex');
      piChild = fork(fixture, [], { execArgv:['--experimental-loader',new URL('./controlLoader.fixture.js', import.meta.url).href],
        env:{ ...prodEnv, DB_NAME:piName, IS_EDGE_GATEWAY:'true', GATEWAY_MACHINE_ID:'1313', SERIAL_PORT:'fixture-wire',
          GATEWAY_CONTROL_ENABLE:'true', GATEWAY_CONTROL_MAX_CLOCK_SKEW_MS:'0', GATEWAY_CONTROL_KEY:sharedKey,
          REP_TEST_TLS_CERT:cert, REP_TEST_TLS_KEY:tlsKey }, silent:true });
      const tlsPort = await readyPort(piChild);
      child = fork(fixture, [], {env:{ ...prodEnv, NODE_EXTRA_CA_CERTS:cert, GATEWAY_CONTROL_ENABLE:'true',
        GATEWAY_CONTROL_URL_1313:'https://127.0.0.1:'+tlsPort, GATEWAY_CONTROL_KEY_1313:sharedKey }, silent:true});
      const dashboardPort = await readyPort(child);
      const stop = await fetch('http://127.0.0.1:'+dashboardPort+'/api/machines/1313/stop',{method:'POST',headers});
      assert.equal(stop.status,200,await stop.text());
      const [[controlReceipt]] = await pi.query('SELECT outcome FROM gateway_command_receipts');
      assert.equal(controlReceipt.outcome,'acknowledged');
      const resume = () => fetch('http://127.0.0.1:'+dashboardPort+'/api/machines/1313/resume',{
        method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({reason:'Setup',operatorId:'op'})});
      const permitted = await resume();
      assert.equal(permitted.status,200,await permitted.text());
      await pi.query("UPDATE machines SET active_schedule_id=9 WHERE id='1313'");
      assert.equal((await resume()).status,403);
      const plan = {machine_id:'1313',plan_date:'2099-01-05',shift:'Shift A'};
      const ppc = (path,body) => fetch('http://127.0.0.1:'+dashboardPort+'/api/part-schedules'+path,{
        method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)});
      const created = await ppc('',{...plan,part_number:'TEST',part_name:'Fixture',planned_start:'07:00',planned_end:'08:00',
        ideal_cycle_time:45,load_unload_allowance_seconds:15,target:999});
      assert.equal(created.status,200);
      const entry = await created.json(); assert.equal(entry.target,60);
      assert.equal((await ppc('/assign-operator',{...plan,operator:'test-operator'})).status,200);
      const [[assigned]] = await central.query('SELECT operator FROM part_schedules WHERE id=?',[entry.id]);
      assert.equal(assigned.operator,'test-operator');
    } finally {
      if (workerTimer) clearInterval(workerTimer);
      if (wire) { wire.stdin.end(); if (wire.exitCode == null) wire.kill(); }
      if (child?.connected) child.send('shutdown');
      if (piChild?.connected) piChild.send('shutdown');
      if (piChild && piChild.exitCode == null) await new Promise(resolve => { piChild.once('exit', resolve); setTimeout(() => { piChild.kill(); resolve(); }, 3000).unref(); });
      if (child && child.exitCode == null) await new Promise(resolve => { child.once('exit', resolve); setTimeout(() => { child.kill(); resolve(); }, 3000).unref(); });
      if (pi) await pi.end(); if (central) await central.end();
      if (spoolDir) await rm(spoolDir, { recursive: true, force: true });
      if (acceptanceDir) await rm(acceptanceDir, { recursive: true, force: true });
      for (const key of envKeys) if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
      if (userCreated) await root.query(`DROP USER '${user}'@'localhost'`);
      for (const name of schemas) if (/^rep_full_[a-f0-9]{12}_(pi|central)$/.test(name)) await root.query(`DROP DATABASE \`${name}\``);
      await root.end();
    }
  });

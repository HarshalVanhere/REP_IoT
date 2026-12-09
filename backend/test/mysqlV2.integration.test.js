import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { deliverV2Pulse } from '../src/services/pulseV2Delivery.js';
import { reconcileSimulatedPulse } from '../src/services/pulseReconciliation.js';
import { selectPendingPulses } from '../src/services/syncPulseSelection.js';
import { syncVerifiedPulse } from '../src/services/syncVerifiedPulse.js';
import { runTransaction } from '../src/services/transactionRetry.js';
import { closeProductionSegment } from '../src/services/productionSegmentTransaction.js';
process.env.NODE_ENV = 'test';

// Never targets a configurable remote host. This opt-in test verifies the
// dedicated disposable datadir before creating a uniquely named test schema.
test('disposable MySQL migrations, trigger timezone, ACK retry and atomic v2 promotion',
  { skip: process.env.REP_IOT_DISPOSABLE_MYSQL_PORT !== '49663' }, async () => {
    const opts = { host: '127.0.0.1', port: 49663, user: 'root', password: '', multipleStatements: true, timezone: 'Z' };
    const admin = await mysql.createConnection(opts);
    let pool, centralPool, schemaCreated = false, centralCreated = false;
    const name = `rep_iot_test_${randomBytes(8).toString('hex')}`;
    const centralName = `${name}_central`;
    try {
      const [[server]] = await admin.query('SELECT @@port AS port, @@datadir AS data_dir');
      assert.equal(server.port, 49663);
      assert.match(server.data_dir.replaceAll('\\', '/').toLowerCase(), /\/build-check\/mysql-disposable\/$/);
      await admin.query(`CREATE DATABASE \`${name}\``);
      schemaCreated = true;
      pool = mysql.createPool({ ...opts, database: name, connectionLimit: 4 });
      pool.on('connection', c => c.query("SET time_zone = '+00:00'"));
      await pool.query(`CREATE TABLE machines (id VARCHAR(50) PRIMARY KEY, status VARCHAR(50) NOT NULL,
        active_schedule_id INT NULL, segment_start TIMESTAMP NULL, active_part_name VARCHAR(100) NULL,
        assigned_operator VARCHAR(100) NULL, target INT NOT NULL DEFAULT 0, production_count INT NOT NULL DEFAULT 0,
        good_count INT NOT NULL DEFAULT 0, scrap_count INT NOT NULL DEFAULT 0, last_pulse TIMESTAMP NULL) ENGINE=InnoDB;
        CREATE TABLE pulses (id INT AUTO_INCREMENT PRIMARY KEY, machine_id VARCHAR(50), timestamp TIMESTAMP,
        cycle_time DOUBLE, is_good BOOLEAN, part_schedule_id INT NULL, synced BOOLEAN DEFAULT FALSE) ENGINE=InnoDB;
        CREATE TABLE production_records (id INT AUTO_INCREMENT PRIMARY KEY, machine_id VARCHAR(50), part_name VARCHAR(100),
        operator VARCHAR(100), shift VARCHAR(50), target INT, production_count INT, good_count INT, scrap_count INT,
        reset_reason VARCHAR(50), reset_by VARCHAR(50), start_time TIMESTAMP NULL, end_time TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP, schedule_id INT NULL,
        previous_part_name VARCHAR(100), next_part_name VARCHAR(100), changed_by VARCHAR(50), change_trigger VARCHAR(30), change_reason VARCHAR(100)) ENGINE=InnoDB`);
      for (const file of ['001_uncertain_pulse_events.sql', '002_uncertain_clock_candidate.sql', '003_uncertain_archive_sync.sql',
        '004_pulse_event_identity.sql', '005_uncertain_clock_evidence.sql', '006_v2_machine_history.sql', '007_v2_clock_evidence.sql', '008_pulse_uncertainty.sql', '009_v2_firmware_evidence.sql', '010_v2_clock_incidents.sql']) {
        await pool.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
      }
      // Verify the trigger timestamp under a non-UTC session, not just the migration session.
      const c = await pool.getConnection();
      await c.query("SET time_zone = '+05:30'");
      await c.query("INSERT INTO machines (id,status,active_schedule_id,segment_start,active_part_name,assigned_operator) VALUES ('1313','Running',7,NOW() - INTERVAL 60 SECOND,'A','op')");
      const [[observed]] = await c.query("SELECT ABS(TIMESTAMPDIFF(SECOND, effective_at, NOW(3))) AS seconds FROM v2_machine_history WHERE machine_id='1313'");
      assert.ok(observed.seconds <= 2); await c.query("SET time_zone = '+00:00'"); c.release();
      const [[zone]] = await pool.query('SELECT @@session.time_zone AS tz');
      assert.equal(zone.tz, '+00:00');
      await pool.query("INSERT INTO machines (id,status,active_schedule_id,segment_start,active_part_name,assigned_operator,target,production_count,good_count) VALUES ('reset-race','Running',7,NOW()-INTERVAL 60 SECOND,'A','op',20,5,5)");
      await Promise.all(Array.from({ length: 6 }, () => runTransaction(pool,
        connection => closeProductionSegment(connection, 'reset-race', 'manual_reset', 'test', { scheduleId: 7 }))));
      const [[closed]] = await pool.query("SELECT COUNT(*) AS rows_count,SUM(production_count) AS total FROM production_records WHERE machine_id='reset-race'");
      assert.equal(closed.rows_count, 1); assert.equal(Number(closed.total), 5);
      const [[afterReset]] = await pool.query("SELECT production_count FROM machines WHERE id='reset-race'");
      assert.equal(afterReset.production_count, 0);
      await pool.query("INSERT INTO machines (id,status,active_schedule_id,segment_start,active_part_name,assigned_operator,target,production_count,good_count) VALUES ('reset-rollback','Running',7,NOW()-INTERVAL 60 SECOND,'A','op',20,5,5)");
      await assert.rejects(runTransaction(pool, async connection => {
        await closeProductionSegment(connection, 'reset-rollback', 'manual_reset', 'test', { scheduleId: 7 });
        throw Error('injected failure before commit');
      }));
      const [[rolledBack]] = await pool.query("SELECT production_count FROM machines WHERE id='reset-rollback'");
      const [[absent]] = await pool.query("SELECT COUNT(*) AS count FROM production_records WHERE machine_id='reset-rollback'");
      assert.equal(rolledBack.production_count, 5); assert.equal(absent.count, 0);
      const utc = Date.now() + 2000;
      const id = randomBytes(16).toString('hex'), boot = randomBytes(16).toString('hex'), sync = randomBytes(16).toString('hex');
      await pool.query('INSERT INTO v2_clock_sync_evidence (sync_id,machine_id,boot_id,sent_utc_ms,anchor_monotonic_ms,ntp_uncertainty_ms,round_trip_ms) VALUES (?,?,?,?,?,?,?)',
        [sync, '1313', boot, utc - 10000, 50000, 3, 12]);
      const event = { version: 2, eventId: id, monotonicMs: 60000, cycleTime: 12.5, utcCandidateMs: utc,
        bootId: boot, syncId: sync, monotonic64Ms: 60000, uncertaintyMs: 200 };
      const db = { isMock: false, query: (...args) => pool.query(...args), getConnection: () => pool.getConnection() };
      const delivery = { db, machineId: '1313', event, negotiated: true };
      await assert.rejects(deliverV2Pulse({ ...delivery, send: async () => { throw Error('lost ACK'); } }));
      let ack; await deliverV2Pulse({ ...delivery, send: async value => { ack = value; } });
      assert.equal(ack.eventId, id);
      assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'counted');
      assert.equal(await reconcileSimulatedPulse(db, id, 5000, 200), 'already_processed');
      const [[counts]] = await pool.query("SELECT production_count, good_count FROM machines WHERE id='1313'");
      assert.equal(counts.production_count, 1); assert.equal(counts.good_count, 1);
      const concurrentId = randomBytes(16).toString('hex');
      const simultaneousAcks = [];
      await Promise.all(Array.from({ length: 6 }, () => deliverV2Pulse({ ...delivery,
        event: { ...event, eventId: concurrentId }, send: async ack => { simultaneousAcks.push(ack.eventId); } })));
      assert.equal(simultaneousAcks.length, 6);
      const [[stored]] = await pool.query('SELECT COUNT(*) AS count FROM uncertain_pulse_events WHERE event_id=?', [concurrentId]);
      assert.equal(stored.count, 1);
      const workers = Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
        const worker = fork(fileURLToPath(new URL('./mysqlReconcile.worker.js', import.meta.url)), [name, concurrentId],
          { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        let response;
        worker.on('message', value => { response = value; });
        worker.on('error', reject);
        worker.on('exit', code => code || response?.error ? reject(Error(response?.error || `Worker exited ${code}`)) : resolve(response.result));
      }));
      const reconciled = await Promise.all(workers);
      assert.equal(reconciled.filter(result => result === 'counted').length, 1);
      assert.equal(reconciled.filter(result => result === 'already_processed').length, 5);
      const [[concurrentCount]] = await pool.query("SELECT production_count FROM machines WHERE id='1313'");
      assert.equal(concurrentCount.production_count, 2);
      const [pending] = await selectPendingPulses(db); assert.equal(pending.length, 2);
      const original = pending.find(row => row.event_id === id);
      assert.ok(original); assert.equal(Number(original.event_timestamp_ms), utc);
      await admin.query(`CREATE DATABASE \`${centralName}\``); centralCreated = true;
      centralPool = mysql.createPool({ ...opts, database: centralName });
      centralPool.on('connection', c => c.query("SET time_zone = '+00:00'"));
      await centralPool.query("SET time_zone = '+00:00'");
      await centralPool.query(`CREATE TABLE machines (id VARCHAR(50) PRIMARY KEY, active_schedule_id INT,
        segment_start TIMESTAMP, production_count INT DEFAULT 0, good_count INT DEFAULT 0,
        scrap_count INT DEFAULT 0, last_pulse TIMESTAMP NULL) ENGINE=InnoDB;
        CREATE TABLE pulses (id INT AUTO_INCREMENT PRIMARY KEY, machine_id VARCHAR(50), timestamp TIMESTAMP,
        cycle_time DOUBLE, is_good BOOLEAN, part_schedule_id INT NULL, synced BOOLEAN DEFAULT FALSE) ENGINE=InnoDB;
        CREATE TABLE production_records (id INT AUTO_INCREMENT PRIMARY KEY, machine_id VARCHAR(50), part_name VARCHAR(100),
        operator VARCHAR(100), shift VARCHAR(50), target INT, production_count INT, good_count INT, scrap_count INT,
        reset_reason VARCHAR(50), reset_by VARCHAR(50), start_time TIMESTAMP NULL, end_time TIMESTAMP NULL, schedule_id INT NULL) ENGINE=InnoDB`);
      await centralPool.query(await readFile(new URL('../migrations/004_pulse_event_identity.sql', import.meta.url), 'utf8'));
      await centralPool.query(await readFile(new URL('../migrations/008_pulse_uncertainty.sql', import.meta.url), 'utf8'));
      await centralPool.query("CREATE TABLE v2_clock_sync_evidence (sync_id CHAR(32) PRIMARY KEY) ENGINE=InnoDB");
      await centralPool.query(await readFile(new URL('../migrations/009_v2_firmware_evidence.sql', import.meta.url), 'utf8'));
      await centralPool.query("INSERT INTO machines (id,active_schedule_id,segment_start) VALUES ('1313',7, NOW() - INTERVAL 60 SECOND)");
      const attempts = await Promise.all(Array.from({ length: 8 }, () =>
        runTransaction(centralPool, cc => syncVerifiedPulse(cc, original, new Date(utc)))));
      assert.equal(attempts.filter(Boolean).length, 1);
      const [[centralCount]] = await centralPool.query("SELECT production_count,good_count FROM machines WHERE id='1313'");
      assert.equal(centralCount.production_count, 1); assert.equal(centralCount.good_count, 1);
      const [[num]] = await centralPool.query('SELECT COUNT(*) AS count FROM pulses WHERE event_id = ?', [id]);
      assert.equal(num.count, 1);
      const concurrentPulse = pending.find(row => row.event_id === concurrentId);
      assert.equal(await runTransaction(centralPool, cc => syncVerifiedPulse(cc, concurrentPulse, new Date(utc))), true);
      // Force a real InnoDB deadlock and confirm the failed transaction retries
      // on a fresh connection without double-applying the committed work.
      await centralPool.query('CREATE TABLE retry_probe (id INT PRIMARY KEY, value INT NOT NULL) ENGINE=InnoDB');
      await centralPool.query('INSERT INTO retry_probe VALUES (1,0),(2,0)');
      let arrived = 0, open;
      const barrier = new Promise(resolve => { open = resolve; });
      const updates = [0, 0];
      await Promise.all([[1, 2], [2, 1]].map((ids, index) => runTransaction(centralPool, async connection => {
        const attempt = ++updates[index];
        await connection.query('UPDATE retry_probe SET value=value+1 WHERE id=?', [ids[0]]);
        if (attempt === 1) { if (++arrived === 2) open(); await barrier; }
        await connection.query('UPDATE retry_probe SET value=value+1 WHERE id=?', [ids[1]]);
      })));
      assert.ok(updates[0] + updates[1] >= 3);
      const [probe] = await centralPool.query('SELECT value FROM retry_probe ORDER BY id');
      assert.deepEqual(probe.map(row => row.value), [2, 2]);
      // Advance past the synthetic event, close the segment, and deliver a
      // second event captured in that old segment. The live next segment must
      // remain unchanged on both databases; retry must not add a correction.
      await new Promise(resolve => setTimeout(resolve, 4000));
      for (const target of [pool, centralPool]) {
        await target.query("INSERT INTO production_records (machine_id,part_name,operator,shift,target,production_count,good_count,scrap_count,reset_reason,start_time,end_time,schedule_id) SELECT id,'A','op','Shift A',100,production_count,good_count,scrap_count,'shift_change',segment_start,NOW(),7 FROM machines WHERE id='1313'");
        await target.query("UPDATE machines SET active_schedule_id=8, segment_start=NOW(), production_count=0,good_count=0,scrap_count=0 WHERE id='1313'");
      }
      const lateId = randomBytes(16).toString('hex');
      await deliverV2Pulse({ ...delivery, event: { ...event, eventId: lateId }, send: async () => {} });
      assert.equal(await reconcileSimulatedPulse(db, lateId, 5000, 200), 'counted');
      assert.equal(await reconcileSimulatedPulse(db, lateId, 5000, 200), 'already_processed');
      const [piCorrections] = await pool.query("SELECT production_count FROM production_records WHERE reset_reason='v2_correction'");
      assert.equal(piCorrections.length, 1); assert.equal(piCorrections[0].production_count, 1);
      const [allPending] = await selectPendingPulses(db);
      const late = allPending.find(row => row.event_id === lateId); assert.ok(late);
      const lateConnection = await centralPool.getConnection();
      try {
        await lateConnection.beginTransaction();
        assert.equal(await syncVerifiedPulse(lateConnection, late, new Date(utc)), true);
        await lateConnection.commit();
        await lateConnection.beginTransaction();
        assert.equal(await syncVerifiedPulse(lateConnection, late, new Date(utc)), false);
        await lateConnection.commit();
      } finally { lateConnection.release(); }
      for (const target of [pool, centralPool]) {
        const [[live]] = await target.query("SELECT production_count FROM machines WHERE id='1313'");
        const [corrections] = await target.query("SELECT production_count FROM production_records WHERE reset_reason='v2_correction'");
        assert.equal(live.production_count, 0); assert.equal(corrections.length, 1); assert.equal(corrections[0].production_count, 1);
        const [[summary]] = await target.query("SELECT SUM(target) AS target,SUM(production_count) AS total,SUM(good_count) AS good FROM production_records WHERE machine_id='1313' AND schedule_id=7");
        const [[oeeInput]] = await target.query("SELECT COUNT(*) AS total,SUM(is_good) AS good FROM pulses WHERE machine_id='1313' AND part_schedule_id=7");
        assert.equal(Number(summary.target), 100); assert.equal(Number(summary.total), 3); assert.equal(Number(summary.good), 3);
        assert.equal(Number(oeeInput.total), 3); assert.equal(Number(oeeInput.good), 3);
      }
      // Exercise the actual historical OEE formula with the committed MySQL
      // pulse rows, without importing a database connection to any real host.
      process.env.NODE_ENV = 'test'; process.env.DB_PASSWORD = '';
      const { computeWindowMetrics } = await import('../src/services/reportingService.js');
      const { toDateOnlyString } = await import('../src/config/shifts.js');
      const [reportPulses] = await centralPool.query("SELECT timestamp,cycle_time,is_good,part_schedule_id FROM pulses WHERE machine_id='1313'");
      const windowStart = new Date(utc - 60000), windowEnd = new Date(utc + 1000);
      const metrics = await computeWindowMetrics('1313', toDateOnlyString(new Date(utc)), windowStart, windowEnd,
        { idealCycleTime: 12.5, partScheduleIds: [7], pulses: reportPulses,
          statusLogs: [{ status: 'Running', start_time: windowStart, end_time: windowEnd }] });
      assert.equal(metrics.totalCount, 3); assert.equal(metrics.goodCount, 3); assert.equal(metrics.quality, 100);
    } finally {
      if (pool) await pool.end();
      if (centralPool) await centralPool.end();
      // Only the random schema created by this test is removed.
      if (centralCreated && /^rep_iot_test_[a-f0-9]{16}_central$/.test(centralName)) await admin.query(`DROP DATABASE \`${centralName}\``);
      if (schemaCreated && /^rep_iot_test_[a-f0-9]{16}$/.test(name)) await admin.query(`DROP DATABASE \`${name}\``);
      await admin.end();
    }
  });

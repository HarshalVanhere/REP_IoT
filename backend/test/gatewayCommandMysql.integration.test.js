import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { createSignedGatewayCommand } from '../src/services/gatewayCommandAuth.js';
import { executeGatewayCommand } from '../src/services/gatewayCommandExecution.js';

test('disposable MySQL receipt survives reconnect and prevents replay', { skip: process.env.REP_IOT_DISPOSABLE_MYSQL_PORT !== '49663' }, async () => {
  const root = await mysql.createConnection({ host: '127.0.0.1', port: 49663, user: 'root', password: '' });
  const [[identity]] = await root.query('SELECT @@port AS port, @@datadir AS data_dir');
  assert.equal(identity.port, 49663);
  assert.match(identity.data_dir.replaceAll('\\', '/').toLowerCase(), /\/build-check\/mysql-disposable\/$/);
  const schema = `rep_command_${randomBytes(6).toString('hex')}`; let db;
  try {
    await root.query(`CREATE DATABASE \`${schema}\``);
    db = await mysql.createConnection({ host: '127.0.0.1', port: 49663, user: 'root', password: '', database: schema });
    await db.query(await readFile(new URL('../migrations/012_gateway_commands.sql', import.meta.url), 'utf8'));
    const key = 'k'.repeat(32), now = () => 100001; let serialWrites = 0;
    const command = createSignedGatewayCommand({ machineId: '1313', command: 'stop', actor: 'operator', key, challenge: 'a'.repeat(64), now: 100000 });
    const args = { db, command, machineId: '1313', key, now, deadline: 3000, monotonic: () => 1, withLock: async (_id, f) => f(), authorizeResume: async () => true,
      send: async () => { serialWrites++; }, onAcknowledged: async () => {} };
    assert.deepEqual(await executeGatewayCommand(args), { status: 'acknowledged' });
    await db.end();
    db = await mysql.createConnection({ host: '127.0.0.1', port: 49663, user: 'root', password: '', database: schema });
    assert.deepEqual(await executeGatewayCommand({ ...args, db }), { status: 'unknown' });
    const [[receipt]] = await db.query('SELECT outcome FROM gateway_command_receipts WHERE command_id=?', [command.id]);
    assert.equal(receipt.outcome, 'acknowledged'); assert.equal(serialWrites, 1);
  } finally {
    if (db) await db.end();
    await root.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    await root.end();
  }
});

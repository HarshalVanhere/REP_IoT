import mysql from 'mysql2/promise';
import { reconcileSimulatedPulse } from '../src/services/pulseReconciliation.js';
process.env.NODE_ENV = 'test';

const [schema, eventId] = process.argv.slice(2);
if (!/^rep_iot_test_[a-f0-9]{16}$/.test(schema)) throw Error('Invalid disposable schema');
if (!/^[a-f0-9]{32}$/.test(eventId)) throw Error('Invalid event ID');
const pool = mysql.createPool({ host: '127.0.0.1', port: 49663, user: 'root', password: '',
  database: schema, timezone: 'Z', connectionLimit: 2 });
pool.on('connection', c => c.query("SET time_zone = '+00:00'"));
try {
  const [[server]] = await pool.query('SELECT @@port AS port, @@datadir AS data_dir');
  if (server.port !== 49663 || !/\/build-check\/mysql-disposable\/$/.test(server.data_dir.replaceAll('\\', '/').toLowerCase()))
    throw Error('Not the isolated test instance');
  const db = { isMock: false, query: (...args) => pool.query(...args), getConnection: () => pool.getConnection() };
  process.send({ result: await reconcileSimulatedPulse(db, eventId, 5000, 200) });
} catch (error) {
  process.send({ error: error.message });
} finally { await pool.end(); }

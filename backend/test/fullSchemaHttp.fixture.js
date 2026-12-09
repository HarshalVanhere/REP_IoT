import mysql from 'mysql2/promise';
import express from 'express';
import https from 'node:https';
import { readFile } from 'node:fs/promises';

// This process mounts the actual application routes but no MQTT, serial,
// watchdog or synchronization services. Never permit it to target a real host.
if (!(process.env.NODE_ENV === 'test' || (process.env.NODE_ENV === 'production' && process.env.REP_IOT_PRODUCTION_PATH_TEST === 'true')) ||
    process.env.DB_HOST !== '127.0.0.1' || process.env.DB_PORT !== '49663' ||
    !/^rep_full_[a-f0-9]{12}_(central|pi)$/.test(process.env.DB_NAME || '')) throw Error('Invalid test database');
const check = await mysql.createConnection({ host: '127.0.0.1', port: 49663, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
const [[server]] = await check.query('SELECT @@port AS port, @@datadir AS data_dir');
await check.end();
if (server.port !== 49663 || !/\/build-check\/mysql-disposable\/$/.test(server.data_dir.replaceAll('\\', '/').toLowerCase()))
  throw Error('Not the isolated test instance');
const { default: db } = await import('../src/config/db.js');
if (db.isMock) throw Error('Real test MySQL connection required');
const { default: auth } = await import('../src/routes/auth.js');
const { default: api } = await import('../src/routes/api.js');
const app = express(); app.use(express.json()); app.use('/api/auth', auth); app.use('/api', api);
app.use('/api/part-schedules', (await import('../src/routes/partSchedules.js')).default);
if (process.env.SERIAL_PORT === 'fixture-wire') {
  if (!process.execArgv.some(x => x.includes('controlLoader.fixture.js'))) throw Error('Serial fixture loader required');
  await (await import('../src/services/serialService.js')).startSerialListener();
  const { negotiatedWire } = await import('./controlSerial.fixture.js');
  await Promise.race([negotiatedWire, new Promise((_, reject) => setTimeout(() => reject(Error('Wire negotiation timed out')), 5000).unref())]);
}
const serverHttp = process.env.REP_TEST_TLS_CERT
  ? https.createServer({ cert: await readFile(process.env.REP_TEST_TLS_CERT), key: await readFile(process.env.REP_TEST_TLS_KEY) }, app)
  : (await import('node:http')).createServer(app);
serverHttp.listen(0, '127.0.0.1', () => process.send({ port: serverHttp.address().port }));
process.on('message', async message => {
  if (message !== 'shutdown') return;
  serverHttp.close();
  await db.getPool()?.end();
  process.disconnect();
  if (process.env.SERIAL_PORT === 'fixture-wire') process.exit(0);
});

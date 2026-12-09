import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { backupDatabase } from './backupDatabase.mjs';

const options = {};
const names = ['--env', '--dump', '--flavor', '--destination', '--database'];
for (let i = 2; i < process.argv.length; i++) {
  const name = process.argv[i];
  if (!names.includes(name) || options[name] || !process.argv[i + 1]) throw Error('Invalid argument');
  options[name] = process.argv[++i];
}
if (names.some(name => !options[name])) throw Error('Required: --env --dump --flavor --destination --database');
for (const name of ['--env', '--dump', '--destination']) if (!isAbsolute(options[name])) throw Error('Absolute path required: ' + name);
const require = createRequire(new URL('../backend/package.json', import.meta.url));
const loaded = require('dotenv').config({ path: options['--env'] });
if (loaded.error) throw loaded.error;
const mysql = require('mysql2/promise');
let db;
try {
  if (!['localhost', '127.0.0.1'].includes(process.env.DB_HOST) || process.env.DB_NAME !== options['--database'])
    throw Error('Database identity does not match the expected local schema');
  db = await mysql.createConnection({ host: '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const result = await backupDatabase({ env: process.env, db, dumpExecutable: options['--dump'],
    dumpFlavor: options['--flavor'], backupDir: options['--destination'], expectedDatabase: options['--database'] });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error('STOP:', error.message);
  process.exitCode = 1;
} finally { if (db) await db.end(); }

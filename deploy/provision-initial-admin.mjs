import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
const require = createRequire(new URL('../backend/package.json', import.meta.url));
const [envPath, loginId, displayName] = process.argv.slice(2);
if (process.argv.length !== 5 || !isAbsolute(envPath || '') || !/^[A-Za-z0-9_-]{1,50}$/.test(loginId || '') ||
    !displayName || displayName.length > 100 || process.stdin.isTTY)
  throw Error('Usage: pipe password on stdin to node provision-initial-admin.mjs ABSOLUTE_ENV LOGIN_ID DISPLAY_NAME; backend must be stopped');
const env = require('dotenv').parse(await readFile(envPath));
if (!['127.0.0.1', 'localhost'].includes(env.DB_HOST) || !/^[A-Za-z0-9_]+$/.test(env.DB_NAME || '') || !env.DB_USER || !env.DB_PASSWORD)
  throw Error('Explicit local database configuration required');
let password = '';
for await (const part of process.stdin) { password += part; if (password.length > 130) throw Error('Password too long'); }
password = password.replace(/\r?\n$/, '');
if (password.length < 16 || Buffer.byteLength(password, 'utf8') > 72 || /[\r\n\0]/.test(password))
  throw Error('Password must contain at least 16 characters and at most 72 UTF-8 bytes');
const hash = await require('bcryptjs').hash(password, 12); password = '';
const c = await require('mysql2/promise').createConnection({host:env.DB_HOST,port:Number(env.DB_PORT || 3306),
  user:env.DB_USER,password:env.DB_PASSWORD,database:env.DB_NAME});
try {
  await c.beginTransaction();
  const [rows] = await c.query('SELECT loginId FROM users FOR UPDATE');
  if (rows.length) throw Error('Users already exist; use the existing Admin interface. No account changed.');
  await c.query('INSERT INTO users (loginId,role,displayName,terminalId,password_hash) VALUES (?,?,?,?,?)',
    [loginId,'Admin',displayName,'CONTROL-ROOM',hash]);
  await c.commit(); console.log('Initial administrator created. No machine or production records inserted.');
} catch (error) { await c.rollback(); throw error; }
finally { await c.end(); }

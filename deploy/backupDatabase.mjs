import { spawn as nodeSpawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { open, rename, mkdir } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { randomBytes, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';

// No passwords in arguments or logs. A snapshot is not a tested restore.
export async function backupDatabase({ env, db, dumpExecutable, dumpFlavor, backupDir, expectedDatabase,
  spawn = nodeSpawn }) {
  if (!['mysql', 'mariadb'].includes(dumpFlavor) || !/^[A-Za-z0-9_]+$/.test(expectedDatabase || '') ||
      env.DB_NAME !== expectedDatabase || !['localhost', '127.0.0.1'].includes(env.DB_HOST) ||
      !env.DB_USER || !env.DB_PASSWORD || !/^[0-9]+$/.test(env.DB_PORT || '3306'))
    throw new Error('Database identity or credentials do not match expected local configuration');
  const [tables] = await db.query("SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'", [expectedDatabase]);
  if (!tables.length || tables.some(t => String(t.ENGINE).toUpperCase() !== 'INNODB'))
    throw new Error('Empty schema or non-InnoDB tables: single-transaction consistency not established');
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  const stem = `${expectedDatabase}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(6).toString('hex')}`;
  const partial = join(backupDir, `${stem}.sql.partial`), final = join(backupDir, `${stem}.sql`);
  const file = await open(partial, 'wx', 0o600);
  const args = ['--no-defaults', '--protocol=tcp', '--host=127.0.0.1', `--port=${env.DB_PORT || '3306'}`,
    `--user=${env.DB_USER}`, '--single-transaction', '--quick', '--routines', '--events', '--triggers', '--no-tablespaces'];
  if (dumpFlavor === 'mysql') args.push('--set-gtid-purged=OFF');
  args.push('--databases', expectedDatabase);
  let stderr = '', code, streamError;
  try {
    const child = spawn(dumpExecutable, args, { env: { ...process.env, MYSQL_PWD: env.DB_PASSWORD }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr.on('data', data => { if (stderr.length < 65536) stderr += data.toString(); });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject); child.once('close', (status, signal) => resolve({ status, signal }));
    });
    // Attach a rejection handler immediately, before awaiting the output stream.
    closed.catch(() => {});
    const timer = setTimeout(() => child.kill(), 120000);
    try {
      try { await pipeline(child.stdout, createWriteStream(partial, { fd: file.fd, autoClose: false })); }
      catch (error) { streamError = error; child.kill(); }
      code = await closed;
    } finally { clearTimeout(timer); }
    await file.sync();
  } finally { await file.close(); }
  const size = (await import('node:fs/promises')).stat(partial).then(x => x.size);
  if (streamError || code?.status !== 0 || code?.signal || /\b(error|failed|denied)\b/i.test(stderr) || !(await size))
    throw new Error(`Database dump did not complete cleanly; partial retained at ${partial}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(partial)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  await rename(partial, final);
  return { file: final, sha256, bytes: await size, database: expectedDatabase,
    assumesNoConcurrentDdl: true, restoreTested: false, offDeviceCopyVerified: false };
}

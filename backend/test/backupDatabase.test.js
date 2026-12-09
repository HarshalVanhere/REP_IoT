import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupDatabase } from '../../deploy/backupDatabase.mjs';

test('backup keeps failures partial and marks successful unverified snapshots accurately', async () => {
  const backupDir = await mkdtemp(join(tmpdir(), 'rep-db-backup-'));
  const env = { DB_HOST: 'localhost', DB_PORT: '3306', DB_USER: 'test', DB_PASSWORD: 'secret', DB_NAME: 'test_schema' };
  const db = { query: async () => [[{ TABLE_NAME: 'machines', ENGINE: 'InnoDB' }]] };
  const fake = source => () => spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
  const args = { env, db, dumpExecutable: 'synthetic', dumpFlavor: 'mysql', backupDir, expectedDatabase: 'test_schema' };
  try {
    const result = await backupDatabase({ ...args, spawn: fake("process.stdout.write('synthetic sql')") });
    assert.equal(await readFile(result.file, 'utf8'), 'synthetic sql');
    assert.equal(result.bytes, 13); assert.equal(result.restoreTested, false); assert.equal(result.offDeviceCopyVerified, false);
    await assert.rejects(backupDatabase({ ...args, spawn: fake("process.stderr.write('ERROR: denied');process.exitCode=1") }));
    assert.equal((await readdir(backupDir)).filter(name => name.endsWith('.partial')).length, 1);
    await assert.rejects(backupDatabase({ ...args, db: { query: async () => [[{ ENGINE: 'MyISAM' }]] } }));
  } finally { await rm(backupDir, { recursive: true, force: true }); }
});

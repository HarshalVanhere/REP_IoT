import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installAcceptance } from '../../deploy/installAcceptance.mjs';
import { authorizationScopeDigest, canonicalAcceptance } from '../src/services/acceptanceRecord.js';

test('signed record preflight and atomic replacement preserve prior acceptance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rep-install-'));
  try {
    const sourceRoot = join(root, 'src'), targetDir = join(root, 'records'), backupDir = join(root, 'backup');
    await mkdir(sourceRoot); await mkdir(targetDir); await writeFile(join(sourceRoot, 'app.js'), 'test');
    const env = { IS_EDGE_GATEWAY: 'true', NODE_ENV: 'production', PULSE_V2_PRODUCTION_ENABLE: 'true' };
    const scope = await authorizationScopeDigest(sourceRoot, env);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPath = join(root, 'public.pem'), candidatePath = join(root, 'candidate.json');
    await writeFile(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }));
    const p = { version: 2, machineId: '1313', firmwareBuildId: 'a'.repeat(64), driftPpm: 1000,
      maxUncertaintyMs: 5000, clockValidated: true, journalValidated: true, interlockValidated: true,
      acceptanceId: 'software-only-test', expiresAt: null, issuedAt: '2020-01-01T00:00:00Z',
      reviewPolicy: 'change-controlled', edgeScopeSha256: scope, centralScopeSha256: 'b'.repeat(64) };
    const record = { payload: p, signature: sign(null, Buffer.from(canonicalAcceptance(p)), privateKey).toString('base64') };
    await writeFile(candidatePath, JSON.stringify(record));
    await writeFile(join(targetDir, '1313.json'), 'previous record');
    const args = { machineId: '1313', candidatePath, publicKeyPath, targetDir, backupDir, sourceRoot, env };
    assert.equal((await installAcceptance(args)).applied, false);
    const envFile = join(root, 'service.env'); await writeFile(envFile, '');
    const cli = fileURLToPath(new URL('../../deploy/install-acceptance-cli.mjs', import.meta.url));
    const cliOutput = execFileSync(process.execPath, [cli, '--machine', '1313', '--candidate', candidatePath,
      '--key', publicKeyPath, '--target', targetDir, '--backup', backupDir, '--source', sourceRoot, '--env', envFile],
      { encoding: 'utf8', env: { ...env, PATH: process.env.PATH || '', SystemRoot: process.env.SystemRoot || '' } });
    assert.equal(JSON.parse(cliOutput).applied, false);
    assert.equal(await readFile(join(targetDir, '1313.json'), 'utf8'), 'previous record');
    await assert.rejects(installAcceptance({ ...args, env: { ...env, PULSE_V2_LIVE_WATCHDOG_ENABLE: 'true' }, apply: true }));
    assert.equal(await readFile(join(targetDir, '1313.json'), 'utf8'), 'previous record');
    const result = await installAcceptance({ ...args, apply: true });
    assert.equal(await readFile(result.backup, 'utf8'), 'previous record');
    assert.deepEqual(JSON.parse(await readFile(join(targetDir, '1313.json'), 'utf8')), record);
    record.payload.clockValidated = false;
    await writeFile(candidatePath, JSON.stringify(record));
    await assert.rejects(installAcceptance({ ...args, apply: true }));
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const role of ['true', 'false']) {
  test(`first acceptance installation retains absence rollback evidence (edge=${role})`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'rep-first-install-'));
    try {
      const sourceRoot = join(root, 'src'), targetDir = join(root, 'records'), backupDir = join(root, 'backup');
      await mkdir(sourceRoot); await writeFile(join(sourceRoot, 'app.js'), 'software fixture only');
      const env = { IS_EDGE_GATEWAY: role, NODE_ENV: 'production', PULSE_V2_PRODUCTION_ENABLE: 'true' };
      const scope = await authorizationScopeDigest(sourceRoot, env);
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const publicKeyPath = join(root, 'public.pem'), candidatePath = join(root, 'candidate.json');
      await writeFile(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }));
      // Synthetic signed fixture. These values are never production evidence.
      const p = { version: 2, machineId: 'QA_FIRST', firmwareBuildId: 'a'.repeat(64), driftPpm: 1000,
        maxUncertaintyMs: 5000, clockValidated: true, journalValidated: true, interlockValidated: true,
        acceptanceId: 'software-only-test', expiresAt: null, issuedAt: '2020-01-01T00:00:00Z',
        reviewPolicy: 'change-controlled', edgeScopeSha256: scope, centralScopeSha256: scope };
      const writeCandidate = async () => writeFile(candidatePath, JSON.stringify({ payload: p,
        signature: sign(null, Buffer.from(canonicalAcceptance(p)), privateKey).toString('base64') }));
      await writeCandidate();
      const args = { machineId: p.machineId, candidatePath, publicKeyPath, targetDir, backupDir, sourceRoot, env };
      assert.equal((await installAcceptance(args)).applied, false);
      await assert.rejects(readdir(targetDir), { code: 'ENOENT' });
      await assert.rejects(readdir(backupDir), { code: 'ENOENT' });

      p.driftPpm = 0; await writeCandidate();
      await assert.rejects(installAcceptance({ ...args, apply: true }), /Invalid or unapproved/);
      await assert.rejects(readdir(targetDir), { code: 'ENOENT' });
      p.driftPpm = 1000; p.interlockValidated = 'false'; await writeCandidate();
      await assert.rejects(installAcceptance({ ...args, apply: true }), /Invalid or unapproved/);
      await assert.rejects(readdir(targetDir), { code: 'ENOENT' });
      p.interlockValidated = false; await writeCandidate();

      const result = await installAcceptance({ ...args, apply: true });
      const destination = join(targetDir, `${p.machineId}.json`);
      const installed = await readFile(destination);
      assert.equal(result.applied, true);
      assert.equal(result.previouslyAbsent, true);
      assert.deepEqual(installed, await readFile(candidatePath));
      const rollback = JSON.parse(await readFile(result.backup, 'utf8'));
      assert.equal(rollback.previouslyAbsent, true);
      assert.equal(rollback.destination, destination);
      assert.equal(rollback.candidateSha256, createHash('sha256').update(installed).digest('hex'));
      assert.deepEqual(await readdir(targetDir), [`${p.machineId}.json`]);
      // A later replacement must preserve the real installed record, not an
      // absence marker, so the ordinary upgrade rollback remains intact.
      p.acceptanceId = 'software-only-replacement'; await writeCandidate();
      const replacement = await installAcceptance({ ...args, apply: true });
      assert.equal(replacement.previouslyAbsent, false);
      assert.deepEqual(await readFile(replacement.backup), installed);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

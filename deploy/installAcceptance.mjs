import { constants } from 'node:fs';
import { copyFile, link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { authorizationScopeDigest, verifyAcceptanceSignature } from '../backend/src/services/acceptanceRecord.js';

// Caller supplies the exact service environment and explicit host role. A
// signature is not proof that hardware checks were actually performed; signing
// remains a separate site authorization. No production toggle is changed here.
export async function installAcceptance({ machineId, candidatePath, publicKeyPath, targetDir, backupDir,
  sourceRoot, env = process.env, apply = false }) {
  if (!/^[A-Za-z0-9_-]{1,50}$/.test(machineId || '') || !['true', 'false'].includes(env.IS_EDGE_GATEWAY))
    throw new Error('Invalid machine or host role');
  const [raw, key] = await Promise.all([readFile(candidatePath), readFile(publicKeyPath)]);
  const record = JSON.parse(raw.toString('utf8')), p = record?.payload;
  if (!verifyAcceptanceSignature(record, key) || p.version !== 2 || p.machineId !== machineId ||
      p.expiresAt !== null || p.reviewPolicy !== 'change-controlled' ||
      p.clockValidated !== true || p.journalValidated !== true || typeof p.interlockValidated !== 'boolean' ||
      !/^[a-f0-9]{64}$/.test(p.firmwareBuildId || '') || !Number.isSafeInteger(p.driftPpm) ||
      p.driftPpm <= 0 || p.driftPpm > 1000000 || !Number.isSafeInteger(p.maxUncertaintyMs) ||
      p.maxUncertaintyMs < 100 || p.maxUncertaintyMs > 60000 ||
      !/^[A-Za-z0-9._-]{1,100}$/.test(p.acceptanceId || '') || typeof p.issuedAt !== 'string' ||
      !Number.isFinite(Date.parse(p.issuedAt)) || Date.parse(p.issuedAt) > Date.now() ||
      !/^[a-f0-9]{64}$/.test(p.edgeScopeSha256 || '') || !/^[a-f0-9]{64}$/.test(p.centralScopeSha256 || ''))
    throw new Error('Invalid or unapproved permanent acceptance');
  const scope = await authorizationScopeDigest(sourceRoot, env, machineId);
  const expected = env.IS_EDGE_GATEWAY === 'true' ? p.edgeScopeSha256 : p.centralScopeSha256;
  if (scope !== expected) throw new Error('Source or configuration scope mismatch');
  if (!apply) return { ready: true, applied: false, scope, acceptanceId: p.acceptanceId };

  // Save the exact previous record before same-directory atomic replacement.
  // For first commissioning, retain an explicit absence marker instead of
  // inventing an old acceptance. Neither kind of backup is removed automatically.
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const destination = join(targetDir, `${machineId}.json`);
  const suffix = randomBytes(12).toString('hex');
  const temporary = join(targetDir, `.${machineId}-${suffix}.tmp`);
  let prior;
  try { prior = await readFile(destination); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const previouslyAbsent = prior === undefined;
  const backup = join(backupDir, `${machineId}-${suffix}${previouslyAbsent ? '.absent' : ''}.json`);
  if (previouslyAbsent) {
    const marker = await open(backup, 'wx', 0o600);
    try {
      await marker.writeFile(JSON.stringify({ machineId, destination, previouslyAbsent: true,
        candidateSha256: createHash('sha256').update(raw).digest('hex'),
        purpose: 'Rollback intent; not proof that installation completed' }) + '\n');
      await marker.sync();
    } finally { await marker.close(); }
  } else {
    await copyFile(destination, backup, constants.COPYFILE_EXCL);
    const backupFile = await open(backup, 'r+');
    try { await backupFile.sync(); } finally { await backupFile.close(); }
    if (!(await readFile(backup)).equals(prior) || !(await readFile(destination)).equals(prior))
      throw new Error('Current acceptance changed during backup; no replacement attempted');
  }
  let staged = false;
  try {
    const f = await open(temporary, 'wx', 0o600);
    staged = true;
    try { await f.writeFile(raw); await f.sync(); } finally { await f.close(); }
    if (previouslyAbsent) {
      // Atomically publish a complete file without replacing one that another
      // installer created after our absence check. Supported on NTFS and ext4;
      // unsupported filesystems fail closed rather than use a partial copy.
      await link(temporary, destination);
      await unlink(temporary);
    } else {
      await rename(temporary, destination);
    }
    staged = false;
    // Directory fsync is not available through Node on all Windows filesystems.
    if (process.platform !== 'win32') {
      const dir = await open(targetDir, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
    return { ready: true, applied: true, scope, acceptanceId: p.acceptanceId, backup, previouslyAbsent };
  } finally {
    if (staged) await unlink(temporary).catch(() => {});
  }
}

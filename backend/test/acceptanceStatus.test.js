import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptanceStatus } from '../src/services/acceptanceStatus.js';

test('expiry warning only uses a signed record and detects renewal without restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acceptance-status-'));
  const oldDir = process.env.PULSE_V2_ACCEPTANCE_DIR, oldKey = process.env.PULSE_V2_ACCEPTANCE_PUBLIC_KEY;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const p = { version: 1, machineId: '1313', firmwareBuildId: 'a'.repeat(64), driftPpm: 50000,
    maxUncertaintyMs: 10000, clockValidated: true, journalValidated: true, interlockValidated: true,
    acceptanceId: 'test', expiresAt: '2030-01-02T00:00:00Z' };
  const store = async payload => writeFile(join(dir, '1313.json'), JSON.stringify({ payload,
    signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64') }));
  try {
    process.env.PULSE_V2_ACCEPTANCE_DIR = dir; process.env.PULSE_V2_ACCEPTANCE_PUBLIC_KEY = join(dir, 'public.pem');
    await writeFile(join(dir, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
    await store(p);
    assert.equal((await acceptanceStatus('1313', Date.parse('2030-01-01T12:00:00Z'))).state, 'expiring');
    assert.equal((await acceptanceStatus('1313', Date.parse('2030-01-02T00:00:00Z'))).state, 'expired');
    await store({ ...p, expiresAt: '2030-02-01T00:00:00Z' });
    assert.equal((await acceptanceStatus('1313', Date.parse('2030-01-02T00:00:00Z'))).state, 'current');
    const tampered = JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, '1313.json'), 'utf8'));
    tampered.payload.expiresAt = '2099-01-01T00:00:00Z';
    await writeFile(join(dir, '1313.json'), JSON.stringify(tampered));
    assert.equal((await acceptanceStatus('1313')).state, 'invalid');
    assert.equal(await acceptanceStatus('../1313'), null);
  } finally {
    if (oldDir === undefined) delete process.env.PULSE_V2_ACCEPTANCE_DIR; else process.env.PULSE_V2_ACCEPTANCE_DIR = oldDir;
    if (oldKey === undefined) delete process.env.PULSE_V2_ACCEPTANCE_PUBLIC_KEY; else process.env.PULSE_V2_ACCEPTANCE_PUBLIC_KEY = oldKey;
    await rm(dir, { recursive: true, force: true });
  }
});

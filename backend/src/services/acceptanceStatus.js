import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { authorizationScopeDigest, verifyAcceptanceSignature } from './acceptanceRecord.js';

// Display only signed fields. This is informational and never grants authority.
export async function acceptanceStatus(machineId, now = Date.now()) {
  const dir = process.env.PULSE_V2_ACCEPTANCE_DIR;
  const keyPath = process.env.PULSE_V2_ACCEPTANCE_PUBLIC_KEY;
  if (!dir || !keyPath || !/^[A-Za-z0-9_-]{1,50}$/.test(machineId || '')) return null;
  let raw;
  try { raw = await readFile(join(dir, `${machineId}.json`), 'utf8'); }
  catch (error) { return error.code === 'ENOENT' ? null : { state: 'invalid', expiresAt: null }; }
  try {
    const key = await readFile(keyPath);
    const { payload: p, signature } = JSON.parse(raw);
    if (!p || p.machineId !== machineId || !verifyAcceptanceSignature({ payload: p, signature }, key)) throw new Error('Invalid acceptance');
    if (p.version === 2) {
      if (p.expiresAt !== null || p.reviewPolicy !== 'change-controlled' || !['true', 'false'].includes(process.env.IS_EDGE_GATEWAY) ||
          p.clockValidated !== true || p.journalValidated !== true || typeof p.interlockValidated !== 'boolean' ||
          typeof p.issuedAt !== 'string' || !Number.isFinite(Date.parse(p.issuedAt)) || Date.parse(p.issuedAt) > now) throw new Error('Invalid scope');
      const expected = process.env.IS_EDGE_GATEWAY === 'true' ? p.edgeScopeSha256 : p.centralScopeSha256;
      if (!/^[a-f0-9]{64}$/.test(expected || '') || await authorizationScopeDigest(undefined, process.env, machineId) !== expected) throw new Error('Changed scope');
      return { state: 'current', expiresAt: null };
    }
    if (p.version !== 1 || typeof p.expiresAt !== 'string' || !Number.isFinite(Date.parse(p.expiresAt))) throw new Error('Invalid expiry');
    const remaining = Date.parse(p.expiresAt) - now;
    return { state: remaining <= 0 ? 'expired' : remaining <= 24 * 3600000 ? 'expiring' : 'current', expiresAt: p.expiresAt };
  } catch { return { state: 'invalid', expiresAt: null }; }
}

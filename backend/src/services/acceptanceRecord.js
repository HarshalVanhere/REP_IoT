import { readFleetProfile } from './fleetProfile.js';
import { createHash, verify } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// Covers executable backend source and safety-relevant process configuration.
// Physical wiring, replacement boards and external system settings still need
// site change control: the software cannot observe them reliably.
export async function authorizationScopeDigest(root = sourceRoot, env = process.env, machineId) {
  const files = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Symbolic links are not permitted in authorization scope');
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(path);
    }
  }
  await walk(root);
  files.sort((a, b) => {
    const x = relative(root, a).replaceAll('\\', '/'), y = relative(root, b).replaceAll('\\', '/');
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const h = createHash('sha256');
  for (const file of files) {
    const name = relative(root, file).replaceAll('\\', '/');
    const data = await readFile(file);
    h.update(`${Buffer.byteLength(name)}:${name}:${data.length}:`); h.update(data);
  }
  const names = Object.keys(env).filter(k => k.startsWith('PULSE_') || k.startsWith('SERIAL_') || k.startsWith('GATEWAY_CONTROL_') ||
    ['NODE_ENV', 'IS_EDGE_GATEWAY', 'GATEWAY_MACHINE_ID', 'CLOUD_BACKEND_URL', 'SYNC_API_KEY', 'NODE_EXTRA_CA_CERTS', 'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER'].includes(k)).sort();
  for (const name of names) {
    const value = String(env[name]);
    h.update(`${Buffer.byteLength(name)}:${name}:${Buffer.byteLength(value)}:${value}`);
  }
  if (env.FLEET_PROFILE_DIR) {
    const profile = await readFleetProfile(env.FLEET_PROFILE_DIR, machineId);
    h.update(JSON.stringify([env.FLEET_PROFILE_DIR, profile.machineId, profile.syncSha256, profile.controlUrl, profile.controlKey]));
  }
  return h.digest('hex');
}

export function canonicalAcceptance(p) {
  const common = { version: p.version, machineId: p.machineId, firmwareBuildId: p.firmwareBuildId,
    driftPpm: p.driftPpm, maxUncertaintyMs: p.maxUncertaintyMs, clockValidated: p.clockValidated,
    journalValidated: p.journalValidated, interlockValidated: p.interlockValidated,
    acceptanceId: p.acceptanceId, expiresAt: p.expiresAt };
  if (p.version === 1) return JSON.stringify(common);
  if (p.version === 2) return JSON.stringify({ ...common, issuedAt: p.issuedAt,
    reviewPolicy: p.reviewPolicy, edgeScopeSha256: p.edgeScopeSha256, centralScopeSha256: p.centralScopeSha256 });
  throw new Error('Unsupported acceptance version');
}

export function verifyAcceptanceSignature(record, key) {
  try {
    if (!record?.payload || typeof record.signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(record.signature)) return false;
    return verify(null, Buffer.from(canonicalAcceptance(record.payload)), key, Buffer.from(record.signature, 'base64'));
  } catch { return false; }
}

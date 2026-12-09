import { readFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';

export async function readFleetProfile(dir, machineId) {
  if (!isAbsolute(dir) || !/^[A-Za-z0-9_-]{1,50}$/.test(machineId)) throw Error('Invalid fleet profile location');
  const profile = JSON.parse(await readFile(join(dir, machineId + '.json'), 'utf8'));
  if (profile.machineId !== machineId || !/^[a-f0-9]{64}$/.test(profile.syncSha256)) throw Error('Invalid fleet profile');
  return profile;
}

// Derive identity from every record consumed by the route, including retries
// from gateways that predate fleet enrollment.
export async function fleetSyncAllowed(req, dir) {
  const key = req.headers['x-sync-key'];
  if (typeof key !== 'string' || key.length < 32) return false;
  const b = req.body;
  let ids;
  switch (req.route.path) {
    case '/sync/machine-config/:machineId': ids = [req.params.machineId]; break;
    case '/sync/production-correction': ids = [b.machineId]; break;
    case '/sync/uncertain-pulses': ids = b.events.map(e => e.machineId); break;
    case '/sync/clock-incidents': ids = [...b.incidents, ...b.audits].map(e => e.machine_id); break;
    case '/sync/data': ids = [...b.pulses, ...b.statusLogs].map(e => e.machine_id); break;
    default: return false;
  }
  const [id] = ids;
  if (typeof id !== 'string' || ids.some(other => other !== id)) return false;
  const profile = await readFleetProfile(dir, id);
  return timingSafeEqual(createHash('sha256').update(key).digest(), Buffer.from(profile.syncSha256, 'hex'));
}

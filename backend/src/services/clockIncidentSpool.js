import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// One file per incident permits independent replay without rewriting a journal.
// This directory must be on persistent local storage, not a volatile tmpfs.
const idPattern = /^[a-f0-9]{32}$/;
const reasonPattern = /^[a-z_]{1,48}$/;
function directory() {
  return path.resolve(process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR || 'runtime/clock-incidents');
}
function validate(item) {
  if (!item || !idPattern.test(item.id || '') || !['session', 'external'].includes(item.kind) ||
      !reasonPattern.test(item.reason || '') || !Number.isSafeInteger(item.detectedWallMs) || item.detectedWallMs < 0 ||
      (item.kind === 'external' && !/^[A-Za-z0-9_-]{1,50}$/.test(item.machineId || ''))) throw new Error('Invalid clock incident spool record');
  return item;
}
function syncDirectory(dir) {
  if (process.platform === 'win32') return; // Windows does not expose directory fsync through Node.
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function verifyClockIncidentSpoolWritable() {
  const dir = directory();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const probe = path.join(dir, `.probe-${randomBytes(16).toString('hex')}`);
  const fd = fs.openSync(probe, 'wx', 0o600);
  try { fs.writeFileSync(fd, 'clock incident storage check'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.unlinkSync(probe); syncDirectory(dir);
}
export function enqueueClockIncident(item) {
  validate(item);
  const dir = directory();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${item.id}.json`);
  const temp = path.join(dir, `${item.id}.pending`);
  if (fs.existsSync(target)) {
    const existing = validate(JSON.parse(fs.readFileSync(target, 'utf8')));
    if (existing.id !== item.id || existing.kind !== item.kind || existing.machineId !== item.machineId)
      throw new Error('Clock incident spool ID collision');
    return existing; // The first observation is retained.
  }
  if (fs.existsSync(temp)) {
    const existing = validate(JSON.parse(fs.readFileSync(temp, 'utf8')));
    if (existing.id !== item.id || existing.kind !== item.kind || existing.machineId !== item.machineId)
      throw new Error('Clock incident spool ID collision');
    fs.renameSync(temp, target); syncDirectory(dir); return existing;
  }
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(item)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, target);
  syncDirectory(dir);
  return item;
}
export function readClockIncidentSpool() {
  const dir = directory();
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const name of fs.readdirSync(dir).filter(n => /\.(json|pending)$/.test(n)).sort()) {
    const match = /^([a-f0-9]{32})\.(json|pending)$/.exec(name);
    if (!match) throw new Error(`Unexpected clock incident spool file: ${name}`);
    let item;
    try { item = validate(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))); }
    catch (error) { throw new Error(`Clock incident spool file ${name} is unreadable: ${error.message}`); }
    if (item.id !== match[1]) throw new Error(`Clock incident spool filename mismatch: ${name}`);
    if (match[2] === 'pending') {
      const target = path.join(dir, `${item.id}.json`);
      if (fs.existsSync(target)) {
        if (fs.readFileSync(target, 'utf8') !== fs.readFileSync(path.join(dir, name), 'utf8')) throw new Error(`Conflicting clock incident spool files: ${item.id}`);
        fs.unlinkSync(path.join(dir, name));
      } else fs.renameSync(path.join(dir, name), target);
      syncDirectory(dir);
    }
    if (!items.some(existing => existing.id === item.id)) items.push(item);
  }
  return items;
}
export function removeClockIncidentSpool(id) {
  if (!idPattern.test(id || '')) throw new Error('Invalid clock incident spool ID');
  const dir = directory();
  fs.unlinkSync(path.join(dir, `${id}.json`));
  syncDirectory(dir);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, renameSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { enqueueClockIncident, readClockIncidentSpool, removeClockIncidentSpool } from '../src/services/clockIncidentSpool.js';

test('clock incident spool survives process restart, recovers complete pending files, and rejects corruption', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rep-spool-test-'));
  const previous = process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR;
  process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR = dir;
  try {
    const item = { kind: 'external', id: 'a'.repeat(32), machineId: '1313', reason: 'database_clock_invalid', detectedWallMs: 1700000000000 };
    enqueueClockIncident(item);
    const source = `import { readClockIncidentSpool } from './src/services/clockIncidentSpool.js'; process.stdout.write(JSON.stringify(readClockIncidentSpool()));`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: process.cwd(), encoding: 'utf8', env: process.env });
    assert.equal(child.status, 0, child.stderr); assert.deepEqual(JSON.parse(child.stdout), [item]);
    const file = join(dir, `${item.id}.json`), pending = join(dir, `${item.id}.pending`);
    renameSync(file, pending); assert.deepEqual(readClockIncidentSpool(), [item]); assert.ok(existsSync(file));
    assert.deepEqual(enqueueClockIncident({ ...item, reason: 'another_incident' }), item);
    removeClockIncidentSpool(item.id); assert.deepEqual(readClockIncidentSpool(), []);
    const corrupt = join(dir, `${'b'.repeat(32)}.pending`); writeFileSync(corrupt, '{');
    assert.throws(() => readClockIncidentSpool(), /unreadable/); assert.equal(readFileSync(corrupt, 'utf8'), '{');
  } finally {
    if (previous === undefined) delete process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR; else process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('clock incident spool reports filesystem errors instead of pretending persistence succeeded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rep-spool-fail-'));
  const previous = process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR;
  try {
    const file = join(dir, 'not-a-directory'); writeFileSync(file, 'x'); process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR = file;
    assert.throws(() => enqueueClockIncident({ kind: 'session', id: 'c'.repeat(32), reason: 'serial_interruption', detectedWallMs: 1 }));
  } finally {
    if (previous === undefined) delete process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR; else process.env.PULSE_CLOCK_INCIDENT_SPOOL_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

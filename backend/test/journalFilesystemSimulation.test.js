import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, renameSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Filesystem-level model of the firmware's copy/manifest/rename ordering. This
// exercises real host files and flush calls, not the Arduino implementation or
// LittleFS power-loss durability. Never use against a real device journal.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rep-iot-journal-test-'));
  const path = name => join(dir, name);
  const write = (name, data) => { const fd = openSync(path(name), 'w'); try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); } };
  const records = Buffer.concat([1, 2, 3, 4].map(n => Buffer.alloc(64, n)));
  const metadata = Buffer.alloc(16); metadata.writeUInt32LE(0x434d5032, 0); metadata.writeUInt32LE(records.length, 4);
  metadata.writeUInt32LE(128, 8); metadata.writeUInt32LE((0x434d5032 ^ records.length ^ 128 ^ 0x91ed9ab7) >>> 0, 12);
  write('active', records);
  return { dir, path, write, records, metadata };
}

function recover(f) {
  const has = n => existsSync(f.path(n));
  const active = has('active'), backup = has('backup');
  if (backup && !active) renameSync(f.path('backup'), f.path('active'));
  else if (backup && active) {
    if (!has('meta')) return false;
    const m = readFileSync(f.path('meta')), original = readFileSync(f.path('backup')), replacement = readFileSync(f.path('active'));
    if (m.length !== 16) return false;
    const magic = m.readUInt32LE(0), total = m.readUInt32LE(4), prefix = m.readUInt32LE(8), check = m.readUInt32LE(12);
    if (magic !== 0x434d5032 || check !== ((magic ^ total ^ prefix ^ 0x91ed9ab7) >>> 0) ||
        prefix === 0 || prefix > total || original.length !== total || !original.subarray(prefix).equals(replacement)) return false;
    rmSync(f.path('backup'));
  } else if (!active && (has('temp') || has('meta') || has('meta-tmp'))) return false;
  for (const n of ['temp', 'meta', 'meta-tmp']) if (has(n)) rmSync(f.path(n));
  return true;
}

test('host filesystem model retains pending records at every compaction interruption', () => {
  for (let cut = 0; cut <= 7; cut++) {
    const f = fixture();
    try {
      if (cut >= 1) f.write('temp', f.records.subarray(128));
      if (cut >= 2) f.write('meta-tmp', f.metadata);
      if (cut >= 3) renameSync(f.path('meta-tmp'), f.path('meta'));
      if (cut >= 4) renameSync(f.path('active'), f.path('backup'));
      if (cut >= 5) renameSync(f.path('temp'), f.path('active'));
      if (cut >= 6) rmSync(f.path('backup'));
      if (cut >= 7) rmSync(f.path('meta'));
      assert.equal(recover(f), true, `recovery cut ${cut}`);
      const surviving = readFileSync(f.path('active'));
      assert.ok(surviving.subarray(surviving.length - 128).equals(f.records.subarray(128)), `pending cut ${cut}`);
    } finally { rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }
});

test('host filesystem model preserves both journals for a corrupt replacement or manifest', () => {
  for (const damaged of ['replacement', 'manifest']) {
    const f = fixture();
    try {
      f.write('temp', damaged === 'replacement' ? Buffer.alloc(128, 9) : f.records.subarray(128));
      f.write('meta', damaged === 'manifest' ? Buffer.from([1, 2]) : f.metadata);
      renameSync(f.path('active'), f.path('backup')); renameSync(f.path('temp'), f.path('active'));
      assert.equal(recover(f), false); assert.ok(readFileSync(f.path('backup')).equals(f.records));
      assert.ok(existsSync(f.path('active')));
    } finally { rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }
});

test('partial temporary copy keeps the complete original authoritative', () => {
  const f = fixture();
  try {
    f.write('temp', f.records.subarray(128, 160));
    assert.equal(recover(f), true);
    assert.ok(readFileSync(f.path('active')).equals(f.records));
  } finally { rmSync(f.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { syncUncertainBatch, ingestUncertainBatch } from '../src/services/uncertainArchiveSync.js';

const row = { event_id: '0123456789abcdef0123456789abcdef', machine_id: '1313', monotonic_ms: 42, cycle_time: 12.5, utc_candidate_ms: 1770000000000,
  boot_id: '1234567890abcdef1234567890abcdef', sync_id: 'abcdef0123456789abcdef0123456789', monotonic64_ms: 4294967338, uncertainty_ms: 1000 };
function edge() {
  let synced = false;
  return { isMock: false, get synced() { return synced; }, async query(sql) {
    if (sql.startsWith('SELECT')) return [synced ? [] : [row]];
    synced = true; return [{ affectedRows: 1 }];
  } };
}
function central() {
  const rows = new Map();
  return { rows, isMock: false, async getConnection() {
    let staged;
    return { async beginTransaction() {}, async query(sql, p) {
      if (sql.startsWith('INSERT')) {
        if (rows.has(p[0])) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
        staged = [p[0], { machine_id: p[1], monotonic_ms: p[2], cycle_time: p[3], utc_candidate_ms: p[4], boot_id: p[5], sync_id: p[6], monotonic64_ms: p[7], uncertainty_ms: p[8] }];
        return [{ affectedRows: 1 }];
      }
      return [[rows.get(p[0])].filter(Boolean)];
    }, async commit() { if (staged) rows.set(...staged); }, async rollback() {}, release() {} };
  } };
}
test('lost server response causes safe retry without another central record', async () => {
  const pi = edge(); const server = central();
  await assert.rejects(syncUncertainBatch(pi, async events => { await ingestUncertainBatch(server, events); throw Error('response lost'); }));
  assert.equal(pi.synced, false); assert.equal(server.rows.size, 1);
  assert.equal(await syncUncertainBatch(pi, events => ingestUncertainBatch(server, events)), 1);
  assert.equal(pi.synced, true); assert.equal(server.rows.size, 1);
  assert.equal(server.rows.get(row.event_id).boot_id, row.boot_id);
  assert.equal(server.rows.get(row.event_id).sync_id, row.sync_id);
  assert.equal(server.rows.get(row.event_id).monotonic64_ms, row.monotonic64_ms);
  assert.equal(server.rows.get(row.event_id).uncertainty_ms, row.uncertainty_ms);
});
test('bad confirmation or network failure does not mark local records synced', async () => {
  const pi = edge();
  await assert.rejects(syncUncertainBatch(pi, async () => ({ success: true, count: 0 })));
  assert.equal(pi.synced, false);
  await assert.rejects(syncUncertainBatch(pi, async () => { throw Error('offline'); }));
  assert.equal(pi.synced, false);
});
test('invalid central batches are rejected', async () => {
  const server = central();
  await assert.rejects(ingestUncertainBatch(server, Array(51).fill({})));
  await assert.rejects(ingestUncertainBatch(server, [{ machineId: '' }]));
  assert.equal(server.rows.size, 0);
});

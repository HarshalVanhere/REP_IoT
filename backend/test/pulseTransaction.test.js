import test from 'node:test';
import assert from 'node:assert/strict';
import { recordCountedPulse } from '../src/services/pulseTransaction.js';

function database(failAt) {
  const calls = [];
  const committed = [];
  let pending = [];
  const connection = {
    async beginTransaction() { calls.push('begin'); if (failAt === 'begin') throw Error('begin'); },
    async query(sql, params) {
      const kind = sql.startsWith('INSERT') ? 'insert' : 'update';
      calls.push(kind);
      if (failAt === kind) throw Error(kind);
      pending.push({ kind, sql, params });
      return [{ affectedRows: failAt === 'missing' && kind === 'update' ? 0 : 1 }];
    },
    async commit() { calls.push('commit'); if (failAt === 'commit') throw Error('commit'); committed.push(...pending); pending = []; },
    async rollback() { calls.push('rollback'); pending = []; },
    release() { calls.push('release'); }
  };
  return { db: { getConnection: async () => connection }, calls, committed };
}

const pulse = { machineId: '1313', timestamp: new Date('2026-01-01T00:00:00Z'), cycleTime: 12, isGood: true, scheduleId: 7 };

test('commits pulse and counter together', async () => {
  const d = database();
  await recordCountedPulse(d.db, pulse);
  assert.deepEqual(d.calls, ['begin', 'insert', 'update', 'commit', 'release']);
  assert.equal(d.committed.length, 2);
  assert.match(d.committed[1].sql, /good_count = good_count \+ 1/);
});

for (const failure of ['begin', 'insert', 'update', 'missing', 'commit']) {
  test(`rolls back and releases on ${failure} failure`, async () => {
    const d = database(failure);
    await assert.rejects(recordCountedPulse(d.db, pulse));
    assert.equal(d.committed.length, 0);
    assert.deepEqual(d.calls.slice(-2), ['rollback', 'release']);
  });
}

test('scrap pulses increment scrap count', async () => {
  const d = database();
  await recordCountedPulse(d.db, { ...pulse, isGood: false });
  assert.match(d.committed[1].sql, /scrap_count = scrap_count \+ 1/);
});

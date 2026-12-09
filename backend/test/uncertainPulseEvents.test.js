import test from 'node:test';
import assert from 'node:assert/strict';
import { storeUncertainPulse } from '../src/services/uncertainPulseEvents.js';

const event = { version: 2, eventId: '0123456789abcdef0123456789abcdef', monotonicMs: 123, cycleTime: 10.25 };
function fake({ duplicate = false, fail = false, collision = false } = {}) {
  const calls = [];
  const connection = {
    async beginTransaction() { calls.push('begin'); },
    async query(sql) {
      if (sql.startsWith('INSERT')) {
        calls.push('insert');
        if (fail) throw Error('database failure');
        if (duplicate) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' });
        return [{ affectedRows: 1 }];
      }
      calls.push('select');
      return [[{ machine_id: collision ? 'other' : '1313', monotonic_ms: 123, cycle_time: 10.25, utc_candidate_ms: 0 }]];
    },
    async commit() { calls.push('commit'); },
    async rollback() { calls.push('rollback'); },
    release() { calls.push('release'); }
  };
  return { db: { isMock: false, getConnection: async () => connection }, calls };
}
test('new uncertain event commits', async () => {
  const f = fake(); await storeUncertainPulse(f.db, '1313', event);
  assert.deepEqual(f.calls, ['begin', 'insert', 'commit', 'release']);
});
test('retry of the same event commits without another insert', async () => {
  const f = fake({ duplicate: true }); await storeUncertainPulse(f.db, '1313', event);
  assert.deepEqual(f.calls, ['begin', 'insert', 'select', 'commit', 'release']);
});
for (const options of [{ fail: true }, { duplicate: true, collision: true }]) {
  test(`failure rolls back: ${JSON.stringify(options)}`, async () => {
    const f = fake(options); await assert.rejects(storeUncertainPulse(f.db, '1313', event));
    assert.deepEqual(f.calls.slice(-2), ['rollback', 'release']);
    assert.ok(!f.calls.includes('commit'));
  });
}
test('invalid event is rejected before acquiring a connection', async () => {
  const f = fake(); await assert.rejects(storeUncertainPulse(f.db, '1313', { ...event, version: 1 }));
  assert.deepEqual(f.calls, []);
});

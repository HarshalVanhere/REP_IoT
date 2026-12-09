import test from 'node:test';
import assert from 'node:assert/strict';
import { runTransaction } from '../src/services/transactionRetry.js';

test('deadlock retries after rollback on a fresh transaction', async () => {
  let connections = 0, rollbacks = 0, calls = 0;
  const db = { async getConnection() { ++connections; return { async beginTransaction() {}, async commit() {},
    async rollback() { ++rollbacks; }, release() {} }; } };
  assert.equal(await runTransaction(db, async () => {
    if (++calls === 1) throw Object.assign(Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' });
    return 'ok';
  }, { delayMs: 0 }), 'ok');
  assert.equal(connections, 2); assert.equal(rollbacks, 1);
});

test('ambiguous commit failure is not retried', async () => {
  let connections = 0, calls = 0;
  const db = { async getConnection() { ++connections; return { async beginTransaction() {},
    async commit() { throw Object.assign(Error('commit failed'), { code: 'ER_LOCK_DEADLOCK' }); },
    async rollback() {}, release() {} }; } };
  await assert.rejects(runTransaction(db, async () => { ++calls; }));
  assert.equal(connections, 1); assert.equal(calls, 1);
});

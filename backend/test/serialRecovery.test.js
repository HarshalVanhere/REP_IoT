import test from 'node:test';
import assert from 'node:assert/strict';
import { createSerialRecovery } from '../src/services/serialRecovery.js';

test('lost startup STOP is retried on later telemetry, then stops retrying after ACK', async () => {
  let time = 0, sends = 0, acknowledgments = 0, failures = 0;
  const r = createSerialRecovery({ isCurrent: () => true, now: () => time,
    sendStop: async () => { if (++sends === 1) throw Error('timeout'); },
    confirmed: () => acknowledgments++, failed: () => failures++ });
  await r.request();
  assert.equal(acknowledgments, 0);
  await r.request();
  assert.equal(sends, 1);
  time = 5000;
  await r.request();
  assert.equal(acknowledgments, 1);
  time = 10000;
  await r.request();
  assert.equal(sends, 2);
  assert.equal(failures, 1);
});

test('concurrent frames share one STOP; a late old-session ACK cannot authorize recovery', async () => {
  let current = true, release, sends = 0, acknowledgments = 0;
  const r = createSerialRecovery({ isCurrent: () => current,
    sendStop: () => { sends++; return new Promise(resolve => { release = resolve; }); },
    confirmed: () => acknowledgments++, failed: () => assert.fail('unexpected failure') });
  const first = r.request();
  const second = r.request();
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(sends, 1);
  current = false;
  release();
  await first;
  await r.request();
  assert.equal(acknowledgments, 0);
  assert.equal(sends, 1);
});

test('a disconnect before the scheduled send prevents the write', async () => {
  let current = true;
  const r = createSerialRecovery({ isCurrent: () => current,
    sendStop: () => assert.fail('must not write'),
    confirmed: () => assert.fail('must not confirm'), failed: () => assert.fail('must not fail') });
  const pending = r.request(); current = false; await pending;
});

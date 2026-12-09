import test from 'node:test';
import assert from 'node:assert/strict';
import { withMachineLock } from '../src/utils/machineLock.js';

test('same-machine reset and pulse cannot interleave', async () => {
  const operations = [];
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const reset = withMachineLock('1313', async () => { operations.push('reset-start'); await waiting; operations.push('reset-end'); });
  await new Promise(resolve => setImmediate(resolve));
  const pulse = withMachineLock('1313', async () => { operations.push('pulse'); });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(operations, ['reset-start']);
  release(); await Promise.all([reset, pulse]);
  assert.deepEqual(operations, ['reset-start', 'reset-end', 'pulse']);
});
test('nested same-machine lock is reentrant and failed work does not block later work', async () => {
  await assert.rejects(withMachineLock('1313', () => withMachineLock('1313', async () => { throw Error('failure'); })));
  assert.equal(await withMachineLock('1313', async () => 42), 42);
});

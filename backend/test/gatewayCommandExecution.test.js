import test from 'node:test';
import assert from 'node:assert/strict';
import { createSignedGatewayCommand } from '../src/services/gatewayCommandAuth.js';
import { executeGatewayCommand } from '../src/services/gatewayCommandExecution.js';

test('gateway persists before serial, rejects replay and never resumes without authorization', async () => {
  const key = 'x'.repeat(32), now = () => 100001, seen = new Set(), calls = [];
  const db = { async query(sql, params) { if (sql.startsWith('INSERT')) { if (seen.has(params[0])) throw Object.assign(Error(), { code: 'ER_DUP_ENTRY' }); seen.add(params[0]); calls.push('persist'); } else calls.push('outcome'); } };
  const command = createSignedGatewayCommand({ machineId: '1313', command: 'resume', reason: 'Setup', actor: 'op', key, challenge: 'a'.repeat(64), now: 100000 });
  let authorized = false;
  const args = { db, command, machineId: '1313', key, now, deadline: 3000, monotonic: () => 1, withLock: async (_id, f) => f(), authorizeResume: async () => authorized, send: async () => calls.push('serial'), onAcknowledged: async () => calls.push('status') };
  assert.deepEqual(await executeGatewayCommand(args), { status: 'rejected' });
  assert.deepEqual(calls, []);
  authorized = true;
  assert.deepEqual(await executeGatewayCommand(args), { status: 'acknowledged' });
  assert.deepEqual(calls, ['persist', 'serial', 'status', 'outcome']);
  assert.deepEqual(await executeGatewayCommand(args), { status: 'unknown' });
  assert.equal(calls.filter(x => x === 'serial').length, 1);
});

test('serial and storage failures do not produce successful acknowledgements or retry execution', async () => {
  const key = 'x'.repeat(32), now = () => 100001, seen = new Set(); let writes = 0;
  const command = createSignedGatewayCommand({ machineId: '1313', command: 'stop', actor: 'op', key, challenge: 'a'.repeat(64), now: 100000 });
  const args = { command, machineId: '1313', key, now, deadline: 3000, monotonic: () => 1, withLock: async (_id, f) => f(), authorizeResume: async () => true,
    db: { async query(sql, params) { if (sql.startsWith('INSERT')) { if (seen.has(params[0])) throw Object.assign(Error(), { code: 'ER_DUP_ENTRY' }); seen.add(params[0]); } } },
    send: async () => { writes++; throw Error('lost acknowledgement'); }, onAcknowledged: async () => { throw Error('must not run'); } };
  assert.deepEqual(await executeGatewayCommand(args), { status: 'unknown' });
  assert.deepEqual(await executeGatewayCommand(args), { status: 'unknown' });
  assert.equal(writes, 1);
  assert.deepEqual(await executeGatewayCommand({ ...args, db: { isMock: true } }), { status: 'rejected' });
});

test('a command delayed by gateway authorization expires before any serial write', async () => {
  const key = 'x'.repeat(32); let elapsed = 1, writes = 0;
  const command = createSignedGatewayCommand({ machineId: '1313', command: 'resume', reason: 'Setup', actor: 'op', key, challenge: 'a'.repeat(64), now: 100000 });
  const result = await executeGatewayCommand({ db: { async query() {} }, command, machineId: '1313', key, now: () => 100001,
    deadline: 3000, monotonic: () => elapsed, withLock: async (_id, f) => f(),
    authorizeResume: async () => { elapsed = 3000; return true; }, send: async () => { writes++; }, onAcknowledged: async () => {} });
  assert.deepEqual(result, { status: 'rejected' }); assert.equal(writes, 0);
});

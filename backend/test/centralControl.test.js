import test from 'node:test';
import assert from 'node:assert/strict';
import { sendSerialCommand } from '../src/services/serialService.js';

test('central commands cannot return a simulated hardware acknowledgement', async () => {
  const previous = process.env.IS_EDGE_GATEWAY;
  process.env.IS_EDGE_GATEWAY = 'false';
  try {
    await assert.rejects(sendSerialCommand('1313', 'stop'), /use the machine gateway operator terminal/);
    await assert.rejects(sendSerialCommand('1313', 'resume'), /use the machine gateway operator terminal/);
  } finally {
    if (previous === undefined) delete process.env.IS_EDGE_GATEWAY;
    else process.env.IS_EDGE_GATEWAY = previous;
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { forwardGatewayCommand } from '../src/services/gatewayCommandTransport.js';
import { verifyGatewayCommand } from '../src/services/gatewayCommandAuth.js';

test('central signs a machine-specific command over HTTPS and reports only matching acknowledgement', async () => {
  const key = 'a'.repeat(32), env = { GATEWAY_CONTROL_ENABLE: 'true', GATEWAY_CONTROL_URL_1313: 'https://gateway.example/', GATEWAY_CONTROL_KEY_1313: key };
  const options = { machineId: '1313', command: 'stop', actor: 'supervisor', env };
  const request = async (url, _options, payload) => {
    if (url.endsWith('/challenge')) return { ok: true, async json() { return { challenge: 'a'.repeat(64) }; } };
    assert.equal(url, 'https://gateway.example/api/gateway/control');
    assert.equal(verifyGatewayCommand(payload, { machineId: '1313', key }), true);
    return { ok: true, async json() { return { id: payload.id, status: 'acknowledged' }; } };
  };
  assert.deepEqual(await forwardGatewayCommand({ ...options, request }), { status: 'acknowledged' });
  assert.deepEqual(await forwardGatewayCommand({ ...options, request: async () => { throw Error('timeout'); } }), { status: 'rejected' });
  assert.deepEqual(await forwardGatewayCommand({ ...options, request: async url => url.endsWith('/challenge') ? ({ ok: true, json: async () => ({ challenge: 'a'.repeat(64) }) }) : ({ ok: true, json: async () => ({ id: 'different', status: 'acknowledged' }) }) }), { status: 'unknown' });
  await assert.rejects(forwardGatewayCommand({ ...options, env: { ...env, GATEWAY_CONTROL_URL_1313: 'http://gateway.example/' }, request }), /HTTPS/);
});

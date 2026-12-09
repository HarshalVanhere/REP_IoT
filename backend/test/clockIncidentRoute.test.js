import test from 'node:test';
import assert from 'node:assert/strict';
import { clockIncidentHandler } from '../src/services/clockIncidentRoute.js';

test('incident archival works without production acceptance and fails closed on disabled or failed storage', async () => {
  const env = { NODE_ENV: 'production', IS_EDGE_GATEWAY: 'false', SYNC_API_KEY: 'test', PULSE_V2_EVENT_INGEST_ENABLE: 'true', PULSE_V2_PRODUCTION_ENABLE: 'false' };
  const req = { body: { incidents: [{ machine_id: '1313' }], audits: [] } };
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  let writes = 0;
  const handler = clockIncidentHandler({}, async (_db, body) => { writes++; assert.equal(body, req.body); return { success: true }; }, env);
  await handler(req, res); assert.equal(res.code, 200); assert.equal(writes, 1);
  env.PULSE_V2_EVENT_INGEST_ENABLE = 'false'; await handler(req, res); assert.equal(res.code, 403); assert.equal(writes, 1);
  env.PULSE_V2_EVENT_INGEST_ENABLE = 'true'; env.IS_EDGE_GATEWAY = 'true'; await handler(req, res); assert.equal(res.code, 403);
  env.IS_EDGE_GATEWAY = 'false'; env.SYNC_API_KEY = ''; await handler(req, res); assert.equal(res.code, 403);
  env.SYNC_API_KEY = 'test'; await clockIncidentHandler({}, async () => { throw Error('storage'); }, env)(req, res); assert.equal(res.code, 500);
});

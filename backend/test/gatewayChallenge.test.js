import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayChallengeStore, challengeProof } from '../src/services/gatewayChallenge.js';

test('gateway challenge requires its machine key and expires on monotonic time', () => {
  let now = 0; const key = 'k'.repeat(32);
  const store = createGatewayChallengeStore({ now: () => now, random: () => 'f'.repeat(64) });
  assert.equal(store.issue('1313', key, '0'.repeat(64)), null);
  const nonce = store.issue('1313', key, challengeProof('1313', key));
  assert.equal(store.consume(nonce), 3000);
  assert.equal(store.consume(nonce), null);
  store.issue('1313', key, challengeProof('1313', key)); now = 3000;
  assert.equal(store.consume(nonce), null);
});

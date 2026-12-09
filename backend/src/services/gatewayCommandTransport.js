import { readFleetProfile } from './fleetProfile.js';
import { createSignedGatewayCommand } from './gatewayCommandAuth.js';
import { syncHttpRequest } from './syncHttpRequest.js';
import { challengeProof } from './gatewayChallenge.js';

export async function forwardGatewayCommand({ machineId, command, reason = null, operatorId = null, scheduleId = null, actor, env = process.env, request = syncHttpRequest }) {
  if (env.GATEWAY_CONTROL_ENABLE !== 'true') throw Error('Gateway control is not enabled');
  if (!/^[A-Za-z0-9_-]{1,50}$/.test(machineId || '')) throw Error('Invalid machine identity');
  const profile = env.FLEET_PROFILE_DIR ? await readFleetProfile(env.FLEET_PROFILE_DIR, machineId) : null;
  const endpoint = profile ? profile.controlUrl : env[`GATEWAY_CONTROL_URL_${machineId}`];
  const key = profile ? profile.controlKey : env[`GATEWAY_CONTROL_KEY_${machineId}`];
  let url;
  try { url = new URL(endpoint); } catch { throw Error('Gateway control endpoint unavailable'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('Gateway control requires a dedicated HTTPS origin');
  let challenge;
  try {
    const reply = await request(new URL('/api/gateway/challenge', url).toString(), { method: 'POST' }, { proof: challengeProof(machineId, key) }, 4000);
    if (!reply.ok) return { status: 'rejected' };
    challenge = (await reply.json()).challenge;
  } catch { return { status: 'rejected' }; }
  const payload = createSignedGatewayCommand({ machineId, command, reason, operatorId, actor, key, challenge, scheduleId });
  let response;
  try { response = await request(new URL('/api/gateway/control', url).toString(), { method: 'POST' }, payload, 12000); }
  catch { return { status: 'unknown' }; }
  if (!response.ok) return { status: 'unknown' };
  let result;
  try { result = await response.json(); } catch { return { status: 'unknown' }; }
  if (result.id !== payload.id || !['acknowledged', 'rejected', 'unknown'].includes(result.status)) return { status: 'unknown' };
  return { status: result.status };
}

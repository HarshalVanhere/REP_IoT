// In-process evidence is deliberately lost on restart or serial disconnect.
// It never authorizes production attribution or machine resume.
const anchors = new Map();
const pulses = new Map();

export function clearLivePulseEvidence(machineId) {
  anchors.delete(machineId);
  pulses.delete(machineId);
}

export function noteLiveClockAnchor(machineId, { bootId, syncId, anchorMonoMs, sentMonotonic }) {
  if (!/^[a-f0-9]{32}$/.test(bootId || '') || !/^[a-f0-9]{32}$/.test(syncId || '') ||
      !Number.isSafeInteger(anchorMonoMs) || anchorMonoMs < 0 || !Number.isFinite(sentMonotonic)) return false;
  if (anchors.get(machineId)?.bootId !== bootId) pulses.delete(machineId);
  anchors.set(machineId, { bootId, syncId, anchorMonoMs, sentMonotonic });
  return true;
}

// The clock rate limit is a site-approved upper bound, not a measured fact.
// A pulse is usable only if its earliest possible capture is within maxAgeMs.
// Duplicate inserts, old sync anchors, pre-anchor captures and delayed replay
// cannot refresh the watchdog. The bounded window is an engineering limit;
// it cannot distinguish a very short delivery delay from immediate delivery.
export function noteCommittedLivePulse(machineId, event, inserted, { now = performance.now(), maxRatePpm, maxAgeMs = 2000 } = {}) {
  const a = anchors.get(machineId);
  if (!inserted || !a || event.bootId !== a.bootId || event.syncId !== a.syncId ||
      !Number.isSafeInteger(event.monotonic64Ms) || event.monotonic64Ms < a.anchorMonoMs ||
      !Number.isSafeInteger(maxRatePpm) || maxRatePpm <= 0 || maxRatePpm > 1000000 ||
      !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > 5000) return false;
  if (now < a.sentMonotonic || now - a.sentMonotonic > 120000) return false;
  const earliest = a.sentMonotonic + (event.monotonic64Ms - a.anchorMonoMs) / (1 + maxRatePpm / 1000000);
  if (earliest > now || now - earliest > maxAgeMs) return false;
  const prior = pulses.get(machineId);
  if (prior && event.bootId === prior.bootId && event.monotonic64Ms <= prior.captureMonoMs) return false;
  pulses.set(machineId, { bootId: event.bootId, captureMonoMs: event.monotonic64Ms, earliest });
  return true;
}

export function livePulseAgeMs(machineId, now = performance.now()) {
  const pulse = pulses.get(machineId);
  if (!pulse || !Number.isFinite(now) || now < pulse.earliest) return null;
  return now - pulse.earliest;
}

// When live evidence is enabled, reconciled production timestamps are not a
// real-time signal: a delayed historical promotion must never reset a watchdog.
export function cycleTimeoutReferenceMs(machine, useLiveEvidence) {
  const running = machine.running_since ? new Date(machine.running_since).getTime() : 0;
  const counted = !useLiveEvidence && machine.last_pulse ? new Date(machine.last_pulse).getTime() : 0;
  return Math.max(Number.isFinite(running) ? running : 0, Number.isFinite(counted) ? counted : 0);
}

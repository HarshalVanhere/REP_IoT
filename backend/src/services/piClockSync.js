import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

// Fail closed when the OS cannot establish NTP synchronization. This does not
// configure the host or establish a bound on USB transport latency.
export function readNtpSynchronized(run = execFile) {
  return new Promise((resolve) => {
    run('timedatectl', ['show', '--property=NTPSynchronized', '--value'], { timeout: 3000 },
      (error, stdout) => resolve(!error && String(stdout).trim() === 'yes'));
  });
}

// Chrony's root dispersion and root delay provide a conservative NTP distance
// estimate, not a guarantee about serial transit or oscillator drift. Reject
// stale/unsynchronized/malformed tracking rather than fabricating certainty.
export function parseChronyTracking(output, nowMs = Date.now(), maxAgeMs = 120000) {
  const values = new Map();
  for (const line of String(output).split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index > 0) values.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
  }
  const stratum = Number(values.get('Stratum'));
  const refText = values.get('Ref time (UTC)');
  const ref = refText ? Date.parse(`${refText} UTC`) : NaN;
  const parseSeconds = value => {
    const match = /^([0-9]+(?:\.[0-9]+)?)\s+seconds\b/.exec(value || '');
    return match ? Number(match[1]) : NaN;
  };
  const delay = parseSeconds(values.get('Root delay'));
  const dispersion = parseSeconds(values.get('Root dispersion'));
  const systemOffset = parseSeconds(values.get('System time'));
  const skewMatch = /^([0-9]+(?:\.[0-9]+)?)\s+ppm\b/.exec(values.get('Skew') || '');
  const skewPpm = skewMatch ? Number(skewMatch[1]) : NaN;
  const age = nowMs - ref;
  if (!Number.isInteger(stratum) || stratum < 1 || stratum > 15 || values.get('Leap status') !== 'Normal' ||
      !Number.isFinite(ref) || age < 0 || age > maxAgeMs || !Number.isFinite(delay) || !Number.isFinite(dispersion) ||
      !Number.isFinite(systemOffset) || !Number.isFinite(skewPpm) || skewPpm > 1000000) return null;
  // Account for reported correction, skew over reference age, and second-level
  // quantization of chronyc's textual reference time. This is still only an NTP
  // estimate; it is not an end-to-end bound on event capture or USB latency.
  const uncertaintyMs = Math.ceil((dispersion + delay / 2 + systemOffset) * 1000 + age * skewPpm / 1000000 + 1000);
  if (!Number.isSafeInteger(uncertaintyMs) || uncertaintyMs > 10000) return null;
  return { uncertaintyMs, referenceAgeMs: age };
}

export function readNtpQuality(run = execFile, now = Date.now) {
  return new Promise(resolve => {
    run('chronyc', ['tracking'], { timeout: 3000 }, (error, stdout) => {
      resolve(error ? null : parseChronyTracking(stdout, now()));
    });
  });
}

export function startPiClockSync(port, isCurrent, { check = readNtpSynchronized, quality = readNtpQuality,
  now = Date.now, monotonic = () => performance.now(), intervalMs = 60000, onRoundTrip = () => {},
  persistEvidence = null, onInvalid = () => {}, initialNonce = randomBytes(4).readUInt32BE(0), newSyncId = () => randomBytes(16).toString('hex') } = {}) {
  let stopped = false;
  let busy = false;
  let sequence = initialNonce >>> 0;
  let pending = null;
  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      if (await check() && !stopped && isCurrent() && port.isOpen) {
        const evidence = await quality();
        if (!evidence) { onInvalid('clock_quality_invalid'); return; }
        if (stopped || !isCurrent() || !port.isOpen) return;
        const utcMs = now();
        if (Number.isSafeInteger(utcMs) && utcMs >= 1577836800000) {
          sequence = (sequence + 1) >>> 0;
          const syncId = newSyncId();
          if (!/^[0-9a-f]{32}$/.test(syncId)) return;
          pending = { sequence, syncId, sentMonotonic: monotonic(), sentUtcMs: utcMs, ntpUncertaintyMs: evidence.uncertaintyMs };
          port.write(JSON.stringify({ command: 'clock_sync', utcMs, ntpUncertaintyMs: evidence.uncertaintyMs, nonce: sequence, syncId }) + '\n', () => {});
        }
      } else if (!stopped && isCurrent() && port.isOpen) onInvalid('clock_not_synchronized');
    } catch { onInvalid('clock_check_failed'); }
    finally { busy = false; }
  }
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  const stop = () => { stopped = true; pending = null; clearInterval(timer); };
  stop.syncNow = () => { void tick(); };
  stop.handleReply = async (reply) => {
    if (stopped || !pending || reply.type !== 'clock_sync_ack' || reply.nonce !== pending.sequence) return false;
    const rttMs = monotonic() - pending.sentMonotonic;
    const evidence = pending;
    pending = null;
    // A wall-clock step during the exchange invalidates the measurement.
    const wallElapsed = now() - evidence.sentUtcMs;
    if (!Number.isFinite(rttMs) || rttMs < 0 || rttMs > 5000 ||
        !Number.isFinite(wallElapsed) || Math.abs(wallElapsed - rttMs) > 20) { onInvalid('clock_exchange_invalid'); return false; }
    const isV2 = reply.bootId != null || reply.syncId != null || reply.anchorMonoMs != null;
    if (isV2) {
      if (!persistEvidence || !/^[0-9a-f]{32}$/.test(reply.bootId || '') || reply.syncId !== evidence.syncId ||
          !Number.isSafeInteger(reply.anchorMonoMs) || reply.anchorMonoMs < 0) return false;
      try {
        await persistEvidence({ syncId: evidence.syncId, bootId: reply.bootId, sentUtcMs: evidence.sentUtcMs,
          anchorMonoMs: reply.anchorMonoMs, ntpUncertaintyMs: evidence.ntpUncertaintyMs, roundTripMs: Math.ceil(rttMs) });
      } catch { onInvalid('clock_proof_storage_failed'); return false; }
    }
    if (stopped || !isCurrent() || !port.isOpen) return false;
    // Storage may have taken time: reject a correction during that interval.
    const totalElapsed = monotonic() - evidence.sentMonotonic;
    if (!Number.isFinite(totalElapsed) || totalElapsed < 0 ||
        Math.abs((now() - evidence.sentUtcMs) - totalElapsed) > 20) { onInvalid('clock_exchange_invalid'); return false; }
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Clock confirmation write timed out')), 5000);
        try {
          port.write(JSON.stringify({ command: 'clock_confirm', nonce: evidence.sequence,
            syncId: evidence.syncId, roundTripMs: Math.ceil(rttMs), ntpUncertaintyMs: evidence.ntpUncertaintyMs }) + '\n',
          error => { clearTimeout(timeout); error ? reject(error) : resolve(); });
        } catch (error) { clearTimeout(timeout); reject(error); }
      });
    } catch { onInvalid('clock_confirmation_failed'); return false; }
    if (stopped || !isCurrent() || !port.isOpen) return false;
    const confirmedElapsed = monotonic() - evidence.sentMonotonic;
    if (!Number.isFinite(confirmedElapsed) || confirmedElapsed < 0 ||
        Math.abs((now() - evidence.sentUtcMs) - confirmedElapsed) > 20) { onInvalid('clock_exchange_invalid'); return false; }
    try {
      await onRoundTrip({ rttMs, ntpUncertaintyMs: evidence.ntpUncertaintyMs,
        ...(isV2 ? { v2Evidence: true, bootId: reply.bootId, syncId: evidence.syncId, trustedUtcMs: evidence.sentUtcMs,
          anchorMonoMs: reply.anchorMonoMs, sentMonotonic: evidence.sentMonotonic } : {}) });
    } catch { onInvalid('clock_session_storage_failed'); return false; }
    return true;
  };
  return stop;
}

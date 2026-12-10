// Retry only STOP after a live device frame establishes that the link is back.
// Never infer success from telemetry, and never resume as part of recovery.
export function createSerialRecovery({ isCurrent, sendStop, confirmed, failed,
  now = () => performance.now(), retryMs = 5000 }) {
  let pending = null;
  let accepted = false;
  let nextAttempt = -Infinity;
  return {
    request() {
      if (!isCurrent() || accepted) return Promise.resolve();
      if (pending) return pending;
      if (now() < nextAttempt) return Promise.resolve();
      nextAttempt = now() + retryMs;
      pending = Promise.resolve().then(async () => {
        if (!isCurrent()) return;
        await sendStop();
        if (!isCurrent()) return;
        accepted = true;
        confirmed();
      }).catch(error => {
        if (isCurrent()) failed(error);
      }).finally(() => { pending = null; });
      return pending;
    }
  };
}

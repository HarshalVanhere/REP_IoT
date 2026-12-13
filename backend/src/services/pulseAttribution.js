// Conservative attribution helper. Callers must provide authoritative UTC bounds
// and complete, actual (not planned) machine/schedule history. Candidates produced
// by the current USB clock path do not yet meet that requirement.
export function attributePulse({ earliestMs, latestMs, schedules, statuses, historyComplete, requireRunningState = true }) {
  if (!historyComplete || !Number.isSafeInteger(earliestMs) || !Number.isSafeInteger(latestMs) || earliestMs > latestMs ||
      !Array.isArray(schedules) || !Array.isArray(statuses)) return { kind: 'uncertain' };
  if ([...schedules, ...statuses].some(row => !row || !Number.isSafeInteger(row.startMs) ||
      !Number.isSafeInteger(row.endMs) || row.startMs >= row.endMs)) return { kind: 'uncertain' };
  const covering = (rows) => rows.filter(row => Number.isSafeInteger(row.startMs) && Number.isSafeInteger(row.endMs) &&
    row.startMs <= earliestMs && row.endMs > latestMs);
  const overlapping = (rows) => rows.filter(row => Number.isSafeInteger(row.startMs) && Number.isSafeInteger(row.endMs) &&
    row.startMs <= latestMs && row.endMs > earliestMs);
  const state = covering(statuses);
  // Overlapping histories or boundaries inside the uncertainty interval cannot
  // prove which state applied, even if one row covers the full interval.
  if (state.length !== 1 || overlapping(statuses).length !== 1) return { kind: 'uncertain' };
  // In a signed data-only installation this input describes the isolated
  // permit relay, not whether the independently operated CNC completed a part.
  // The caller must already have verified the physical cycle event and clock.
  if (requireRunningState && state[0].status === 'Stopped') return { kind: 'stopped' };
  if (requireRunningState && state[0].status !== 'Running') return { kind: 'uncertain' };
  const schedule = covering(schedules);
  if (schedule.length !== 1 || overlapping(schedules).length !== 1 || !Number.isSafeInteger(schedule[0].id) || schedule[0].id <= 0) return { kind: 'uncertain' };
  return { kind: 'countable', scheduleId: schedule[0].id };
}

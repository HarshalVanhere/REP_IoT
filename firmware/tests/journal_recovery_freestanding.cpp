#include "../journal_recovery.h"

// Model each durable boundary of compactAcknowledged: two acknowledged records
// precede two pending records. This exercises the firmware's recovery decision,
// not actual LittleFS rename, flush, or power-cut behavior.
struct InterruptedCompaction {
  bool active, backup, temp, metadata, metadataTemp, valid, matches;
  unsigned activeRecords, backupRecords, tempRecords;
};

static bool preservesPending(const InterruptedCompaction& s) {
  auto action = journalRecoveryDecision(s.active, s.backup, s.temp, s.metadata,
    s.metadataTemp, s.valid, s.matches);
  const unsigned pending = 0x0c;
  if (action == JournalRecoveryAction::preserve_ambiguous)
    return ((s.activeRecords | s.backupRecords | s.tempRecords) & pending) == pending;
  if (action == JournalRecoveryAction::restore_backup)
    return (s.backupRecords & pending) == pending;
  return (s.activeRecords & pending) == pending;
}

extern "C" int mainCRTStartup() {
  using A = JournalRecoveryAction;
  if (journalRecoveryDecision(false, false, false, false, false, false, false) != A::clean) return 1;
  if (journalRecoveryDecision(true, false, true, true, false, false, false) != A::clean) return 2;
  if (journalRecoveryDecision(false, true, true, true, false, false, false) != A::restore_backup) return 3;
  if (journalRecoveryDecision(true, true, false, true, false, true, true) != A::verify_replacement) return 4;
  if (journalRecoveryDecision(true, true, false, true, false, false, true) != A::preserve_ambiguous) return 5;
  if (journalRecoveryDecision(true, true, false, true, false, true, false) != A::preserve_ambiguous) return 6;
  if (journalRecoveryDecision(false, false, true, false, false, false, false) != A::preserve_ambiguous) return 7;
  if (journalRecoveryDecision(false, false, false, false, true, false, false) != A::preserve_ambiguous) return 8;
  // Exhaust every possible combination, including stale temp/manifest files.
  for (unsigned mask = 0; mask < 128; ++mask) {
    bool active = mask & 1, backup = mask & 2, temp = mask & 4;
    bool metadata = mask & 8, metadataTemp = mask & 16;
    bool valid = mask & 32, matches = mask & 64;
    auto result = journalRecoveryDecision(active, backup, temp, metadata, metadataTemp, valid, matches);
    if (backup && !active && result != A::restore_backup) return 9;
    if (backup && active && (!valid || !matches) && result != A::preserve_ambiguous) return 10;
    if (backup && active && valid && matches && result != A::verify_replacement) return 11;
    if (!backup && !active && (temp || metadata || metadataTemp) && result != A::preserve_ambiguous) return 12;
  }
  const InterruptedCompaction cuts[] = {
    {true, false, false, false, false, false, false, 15, 0, 0}, // before copy
    {true, false, true, false, false, false, false, 15, 0, 4},   // interrupted copy
    {true, false, true, false, true, false, false, 15, 0, 12},  // partial manifest
    {true, false, true, true, false, false, false, 15, 0, 12}, // manifest installed
    {false, true, true, true, false, false, false, 0, 15, 12}, // original renamed
    {true, true, false, true, false, true, true, 12, 15, 0},   // replacement installed
    {true, true, false, true, false, true, false, 4, 15, 0},   // corrupt replacement
    {true, true, false, true, false, false, false, 12, 15, 0}, // corrupt manifest
    {true, false, false, true, false, false, false, 12, 0, 0}, // backup removed
    {true, false, false, false, false, false, false, 12, 0, 0} // cleanup complete
  };
  for (const auto& cut : cuts) if (!preservesPending(cut)) return 13;
  return 0;
}

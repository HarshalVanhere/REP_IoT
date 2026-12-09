#pragma once

enum class JournalRecoveryAction { clean, restore_backup, verify_replacement, preserve_ambiguous };

// Filesystem-independent policy. A backup is never removed without a valid
// manifest and a byte-for-byte verified replacement. False means unknown, not
// proof that files are interchangeable.
inline JournalRecoveryAction journalRecoveryDecision(bool active, bool backup,
    bool temp, bool metadata, bool metadataTemp, bool manifestValid, bool replacementMatches) {
  if (backup && !active) return JournalRecoveryAction::restore_backup;
  if (backup && active) return manifestValid && replacementMatches
      ? JournalRecoveryAction::verify_replacement : JournalRecoveryAction::preserve_ambiguous;
  if (!active && (temp || metadata || metadataTemp)) return JournalRecoveryAction::preserve_ambiguous;
  return JournalRecoveryAction::clean;
}

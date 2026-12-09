#!/usr/bin/env python3
"""Generate an archive-only sketch that halts at selected journal boundaries.

This instrumented image is not production firmware. Its markers witness code
boundaries, not a cut inside a LittleFS operation or exact hardware persistence.
"""
import argparse
import hashlib
import json
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'firmware' / 'esp32_cnc_monitor.ino'
STAGES = {
    'before_append_write': ('size_t written = file.write(reinterpret_cast<const uint8_t*>(&record), sizeof(record));', 'before'),
    'after_append_write': ('size_t written = file.write(reinterpret_cast<const uint8_t*>(&record), sizeof(record));', 'after'),
    'after_append_flush': ('file.flush();', 'after'),
    'after_replacement_flush': ('replacement.flush(); replacement.close(); original.close();', 'after'),
    'after_metadata_flush': ('manifest.flush(); manifest.close();', 'after'),
    'after_metadata_publish': ('if (!LittleFS.rename(EVENT_META_TEMP, EVENT_META)) return false;', 'after'),
    'after_original_backup': ('if (!LittleFS.rename(EVENT_PATH, EVENT_BACKUP)) return false;', 'after'),
    'after_replacement_install': ('if (!LittleFS.rename(EVENT_TEMP, EVENT_PATH)) return false;', 'after'),
    'after_backup_remove': ('if (!LittleFS.remove(EVENT_BACKUP)) return false;', 'after'),
}
HEADER = r'''#pragma once
#include <Arduino.h>
#if defined(PULSE_V2_PRODUCTION) && PULSE_V2_PRODUCTION
#error "Journal witness image must never be a production build"
#endif
#if defined(PULSE_V2_ARCHIVE_TEST) && !PULSE_V2_ARCHIVE_TEST
#error "Journal witness image requires archival mode"
#endif
#ifndef PULSE_V2_ARCHIVE_TEST
#define PULSE_V2_ARCHIVE_TEST 1
#endif
// Only the explicitly selected stage waits for physical power removal.
inline void journalWitness(const char* stage) {
  if (strcmp(stage, JOURNAL_WITNESS_SELECTED_STAGE) != 0) return;
  Serial.printf("{\"type\":\"journal_witness\",\"stage\":\"%s\",\"position\":\"between_operations\"}\r\n", stage);
  Serial.flush();
  for (;;) delay(100);
}
'''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--stage', required=True, choices=sorted(STAGES))
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    output = args.output.resolve()
    allowed = (ROOT / 'build-check').resolve()
    if not output.is_relative_to(allowed) or output == allowed:
        raise SystemExit('STOP: witness output must be a new directory under build-check')
    source = SOURCE.read_text(encoding='utf-8')
    needle, side = STAGES[args.stage]
    if source.count(needle) != 1:
        raise SystemExit('STOP: source does not match expected unique witness boundary')
    hook = f'journalWitness("{args.stage}");'
    replacement = f'{hook}\n  {needle}' if side == 'before' else f'{needle}\n  {hook}'
    transformed = '#include "journal_witness.h"\n' + source.replace(needle, replacement, 1)
    output.mkdir(parents=True, exist_ok=False)
    sketch = output / 'esp32_cnc_monitor'
    sketch.mkdir()
    (sketch / 'esp32_cnc_monitor.ino').write_text(transformed, encoding='utf-8', newline='\n')
    (sketch / 'journal_witness.h').write_text(f'#define JOURNAL_WITNESS_SELECTED_STAGE "{args.stage}"\n' + HEADER, encoding='utf-8', newline='\n')
    for name in ['pulse_state_machine.h', 'journal_recovery.h', 'pulse_protocol.h']:
        shutil.copyfile(ROOT / 'firmware' / name, sketch / name)
    print(json.dumps({'sketch': str(sketch), 'stage': args.stage,
        'originalSourceSha256': hashlib.sha256(SOURCE.read_bytes()).hexdigest(),
        'archiveOnly': True, 'witnessesInsideFlashOperation': False}))


if __name__ == '__main__':
    main()

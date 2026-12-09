#!/usr/bin/env python3
"""Identify journal source stages; this is not a physical power-cut witness."""
import hashlib
import json
from pathlib import Path

path = Path(__file__).resolve().parents[1] / 'esp32_cnc_monitor.ino'
text = path.read_text(encoding='utf-8')
regions = {
    'append': text[text.index('void pulseStorageTask(void*)'):text.index('void pulseStorageTask(void*)') + 10000],
    'compaction': text[text.index('bool compactAcknowledged(uint32_t prefixBytes)'):text.index('\n#endif', text.index('bool compactAcknowledged(uint32_t prefixBytes)'))],
}
patterns = {
    'append': [('open', 'LittleFS.open(EVENT_PATH, FILE_APPEND)'),
               ('write', 'file.write(reinterpret_cast<const uint8_t*>(&record), sizeof(record))'),
               ('flush', 'file.flush()'), ('close', 'file.close()')],
    'compaction': [('open_replacement', 'LittleFS.open(EVENT_TEMP, FILE_WRITE)'),
                   ('copy_write', 'replacement.write(buffer, n)'), ('flush_replacement', 'replacement.flush()'),
                   ('write_metadata', 'manifest.write(reinterpret_cast<const uint8_t*>(&metadata), sizeof(metadata))'),
                   ('flush_metadata', 'manifest.flush()'), ('publish_metadata', 'LittleFS.rename(EVENT_META_TEMP, EVENT_META)'),
                   ('backup_original', 'LittleFS.rename(EVENT_PATH, EVENT_BACKUP)'),
                   ('install_replacement', 'LittleFS.rename(EVENT_TEMP, EVENT_PATH)'),
                   ('verify_suffix', 'replacementIsSuffix(metadata)'), ('remove_backup', 'LittleFS.remove(EVENT_BACKUP)'),
                   ('remove_metadata', 'LittleFS.remove(EVENT_META)')],
}
result = {}
for name, stages in patterns.items():
    region = regions[name]
    previous = -1
    result[name] = []
    for stage, needle in stages:
        position = region.find(needle, previous + 1)
        if position < 0:
            raise SystemExit(f'STOP: expected {name} stage {stage} not found or out of order')
        absolute = text.index(region) + position
        result[name].append({'stage': stage, 'line': text.count('\n', 0, absolute) + 1})
        previous = position
print(json.dumps({'sourceSha256': hashlib.sha256(path.read_bytes()).hexdigest(),
                  'stages': result, 'runtimePowerCutVerified': False}, indent=2))

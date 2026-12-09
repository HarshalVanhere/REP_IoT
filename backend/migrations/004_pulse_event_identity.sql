-- Apply to backed-up Pi and central test databases before v2 production sync.
-- Legacy pulse rows remain NULL and are not deduplicated by this index.
ALTER TABLE pulses ADD COLUMN event_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL;
-- Preserve v2 milliseconds independently of legacy second-precision TIMESTAMP.
ALTER TABLE pulses ADD COLUMN event_timestamp_ms BIGINT UNSIGNED NULL;
ALTER TABLE pulses ADD UNIQUE KEY uniq_pulses_event_id (event_id);

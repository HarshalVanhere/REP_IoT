-- Apply to backed-up Pi and central test databases after migrations 001 and 002.
-- NULL means evidence was not recorded; no value here alone verifies a timestamp.
ALTER TABLE uncertain_pulse_events
  ADD COLUMN boot_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN sync_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN monotonic64_ms BIGINT UNSIGNED NULL,
  ADD COLUMN uncertainty_ms BIGINT UNSIGNED NULL;

-- Apply to backed-up Pi and central test databases after migrations 007/008.
-- NULL means no verified production firmware evidence and must fail closed.
ALTER TABLE v2_clock_sync_evidence
  ADD COLUMN firmware_build_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN firmware_drift_ppm INT UNSIGNED NULL;
ALTER TABLE pulses
  ADD COLUMN event_firmware_build_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN event_drift_ppm INT UNSIGNED NULL;

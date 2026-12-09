-- Apply only after backup and isolated validation; does not enable production v2.
CREATE TABLE IF NOT EXISTS v2_clock_sync_evidence (
  sync_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  machine_id VARCHAR(50) NOT NULL,
  boot_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sent_utc_ms BIGINT UNSIGNED NOT NULL,
  anchor_monotonic_ms BIGINT UNSIGNED NOT NULL,
  ntp_uncertainty_ms INT UNSIGNED NOT NULL,
  round_trip_ms INT UNSIGNED NOT NULL,
  captured_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_v2_clock_machine_boot (machine_id, boot_id, anchor_monotonic_ms)
) ENGINE=InnoDB;

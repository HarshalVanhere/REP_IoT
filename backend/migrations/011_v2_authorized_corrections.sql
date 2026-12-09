-- Apply only during the coordinated, backed-up migration, on both Pi and central.
-- Original pulse rows remain intact; the flag controls inclusion in production views.
ALTER TABLE pulses ADD COLUMN correction_excluded BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS v2_production_corrections (
  sequence_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  correction_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  event_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  machine_id VARCHAR(50) NOT NULL,
  action VARCHAR(8) NOT NULL,
  reason VARCHAR(500) NOT NULL,
  authorized_by VARCHAR(100) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  central_synced BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE KEY uniq_v2_correction_id (correction_id),
  KEY idx_v2_correction_outbox (central_synced,sequence_id),
  KEY idx_v2_correction_event (event_id,sequence_id)
) ENGINE=InnoDB;

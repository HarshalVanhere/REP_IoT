-- Run explicitly on the Pi database after taking a backup; never run db:reset.
CREATE TABLE IF NOT EXISTS uncertain_pulse_events (
  event_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  machine_id VARCHAR(50) NOT NULL,
  monotonic_ms BIGINT UNSIGNED NOT NULL,
  cycle_time DOUBLE NOT NULL,
  received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolution VARCHAR(24) NOT NULL DEFAULT 'uncertain',
  KEY idx_uncertain_machine (machine_id, received_at)
) ENGINE=InnoDB;

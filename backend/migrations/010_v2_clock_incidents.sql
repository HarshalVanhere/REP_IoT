-- Apply only to backed-up disposable Pi and central databases for validation.
-- Clock incidents and audits never change pulses or production counters.
CREATE TABLE IF NOT EXISTS v2_clock_sessions (
  session_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  machine_id VARCHAR(50) NOT NULL,
  boot_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sync_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  started_utc_ms BIGINT UNSIGNED NOT NULL,
  last_trusted_utc_ms BIGINT UNSIGNED NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'open',
  KEY idx_v2_clock_sessions_machine_state (machine_id, state)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS v2_clock_incidents (
  incident_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  session_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  machine_id VARCHAR(50) NOT NULL,
  boot_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sync_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reason VARCHAR(48) NOT NULL,
  last_trusted_utc_ms BIGINT UNSIGNED NOT NULL,
  detected_wall_ms BIGINT UNSIGNED NULL,
  affected_from_ms BIGINT UNSIGNED NOT NULL,
  affected_to_ms BIGINT UNSIGNED NULL,
  audit_cursor CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  audit_state VARCHAR(24) NOT NULL DEFAULT 'pending',
  central_synced BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_v2_clock_incident_session (session_id),
  KEY idx_v2_clock_incidents_pending (audit_state, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS v2_clock_event_audits (
  incident_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  event_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  machine_id VARCHAR(50) NOT NULL,
  outcome VARCHAR(24) NOT NULL,
  details VARCHAR(255) NOT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'local',
  central_synced BOOLEAN NOT NULL DEFAULT FALSE,
  audited_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (incident_id, event_id, source),
  KEY idx_v2_clock_audits_event (event_id)
) ENGINE=InnoDB;

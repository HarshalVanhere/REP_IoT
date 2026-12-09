-- Apply on the Pi test database after migrations 001 and 002.
-- The central test database needs migrations 001 and 002, not this column.
ALTER TABLE uncertain_pulse_events ADD COLUMN archive_synced BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX idx_uncertain_archive_pending ON uncertain_pulse_events (archive_synced, received_at);

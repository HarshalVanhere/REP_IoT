-- Apply only after migration 001, on a backed-up test database first.
-- Zero means the ESP32 had no usable clock anchor. Values remain uncertain:
-- USB transport delay and historical schedule/state have not been established.
ALTER TABLE uncertain_pulse_events ADD COLUMN utc_candidate_ms BIGINT UNSIGNED NOT NULL DEFAULT 0;

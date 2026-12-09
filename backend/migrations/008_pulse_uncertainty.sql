-- Apply to isolated Pi and central test databases after migration 004.
-- NULL means no reliable bound; it must not be guessed during central sync.
ALTER TABLE pulses ADD COLUMN event_uncertainty_ms BIGINT UNSIGNED NULL;

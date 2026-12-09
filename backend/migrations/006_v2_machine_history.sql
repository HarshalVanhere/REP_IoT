-- Apply exactly once, during an approved maintenance window, to a backed-up
-- MySQL test database first. The baseline begins at migration time: it is NOT
-- evidence of schedule/state before this point. This migration does not enable v2.
SET time_zone = '+00:00';

CREATE TABLE IF NOT EXISTS v2_machine_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  machine_id VARCHAR(50) NOT NULL,
  effective_at TIMESTAMP(3) NOT NULL,
  observed_status VARCHAR(50) NOT NULL,
  schedule_id INT NULL,
  segment_start TIMESTAMP NULL,
  part_name VARCHAR(100) NULL,
  operator_name VARCHAR(100) NULL,
  source VARCHAR(16) NOT NULL,
  KEY idx_v2_machine_history_time (machine_id, effective_at, id)
) ENGINE=InnoDB;

-- Baseline is a point-in-time observation, not reconstructed historical data.
INSERT INTO v2_machine_history
  (machine_id, effective_at, observed_status, schedule_id, segment_start, part_name, operator_name, source)
SELECT id, CURRENT_TIMESTAMP(3), status, active_schedule_id, segment_start, active_part_name, assigned_operator, 'baseline'
FROM machines;

CREATE TRIGGER v2_machines_history_after_insert
AFTER INSERT ON machines FOR EACH ROW
INSERT INTO v2_machine_history
  (machine_id, effective_at, observed_status, schedule_id, segment_start, part_name, operator_name, source)
VALUES (NEW.id, CURRENT_TIMESTAMP(3), NEW.status, NEW.active_schedule_id, NEW.segment_start,
        NEW.active_part_name, NEW.assigned_operator, 'created');

-- This records existing state transitions in the same transaction as the
-- machine update. Status reflects application/interlock state, not an
-- independent physical CNC-running sensor. NULL-safe comparisons are essential.
CREATE TRIGGER v2_machines_history_after_update
AFTER UPDATE ON machines FOR EACH ROW
INSERT INTO v2_machine_history
  (machine_id, effective_at, observed_status, schedule_id, segment_start, part_name, operator_name, source)
SELECT NEW.id, CURRENT_TIMESTAMP(3), NEW.status, NEW.active_schedule_id, NEW.segment_start,
       NEW.active_part_name, NEW.assigned_operator, 'transition'
WHERE NOT (OLD.status <=> NEW.status)
   OR NOT (OLD.active_schedule_id <=> NEW.active_schedule_id)
   OR NOT (OLD.segment_start <=> NEW.segment_start)
   OR NOT (OLD.active_part_name <=> NEW.active_part_name)
   OR NOT (OLD.assigned_operator <=> NEW.assigned_operator);

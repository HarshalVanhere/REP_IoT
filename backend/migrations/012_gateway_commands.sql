-- Insert before physical execution. Existing rows are never re-executed.
CREATE TABLE IF NOT EXISTS gateway_command_receipts (
  command_id CHAR(36) NOT NULL PRIMARY KEY,
  machine_id VARCHAR(50) NOT NULL,
  command_kind VARCHAR(6) NOT NULL,
  outcome ENUM('executing','acknowledged','rejected','unknown') NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

// Once the migration exists, corrected pulses stay excluded even if v2 is later
// disabled. Legacy databases without the migration continue to work. Restart the
// backend after migration so the capability cache is refreshed.
const checks = new WeakMap();
export async function productionPulseFilter(db) {
  if (db.isMock) return '';
  if (!checks.has(db)) checks.set(db, db.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='pulses' AND COLUMN_NAME='correction_excluded'")
    .then(([rows]) => rows.length === 1 ? ' AND correction_excluded = FALSE' : '')
    .catch(error => { checks.delete(db); throw error; }));
  return checks.get(db);
}

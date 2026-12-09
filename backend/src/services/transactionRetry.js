// Retry only errors that MySQL reports before COMMIT has been attempted. A lost
// COMMIT response is ambiguous and must be resolved by a later idempotent replay.
export async function runTransaction(db, work, { attempts = 3, delayMs = 10 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const connection = await db.getConnection();
    let committing = false;
    try {
      await connection.beginTransaction();
      const result = await work(connection);
      committing = true;
      await connection.commit();
      return result;
    } catch (error) {
      let rolledBack = false;
      try { await connection.rollback(); rolledBack = true; } catch { /* preserve original failure */ }
      const retryable = error?.code === 'ER_LOCK_DEADLOCK' || error?.code === 'ER_LOCK_WAIT_TIMEOUT';
      if (committing || !rolledBack || !retryable || attempt + 1 >= attempts) throw error;
    } finally {
      connection.release();
    }
    await new Promise(resolve => setTimeout(resolve, delayMs * (attempt + 1)));
  }
}

import { logger } from '../utils/logger.js';

// Archive audit evidence independently of the permission to count production.
// Audit entries can prevent a count, but cannot authorize or change one.
export function clockIncidentHandler(db, ingest, env = process.env) {
  return async (req, res) => {
    if (env.NODE_ENV !== 'production' || env.IS_EDGE_GATEWAY !== 'false' ||
        !(env.SYNC_API_KEY || env.FLEET_PROFILE_DIR) || env.PULSE_V2_EVENT_INGEST_ENABLE !== 'true') {
      return res.status(403).json({ error: 'Clock incident sync unavailable' });
    }
    try {
      return res.json(await ingest(db, req.body));
    } catch (error) {
      logger.error('Clock incident sync failed:', error.message);
      return res.status(500).json({ error: 'Clock incident sync failed' });
    }
  };
}

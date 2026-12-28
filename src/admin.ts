import type { Express, Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { query } from './database.js';

const adminIds = new Set((process.env.ADMIN_UIDS || '').split(',').map(value => value.trim()).filter(Boolean));

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user?.authType !== 'firebase' || !adminIds.has(req.user.uid)) {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  next();
}

export function registerAdminRoutes(app: Express) {
  const analyticsReady = query(`CREATE TABLE IF NOT EXISTS analytics_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    event_name TEXT NOT NULL,
    route TEXT NOT NULL DEFAULT '',
    method TEXT NOT NULL DEFAULT '',
    status_code INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL
  )`);

  app.use('/api/v1', (req, res, next) => {
    const user = req.user;
    const path = req.path;
    if (!user || user.authType !== 'firebase' || path.startsWith('/admin/') || path === '/analytics/event') return next();
    res.on('finish', () => {
      void analyticsReady.then(() => query(
        'INSERT INTO analytics_events (id, user_id, event_name, route, method, status_code, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [randomUUID(), user.uid, 'api_request', path.slice(0, 240), req.method, res.statusCode, Date.now()]
      )).catch(error => console.error('Analytics event logging failed:', error));
    });
    next();
  });

  app.post('/api/v1/analytics/event', async (req, res, next) => {
    try {
      if (req.user?.authType !== 'firebase') return res.status(403).json({ error: 'Firebase login required' });
      const allowed = new Set(['workspace_opened', 'upload_started', 'upload_completed', 'download_started', 'dropbox_import_started']);
      const eventName = String(req.body?.event_name || '');
      if (!allowed.has(eventName)) return res.status(400).json({ error: 'Unsupported analytics event' });
      await analyticsReady;
      await query(
        'INSERT INTO analytics_events (id, user_id, event_name, route, method, status_code, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [randomUUID(), req.user.uid, eventName, '', 'EVENT', 200, Date.now()]
      );
      res.status(202).json({ recorded: true });
    } catch (error) { next(error); }
  });

  app.get('/api/v1/admin/analytics', requireAdmin, async (_req, res, next) => {
    try {
      await analyticsReady;
      const [storage, activity, users, errors, popular] = await Promise.all([
        query(`SELECT COUNT(*)::int AS file_count, COALESCE(SUM(size),0)::bigint AS storage_bytes,
          COUNT(*) FILTER (WHERE uploaded = TRUE)::int AS uploaded_count
          FROM files WHERE COALESCE(is_vault,FALSE) = FALSE`),
        query(`SELECT COUNT(*)::int AS requests, COUNT(DISTINCT user_id)::int AS active_users,
          COUNT(*) FILTER (WHERE created_at >= $1)::int AS requests_24h
          FROM analytics_events`, [Date.now() - 86400000]),
        query(`SELECT COUNT(DISTINCT user_id)::int AS known_users FROM (
          SELECT user_id FROM files WHERE COALESCE(is_vault,FALSE) = FALSE
          UNION SELECT user_id FROM api_keys
          UNION SELECT user_id FROM analytics_events
        ) known`),
        query(`SELECT COUNT(*)::int AS error_count FROM analytics_events WHERE status_code >= 400`),
        query(`SELECT event_name, COUNT(*)::int AS total FROM analytics_events
          WHERE created_at >= $1 GROUP BY event_name ORDER BY total DESC LIMIT 8`, [Date.now() - 7 * 86400000])
      ]);
      const recent = await query(`SELECT event_name, route, method, status_code, created_at
        FROM analytics_events ORDER BY created_at DESC LIMIT 30`);
      res.json({
        generated_at: Date.now(),
        storage: storage.rows[0],
        activity: activity.rows[0],
        users: users.rows[0],
        errors: errors.rows[0],
        popular_events: popular.rows,
        recent_events: recent.rows
      });
    } catch (error) { next(error); }
  });
}

import type { Express, Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { query } from './database.js';
import { Resend } from 'resend';
import express from 'express';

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

  app.get('/api/v1/admin/support/conversations', requireAdmin, async (_req, res, next) => {
    try {
      await supportReady;
      const result = await query(`SELECT c.id,c.sender_email,c.subject,c.status,c.created_at,c.updated_at,
        (SELECT text_body FROM support_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS preview
        FROM support_conversations c ORDER BY c.updated_at DESC LIMIT 200`);
      res.json({ conversations: result.rows });
    } catch (error) { next(error); }
  });
  app.get('/api/v1/admin/support/conversations/:id', requireAdmin, async (req, res, next) => {
    try {
      await supportReady;
      const conversation = await query('SELECT * FROM support_conversations WHERE id=$1', [req.params.id]);
      if (!conversation.rowCount) return res.status(404).json({ error: 'Conversation not found' });
      const messages = await query(`SELECT id,direction,from_email,to_email,subject,text_body,html_body,sent_by_uid,created_at
        FROM support_messages WHERE conversation_id=$1 ORDER BY created_at ASC`, [req.params.id]);
      res.json({ conversation: conversation.rows[0], messages: messages.rows });
    } catch (error) { next(error); }
  });
  app.post('/api/v1/admin/support/conversations/:id/reply', requireAdmin, async (req, res, next) => {
    try {
      await supportReady;
      const body = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!body || body.length > 20000) return res.status(400).json({ error: 'Reply must be between 1 and 20,000 characters' });
      const found = await query('SELECT * FROM support_conversations WHERE id=$1', [req.params.id]);
      const conversation = found.rows[0];
      if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
      const latest = await query(`SELECT message_id_header FROM support_messages
        WHERE conversation_id=$1 AND direction='inbound' AND message_id_header IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`, [req.params.id]);
      const headers: Record<string,string> = {};
      const parentId = latest.rows[0]?.message_id_header;
      if (parentId && parentId.startsWith('<') && parentId.endsWith('>')) {
        headers['In-Reply-To'] = parentId;
        headers['References'] = parentId;
      }
      const sent = await resend().emails.send({
        from: 'NexVault Support <support@nexvault.cc>',
        to: [conversation.sender_email],
        subject: /^re:/i.test(conversation.subject) ? conversation.subject : 'Re: ' + conversation.subject,
        text: body,
        headers
      });
      if (sent.error || !sent.data?.id) throw new Error(sent.error?.message || 'Resend could not send the reply');
      const now = Date.now();
      await query(`INSERT INTO support_messages
        (id,conversation_id,direction,from_email,to_email,subject,text_body,resend_email_id,sent_by_uid,created_at)
        VALUES ($1,$2,'outbound','support@nexvault.cc',$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), req.params.id, conversation.sender_email, conversation.subject, body, sent.data.id, req.user!.uid, now]);
      await query('UPDATE support_conversations SET updated_at=$1 WHERE id=$2', [now, req.params.id]);
      res.status(201).json({ sent: true });
    } catch (error) { next(error); }
  });
  app.patch('/api/v1/admin/support/conversations/:id', requireAdmin, async (req, res, next) => {
    try {
      await supportReady;
      const status = req.body?.status;
      if (!['open','closed','resolved'].includes(status)) return res.status(400).json({ error: 'Invalid conversation status' });
      const result = await query('UPDATE support_conversations SET status=$1,updated_at=$2 WHERE id=$3 RETURNING id,status', [status,Date.now(),req.params.id]);
      if (!result.rowCount) return res.status(404).json({ error: 'Conversation not found' });
      res.json({ conversation: result.rows[0] });
    } catch (error) { next(error); }
  });

}


const resend = () => {
  if (!process.env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is not configured');
  return new Resend(process.env.RESEND_API_KEY);
};
const supportReady = query(`CREATE TABLE IF NOT EXISTS support_conversations (
  id TEXT PRIMARY KEY,
  thread_key TEXT NOT NULL UNIQUE,
  sender_email TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '(no subject)',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','resolved')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS support_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  from_email TEXT NOT NULL,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  text_body TEXT NOT NULL DEFAULT '',
  html_body TEXT NOT NULL DEFAULT '',
  resend_email_id TEXT UNIQUE,
  message_id_header TEXT,
  sent_by_uid TEXT,
  created_at BIGINT NOT NULL
)`);

export function registerResendWebhook(app: Express) {
  app.post('/api/webhooks/resend', express.raw({ type: 'application/json' }), async (req, res) => {
    try {
      const secret = process.env.RESEND_WEBHOOK_SECRET;
      if (!secret || !process.env.RESEND_API_KEY) return res.status(503).json({ error: 'Resend webhook is not configured' });
      const client = resend();
      const event = client.webhooks.verify({
        payload: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '',
        headers: {
          'svix-id': req.header('svix-id') || '',
          'svix-timestamp': req.header('svix-timestamp') || '',
          'svix-signature': req.header('svix-signature') || ''
        },
        webhookSecret: secret
      });
      if (event.type !== 'email.received') return res.json({ received: true, ignored: true });
      const meta = event.data as { email_id?: string; from?: string; to?: string[]; subject?: string; message_id?: string };
      if (!meta.email_id || !meta.from || !(meta.to || []).some(x => x.toLowerCase() === 'support@nexvault.cc')) {
        return res.json({ received: true, ignored: true });
      }
      await supportReady;
      const received = await client.emails.receiving.get(meta.email_id);
      if (received.error || !received.data) throw new Error(received.error?.message || 'Could not retrieve received email');
      const email = received.data as any;
      const sender = String(email.from || meta.from).trim();
      const subject = String(email.subject || meta.subject || '(no subject)').slice(0, 500);
      const threadKey = (sender + '|' + subject.toLowerCase().replace(/^re:\\s*/i, '').trim()).toLowerCase();
      const now = Date.now();
      const conversationId = randomUUID();
      const inserted = await query(
        `INSERT INTO support_conversations (id,thread_key,sender_email,subject,status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'open',$5,$5)
         ON CONFLICT (thread_key) DO UPDATE SET updated_at=EXCLUDED.updated_at
         RETURNING id`,
        [conversationId, threadKey, sender, subject, now]
      );
      const id = inserted.rows[0].id as string;
      await query(
        `INSERT INTO support_messages (id,conversation_id,direction,from_email,to_email,subject,text_body,html_body,resend_email_id,message_id_header,created_at)
         VALUES ($1,$2,'inbound',$3,'support@nexvault.cc',$4,$5,$6,$7,$8,$9)
         ON CONFLICT (resend_email_id) DO NOTHING`,
        [randomUUID(), id, sender, subject, String(email.text || ''), String(email.html || ''), meta.email_id, String(email.message_id || meta.message_id || ''), now]
      );
      await query("UPDATE support_conversations SET updated_at=$1,status='open' WHERE id=$2", [now,id]);
      res.json({ received: true });
    } catch (error) {
      console.error('Resend inbound webhook failed:', error);
      res.status(400).json({ error: 'Webhook verification or processing failed' });
    }
  });
}

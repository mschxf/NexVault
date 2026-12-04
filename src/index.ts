import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { randomUUID, createHash } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { Readable } from 'node:stream';
import { query, pool } from './database.js';
import { requireAuth, hasPermission } from './auth.js';
import { uploadObject, getObject, deleteObject } from './b2.js';

const app = express();
const port = Number(process.env.PORT || 3000);
const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',').map(value => value.trim()).filter(Boolean);

app.disable('x-powered-by');
app.use(cors({
  origin(origin, callback) {
    // Native desktop clients generally do not send an Origin header.
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Origin not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type'],
  maxAge: 86400
}));
app.use(express.json({ limit: '1mb' }));

const jsonError = (res: Response, status: number, error: string) => res.status(status).json({ error });
const keyHash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

app.get('/health', (_req, res) => res.json({ status: 'online', service: 'NexVault API' }));

// Public files are streamed through this API; no B2 URL or credential is exposed.
app.get('/api/v1/public/:id', async (req, res, next) => {
  try {
    const result = await query<{
      object_key: string; name: string; content_type: string; size: string; uploaded: boolean;
    }>(
      'SELECT object_key, name, content_type, size, uploaded FROM files WHERE id = $1 AND is_public = TRUE LIMIT 1',
      [req.params.id]
    );
    const file = result.rows[0];
    if (!file || !file.uploaded) return jsonError(res, 404, 'File not found');
    await streamDownload(file, res);
  } catch (error) { next(error); }
});

app.use('/api/v1', requireAuth);

app.get('/api/v1/account', (req, res) => {
  res.json({ uid: req.user!.uid, authentication: req.user!.authType });
});

app.post('/api/v1/keys', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') return jsonError(res, 403, 'Firebase login required');
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : 'My API key';
    if (!name || name.length > 64) {
      return jsonError(res, 400, 'Key name must be between 1 and 64 characters');
    }

    const requested = Array.isArray(req.body?.permissions) ? req.body.permissions : ['files:read'];
    const permissions = [...new Set(requested.filter((p: unknown) => p === 'files:read' || p === 'files:write'))];
    if (permissions.length === 0) return jsonError(res, 400, 'At least one valid permission is required');

    const rawDays = req.body?.expires_in_days;
    let expiresAt: number | null = null;
    if (rawDays !== undefined && rawDays !== null && rawDays !== '') {
      const days = Number(rawDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        return jsonError(res, 400, 'expires_in_days must be an integer from 1 to 365');
      }
      expiresAt = Date.now() + days * 86_400_000;
    }

    const id = randomUUID();
    const apiKey = `nv_${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
    await query(
      `INSERT INTO api_keys (id, user_id, name, key_hash, permissions, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [id, req.user!.uid, name, keyHash(apiKey), JSON.stringify(permissions), expiresAt, Date.now()]
    );
    res.status(201).json({
      id, name, api_key: apiKey, permissions, expires_at: expiresAt,
      warning: 'Save this key now. It cannot be displayed again.'
    });
  } catch (error) { next(error); }
});


// List API keys for the authenticated Firebase account.
// API keys themselves are never stored in plaintext or returned by this endpoint.
app.get('/api/v1/keys', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') {
      return jsonError(res, 403, 'Firebase login required');
    }

    const result = await query(
      `SELECT id, name, permissions, expires_at, created_at, revoked
       FROM api_keys
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [req.user!.uid]
    );

    res.json({ keys: result.rows });
  } catch (error) {
    next(error);
  }
});

// Rename one of the authenticated user's API keys.
app.patch('/api/v1/keys/:id', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') {
      return jsonError(res, 403, 'Firebase login required');
    }

    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 64) {
      return jsonError(res, 400, 'Key name must be between 1 and 64 characters');
    }

    const result = await query(
      `UPDATE api_keys
       SET name = $1
       WHERE id = $2 AND user_id = $3
       RETURNING id, name`,
      [name.trim(), req.params.id, req.user!.uid]
    );

    if (result.rows.length === 0) {
      return jsonError(res, 404, 'API key not found');
    }

    res.json({ success: true, key: result.rows[0] });
  } catch (error) {
    next(error);
  }
});

// Revoke one of the authenticated user's API keys.
// Ownership is checked in the UPDATE so another user's key cannot be revoked.
app.delete('/api/v1/keys/:id', async (req, res, next) => {
  try {
    if (req.user!.authType !== 'firebase') {
      return jsonError(res, 403, 'Firebase login required');
    }

    const result = await query(
      `UPDATE api_keys
       SET revoked = TRUE
       WHERE id = $1 AND user_id = $2 AND revoked = FALSE
       RETURNING id`,
      [req.params.id, req.user!.uid]
    );

    if (result.rowCount === 0) {
      return jsonError(res, 404, 'API key not found');
    }

    res.json({ success: true, message: 'API key revoked' });
  } catch (error) {
    next(error);
  }
});

app.get('/api/v1/files', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:read')) return jsonError(res, 403, 'Forbidden');
    const result = await query(
      `SELECT id, name, content_type, size, is_public, created_at, uploaded
       FROM files WHERE user_id = $1 ORDER BY created_at DESC`,
      [req.user!.uid]
    );
    res.json({ files: result.rows });
  } catch (error) { next(error); }
});

// Step 1: create metadata. Step 2: PUT raw bytes to the returned upload_endpoint.
app.post('/api/v1/uploads', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:write')) return jsonError(res, 403, 'Forbidden');
    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 255) {
      return jsonError(res, 400, 'Invalid file name');
    }
    const size = Number(req.body?.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > 5_000_000_000) {
      return jsonError(res, 400, 'Invalid file size (maximum 5 GB per upload)');
    }
    const id = randomUUID();
    const objectKey = `${req.user!.uid}/${id}`;
    const contentType = typeof req.body?.content_type === 'string'
      ? req.body.content_type.slice(0, 150)
      : 'application/octet-stream';
    const isPublic = req.body?.is_public === true;

    await query(
      `INSERT INTO files (id, user_id, name, object_key, content_type, size, is_public, created_at, uploaded)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE)`,
      [id, req.user!.uid, name.trim(), objectKey, contentType, size, isPublic, Date.now()]
    );
    res.status(201).json({
      file_id: id,
      upload_endpoint: `/api/v1/files/${id}/content`,
      method: 'PUT',
      send_as: 'raw binary request body'
    });
  } catch (error) { next(error); }
});

// Stream the raw HTTP request body to B2. Do not add express.raw/json middleware here.
app.put('/api/v1/files/:id/content', async (req, res, next) => {
  let objectKey: string | undefined;
  try {
    if (!hasPermission(req, 'files:write')) return jsonError(res, 403, 'Forbidden');
    const result = await query<{
      id: string; object_key: string; size: string; content_type: string; uploaded: boolean;
    }>(
      'SELECT id, object_key, size, content_type, uploaded FROM files WHERE id = $1 AND user_id = $2 LIMIT 1',
      [req.params.id, req.user!.uid]
    );
    const file = result.rows[0];
    if (!file) return jsonError(res, 404, 'File not found');
    if (file.uploaded) return jsonError(res, 409, 'File has already been uploaded');
    const contentLength = Number(req.header('content-length'));
    if (!Number.isSafeInteger(contentLength) || contentLength !== Number(file.size)) {
      return jsonError(res, 411, 'Content-Length must match the size declared when creating the upload');
    }
    objectKey = file.object_key;
    await uploadObject(objectKey, req as unknown as Readable, contentLength, file.content_type);
    await query('UPDATE files SET uploaded = TRUE WHERE id = $1 AND user_id = $2', [file.id, req.user!.uid]);
    res.status(200).json({ file_id: file.id, uploaded: true });
  } catch (error) {
    if (objectKey) {
      try { await deleteObject(objectKey); } catch (cleanupError) { console.error('B2 cleanup failed:', cleanupError); }
    }
    next(error);
  }
});

app.get('/api/v1/files/:id/download', async (req, res, next) => {
  try {
    if (!hasPermission(req, 'files:read')) return jsonError(res, 403, 'Forbidden');
    const result = await query<{
      object_key: string; name: string; content_type: string; size: string; uploaded: boolean;
    }>(
      'SELECT object_key, name, content_type, size, uploaded FROM files WHERE id = $1 AND user_id = $2 LIMIT 1',
      [req.params.id, req.user!.uid]
    );
    const file = result.rows[0];
    if (!file || !file.uploaded) return jsonError(res, 404, 'File not found');
    await streamDownload(file, res);
  } catch (error) { next(error); }
});

async function streamDownload(
  file: { object_key: string; name: string; content_type: string; size: string },
  res: Response
) {
  const object = await getObject(file.object_key);
  if (!object.Body) throw new Error('B2 returned an empty file body');
  res.status(200);
  res.setHeader('Content-Type', file.content_type || object.ContentType || 'application/octet-stream');
  res.setHeader('Content-Length', String(object.ContentLength ?? file.size));
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  (object.Body as Readable).on('error', error => res.destroy(error)).pipe(res);
}

app.use((_req, res) => jsonError(res, 404, 'Route not found'));
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('NexVault API error:', error);
  if (res.headersSent) { res.destroy(); return; }
  res.status(500).json({ error: 'Internal server error' });
});

const server = app.listen(port, () => console.log(`NexVault API listening on port ${port}`));

async function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

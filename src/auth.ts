import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createHash } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { query } from './database.js';

export type AuthUser = {
  uid: string;
  authType: 'firebase' | 'api_key';
  permissions: string[];
};

declare global {
  namespace Express {
    interface Request { user?: AuthUser }
  }
}

const firebaseProjectId = process.env.FIREBASE_PROJECT_ID;
const firebaseJwks = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

function hashKey(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function authenticateBearer(token: string): Promise<AuthUser | null> {
  if (token.startsWith('nv_')) {
    const result = await query<{
      user_id: string;
      permissions: string[];
      expires_at: string | number | null;
      revoked: boolean;
    }>(
      'SELECT user_id, permissions, expires_at, revoked FROM api_keys WHERE key_hash = $1 LIMIT 1',
      [hashKey(token)]
    );
    const key = result.rows[0];
    if (!key || key.revoked) return null;
    if (key.expires_at !== null && Number(key.expires_at) < Date.now()) return null;
    return {
      uid: key.user_id,
      authType: 'api_key',
      permissions: Array.isArray(key.permissions) ? key.permissions : []
    };
  }

  if (!firebaseProjectId) throw new Error('FIREBASE_PROJECT_ID is required');
  try {
    const { payload } = await jwtVerify(token, firebaseJwks, {
      issuer: `https://securetoken.google.com/${firebaseProjectId}`,
      audience: firebaseProjectId,
      algorithms: ['RS256'],
      clockTolerance: 5
    });
    const uid = typeof payload.sub === 'string' ? payload.sub : '';
    if (!uid || payload.user_id !== uid) return null;
    return {
      uid,
      authType: 'firebase',
      permissions: ['files:read', 'files:write', 'keys:manage']
    };
  } catch {
    return null;
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const user = await authenticateBearer(header.slice(7).trim());
    if (!user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

export function hasPermission(req: Request, permission: string): boolean {
  return Boolean(req.user?.permissions.includes(permission));
}

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Env, Variables } from './types';
import { readAuthMiddleware, writeAuthMiddleware } from './middleware/auth';
import { d1SessionMiddleware } from './middleware/d1-session';
import { requestIdMiddleware } from './middleware/request-id';
import filesRoutes from './routes/files';
import downloadRoute from './routes/download';
import downloadsRoutes from './routes/downloads';
import analyticsRoutes from './routes/analytics';
import { anonymizeDownloads, cleanupOldDownloads, isMissingColumnError } from './db/downloads';
import type { AnonymizeResult } from './db/downloads';
import { Errors } from './errors';
import { getIpHashSecret, hashIp } from './ip-hash';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Global error handler - always return JSON
app.onError((err, c) => {
  const requestId = c.get('requestId');
  console.error(`[${requestId}] Error:`, err);

  if (err.message?.includes('JSON')) {
    return c.json(Errors.INVALID_JSON, 400);
  }
  return c.json(Errors.INTERNAL_ERROR, 500);
});

// 404 handler - always return JSON
app.notFound((c) => {
  return c.json(Errors.NOT_FOUND, 404);
});

// Request ID middleware (first, so all requests get an ID)
app.use('*', requestIdMiddleware);

// CORS configuration
app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'X-D1-Bookmark'],
  exposeHeaders: ['X-Request-ID', 'X-D1-Bookmark'],
  maxAge: 86400,
}));

// Health check (no auth required)
app.get('/health', (c) => c.json({ status: 'ok' }));

// Read auth for GET requests (public if R2INDEX_READ_TOKEN is not set)
app.on('GET', '/*', readAuthMiddleware);

// Write auth for mutating requests (always requires R2INDEX_WRITE_TOKEN)
app.on(['POST', 'PUT', 'DELETE'], '/*', writeAuthMiddleware);

// D1 session middleware (after auth, before routes)
app.use('/*', d1SessionMiddleware);

// Mount routes
app.route('/files', filesRoutes);
app.route('/download', downloadRoute);
app.route('/downloads', downloadsRoutes);
app.route('/analytics', analyticsRoutes);

// Maintenance: cleanup old downloads (respects DOWNLOADS_RETENTION_DAYS, default 365)
app.post('/maintenance/cleanup-downloads', async (c) => {
  const retentionDays = parseInt(c.env.DOWNLOADS_RETENTION_DAYS || '365', 10);

  if (retentionDays <= 0) {
    return c.json({ error: 'DOWNLOADS_RETENTION_DAYS must be positive' }, 400);
  }

  const deleted = await cleanupOldDownloads(c.get('db'), retentionDays);
  return c.json({ deleted_count: deleted, retention_days: retentionDays });
});

/**
 * DOWNLOADS_IP_RETENTION_DAYS as a number of days: null when unset, so no
 * address is removed; undefined when it is not a whole number of days.
 */
function parseIpRetentionDays(value: string | undefined): number | null | undefined {
  if (value === undefined || value === '') return null;
  return /^\d{1,5}$/.test(value) ? parseInt(value, 10) : undefined;
}

// Maintenance: give every download the keyed hash of its IP address, and remove
// the address from downloads older than DOWNLOADS_IP_RETENTION_DAYS
app.post('/maintenance/anonymize-downloads', async (c) => {
  const secret = getIpHashSecret(c.env);
  if (secret === null) {
    return c.json({ error: 'IP_HASH_SECRET must be set to anonymize downloads' }, 400);
  }

  const retentionDays = parseIpRetentionDays(c.env.DOWNLOADS_IP_RETENTION_DAYS);
  if (retentionDays === undefined) {
    return c.json({ error: 'DOWNLOADS_IP_RETENTION_DAYS must be a whole number of days' }, 400);
  }

  try {
    const result = await anonymizeDownloads(c.get('db'), (ip) => hashIp(secret, ip), retentionDays);
    return c.json({ ...result, ip_retention_days: retentionDays });
  } catch (error) {
    if (!isMissingColumnError(error)) throw error;
    return c.json({ error: 'file_downloads has no ip_hash column: apply migration 0004 first' }, 409);
  }
});

export interface MaintenanceResult {
  /** Present when the deployment hashes IP addresses. */
  anonymized?: AnonymizeResult & { ip_retention_days: number | null };
  /** Present when DOWNLOADS_RETENTION_DAYS is set. */
  cleaned?: { deleted_count: number; retention_days: number };
}

/**
 * The periodic maintenance of a deployment, for its `scheduled` handler:
 *
 *   import app, { runMaintenance } from '@elaunira/r2index';
 *   export default {
 *     fetch: app.fetch,
 *     scheduled: (_event, env, ctx) => ctx.waitUntil(runMaintenance(env)),
 *   };
 *
 * With IP_HASH_SECRET, downloads get the hash of their IP address and lose the
 * address after DOWNLOADS_IP_RETENTION_DAYS. With DOWNLOADS_RETENTION_DAYS,
 * downloads older than that are deleted; unlike the cleanup endpoint, nothing
 * is deleted when the variable is not set.
 */
export async function runMaintenance(env: Env): Promise<MaintenanceResult> {
  const result: MaintenanceResult = {};

  const secret = getIpHashSecret(env);
  const ipRetentionDays = parseIpRetentionDays(env.DOWNLOADS_IP_RETENTION_DAYS);
  if (secret !== null && ipRetentionDays !== undefined) {
    const anonymized = await anonymizeDownloads(env.D1, (ip) => hashIp(secret, ip), ipRetentionDays);
    result.anonymized = { ...anonymized, ip_retention_days: ipRetentionDays };
  } else if (secret !== null) {
    console.error('DOWNLOADS_IP_RETENTION_DAYS must be a whole number of days; downloads were not anonymized');
  }

  if (env.DOWNLOADS_RETENTION_DAYS) {
    const retentionDays = parseInt(env.DOWNLOADS_RETENTION_DAYS, 10);
    if (retentionDays > 0) {
      const deleted = await cleanupOldDownloads(env.D1, retentionDays);
      result.cleaned = { deleted_count: deleted, retention_days: retentionDays };
    } else {
      console.error('DOWNLOADS_RETENTION_DAYS must be positive; no download was deleted');
    }
  }

  console.log('r2index maintenance', JSON.stringify(result));
  return result;
}

export default app;

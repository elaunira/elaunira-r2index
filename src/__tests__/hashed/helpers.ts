import { env, SELF } from 'cloudflare:test';
import { expect } from 'vitest';

export const READ_TOKEN = 'test-read-token';
export const WRITE_TOKEN = 'test-write-token';
export const SECRET = 'test-ip-hash-secret';

export const BUCKET = 'r2index-e2e-tests';
export const REMOTE_PATH = '/osm/planet/pbf';
export const REMOTE_FILENAME = 'planet-latest.osm.pbf';
export const REMOTE_VERSION = 'v1';
export const R2_KEY = 'osm/planet/pbf/v1/planet-latest.osm.pbf';
export const CONTENT = '0123456789abcdefghij';

export const DAY_MS = 86400000;

export const DOWNLOAD_URL =
  `http://localhost/download?bucket=${BUCKET}&remote_path=${encodeURIComponent(REMOTE_PATH)}` +
  `&remote_filename=${REMOTE_FILENAME}&remote_version=${REMOTE_VERSION}`;

export const readHeaders = { Authorization: `Bearer ${READ_TOKEN}` };
export const writeHeaders = { Authorization: `Bearer ${WRITE_TOKEN}`, 'Content-Type': 'application/json' };

/** Empties the tables and publishes one 20-byte file; returns its ID. */
export async function resetWithOneFile(): Promise<string> {
  await env.D1.prepare('DELETE FROM file_downloads').run();
  await env.D1.prepare('DELETE FROM file_tags').run();
  await env.D1.prepare('DELETE FROM files').run();

  const created = await SELF.fetch('http://localhost/files', {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({
      bucket: BUCKET,
      category: 'openstreetmap',
      entity: 'planet-pbf',
      extension: 'pbf',
      media_type: 'application/x-protobuf',
      remote_path: REMOTE_PATH,
      remote_filename: REMOTE_FILENAME,
      remote_version: REMOTE_VERSION,
      size: CONTENT.length,
    }),
  });
  expect(created.status).toBe(201);
  await (env.R2INDEX_E2E_TESTS as R2Bucket).put(R2_KEY, CONTENT);
  return ((await created.json()) as { id: string }).id;
}

export async function fetchAll(
  init: { range?: string; client?: string; ip?: string; userAgent?: string; country?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...readHeaders };
  if (init.range) headers.Range = init.range;
  if (init.ip) headers['X-Forwarded-For'] = init.ip;
  if (init.country) headers['X-Forwarded-Country'] = init.country;
  if (init.userAgent) headers['X-Forwarded-User-Agent'] = init.userAgent;
  const url = new URL(DOWNLOAD_URL);
  if (init.client) url.searchParams.set('client', init.client);
  const response = await SELF.fetch(url.toString(), { headers });
  await response.arrayBuffer();
  return response;
}

export interface StoredDownload {
  ip_address: string;
  ip_hash: string | null;
}

export async function storedDownloads(): Promise<StoredDownload[]> {
  const result = await env.D1.prepare(
    'SELECT ip_address, ip_hash FROM file_downloads ORDER BY downloaded_at, rowid'
  ).all<StoredDownload>();
  return result.results;
}

export async function countDownloads(): Promise<number> {
  const row = await env.D1.prepare('SELECT COUNT(*) AS n FROM file_downloads').first<{ n: number }>();
  return row?.n ?? 0;
}

let sequence = 0;

/**
 * Inserts a download as a release before IP hashing wrote it: with its address
 * and no hash. `ageDays` moves it back in time. Rows start a minute in the past
 * and each call is one millisecond later than the previous one: rows of the
 * same age keep their insertion order however fast they are written, and none
 * is dated in the future.
 */
export async function insertUnhashed(
  ip: string,
  options: { ageDays?: number; userAgent?: string; client?: string | null; filename?: string } = {},
): Promise<void> {
  const at = Date.now() - (options.ageDays ?? 0) * DAY_MS - 60_000 + ++sequence;
  const date = new Date(at);
  await env.D1.prepare(`
    INSERT INTO file_downloads (id, bucket, remote_path, remote_filename, remote_version, ip_address, user_agent,
                                downloaded_at, hour_bucket, day_bucket, month_bucket, client, partial, bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 20)
  `).bind(
    crypto.randomUUID(),
    BUCKET,
    REMOTE_PATH,
    options.filename ?? REMOTE_FILENAME,
    REMOTE_VERSION,
    ip,
    options.userAgent ?? 'curl/8.5.0',
    at,
    Math.floor(at / 3600000) * 3600000,
    Math.floor(at / DAY_MS) * DAY_MS,
    date.getUTCFullYear() * 100 + (date.getUTCMonth() + 1),
    options.client ?? null,
  ).run();
}

export async function anonymize(): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await SELF.fetch('http://localhost/maintenance/anonymize-downloads', {
    method: 'POST',
    headers: writeHeaders,
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

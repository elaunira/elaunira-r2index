import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { setupDatabase } from './setup';

// The library was upgraded before migration 0005 was applied: the country
// column does not exist yet. A request that reports a country must still be
// served and recorded, with everything the schema does have.

const READ_TOKEN = 'test-read-token';
const WRITE_TOKEN = 'test-write-token';

const BUCKET = 'r2index-e2e-tests';
const REMOTE_PATH = '/osm/planet/pbf';
const REMOTE_FILENAME = 'planet-latest.osm.pbf';
const REMOTE_VERSION = 'v1';
const R2_KEY = 'osm/planet/pbf/v1/planet-latest.osm.pbf';
const CONTENT = '0123456789abcdefghij';
const IP = '203.0.113.7';

const DOWNLOAD_URL =
  `http://localhost/download?bucket=${BUCKET}&remote_path=${encodeURIComponent(REMOTE_PATH)}` +
  `&remote_filename=${REMOTE_FILENAME}&remote_version=${REMOTE_VERSION}`;

const readHeaders = { Authorization: `Bearer ${READ_TOKEN}` };
const writeHeaders = { Authorization: `Bearer ${WRITE_TOKEN}`, 'Content-Type': 'application/json' };

async function fetchAll(init: { range?: string; client?: string; ip?: string; country?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...readHeaders };
  if (init.range) headers.Range = init.range;
  if (init.ip) headers['X-Forwarded-For'] = init.ip;
  if (init.country) headers['X-Forwarded-Country'] = init.country;
  const url = new URL(DOWNLOAD_URL);
  if (init.client) url.searchParams.set('client', init.client);
  const response = await SELF.fetch(url.toString(), { headers });
  await response.arrayBuffer();
  return response;
}

const period = () => {
  const now = Date.now();
  return `start=${now - 86400000}&end=${now + 86400000}`;
};

beforeAll(async () => {
  await setupDatabase({ upTo: 4 });
});

beforeEach(async () => {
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
});

describe('database at migration 0004: no country column', () => {
  it('really lacks the country column', async () => {
    const columns = await env.D1.prepare('PRAGMA table_info(file_downloads)').all<{ name: string }>();
    const names = columns.results.map((column) => column.name);
    expect(names).toContain('ip_hash');
    expect(names).not.toContain('country');
  });

  it('serves and records a download that reports a country', async () => {
    const response = await fetchAll({ ip: IP, client: 'osm-bypass-web', country: 'FR', range: 'bytes=0-4' });
    expect(response.status).toBe(206);
    const row = await env.D1.prepare('SELECT ip_address, client, partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, client: 'osm-bypass-web', partial: 1, bytes: 5 });
  });

  it('still de-duplicates within a window', async () => {
    await Promise.all(Array.from({ length: 6 }, () => fetchAll({ client: 'test-window-1', ip: IP, country: 'FR' })));
    const count = await env.D1.prepare('SELECT COUNT(*) AS n FROM file_downloads').first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it('records an explicit download that names a country, without it', async () => {
    const response = await SELF.fetch('http://localhost/downloads', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({
        bucket: BUCKET,
        remote_path: REMOTE_PATH,
        remote_filename: REMOTE_FILENAME,
        remote_version: REMOTE_VERSION,
        ip_address: IP,
        client: 'pipeline',
        country: 'DE',
      }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ client: 'pipeline', country: null });
  });

  it('answers the analytics endpoints that do not ask for the country', async () => {
    await fetchAll({ ip: IP, client: 'rclone', country: 'FR' });
    for (const path of ['summary', 'timeseries', 'timeseries?group_by=client', 'clients', 'user-agents', 'top-files']) {
      const separator = path.includes('?') ? '&' : '?';
      const response = await SELF.fetch(`http://localhost/analytics/${path}${separator}${period()}`, { headers: readHeaders });
      expect(response.status, path).toBe(200);
    }
    const summary = await SELF.fetch(`http://localhost/analytics/summary?${period()}&client=rclone`, { headers: readHeaders });
    expect(await summary.json()).toMatchObject({ total_downloads: 1, unique_downloads: 1 });
  });
});

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { setupDatabase } from './setup';

// A deployment that does not hash IP addresses has no use for migration 0004.
// On a database that stopped at 0003 it must behave exactly as before: nothing
// it runs may name the ip_hash column.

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

let fileId: string;

async function fetchAll(init: { range?: string; client?: string; ip?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...readHeaders };
  if (init.range) headers.Range = init.range;
  if (init.ip) headers['X-Forwarded-For'] = init.ip;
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

async function analytics(path: string, query = ''): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await SELF.fetch(`http://localhost/analytics/${path}?${period()}${query}`, { headers: readHeaders });
  return { status: response.status, data: (await response.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  await setupDatabase({ upTo: 3 });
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
  fileId = ((await created.json()) as { id: string }).id;
  await (env.R2INDEX_E2E_TESTS as R2Bucket).put(R2_KEY, CONTENT);
});

describe('database at migration 0003, IP hashing not configured', () => {
  it('has the 0003 columns and not ip_hash', async () => {
    const columns = await env.D1.prepare('PRAGMA table_info(file_downloads)').all<{ name: string }>();
    const names = columns.results.map((column) => column.name);
    expect(names).toEqual(expect.arrayContaining(['client', 'partial', 'bytes']));
    expect(names).not.toContain('ip_hash');
  });

  it('records downloads with their client, partial flag and bytes', async () => {
    await fetchAll({ ip: IP, client: 'osm-bypass-web', range: 'bytes=0-4' });
    await fetchAll({ ip: IP });
    const rows = await env.D1.prepare('SELECT ip_address, client, partial, bytes FROM file_downloads ORDER BY partial DESC').all();
    expect(rows.results).toEqual([
      { ip_address: IP, client: 'osm-bypass-web', partial: 1, bytes: 5 },
      { ip_address: IP, client: null, partial: 0, bytes: 20 },
    ]);
  });

  it('records a download that reports a country, with its client, partial flag and bytes', async () => {
    const response = await SELF.fetch(`${DOWNLOAD_URL}&client=osm-bypass-web`, {
      headers: { ...readHeaders, 'X-Forwarded-Country': 'FR', 'X-Forwarded-For': IP, Range: 'bytes=0-4' },
    });
    expect(response.status).toBe(206);
    await response.arrayBuffer();
    const row = await env.D1.prepare('SELECT ip_address, client, partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, client: 'osm-bypass-web', partial: 1, bytes: 5 });
  });

  it('de-duplicates within a window, also for concurrent requests', async () => {
    await Promise.all(Array.from({ length: 6 }, () => fetchAll({ client: 'test-window-1', ip: IP })));
    await fetchAll({ client: 'test-window-1', ip: IP });
    const count = await env.D1.prepare('SELECT COUNT(*) AS n FROM file_downloads').first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it('applies the first-chunk size', async () => {
    await fetchAll({ client: 'test-chunk-1', range: 'bytes=0-9' });
    const row = await env.D1.prepare('SELECT partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ partial: 0, bytes: 10 });
  });

  it('records explicit downloads', async () => {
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
        bytes: 20,
      }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ client: 'pipeline', partial: false, bytes: 20 });
  });

  it('answers every analytics endpoint, unique counts included', async () => {
    await fetchAll({ ip: IP, client: 'rclone' });
    await fetchAll({ ip: '203.0.113.8', client: 'rclone' });
    await fetchAll({ ip: IP, client: 'osm-bypass-web', range: 'bytes=0-4' });

    expect(await analytics('summary')).toMatchObject({ status: 200, data: { total_downloads: 3, unique_downloads: 2 } });
    expect(await analytics('summary', '&partial=true')).toMatchObject({ status: 200, data: { total_downloads: 1 } });
    expect(await analytics('clients')).toMatchObject({
      status: 200,
      data: { clients: [{ client: 'rclone', downloads: 2, unique_ips: 2 }, { client: 'osm-bypass-web', downloads: 1, unique_ips: 1 }] },
    });
    expect((await analytics('timeseries')).status).toBe(200);
    expect(await analytics('timeseries', '&group_by=client')).toMatchObject({ status: 200, data: { group_by: 'client' } });
    expect((await analytics('user-agents')).status).toBe(200);
    expect(await analytics('top-files')).toMatchObject({ status: 200, data: { files: [{ downloads: 3, unique_downloads: 2 }] } });
    expect(await analytics('by-ip', `&ip=${IP}`)).toMatchObject({ status: 200, data: { total: 2 } });
    expect(await analytics(`file/${fileId}/downloads`)).toMatchObject({ status: 200, data: { total_downloads: 3 } });
  });

  it('still cleans up old downloads', async () => {
    await fetchAll({ ip: IP });
    const response = await SELF.fetch('http://localhost/maintenance/cleanup-downloads', { method: 'POST', headers: writeHeaders });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ deleted_count: 0 });
  });
});

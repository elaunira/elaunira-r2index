import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { setupDatabase } from './setup';

// A deployment that upgrades the library before running migration 0003 has a
// file_downloads table without the client, partial and bytes columns. Downloads
// must still be served and recorded, and the endpoints that existed before must
// answer as they did.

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

async function fetchAll(init: { range?: string; client?: string; ip?: string; userAgent?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...readHeaders };
  if (init.range) headers.Range = init.range;
  if (init.ip) headers['X-Forwarded-For'] = init.ip;
  if (init.userAgent) headers['X-Forwarded-User-Agent'] = init.userAgent;
  const url = new URL(DOWNLOAD_URL);
  if (init.client) url.searchParams.set('client', init.client);
  const response = await SELF.fetch(url.toString(), { headers });
  await response.arrayBuffer();
  return response;
}

async function countDownloads(): Promise<number> {
  const row = await env.D1.prepare('SELECT COUNT(*) AS n FROM file_downloads').first<{ n: number }>();
  return row?.n ?? 0;
}

const period = () => {
  const now = Date.now();
  return `start=${now - 86400000}&end=${now + 86400000}`;
};

beforeAll(async () => {
  await setupDatabase({ upTo: 2 });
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
  fileId = ((await created.json()) as { id: string }).id;

  await (env.R2INDEX_E2E_TESTS as R2Bucket).put(R2_KEY, CONTENT);
});

describe('database without migration 0003', () => {
  it('really lacks the columns the migration adds', async () => {
    const columns = await env.D1.prepare('PRAGMA table_info(file_downloads)').all<{ name: string }>();
    const names = columns.results.map((column) => column.name);
    expect(names).toContain('user_agent');
    expect(names).not.toContain('client');
    expect(names).not.toContain('partial');
    expect(names).not.toContain('bytes');
  });

  it('serves and records a full download', async () => {
    const response = await SELF.fetch(DOWNLOAD_URL, { headers: readHeaders });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CONTENT);
    expect(await countDownloads()).toBe(1);
  });

  it('keeps the built-in rule for ranges', async () => {
    const first = await fetchAll({ range: 'bytes=0-4' });
    expect(first.status).toBe(206);
    await fetchAll({ range: 'bytes=5-9' });
    await fetchAll({ range: 'bytes=-5' });
    expect(await countDownloads()).toBe(1);
  });

  it('records the IP and User-Agent as before', async () => {
    await fetchAll({ ip: IP, userAgent: 'curl/8.5.0' });
    const row = await env.D1.prepare('SELECT ip_address, user_agent FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, user_agent: 'curl/8.5.0' });
  });

  it('serves and records a download that sends a client parameter', async () => {
    const response = await fetchAll({ client: 'osm-bypass-web' });
    expect(response.status).toBe(200);
    expect(await countDownloads()).toBe(1);
  });

  it('serves and records a download that reports a country', async () => {
    const response = await SELF.fetch(DOWNLOAD_URL, { headers: { ...readHeaders, 'X-Forwarded-Country': 'FR', 'X-Forwarded-For': IP } });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(await env.D1.prepare('SELECT ip_address FROM file_downloads').first()).toEqual({ ip_address: IP });
  });

  it('still applies counting rules', async () => {
    await fetchAll({ client: 'test-none-1' });
    expect(await countDownloads()).toBe(0);
    await fetchAll({ client: 'test-every-1', range: 'bytes=5-9' });
    await fetchAll({ client: 'test-every-1', range: 'bytes=10-14' });
    expect(await countDownloads()).toBe(2);
  });

  it('still de-duplicates within a window', async () => {
    await fetchAll({ client: 'test-window-1', ip: IP });
    await fetchAll({ client: 'test-window-1', ip: IP });
    await Promise.all(Array.from({ length: 6 }, () => fetchAll({ client: 'test-window-1', ip: IP })));
    expect(await countDownloads()).toBe(1);
    await fetchAll({ client: 'test-window-1', ip: '203.0.113.8' });
    expect(await countDownloads()).toBe(2);
  });

  it('records explicit downloads through POST /downloads', async () => {
    const response = await SELF.fetch('http://localhost/downloads', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({
        bucket: BUCKET,
        remote_path: REMOTE_PATH,
        remote_filename: REMOTE_FILENAME,
        remote_version: REMOTE_VERSION,
        ip_address: IP,
        user_agent: 'elaunira-r2index/0.12.0',
      }),
    });
    expect(response.status).toBe(201);
    const record = (await response.json()) as Record<string, unknown>;
    expect(record.id).toBeTruthy();
    expect(record.ip_address).toBe(IP);
    expect(await countDownloads()).toBe(1);
  });

  it('accepts the new POST /downloads fields without storing them', async () => {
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
        partial: true,
        bytes: 5,
      }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ client: null, partial: false, bytes: null });
    expect(await countDownloads()).toBe(1);
  });

  it('answers the analytics endpoints that existed before', async () => {
    await fetchAll({ ip: IP, userAgent: 'curl/8.5.0' });

    const summary = await SELF.fetch(`http://localhost/analytics/summary?${period()}`, { headers: readHeaders });
    expect(summary.status).toBe(200);
    expect(await summary.json()).toMatchObject({
      total_downloads: 1,
      unique_downloads: 1,
      top_user_agents: [{ user_agent: 'curl/8.5.0', downloads: 1 }],
    });

    const timeseries = await SELF.fetch(`http://localhost/analytics/timeseries?${period()}`, { headers: readHeaders });
    expect(timeseries.status).toBe(200);
    const series = (await timeseries.json()) as { buckets: { total_downloads: number; files: unknown[] }[] };
    expect(series.buckets).toHaveLength(1);
    expect(series.buckets[0].total_downloads).toBe(1);
    expect(series.buckets[0].files).toHaveLength(1);

    const userAgents = await SELF.fetch(`http://localhost/analytics/user-agents?${period()}`, { headers: readHeaders });
    expect(userAgents.status).toBe(200);
    expect(await userAgents.json()).toMatchObject({ user_agents: [{ user_agent: 'curl/8.5.0', downloads: 1, unique_ips: 1 }] });

    const topFiles = await SELF.fetch(`http://localhost/analytics/top-files?${period()}`, { headers: readHeaders });
    expect(topFiles.status).toBe(200);
    expect(await topFiles.json()).toMatchObject({ total: 1, files: [{ downloads: 1 }] });

    const byIp = await SELF.fetch(`http://localhost/analytics/by-ip?${period()}&ip=${IP}`, { headers: readHeaders });
    expect(byIp.status).toBe(200);
    expect(await byIp.json()).toMatchObject({ total: 1 });

    const perFile = await SELF.fetch(`http://localhost/analytics/file/${fileId}/downloads?${period()}`, { headers: readHeaders });
    expect(perFile.status).toBe(200);
    expect(await perFile.json()).toMatchObject({ total_downloads: 1 });
  });

  it('still cleans up old downloads', async () => {
    await fetchAll();
    const response = await SELF.fetch('http://localhost/maintenance/cleanup-downloads', { method: 'POST', headers: writeHeaders });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ deleted_count: 0 });
  });
});

describe('running migration 0003 on a database that already has downloads', () => {
  it('keeps existing rows, readable as complete downloads without a client', async () => {
    await fetchAll({ ip: IP, userAgent: 'curl/8.5.0' });
    await fetchAll({ ip: IP, range: 'bytes=0-4' });
    expect(await countDownloads()).toBe(2);

    await setupDatabase();

    const rows = await env.D1.prepare('SELECT ip_address, client, partial, bytes FROM file_downloads').all();
    expect(rows.results).toEqual([
      { ip_address: IP, client: null, partial: 0, bytes: null },
      { ip_address: IP, client: null, partial: 0, bytes: null },
    ]);

    // New downloads use the new columns straight away.
    await fetchAll({ ip: IP, client: 'osm-bypass-web', range: 'bytes=0-4' });
    const added = await env.D1.prepare("SELECT client, partial, bytes FROM file_downloads WHERE client IS NOT NULL").all();
    expect(added.results).toEqual([{ client: 'osm-bypass-web', partial: 1, bytes: 5 }]);

    const clients = await SELF.fetch(`http://localhost/analytics/clients?${period()}`, { headers: readHeaders });
    expect(clients.status).toBe(200);
    expect(await clients.json()).toMatchObject({
      clients: [
        { client: null, downloads: 2, unique_ips: 1 },
        { client: 'osm-bypass-web', downloads: 1, unique_ips: 1 },
      ],
    });

    const complete = await SELF.fetch(`http://localhost/analytics/summary?${period()}&partial=false`, { headers: readHeaders });
    expect(await complete.json()).toMatchObject({ total_downloads: 2 });
  });
});

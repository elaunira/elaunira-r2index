import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { setupDatabase } from './setup';

// Statistics by client label, User-Agent and full/partial class: the fields
// POST /downloads accepts, the filters shared by the analytics endpoints,
// GET /analytics/clients and the group_by option of the time series.

const READ_TOKEN = 'test-read-token';
const WRITE_TOKEN = 'test-write-token';

const createReadHeaders = () => ({
  Authorization: `Bearer ${READ_TOKEN}`,
  'Content-Type': 'application/json',
});

const createAuthHeaders = () => ({
  Authorization: `Bearer ${WRITE_TOKEN}`,
  'Content-Type': 'application/json',
});

const validDownloadInput = {
  bucket: 'test-bucket',
  remote_path: '/uploads/documents',
  remote_filename: 'report.pdf',
  remote_version: 'v1',
  ip_address: '192.168.1.1',
  user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0',
};

beforeAll(async () => {
  await setupDatabase();
});

// ============================================================================

async function postDownload(overrides: Record<string, unknown> = {}): Promise<Response> {
  return SELF.fetch('http://localhost/downloads', {
    method: 'POST',
    headers: createAuthHeaders(),
    body: JSON.stringify({ ...validDownloadInput, ...overrides }),
  });
}

const analyticsPeriod = () => {
  const now = Date.now();
  return `start=${now - 86400000}&end=${now + 86400000}`;
};

async function getAnalytics<T>(path: string, query = ''): Promise<{ status: number; data: T }> {
  const response = await SELF.fetch(
    `http://localhost/analytics/${path}?${analyticsPeriod()}${query ? `&${query}` : ''}`,
    { headers: createReadHeaders() }
  );
  return { status: response.status, data: await response.json() as T };
}

describe('POST /downloads - client, partial and bytes', () => {
  beforeEach(async () => {
    await env.D1.prepare('DELETE FROM file_downloads').run();
  });

  it('stores and returns the three fields', async () => {
    const response = await postDownload({ client: 'pipeline', partial: true, bytes: 4096 });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ client: 'pipeline', partial: true, bytes: 4096 });

    const row = await env.D1.prepare('SELECT client, partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ client: 'pipeline', partial: 1, bytes: 4096 });
  });

  it('defaults to no client, a complete download and unknown bytes', async () => {
    const response = await postDownload();
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ client: null, partial: false, bytes: null });

    const row = await env.D1.prepare('SELECT client, partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ client: null, partial: 0, bytes: null });
  });

  it('still returns every field it returned before', async () => {
    const response = await postDownload();
    const data = await response.json() as Record<string, unknown>;
    for (const field of [
      'id', 'bucket', 'remote_path', 'remote_filename', 'remote_version', 'ip_address', 'user_agent',
      'downloaded_at', 'hour_bucket', 'day_bucket', 'month_bucket',
    ]) {
      expect(data).toHaveProperty(field);
    }
    expect(data.user_agent).toBe(validDownloadInput.user_agent);
  });

  it('accepts zero bytes and an explicit complete download', async () => {
    const response = await postDownload({ partial: false, bytes: 0 });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ partial: false, bytes: 0 });
  });

  it.each([
    ['a client with a space', { client: 'my tool' }],
    ['a client longer than 64 characters', { client: 'x'.repeat(65) }],
    ['an empty client', { client: '' }],
    ['a client that is not a string', { client: 42 }],
    ['a partial flag that is not a boolean', { partial: 'true' }],
    ['negative bytes', { bytes: -1 }],
    ['fractional bytes', { bytes: 1.5 }],
    ['bytes given as a string', { bytes: '100' }],
  ])('rejects %s', async (_label, overrides) => {
    const response = await postDownload(overrides);
    expect(response.status).toBe(400);
    const count = await env.D1.prepare('SELECT COUNT(*) as count FROM file_downloads').first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it('records explicit downloads whatever the counting rules say', async () => {
    // GET /download would skip both: a "none" client and a "none" User-Agent.
    expect((await postDownload({ client: 'test-none-1' })).status).toBe(201);
    expect((await postDownload({ user_agent: 'TestBot/1.0' })).status).toBe(201);
    const count = await env.D1.prepare('SELECT COUNT(*) as count FROM file_downloads').first<{ count: number }>();
    expect(count?.count).toBe(2);
  });

  it('records every explicit download from the same IP', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await postDownload({ client: 'test-window-1' })).status).toBe(201);
    }
    const count = await env.D1.prepare('SELECT COUNT(*) as count FROM file_downloads').first<{ count: number }>();
    expect(count?.count).toBe(3);
  });
});

/**
 * Six downloads over two files:
 *
 *   client   User-Agent     partial  IP        file
 *   rclone   rclone/v1.70   no       10.0.0.1  report.pdf
 *   rclone   rclone/v1.70   no       10.0.0.2  report.pdf
 *   bypass   Mozilla/5.0    yes      10.0.0.1  report.pdf
 *   bypass   Mozilla/5.0    yes      10.0.0.3  report.pdf
 *   (none)   Mozilla/5.0    no       10.0.0.4  report.pdf
 *   (none)   curl/8.5.0     yes      10.0.0.4  other.pdf
 *
 * Suites seed this once: storage is isolated per test, so what a test adds is undone after it.
 */
async function seedClientDownloads(): Promise<void> {
  await env.D1.prepare('DELETE FROM file_downloads').run();
  const downloads: Record<string, unknown>[] = [
    { client: 'rclone', user_agent: 'rclone/v1.70', partial: false, ip_address: '10.0.0.1' },
    { client: 'rclone', user_agent: 'rclone/v1.70', partial: false, ip_address: '10.0.0.2' },
    { client: 'bypass', user_agent: 'Mozilla/5.0', partial: true, ip_address: '10.0.0.1', bytes: 64 },
    { client: 'bypass', user_agent: 'Mozilla/5.0', partial: true, ip_address: '10.0.0.3', bytes: 64 },
    { user_agent: 'Mozilla/5.0', partial: false, ip_address: '10.0.0.4' },
    { user_agent: 'curl/8.5.0', partial: true, ip_address: '10.0.0.4', remote_filename: 'other.pdf' },
  ];
  for (const download of downloads) {
    expect((await postDownload(download)).status).toBe(201);
  }
}

type ClientList = { clients: { client: string | null; downloads: number; unique_ips: number }[]; period: unknown };

describe('GET /analytics/clients', () => {
  beforeAll(seedClientDownloads);

  it('ranks clients by downloads, with unlabelled downloads as one entry', async () => {
    await postDownload({ client: 'rclone', ip_address: '10.0.0.1' });
    const { status, data } = await getAnalytics<ClientList>('clients');
    expect(status).toBe(200);
    expect(data.clients).toEqual([
      { client: 'rclone', downloads: 3, unique_ips: 2 },
      { client: null, downloads: 2, unique_ips: 1 },
      { client: 'bypass', downloads: 2, unique_ips: 2 },
    ]);
    expect(data.period).toBeTruthy();
  });

  it('respects the limit', async () => {
    await postDownload({ client: 'rclone', ip_address: '10.0.0.9' });
    const { data } = await getAnalytics<ClientList>('clients', 'limit=1');
    expect(data.clients).toEqual([{ client: 'rclone', downloads: 3, unique_ips: 3 }]);
  });

  it('filters by file', async () => {
    const { data } = await getAnalytics<ClientList>('clients', 'remote_filename=other.pdf');
    expect(data.clients).toEqual([{ client: null, downloads: 1, unique_ips: 1 }]);
  });

  it('filters by partial', async () => {
    const partial = await getAnalytics<ClientList>('clients', 'partial=true');
    expect(partial.data.clients).toEqual([
      { client: 'bypass', downloads: 2, unique_ips: 2 },
      { client: null, downloads: 1, unique_ips: 1 },
    ]);
    const complete = await getAnalytics<ClientList>('clients', 'partial=false');
    expect(complete.data.clients).toEqual([
      { client: 'rclone', downloads: 2, unique_ips: 2 },
      { client: null, downloads: 1, unique_ips: 1 },
    ]);
  });

  it('filters by User-Agent', async () => {
    const { data } = await getAnalytics<ClientList>('clients', `user_agent=${encodeURIComponent('Mozilla/5.0')}`);
    expect(data.clients).toEqual([
      { client: 'bypass', downloads: 2, unique_ips: 2 },
      { client: null, downloads: 1, unique_ips: 1 },
    ]);
  });

  it('returns an empty list when nothing was downloaded in the period', async () => {
    const response = await SELF.fetch('http://localhost/analytics/clients?start=1&end=2', { headers: createReadHeaders() });
    expect(response.status).toBe(200);
    expect((await response.json() as ClientList).clients).toEqual([]);
  });

  it('requires start and end', async () => {
    const response = await SELF.fetch('http://localhost/analytics/clients', { headers: createReadHeaders() });
    expect(response.status).toBe(400);
  });

  it('requires authentication', async () => {
    const response = await SELF.fetch(`http://localhost/analytics/clients?${analyticsPeriod()}`);
    expect(response.status).toBe(401);
  });

  it('sets cache headers', async () => {
    const response = await SELF.fetch(`http://localhost/analytics/clients?${analyticsPeriod()}`, { headers: createReadHeaders() });
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=60');
  });
});

describe('Analytics - client, user_agent and partial filters', () => {
  let fileId: string;

  beforeAll(async () => {
    await seedClientDownloads();
    await env.D1.prepare('DELETE FROM file_tags').run();
    await env.D1.prepare('DELETE FROM files').run();
    const created = await SELF.fetch('http://localhost/files', {
      method: 'POST',
      headers: createAuthHeaders(),
      body: JSON.stringify({
        bucket: validDownloadInput.bucket,
        category: 'docs',
        entity: 'report',
        extension: 'pdf',
        media_type: 'application/pdf',
        remote_path: validDownloadInput.remote_path,
        remote_filename: validDownloadInput.remote_filename,
        remote_version: validDownloadInput.remote_version,
      }),
    });
    fileId = (await created.json() as { id: string }).id;
  });

  type Summary = { total_downloads: number; unique_downloads: number; top_user_agents: { user_agent: string; downloads: number }[] };
  const mozilla = `user_agent=${encodeURIComponent('Mozilla/5.0')}`;

  it('leaves unfiltered figures as they were', async () => {
    const { data } = await getAnalytics<Summary>('summary');
    expect(data.total_downloads).toBe(6);
    expect(data.unique_downloads).toBe(4);
  });

  it.each([
    ['client=rclone', 2, 2],
    ['client=bypass', 2, 2],
    ['client=nobody', 0, 0],
    ['partial=true', 3, 3],
    ['partial=false', 3, 3],
    [mozilla, 3, 3],
    ['client=bypass&partial=true', 2, 2],
    ['client=bypass&partial=false', 0, 0],
    [`client=bypass&${mozilla}`, 2, 2],
    [`client=rclone&${mozilla}`, 0, 0],
    [`partial=false&${mozilla}`, 1, 1],
    ['partial=true&remote_filename=other.pdf', 1, 1],
    ['client=rclone&remote_filename=other.pdf', 0, 0],
    ['partial=true&category=docs', 2, 2],
  ])('summary with %s', async (query, total, unique) => {
    const { status, data } = await getAnalytics<Summary>('summary', query);
    expect(status).toBe(200);
    expect(data.total_downloads).toBe(total);
    expect(data.unique_downloads).toBe(unique);
  });

  it('limits the top User-Agents of the summary to the filtered downloads', async () => {
    const { data } = await getAnalytics<Summary>('summary', 'partial=true');
    expect(data.top_user_agents).toEqual([
      { user_agent: 'Mozilla/5.0', downloads: 2 },
      { user_agent: 'curl/8.5.0', downloads: 1 },
    ]);
  });

  it.each([
    ['client=rclone', 2],
    ['partial=true', 3],
    ['partial=false', 3],
    [mozilla, 3],
    ['client=bypass&partial=true', 2],
  ])('time series with %s', async (query, total) => {
    const { status, data } = await getAnalytics<{ buckets: { total_downloads: number }[] }>('timeseries', query);
    expect(status).toBe(200);
    expect(data.buckets.reduce((sum, bucket) => sum + bucket.total_downloads, 0)).toBe(total);
  });

  it('time series lists only the files of the filtered downloads', async () => {
    const { data } = await getAnalytics<{ buckets: { files: { remote_filename: string; downloads: number }[] }[] }>('timeseries', 'partial=true');
    expect(data.buckets[0].files.map((file) => [file.remote_filename, file.downloads])).toEqual([
      ['report.pdf', 2],
      ['other.pdf', 1],
    ]);
  });

  it('User-Agent ranking with a client or partial filter', async () => {
    type UserAgents = { user_agents: { user_agent: string; downloads: number; unique_ips: number }[] };
    const bypass = await getAnalytics<UserAgents>('user-agents', 'client=bypass');
    expect(bypass.data.user_agents).toEqual([{ user_agent: 'Mozilla/5.0', downloads: 2, unique_ips: 2 }]);

    const partial = await getAnalytics<UserAgents>('user-agents', 'partial=true');
    expect(partial.data.user_agents).toEqual([
      { user_agent: 'Mozilla/5.0', downloads: 2, unique_ips: 2 },
      { user_agent: 'curl/8.5.0', downloads: 1, unique_ips: 1 },
    ]);
  });

  it('top files with a client or partial filter', async () => {
    type TopFiles = { files: { remote_filename: string; downloads: number }[]; total: number };
    const partial = await getAnalytics<TopFiles>('top-files', 'partial=true');
    expect(partial.data.total).toBe(2);
    expect(partial.data.files.map((file) => [file.remote_filename, file.downloads])).toEqual([
      ['report.pdf', 2],
      ['other.pdf', 1],
    ]);

    const rclone = await getAnalytics<TopFiles>('top-files', 'client=rclone');
    expect(rclone.data.files.map((file) => [file.remote_filename, file.downloads])).toEqual([['report.pdf', 2]]);
  });

  it.each([
    ['', 5],
    ['client=rclone', 2],
    ['client=bypass', 2],
    ['partial=true', 2],
    ['partial=false', 3],
    [mozilla, 3],
    ['client=bypass&partial=false', 0],
  ])('per-file counts with "%s"', async (query, total) => {
    const { status, data } = await getAnalytics<{ total_downloads: number }>(`file/${fileId}/downloads`, query);
    expect(status).toBe(200);
    expect(data.total_downloads).toBe(total);
  });

  it.each([
    ['summary', 'partial=maybe'],
    ['summary', 'partial=1'],
    ['summary', 'client=has%20space'],
    ['summary', `client=${'x'.repeat(65)}`],
    ['summary', `user_agent=${'a'.repeat(501)}`],
    ['timeseries', 'partial=maybe'],
    ['user-agents', 'client=has%20space'],
    ['top-files', 'partial=yes'],
    ['clients', 'partial=yes'],
  ])('%s rejects %s', async (path, query) => {
    const { status } = await getAnalytics<unknown>(path, query);
    expect(status).toBe(400);
  });

  it.each(['partial=maybe', 'client=has%20space', `user_agent=${'a'.repeat(501)}`])(
    'per-file counts reject %s',
    async (query) => {
      const { status } = await getAnalytics<unknown>(`file/${fileId}/downloads`, query);
      expect(status).toBe(400);
    },
  );

  it('rejects an empty client or User-Agent filter', async () => {
    expect((await getAnalytics<unknown>('summary', 'client=')).status).toBe(400);
    expect((await getAnalytics<unknown>('summary', 'user_agent=')).status).toBe(400);
  });
});

describe('GET /analytics/timeseries - group_by', () => {
  beforeAll(seedClientDownloads);

  type Grouped = {
    buckets: {
      timestamp: number;
      groups?: { key: string | null; downloads: number; unique_downloads: number }[];
      files?: unknown[];
      total_downloads: number;
      total_unique_downloads: number;
    }[];
    scale: string;
    group_by?: string;
  };

  it('breaks each bucket down by client', async () => {
    await postDownload({ client: 'rclone', ip_address: '10.0.0.1' });
    const { status, data } = await getAnalytics<Grouped>('timeseries', 'group_by=client');
    expect(status).toBe(200);
    expect(data.group_by).toBe('client');
    expect(data.scale).toBe('day');
    expect(data.buckets).toHaveLength(1);
    expect(data.buckets[0].groups).toEqual([
      { key: 'rclone', downloads: 3, unique_downloads: 2 },
      { key: null, downloads: 2, unique_downloads: 1 },
      { key: 'bypass', downloads: 2, unique_downloads: 2 },
    ]);
    expect(data.buckets[0].files).toBeUndefined();
  });

  it('breaks each bucket down by User-Agent', async () => {
    const { data } = await getAnalytics<Grouped>('timeseries', 'group_by=user_agent');
    expect(data.group_by).toBe('user_agent');
    expect(data.buckets[0].groups).toEqual([
      { key: 'Mozilla/5.0', downloads: 3, unique_downloads: 3 },
      { key: 'rclone/v1.70', downloads: 2, unique_downloads: 2 },
      { key: 'curl/8.5.0', downloads: 1, unique_downloads: 1 },
    ]);
  });

  it('counts an IP once in the bucket total even when it appears in several groups', async () => {
    const { data } = await getAnalytics<Grouped>('timeseries', 'group_by=client');
    // 10.0.0.1 is in rclone and bypass, 10.0.0.4 twice without a client.
    expect(data.buckets[0].total_downloads).toBe(6);
    expect(data.buckets[0].total_unique_downloads).toBe(4);
  });

  it('caps the groups listed but not the bucket total', async () => {
    const { data } = await getAnalytics<Grouped>('timeseries', 'group_by=user_agent&limit=1');
    expect(data.buckets[0].groups).toEqual([{ key: 'Mozilla/5.0', downloads: 3, unique_downloads: 3 }]);
    expect(data.buckets[0].total_downloads).toBe(6);
  });

  it('combines with filters', async () => {
    const { data } = await getAnalytics<Grouped>('timeseries', 'group_by=client&partial=true');
    expect(data.buckets[0].groups).toEqual([
      { key: 'bypass', downloads: 2, unique_downloads: 2 },
      { key: null, downloads: 1, unique_downloads: 1 },
    ]);
    expect(data.buckets[0].total_downloads).toBe(3);

    const perFile = await getAnalytics<Grouped>('timeseries', 'group_by=client&remote_filename=other.pdf');
    expect(perFile.data.buckets[0].groups).toEqual([{ key: null, downloads: 1, unique_downloads: 1 }]);
  });

  it('supports the hour and month scales', async () => {
    for (const scale of ['hour', 'month']) {
      const { status, data } = await getAnalytics<Grouped>('timeseries', `group_by=client&scale=${scale}`);
      expect(status).toBe(200);
      expect(data.scale).toBe(scale);
      expect(data.buckets.reduce((sum, bucket) => sum + bucket.total_downloads, 0)).toBe(6);
    }
  });

  it('returns no bucket when nothing was downloaded in the period', async () => {
    const response = await SELF.fetch('http://localhost/analytics/timeseries?start=1&end=2&group_by=client', { headers: createReadHeaders() });
    expect(response.status).toBe(200);
    expect((await response.json() as Grouped).buckets).toEqual([]);
  });

  it('keeps the per-file shape by default and for group_by=file', async () => {
    for (const query of ['', 'group_by=file']) {
      const { status, data } = await getAnalytics<Grouped>('timeseries', query);
      expect(status).toBe(200);
      expect(data.group_by).toBeUndefined();
      expect(data.buckets[0].groups).toBeUndefined();
      expect(data.buckets[0].files).toHaveLength(2);
      expect(data.buckets[0].total_downloads).toBe(6);
    }
  });

  it('rejects an unknown group_by', async () => {
    const { status } = await getAnalytics<unknown>('timeseries', 'group_by=ip');
    expect(status).toBe(400);
  });
});

describe('Analytics - downloads recorded before the client and partial columns existed', () => {
  beforeEach(async () => {
    await env.D1.prepare('DELETE FROM file_downloads').run();
    // The 11 columns a 2.0 release wrote: client stays NULL, partial takes its default.
    const now = Date.now();
    await env.D1.prepare(`
      INSERT INTO file_downloads (id, bucket, remote_path, remote_filename, remote_version, ip_address, user_agent, downloaded_at, hour_bucket, day_bucket, month_bucket)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      'legacy-row',
      validDownloadInput.bucket,
      validDownloadInput.remote_path,
      validDownloadInput.remote_filename,
      validDownloadInput.remote_version,
      '10.9.9.9',
      'OldClient/1.0',
      now,
      Math.floor(now / 3600000) * 3600000,
      Math.floor(now / 86400000) * 86400000,
      new Date(now).getUTCFullYear() * 100 + (new Date(now).getUTCMonth() + 1)
    ).run();
  });

  it('counts them as complete downloads without a client', async () => {
    const row = await env.D1.prepare('SELECT client, partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ client: null, partial: 0, bytes: null });

    const complete = await getAnalytics<{ total_downloads: number }>('summary', 'partial=false');
    expect(complete.data.total_downloads).toBe(1);
    const partial = await getAnalytics<{ total_downloads: number }>('summary', 'partial=true');
    expect(partial.data.total_downloads).toBe(0);

    const clients = await getAnalytics<ClientList>('clients');
    expect(clients.data.clients).toEqual([{ client: null, downloads: 1, unique_ips: 1 }]);
  });
});

describe('country of the client', () => {
  /**
   * Six downloads: FR x3 (two clients, one partial), DE x2 (one client), one unknown.
   */
  async function seedCountries(): Promise<void> {
    await env.D1.prepare('DELETE FROM file_downloads').run();
    const downloads: Record<string, unknown>[] = [
      { country: 'FR', ip_address: '10.0.0.1', client: 'rclone', user_agent: 'rclone/v1.70' },
      { country: 'FR', ip_address: '10.0.0.2', client: 'rclone', user_agent: 'rclone/v1.70' },
      { country: 'FR', ip_address: '10.0.0.1', client: 'bypass', user_agent: 'Mozilla/5.0', partial: true },
      { country: 'DE', ip_address: '10.0.0.3', user_agent: 'curl/8.5.0' },
      { country: 'DE', ip_address: '10.0.0.3', user_agent: 'curl/8.5.0', remote_filename: 'other.pdf' },
      { ip_address: '10.0.0.4', user_agent: 'curl/8.5.0' },
    ];
    for (const download of downloads) {
      expect((await postDownload(download)).status).toBe(201);
    }
  }

  type CountryList = { countries: { country: string | null; downloads: number; unique_ips: number }[]; period: unknown };
  type Totals = { total_downloads: number; unique_downloads: number };

  describe('POST /downloads', () => {
    beforeEach(async () => {
      await env.D1.prepare('DELETE FROM file_downloads').run();
    });

    it('stores and returns the country', async () => {
      const response = await postDownload({ country: 'FR' });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ country: 'FR' });
      expect(await env.D1.prepare('SELECT country FROM file_downloads').first()).toEqual({ country: 'FR' });
    });

    it('upper-cases the country', async () => {
      const response = await postDownload({ country: 'de' });
      expect(await response.json()).toMatchObject({ country: 'DE' });
      expect(await env.D1.prepare('SELECT country FROM file_downloads').first()).toEqual({ country: 'DE' });
    });

    it('stores no country by default, nor for the unknown-country code', async () => {
      expect(await (await postDownload()).json()).toMatchObject({ country: null });
      expect(await (await postDownload({ country: 'XX' })).json()).toMatchObject({ country: null });
    });

    it.each([['three letters', 'FRA'], ['one letter', 'F'], ['digits', '25'], ['a number', 25], ['an empty value', '']])(
      'rejects %s',
      async (_label, country) => {
        expect((await postDownload({ country })).status).toBe(400);
      },
    );
  });

  describe('GET /analytics/countries', () => {
    beforeAll(seedCountries);

    it('ranks countries by downloads, with unknown ones as one entry', async () => {
      const { status, data } = await getAnalytics<CountryList>('countries');
      expect(status).toBe(200);
      expect(data.countries).toEqual([
        { country: 'FR', downloads: 3, unique_ips: 2 },
        { country: 'DE', downloads: 2, unique_ips: 1 },
        { country: null, downloads: 1, unique_ips: 1 },
      ]);
      expect(data.period).toBeTruthy();
    });

    it('respects the limit and lists every country without one', async () => {
      expect((await getAnalytics<CountryList>('countries', 'limit=1')).data.countries).toEqual([
        { country: 'FR', downloads: 3, unique_ips: 2 },
      ]);
      expect((await getAnalytics<CountryList>('countries', 'limit=-1')).data.countries).toHaveLength(3);
    });

    it('combines with the other filters', async () => {
      expect((await getAnalytics<CountryList>('countries', 'partial=false')).data.countries).toEqual([
        { country: 'DE', downloads: 2, unique_ips: 1 },
        { country: 'FR', downloads: 2, unique_ips: 2 },
        { country: null, downloads: 1, unique_ips: 1 },
      ]);
      expect((await getAnalytics<CountryList>('countries', 'client=rclone')).data.countries).toEqual([
        { country: 'FR', downloads: 2, unique_ips: 2 },
      ]);
      expect((await getAnalytics<CountryList>('countries', 'remote_filename=other.pdf')).data.countries).toEqual([
        { country: 'DE', downloads: 1, unique_ips: 1 },
      ]);
    });

    it('requires start and end, and authentication', async () => {
      expect((await SELF.fetch('http://localhost/analytics/countries', { headers: createReadHeaders() })).status).toBe(400);
      expect((await SELF.fetch(`http://localhost/analytics/countries?${analyticsPeriod()}`)).status).toBe(401);
    });
  });

  describe('country filter', () => {
    beforeAll(seedCountries);

    it.each([
      ['country=FR', 3, 2],
      ['country=fr', 3, 2],
      ['country=DE', 2, 1],
      ['country=JP', 0, 0],
      ['country=FR&partial=true', 1, 1],
      ['country=FR&client=rclone', 2, 2],
      ['country=DE&remote_filename=other.pdf', 1, 1],
    ])('summary with %s', async (query, total, unique) => {
      const { status, data } = await getAnalytics<Totals>('summary', query);
      expect(status).toBe(200);
      expect(data).toMatchObject({ total_downloads: total, unique_downloads: unique });
    });

    it('applies to the time series, clients, User-Agents and top files', async () => {
      const series = await getAnalytics<{ buckets: { total_downloads: number }[] }>('timeseries', 'country=FR');
      expect(series.data.buckets.reduce((sum, bucket) => sum + bucket.total_downloads, 0)).toBe(3);

      const clients = await getAnalytics<{ clients: unknown[] }>('clients', 'country=FR');
      expect(clients.data.clients).toEqual([
        { client: 'rclone', downloads: 2, unique_ips: 2 },
        { client: 'bypass', downloads: 1, unique_ips: 1 },
      ]);

      const userAgents = await getAnalytics<{ user_agents: unknown[] }>('user-agents', 'country=DE');
      expect(userAgents.data.user_agents).toEqual([{ user_agent: 'curl/8.5.0', downloads: 2, unique_ips: 1 }]);

      const topFiles = await getAnalytics<{ files: { remote_filename: string; downloads: number }[] }>('top-files', 'country=DE');
      expect(topFiles.data.files.map((file) => [file.remote_filename, file.downloads]).sort()).toEqual([
        ['other.pdf', 1],
        ['report.pdf', 1],
      ]);
    });

    it.each(['country=FRA', 'country=F', 'country=25', 'country='])('rejects %s', async (query) => {
      expect((await getAnalytics<unknown>('summary', query)).status).toBe(400);
      expect((await getAnalytics<unknown>('countries', query)).status).toBe(400);
    });
  });

  describe('GET /analytics/timeseries - group_by=country', () => {
    beforeAll(seedCountries);

    it('breaks each bucket down by country', async () => {
      const { status, data } = await getAnalytics<{
        group_by: string;
        buckets: { groups: unknown[]; total_downloads: number; total_unique_downloads: number }[];
      }>('timeseries', 'group_by=country');
      expect(status).toBe(200);
      expect(data.group_by).toBe('country');
      expect(data.buckets).toHaveLength(1);
      expect(data.buckets[0].groups).toEqual([
        { key: 'FR', downloads: 3, unique_downloads: 2 },
        { key: 'DE', downloads: 2, unique_downloads: 1 },
        { key: null, downloads: 1, unique_downloads: 1 },
      ]);
      expect(data.buckets[0]).toMatchObject({ total_downloads: 6, total_unique_downloads: 4 });
    });
  });
});

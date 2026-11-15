import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { setupDatabase } from '../setup';
import { hashIp, parseIpRetentionDays, storesIpAddress } from '../../ip-hash';
import {
  anonymize,
  BUCKET,
  countDownloads,
  DAY_MS,
  fetchAll,
  insertUnhashed,
  readHeaders,
  REMOTE_FILENAME,
  REMOTE_PATH,
  REMOTE_VERSION,
  resetWithOneFile,
  SECRET,
  storedDownloads,
  writeHeaders,
} from '../hashed/helpers';

// This project runs with IP_HASH_SECRET set and DOWNLOADS_IP_RETENTION_DAYS=0:
// the address of a client is hashed and never written to the database.

const IP_A = '203.0.113.7';
const IP_B = '203.0.113.8';
const HASH_A = 'ed38a1f848983ee09653c5367746a7ea';

const start = Date.now() - 400 * DAY_MS;
const end = Date.now() + DAY_MS;

async function analytics<T>(path: string, query = ''): Promise<T> {
  const response = await SELF.fetch(
    `http://localhost/analytics/${path}?start=${start}&end=${end}&cache=false${query}`,
    { headers: readHeaders }
  );
  expect(response.status).toBe(200);
  return response.json() as Promise<T>;
}

const summary = () => analytics<{ total_downloads: number; unique_downloads: number }>('summary');

beforeAll(async () => {
  await setupDatabase();
});

beforeEach(async () => {
  await resetWithOneFile();
});

describe('whether the address is stored', () => {
  it('is not with a secret and a retention of zero days', () => {
    expect(storesIpAddress(env)).toBe(false);
    expect(storesIpAddress({ IP_HASH_SECRET: 's', DOWNLOADS_IP_RETENTION_DAYS: '0' })).toBe(false);
    expect(storesIpAddress({ IP_HASH_SECRET: 's', DOWNLOADS_IP_RETENTION_DAYS: '00' })).toBe(false);
  });

  it('is with a secret and any other retention', () => {
    expect(storesIpAddress({ IP_HASH_SECRET: 's', DOWNLOADS_IP_RETENTION_DAYS: '1' })).toBe(true);
    expect(storesIpAddress({ IP_HASH_SECRET: 's', DOWNLOADS_IP_RETENTION_DAYS: '30' })).toBe(true);
    expect(storesIpAddress({ IP_HASH_SECRET: 's' })).toBe(true);
    expect(storesIpAddress({ IP_HASH_SECRET: 's', DOWNLOADS_IP_RETENTION_DAYS: '' })).toBe(true);
  });

  it('is with an invalid retention, rather than dropping addresses by mistake', () => {
    expect(storesIpAddress({ IP_HASH_SECRET: 's', DOWNLOADS_IP_RETENTION_DAYS: 'none' })).toBe(true);
    expect(storesIpAddress({ IP_HASH_SECRET: 's', DOWNLOADS_IP_RETENTION_DAYS: '-0' })).toBe(true);
    expect(storesIpAddress({ IP_HASH_SECRET: 's', DOWNLOADS_IP_RETENTION_DAYS: '0.0' })).toBe(true);
  });

  it('always is without a secret: nothing else would tell clients apart', () => {
    expect(storesIpAddress({ DOWNLOADS_IP_RETENTION_DAYS: '0' })).toBe(true);
    expect(storesIpAddress({ IP_HASH_SECRET: '', DOWNLOADS_IP_RETENTION_DAYS: '0' })).toBe(true);
    expect(storesIpAddress({})).toBe(true);
  });

  it('parses the retention', () => {
    expect(parseIpRetentionDays(undefined)).toBeNull();
    expect(parseIpRetentionDays('')).toBeNull();
    expect(parseIpRetentionDays('0')).toBe(0);
    expect(parseIpRetentionDays('365')).toBe(365);
    for (const invalid of ['soon', '-1', '1.5', ' 7', '7d', '123456']) {
      expect(parseIpRetentionDays(invalid)).toBeUndefined();
    }
  });
});

describe('recording downloads without the address', () => {
  it('writes the hash and no address', async () => {
    const response = await fetchAll({ ip: IP_A });
    expect(response.status).toBe(200);
    expect(await storedDownloads()).toEqual([{ ip_address: '', ip_hash: HASH_A }]);
  });

  it('never has the address anywhere in the row', async () => {
    await fetchAll({ ip: IP_A, client: 'osm-bypass-web', userAgent: 'Mozilla/5.0', range: 'bytes=0-4' });
    const row = await env.D1.prepare('SELECT * FROM file_downloads').first<Record<string, unknown>>();
    expect(JSON.stringify(row)).not.toContain(IP_A);
    expect(row).toMatchObject({ ip_address: '', ip_hash: HASH_A, client: 'osm-bypass-web', partial: 1, bytes: 5 });
  });

  it('tells clients apart by their hash', async () => {
    await fetchAll({ ip: IP_A });
    await fetchAll({ ip: IP_A, range: 'bytes=0-4' });
    await fetchAll({ ip: IP_B });
    const rows = await storedDownloads();
    expect(rows.map((row) => row.ip_address)).toEqual(['', '', '']);
    expect(rows[0].ip_hash).toBe(rows[1].ip_hash);
    expect(rows[2].ip_hash).toBe(await hashIp(SECRET, IP_B));
    expect(await summary()).toMatchObject({ total_downloads: 3, unique_downloads: 2 });
  });

  it('records an explicit download without its address either', async () => {
    const response = await SELF.fetch('http://localhost/downloads', {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({
        bucket: BUCKET,
        remote_path: REMOTE_PATH,
        remote_filename: REMOTE_FILENAME,
        remote_version: REMOTE_VERSION,
        ip_address: IP_A,
      }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ip_address: '' });
    expect(await storedDownloads()).toEqual([{ ip_address: '', ip_hash: HASH_A }]);
  });

  it('stores the country, which is not the address', async () => {
    await fetchAll({ ip: IP_A, country: 'FR' });
    const row = await env.D1.prepare('SELECT ip_address, ip_hash, country FROM file_downloads').first();
    expect(row).toEqual({ ip_address: '', ip_hash: HASH_A, country: 'FR' });
  });

  it('records a download whose address is unknown', async () => {
    await fetchAll();
    expect(await storedDownloads()).toEqual([{ ip_address: '', ip_hash: await hashIp(SECRET, 'unknown') }]);
  });
});

describe('de-duplication window without the address', () => {
  const windowed = { client: 'test-window-1', ip: IP_A };

  it('merges repeated and concurrent requests of one client', async () => {
    await fetchAll(windowed);
    await Promise.all(Array.from({ length: 6 }, () => fetchAll(windowed)));
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(1);
  });

  it('keeps clients apart', async () => {
    await fetchAll(windowed);
    await fetchAll({ ...windowed, ip: IP_B });
    await fetchAll({ ...windowed, ip: IP_B });
    expect(await countDownloads()).toBe(2);
  });

  it('does not merge requests whose address is unknown', async () => {
    await fetchAll({ client: 'test-window-1' });
    await fetchAll({ client: 'test-window-1' });
    expect(await countDownloads()).toBe(2);
  });

  it('records again once the window has passed', async () => {
    await fetchAll(windowed);
    await env.D1.prepare(`
      UPDATE file_downloads
      SET downloaded_at = downloaded_at - ?1, day_bucket = ((downloaded_at - ?1) / 86400000) * 86400000
    `).bind(61 * 60 * 1000).run();
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(2);
  });
});

describe('statistics without addresses', () => {
  it('finds the downloads of an address that was never stored', async () => {
    await fetchAll({ ip: IP_A });
    await fetchAll({ ip: IP_A, range: 'bytes=0-4' });
    await fetchAll({ ip: IP_B });
    expect(await analytics<{ total: number }>('by-ip', `&ip=${IP_A}`)).toMatchObject({ total: 2 });
    expect(await analytics<{ total: number }>('by-ip', `&ip=${IP_B}`)).toMatchObject({ total: 1 });
    expect(await analytics<{ total: number }>('by-ip', '&ip=198.51.100.1')).toMatchObject({ total: 0 });
  });

  it('counts unique clients per client label and per User-Agent', async () => {
    await fetchAll({ ip: IP_A, client: 'rclone', userAgent: 'rclone/v1.74' });
    await fetchAll({ ip: IP_B, client: 'rclone', userAgent: 'rclone/v1.74' });
    await fetchAll({ ip: IP_A, client: 'rclone', userAgent: 'rclone/v1.74', range: 'bytes=0-4' });
    const clients = await analytics<{ clients: unknown[] }>('clients');
    expect(clients.clients).toEqual([{ client: 'rclone', downloads: 3, unique_ips: 2 }]);
    const userAgents = await analytics<{ user_agents: unknown[] }>('user-agents');
    expect(userAgents.user_agents).toEqual([{ user_agent: 'rclone/v1.74', downloads: 3, unique_ips: 2 }]);
  });
});

describe('switching an existing database to no addresses', () => {
  beforeEach(async () => {
    // Recorded before hashing: two clients, one of them twice.
    await insertUnhashed(IP_A, { ageDays: 200 });
    await insertUnhashed(IP_A, { ageDays: 3 });
    await insertUnhashed(IP_B, { ageDays: 3 });
  });

  it('hashes the existing downloads and removes all their addresses in one run', async () => {
    const { status, body } = await anonymize();
    expect(status).toBe(200);
    expect(body).toEqual({ hashed_ips: 2, hashed_rows: 3, anonymized_rows: 3, complete: true, ip_retention_days: 0 });

    const rows = await storedDownloads();
    expect(rows.map((row) => row.ip_address)).toEqual(['', '', '']);
    expect(rows.map((row) => row.ip_hash)).toEqual([HASH_A, HASH_A, await hashIp(SECRET, IP_B)]);
  });

  it('keeps the unique count exact through the switch, new downloads included', async () => {
    expect(await summary()).toMatchObject({ total_downloads: 3, unique_downloads: 2 });
    await anonymize();
    expect(await summary()).toMatchObject({ total_downloads: 3, unique_downloads: 2 });

    await fetchAll({ ip: IP_A });
    await fetchAll({ ip: IP_B, range: 'bytes=0-4' });
    expect(await summary()).toMatchObject({ total_downloads: 5, unique_downloads: 2 });
    await fetchAll({ ip: '198.51.100.1' });
    expect(await summary()).toMatchObject({ total_downloads: 6, unique_downloads: 3 });

    const stored = await env.D1.prepare("SELECT COUNT(*) AS n FROM file_downloads WHERE ip_address != ''").first<{ n: number }>();
    expect(stored?.n).toBe(0);
  });

  it('leaves nothing to do on a second run', async () => {
    await anonymize();
    expect((await anonymize()).body).toEqual({ hashed_ips: 0, hashed_rows: 0, anonymized_rows: 0, complete: true, ip_retention_days: 0 });
  });
});

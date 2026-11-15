import { describe, it, expect, beforeAll, beforeEach, vi, afterEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { setupDatabase } from '../setup';
import { getIpHashSecret, hashIp, hashIpFor } from '../../ip-hash';
import { runMaintenance } from '../../index';
import type { Env } from '../../types';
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
} from './helpers';

// This project runs with IP_HASH_SECRET set and DOWNLOADS_IP_RETENTION_DAYS=30.

const IP_A = '203.0.113.7';
const IP_B = '203.0.113.8';
const IP_C = '203.0.113.9';
const IP_D = '203.0.113.10';
const IPV6 = '2001:db8::1';

// HMAC-SHA-256 under "test-ip-hash-secret", first 16 bytes, computed independently
// with Node's crypto. A change here means hashes stop matching the stored ones.
const HASH_A = 'ed38a1f848983ee09653c5367746a7ea';
const HASH_IPV6 = 'b9674cceb489e7d6d76a944eaf66a4eb';

let fileId: string;

beforeAll(async () => {
  await setupDatabase();
});

beforeEach(async () => {
  fileId = await resetWithOneFile();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hashIp', () => {
  it('matches independently computed values', async () => {
    expect(await hashIp(SECRET, IP_A)).toBe(HASH_A);
    expect(await hashIp(SECRET, IPV6)).toBe(HASH_IPV6);
    expect(await hashIp('another-secret', IP_A)).toBe('898033d7c7f6471a9ee7201dc0c46cd8');
  });

  it('is 32 hexadecimal characters', async () => {
    expect(await hashIp(SECRET, IP_A)).toMatch(/^[0-9a-f]{32}$/);
    expect(await hashIp(SECRET, 'unknown')).toMatch(/^[0-9a-f]{32}$/);
  });

  it('gives the same hash for the same address and different hashes otherwise', async () => {
    expect(await hashIp(SECRET, IP_A)).toBe(await hashIp(SECRET, IP_A));
    expect(await hashIp(SECRET, IP_A)).not.toBe(await hashIp(SECRET, IP_B));
    expect(await hashIp(SECRET, '203.0.113.70')).not.toBe(await hashIp(SECRET, IP_A));
  });

  it('is only available when a secret is configured', async () => {
    expect(getIpHashSecret(env)).toBe(SECRET);
    expect(await hashIpFor(env, IP_A)).toBe(HASH_A);
    expect(getIpHashSecret({})).toBeNull();
    expect(getIpHashSecret({ IP_HASH_SECRET: '' })).toBeNull();
    expect(await hashIpFor({}, IP_A)).toBeNull();
  });
});

describe('recording downloads with IP hashing', () => {
  it('stores the hash next to the address', async () => {
    await fetchAll({ ip: IP_A });
    expect(await storedDownloads()).toEqual([{ ip_address: IP_A, ip_hash: HASH_A }]);
  });

  it('hashes IPv6 addresses', async () => {
    await fetchAll({ ip: IPV6 });
    expect(await storedDownloads()).toEqual([{ ip_address: IPV6, ip_hash: HASH_IPV6 }]);
  });

  it('gives two downloads from one address the same hash, and another address another', async () => {
    await fetchAll({ ip: IP_A });
    await fetchAll({ ip: IP_A, range: 'bytes=0-4' });
    await fetchAll({ ip: IP_B });
    const [first, second, third] = await storedDownloads();
    expect(first.ip_hash).toBe(second.ip_hash);
    expect(third.ip_hash).not.toBe(first.ip_hash);
  });

  it('hashes the address of an explicit record, without returning the hash', async () => {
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
    const record = (await response.json()) as Record<string, unknown>;
    expect(record.ip_address).toBe(IP_A);
    expect(record).not.toHaveProperty('ip_hash');
    expect(await storedDownloads()).toEqual([{ ip_address: IP_A, ip_hash: HASH_A }]);
  });

  it('keeps the client, partial flag, bytes and country', async () => {
    await fetchAll({ ip: IP_A, client: 'osm-bypass-web', range: 'bytes=0-4', country: 'FR' });
    const row = await env.D1.prepare('SELECT client, partial, bytes, country, ip_hash FROM file_downloads').first();
    expect(row).toEqual({ client: 'osm-bypass-web', partial: 1, bytes: 5, country: 'FR', ip_hash: HASH_A });
  });
});

describe('de-duplication window with IP hashing', () => {
  const windowed = { client: 'test-window-1', ip: IP_A };

  it('merges repeated and concurrent requests of one address', async () => {
    await fetchAll(windowed);
    await Promise.all(Array.from({ length: 6 }, () => fetchAll(windowed)));
    expect(await countDownloads()).toBe(1);
  });

  it('keeps addresses apart', async () => {
    await fetchAll(windowed);
    await fetchAll({ ...windowed, ip: IP_B });
    expect(await countDownloads()).toBe(2);
  });

  it('still merges once the address of the earlier download has been removed', async () => {
    await fetchAll(windowed);
    await env.D1.prepare("UPDATE file_downloads SET ip_address = ''").run();
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(1);
  });

  it('merges with a download recorded before hashing, once it has been given its hash', async () => {
    await insertUnhashed(IP_A);
    expect((await anonymize()).status).toBe(200);
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(1);
  });
});

describe('POST /maintenance/anonymize-downloads', () => {
  it('hashes every address and removes those older than the retention', async () => {
    await insertUnhashed(IP_A, { ageDays: 40 });
    await insertUnhashed(IP_A, { ageDays: 1 });
    await insertUnhashed(IP_A);
    await insertUnhashed(IP_B, { ageDays: 31 });
    await insertUnhashed(IP_C, { ageDays: 29 });

    const { status, body } = await anonymize();
    expect(status).toBe(200);
    expect(body).toEqual({ hashed_ips: 3, hashed_rows: 5, anonymized_rows: 2, complete: true, ip_retention_days: 30 });

    const rows = await env.D1.prepare(
      'SELECT ip_address, ip_hash FROM file_downloads ORDER BY downloaded_at'
    ).all<{ ip_address: string; ip_hash: string }>();
    expect(rows.results.map((row) => row.ip_address)).toEqual(['', '', IP_C, IP_A, IP_A]);
    expect(rows.results[0].ip_hash).toBe(HASH_A);
    expect(rows.results[1].ip_hash).toBe(await hashIp(SECRET, IP_B));
    expect(rows.results[2].ip_hash).toBe(await hashIp(SECRET, IP_C));
    expect(rows.results[3].ip_hash).toBe(HASH_A);
    expect(rows.results[4].ip_hash).toBe(HASH_A);
  });

  it('does nothing more when run again', async () => {
    await insertUnhashed(IP_A, { ageDays: 40 });
    await insertUnhashed(IP_B);
    await anonymize();
    const before = await storedDownloads();

    const { status, body } = await anonymize();
    expect(status).toBe(200);
    expect(body).toEqual({ hashed_ips: 0, hashed_rows: 0, anonymized_rows: 0, complete: true, ip_retention_days: 30 });
    expect(await storedDownloads()).toEqual(before);
  });

  it('removes the address of downloads that were hashed when recorded', async () => {
    await fetchAll({ ip: IP_A });
    await env.D1.prepare('UPDATE file_downloads SET downloaded_at = downloaded_at - ?').bind(31 * DAY_MS).run();

    const { body } = await anonymize();
    expect(body).toMatchObject({ hashed_ips: 0, hashed_rows: 0, anonymized_rows: 1 });
    expect(await storedDownloads()).toEqual([{ ip_address: '', ip_hash: HASH_A }]);
  });

  it('keeps the address of downloads within the retention', async () => {
    await fetchAll({ ip: IP_A });
    await env.D1.prepare('UPDATE file_downloads SET downloaded_at = downloaded_at - ?').bind(29 * DAY_MS).run();

    expect((await anonymize()).body).toMatchObject({ anonymized_rows: 0 });
    expect(await storedDownloads()).toEqual([{ ip_address: IP_A, ip_hash: HASH_A }]);
  });

  it('hashes more addresses than fit in one batch', async () => {
    const statements = Array.from({ length: 250 }, (_, i) => {
      const at = Date.now() - i;
      return env.D1.prepare(`
        INSERT INTO file_downloads (id, bucket, remote_path, remote_filename, remote_version, ip_address,
                                    downloaded_at, hour_bucket, day_bucket, month_bucket)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(`row-${i}`, BUCKET, REMOTE_PATH, REMOTE_FILENAME, REMOTE_VERSION, `10.1.${Math.floor(i / 250)}.${i % 250}`,
        at, Math.floor(at / 3600000) * 3600000, Math.floor(at / DAY_MS) * DAY_MS, 202611);
    });
    await env.D1.batch(statements);

    const { body } = await anonymize();
    expect(body).toMatchObject({ hashed_ips: 250, hashed_rows: 250, anonymized_rows: 0, complete: true });
    const missing = await env.D1.prepare('SELECT COUNT(*) AS n FROM file_downloads WHERE ip_hash IS NULL').first<{ n: number }>();
    expect(missing?.n).toBe(0);
    const distinct = await env.D1.prepare('SELECT COUNT(DISTINCT ip_hash) AS n FROM file_downloads').first<{ n: number }>();
    expect(distinct?.n).toBe(250);
  });

  it('requires the write token', async () => {
    await insertUnhashed(IP_A, { ageDays: 40 });
    const anonymous = await SELF.fetch('http://localhost/maintenance/anonymize-downloads', { method: 'POST' });
    expect(anonymous.status).toBe(401);
    const reader = await SELF.fetch('http://localhost/maintenance/anonymize-downloads', { method: 'POST', headers: readHeaders });
    expect([401, 403]).toContain(reader.status);
    expect(await storedDownloads()).toEqual([{ ip_address: IP_A, ip_hash: null }]);
  });
});

describe('unique clients stay exact when addresses are removed', () => {
  const start = Date.now() - 400 * DAY_MS;
  const end = Date.now() + DAY_MS;

  async function analytics(path: string, query = ''): Promise<unknown> {
    const response = await SELF.fetch(
      `http://localhost/analytics/${path}?start=${start}&end=${end}&cache=false${query}`,
      { headers: readHeaders }
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  /** Every figure that counts unique clients, over all the downloads. */
  async function uniqueFigures() {
    const summary = (await analytics('summary')) as { unique_downloads: number };
    const months = (await analytics('timeseries', '&scale=month')) as { buckets: { total_unique_downloads: number }[] };
    const byClient = (await analytics('timeseries', '&scale=month&group_by=client')) as {
      buckets: { total_unique_downloads: number; groups: { key: string | null; unique_downloads: number }[] }[];
    };
    const userAgents = (await analytics('user-agents')) as { user_agents: { user_agent: string; unique_ips: number }[] };
    const clients = (await analytics('clients')) as { clients: { client: string | null; unique_ips: number }[] };
    const topFiles = (await analytics('top-files')) as { files: { unique_downloads: number }[] };
    const perFile = (await analytics(`file/${fileId}/downloads`, '&scale=month')) as { buckets: { unique_downloads: number }[] };
    return {
      summary: summary.unique_downloads,
      months: months.buckets.map((bucket) => bucket.total_unique_downloads),
      byClient: byClient.buckets.map((bucket) => [bucket.total_unique_downloads, bucket.groups]),
      userAgents: userAgents.user_agents,
      clients: clients.clients,
      topFiles: topFiles.files.map((file) => file.unique_downloads),
      perFile: perFile.buckets.map((bucket) => bucket.unique_downloads),
    };
  }

  beforeEach(async () => {
    // Four clients. A comes back after its first download has aged out; B and D
    // only ever downloaded long ago; C is recent.
    await insertUnhashed(IP_A, { ageDays: 200, userAgent: 'rclone/v1.70', client: 'rclone' });
    await insertUnhashed(IP_A, { ageDays: 2, userAgent: 'rclone/v1.74', client: 'rclone' });
    await insertUnhashed(IP_B, { ageDays: 200, userAgent: 'curl/8.5.0' });
    await insertUnhashed(IP_D, { ageDays: 200, userAgent: 'curl/8.5.0' });
    await insertUnhashed(IP_C, { ageDays: 2, userAgent: 'curl/8.5.0' });
  });

  it('counts four clients before anything is removed', async () => {
    expect((await uniqueFigures()).summary).toBe(4);
  });

  it('gives the same figures after the old addresses are removed', async () => {
    const before = await uniqueFigures();

    const { body } = await anonymize();
    expect(body).toMatchObject({ hashed_ips: 4, hashed_rows: 5, anonymized_rows: 3 });

    // Counting on what is left of the addresses would now be wrong: A, C and
    // one empty value for the three removed ones.
    const naive = await env.D1.prepare('SELECT COUNT(DISTINCT ip_address) AS n FROM file_downloads').first<{ n: number }>();
    expect(naive?.n).toBe(3);

    const after = await uniqueFigures();
    expect(after).toEqual(before);
    expect(after.summary).toBe(4);
  });

  it('counts a client once when it has both a removed and a kept address', async () => {
    await anonymize();
    const rclone = (await analytics('summary', '&client=rclone')) as { total_downloads: number; unique_downloads: number };
    expect(rclone).toMatchObject({ total_downloads: 2, unique_downloads: 1 });
  });

  it('counts new downloads of a known client as the same client', async () => {
    await anonymize();
    await fetchAll({ ip: IP_B });
    await fetchAll({ ip: IP_A });
    expect((await uniqueFigures()).summary).toBe(4);
    await fetchAll({ ip: '198.51.100.1' });
    expect((await uniqueFigures()).summary).toBe(5);
  });

  it('gives the same figures while only some downloads have a hash', async () => {
    const before = await uniqueFigures();
    await fetchAll({ ip: IP_C });
    // C now has one hashed and one unhashed download: until the maintenance job
    // has run, the two are not yet known to be the same client.
    expect((await uniqueFigures()).summary).toBe(before.summary + 1);
    await anonymize();
    expect((await uniqueFigures()).summary).toBe(before.summary);
  });

  it('still finds the downloads of an address after it was removed', async () => {
    const byIp = async (ip: string) => (await analytics('by-ip', `&ip=${ip}`)) as { total: number; downloads: unknown[] };
    expect((await byIp(IP_B)).total).toBe(1);
    expect((await byIp(IP_A)).total).toBe(2);

    await anonymize();
    expect((await byIp(IP_B)).total).toBe(1);
    expect((await byIp(IP_A)).total).toBe(2);
    expect((await byIp(IP_A)).downloads).toHaveLength(2);
    expect((await byIp('198.51.100.1')).total).toBe(0);
  });
});

describe('runMaintenance', () => {
  const withEnv = (overrides: Partial<Record<keyof Env, string | undefined>>): Env => ({ ...env, ...overrides }) as Env;

  async function seed(): Promise<void> {
    await insertUnhashed(IP_A, { ageDays: 400 });
    await insertUnhashed(IP_B, { ageDays: 40 });
    await insertUnhashed(IP_C);
  }

  it('anonymizes, then deletes what is older than DOWNLOADS_RETENTION_DAYS', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed();
    const result = await runMaintenance(env);

    expect(result.anonymized).toEqual({ hashed_ips: 3, hashed_rows: 3, anonymized_rows: 2, complete: true, ip_retention_days: 30 });
    expect(result.cleaned).toEqual({ deleted_count: 1, retention_days: 365 });
    expect(await storedDownloads()).toEqual([
      { ip_address: '', ip_hash: await hashIp(SECRET, IP_B) },
      { ip_address: IP_C, ip_hash: await hashIp(SECRET, IP_C) },
    ]);
  });

  it('deletes nothing when DOWNLOADS_RETENTION_DAYS is not set', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed();
    const result = await runMaintenance(withEnv({ DOWNLOADS_RETENTION_DAYS: undefined }));

    expect(result.cleaned).toBeUndefined();
    expect(result.anonymized).toMatchObject({ anonymized_rows: 2 });
    expect((await storedDownloads()).map((row) => row.ip_address)).toEqual(['', '', IP_C]);
  });

  it('only hashes when DOWNLOADS_IP_RETENTION_DAYS is not set', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed();
    const result = await runMaintenance(withEnv({ DOWNLOADS_RETENTION_DAYS: undefined, DOWNLOADS_IP_RETENTION_DAYS: undefined }));

    expect(result.anonymized).toEqual({ hashed_ips: 3, hashed_rows: 3, anonymized_rows: 0, complete: true, ip_retention_days: null });
    const rows = await storedDownloads();
    expect(rows.map((row) => row.ip_address)).toEqual([IP_A, IP_B, IP_C]);
    expect(rows.every((row) => row.ip_hash !== null)).toBe(true);
  });

  it('removes every address with a retention of zero days', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed();
    const result = await runMaintenance(withEnv({ DOWNLOADS_RETENTION_DAYS: undefined, DOWNLOADS_IP_RETENTION_DAYS: '0' }));

    expect(result.anonymized).toMatchObject({ anonymized_rows: 3, ip_retention_days: 0 });
    expect((await storedDownloads()).map((row) => row.ip_address)).toEqual(['', '', '']);
  });

  it('does not anonymize with an invalid DOWNLOADS_IP_RETENTION_DAYS', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seed();
    const result = await runMaintenance(withEnv({ DOWNLOADS_RETENTION_DAYS: undefined, DOWNLOADS_IP_RETENTION_DAYS: 'soon' }));

    expect(result).toEqual({});
    expect(logged).toHaveBeenCalledTimes(1);
    expect(await storedDownloads()).toEqual([
      { ip_address: IP_A, ip_hash: null },
      { ip_address: IP_B, ip_hash: null },
      { ip_address: IP_C, ip_hash: null },
    ]);
  });

  it('touches no address without a secret', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed();
    const result = await runMaintenance(withEnv({ IP_HASH_SECRET: undefined, DOWNLOADS_RETENTION_DAYS: undefined }));

    expect(result).toEqual({});
    expect((await storedDownloads()).every((row) => row.ip_hash === null && row.ip_address !== '')).toBe(true);
  });

  it('refuses a retention that is not positive', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await seed();
    const result = await runMaintenance(withEnv({ IP_HASH_SECRET: undefined, DOWNLOADS_RETENTION_DAYS: '0' }));

    expect(result.cleaned).toBeUndefined();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(await countDownloads()).toBe(3);
  });
});

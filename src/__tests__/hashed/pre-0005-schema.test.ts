import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { setupDatabase } from '../setup';
import { hashIp } from '../../ip-hash';
import { countDownloads, fetchAll, resetWithOneFile, SECRET } from './helpers';

// IP hashing is on and migration 0005 has not been applied. A request that
// reports a country must fall back to the columns of 0004, not further: losing
// the hash would break unique counts.

const IP = '203.0.113.7';

beforeAll(async () => {
  await setupDatabase({ upTo: 4 });
});

beforeEach(async () => {
  await resetWithOneFile();
});

describe('IP hashing on a database without the country column', () => {
  it('keeps the hash of a download that reports a country', async () => {
    const response = await fetchAll({ ip: IP, client: 'osm-bypass-web', country: 'FR', range: 'bytes=0-4' });
    expect(response.status).toBe(206);
    const row = await env.D1.prepare('SELECT ip_address, ip_hash, client, partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, ip_hash: await hashIp(SECRET, IP), client: 'osm-bypass-web', partial: 1, bytes: 5 });
  });

  it('still de-duplicates on the hash', async () => {
    await fetchAll({ client: 'test-window-1', ip: IP, country: 'FR' });
    await env.D1.prepare("UPDATE file_downloads SET ip_address = ''").run();
    await fetchAll({ client: 'test-window-1', ip: IP, country: 'FR' });
    expect(await countDownloads()).toBe(1);
  });
});

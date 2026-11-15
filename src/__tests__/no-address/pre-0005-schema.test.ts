import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { setupDatabase } from '../setup';
import { hashIp } from '../../ip-hash';
import { fetchAll, resetWithOneFile, SECRET } from '../hashed/helpers';

// Addresses are never stored and migration 0005 has not been applied. A request
// that reports a country falls back to the columns of 0004, where the hash
// exists, so the address still stays out of the database.

const IP = '203.0.113.7';

beforeAll(async () => {
  await setupDatabase({ upTo: 4 });
});

beforeEach(async () => {
  await resetWithOneFile();
});

describe('no-address configuration on a database without the country column', () => {
  it('still writes the hash alone for a download that reports a country', async () => {
    await fetchAll({ ip: IP, client: 'osm-bypass-web', country: 'FR' });
    const row = await env.D1.prepare('SELECT * FROM file_downloads').first<Record<string, unknown>>();
    expect(JSON.stringify(row)).not.toContain(IP);
    expect(row).toMatchObject({ ip_address: '', ip_hash: await hashIp(SECRET, IP), client: 'osm-bypass-web' });
  });
});

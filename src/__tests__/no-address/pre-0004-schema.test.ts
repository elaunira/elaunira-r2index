import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { setupDatabase } from '../setup';
import { countDownloads, fetchAll, resetWithOneFile } from '../hashed/helpers';

// "Never store the address" was configured before migration 0004 was applied.
// There is then no column for the hash, so the address must still be written:
// dropping both would leave nothing to tell clients apart.

const IP = '203.0.113.7';

beforeAll(async () => {
  await setupDatabase({ upTo: 3 });
});

beforeEach(async () => {
  await resetWithOneFile();
});

describe('no-address configuration on a database without migration 0004', () => {
  it('keeps writing the address', async () => {
    const response = await fetchAll({ ip: IP, client: 'osm-bypass-web', range: 'bytes=0-4' });
    expect(response.status).toBe(206);
    const row = await env.D1.prepare('SELECT ip_address, client, partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, client: 'osm-bypass-web', partial: 1, bytes: 5 });
  });

  it('still tells clients apart in the de-duplication window', async () => {
    await Promise.all(Array.from({ length: 6 }, () => fetchAll({ client: 'test-window-1', ip: IP })));
    expect(await countDownloads()).toBe(1);
    await fetchAll({ client: 'test-window-1', ip: '203.0.113.8' });
    expect(await countDownloads()).toBe(2);
  });
});

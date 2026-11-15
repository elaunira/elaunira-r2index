import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { setupDatabase } from '../setup';
import {
  anonymize,
  BUCKET,
  countDownloads,
  fetchAll,
  REMOTE_FILENAME,
  REMOTE_PATH,
  REMOTE_VERSION,
  resetWithOneFile,
  writeHeaders,
} from './helpers';

// IP_HASH_SECRET was set before migration 0004 was applied. Downloads must still
// be served and recorded; what needs the ip_hash column says so.

const IP = '203.0.113.7';

beforeAll(async () => {
  await setupDatabase({ upTo: 3 });
});

beforeEach(async () => {
  await resetWithOneFile();
});

describe('IP hash secret set on a database without migration 0004', () => {
  it('really lacks the ip_hash column', async () => {
    const columns = await env.D1.prepare('PRAGMA table_info(file_downloads)').all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).not.toContain('ip_hash');
  });

  it('serves and records downloads with everything but the hash', async () => {
    const response = await fetchAll({ ip: IP, client: 'osm-bypass-web', range: 'bytes=0-4' });
    expect(response.status).toBe(206);
    const row = await env.D1.prepare('SELECT ip_address, client, partial, bytes FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, client: 'osm-bypass-web', partial: 1, bytes: 5 });
  });

  it('still de-duplicates within a window, on the address', async () => {
    await fetchAll({ client: 'test-window-1', ip: IP });
    await Promise.all(Array.from({ length: 6 }, () => fetchAll({ client: 'test-window-1', ip: IP })));
    expect(await countDownloads()).toBe(1);
    await fetchAll({ client: 'test-window-1', ip: '203.0.113.8' });
    expect(await countDownloads()).toBe(2);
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
      }),
    });
    expect(response.status).toBe(201);
    expect(await countDownloads()).toBe(1);
  });

  it('says which migration is missing when asked to anonymize', async () => {
    await fetchAll({ ip: IP });
    const { status, body } = await anonymize();
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'file_downloads has no ip_hash column: apply migration 0004 first' });
    const row = await env.D1.prepare('SELECT ip_address FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP });
  });
});

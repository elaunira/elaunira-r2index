import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { setupDatabase } from './setup';

const READ_TOKEN = 'test-read-token';
const WRITE_TOKEN = 'test-write-token';

// Must match the R2 binding in wrangler.example.jsonc (bucket "r2index-e2e-tests" → R2INDEX_E2E_TESTS)
const BUCKET = 'r2index-e2e-tests';
const REMOTE_PATH = '/osm/planet/pbf';
const REMOTE_FILENAME = 'planet-latest.osm.pbf';
const REMOTE_VERSION = 'v1';
const R2_KEY = 'osm/planet/pbf/v1/planet-latest.osm.pbf';
const CONTENT = '0123456789abcdefghij'; // 20 bytes
const SIZE = CONTENT.length;

const DOWNLOAD_URL =
  `http://localhost/download?bucket=${BUCKET}&remote_path=${encodeURIComponent(REMOTE_PATH)}` +
  `&remote_filename=${REMOTE_FILENAME}&remote_version=${REMOTE_VERSION}`;

const r2 = () => env.R2INDEX_E2E_TESTS as R2Bucket;

interface DownloadInit {
  method?: string;
  range?: string;
  /** Sent as the `client` query parameter. */
  client?: string;
  /** Sent as a proxy in front of r2index forwards them. */
  userAgent?: string;
  ip?: string;
  /** Country as a proxy in front forwards it. */
  country?: string;
  /** Country as Cloudflare reports it on a direct request. */
  cfCountry?: string;
  url?: string;
}

function download(init: DownloadInit = {}): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${READ_TOKEN}` };
  if (init.range) headers.Range = init.range;
  if (init.userAgent) headers['X-Forwarded-User-Agent'] = init.userAgent;
  if (init.ip) headers['X-Forwarded-For'] = init.ip;
  if (init.country !== undefined) headers['X-Forwarded-Country'] = init.country;
  if (init.cfCountry !== undefined) headers['CF-IPCountry'] = init.cfCountry;
  const url = new URL(init.url ?? DOWNLOAD_URL);
  if (init.client !== undefined) url.searchParams.set('client', init.client);
  return SELF.fetch(url.toString(), { method: init.method ?? 'GET', headers });
}

/** Downloads and reads the body to the end, as a real client does. */
async function fetchAll(init: DownloadInit = {}): Promise<Response> {
  const response = await download(init);
  await response.arrayBuffer();
  return response;
}

async function countDownloads(): Promise<number> {
  const row = await env.D1.prepare('SELECT COUNT(*) AS n FROM file_downloads').first<{ n: number }>();
  return row?.n ?? 0;
}

interface RecordedDownload {
  remote_filename: string;
  ip_address: string;
  user_agent: string | null;
  client: string | null;
  partial: number;
  bytes: number | null;
}

async function recordedDownloads(): Promise<RecordedDownload[]> {
  const result = await env.D1.prepare(
    'SELECT remote_filename, ip_address, user_agent, client, partial, bytes FROM file_downloads ORDER BY downloaded_at, rowid'
  ).all<RecordedDownload>();
  return result.results;
}

/** Moves every recorded download back in time, as if it had happened earlier. */
async function ageDownloads(milliseconds: number): Promise<void> {
  await env.D1.prepare(`
    UPDATE file_downloads
    SET downloaded_at = downloaded_at - ?1,
        hour_bucket = ((downloaded_at - ?1) / 3600000) * 3600000,
        day_bucket = ((downloaded_at - ?1) / 86400000) * 86400000
  `).bind(milliseconds).run();
}

const IP = '203.0.113.7';
const OTHER_IP = '203.0.113.8';

beforeAll(async () => {
  await setupDatabase();
});

beforeEach(async () => {
  await env.D1.prepare('DELETE FROM file_downloads').run();
  await env.D1.prepare('DELETE FROM file_tags').run();
  await env.D1.prepare('DELETE FROM files').run();

  const created = await SELF.fetch('http://localhost/files', {
    method: 'POST',
    headers: { Authorization: `Bearer ${WRITE_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bucket: BUCKET,
      category: 'openstreetmap',
      entity: 'planet-pbf',
      extension: 'pbf',
      media_type: 'application/x-protobuf',
      remote_path: REMOTE_PATH,
      remote_filename: REMOTE_FILENAME,
      remote_version: REMOTE_VERSION,
      size: SIZE,
    }),
  });
  expect(created.status).toBe(201);

  await r2().put(R2_KEY, CONTENT);
});

describe('GET /download - full download', () => {
  it('streams the whole object with metadata headers', async () => {
    const response = await download();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CONTENT);
    expect(response.headers.get('Content-Length')).toBe(String(SIZE));
    expect(response.headers.get('Content-Type')).toBe('application/x-protobuf');
    expect(response.headers.get('Content-Disposition')).toBe(`attachment; filename="${REMOTE_FILENAME}"`);
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('ETag')).toBeTruthy();
  });

  it('sends Last-Modified set to the R2 upload time', async () => {
    const object = await r2().head(R2_KEY);
    const response = await download();
    await response.arrayBuffer();
    expect(response.headers.get('Last-Modified')).toBe(object!.uploaded.toUTCString());
  });

  it('records one download', async () => {
    const response = await download();
    await response.arrayBuffer();
    expect(await countDownloads()).toBe(1);
  });

  it('returns 404 when the R2 object is missing', async () => {
    await r2().delete(R2_KEY);
    const response = await download();
    expect(response.status).toBe(404);
  });
});

describe('HEAD /download', () => {
  it('returns the same headers as GET without a body', async () => {
    const object = await r2().head(R2_KEY);
    const response = await download({ method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Content-Length')).toBe(String(SIZE));
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('ETag')).toBe(object!.httpEtag);
    expect(response.headers.get('Last-Modified')).toBe(object!.uploaded.toUTCString());
  });

  it('does not record a download', async () => {
    const response = await download({ method: 'HEAD' });
    await response.arrayBuffer();
    expect(await countDownloads()).toBe(0);
  });

  it('describes the requested range', async () => {
    const response = await download({ method: 'HEAD', range: 'bytes=-5' });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Content-Range')).toBe(`bytes 15-19/${SIZE}`);
    expect(response.headers.get('Content-Length')).toBe('5');
  });

  it('returns 404 when the R2 object is missing', async () => {
    await r2().delete(R2_KEY);
    const response = await download({ method: 'HEAD' });
    expect(response.status).toBe(404);
  });

  it('is allowed by CORS preflight', async () => {
    const response = await SELF.fetch(DOWNLOAD_URL, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://example.com',
        'Access-Control-Request-Method': 'HEAD',
      },
    });
    expect(response.headers.get('Access-Control-Allow-Methods')).toContain('HEAD');
  });
});

describe('GET /download - range requests', () => {
  it('serves a bounded range', async () => {
    const response = await download({ range: 'bytes=0-4' });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('01234');
    expect(response.headers.get('Content-Range')).toBe(`bytes 0-4/${SIZE}`);
    expect(response.headers.get('Content-Length')).toBe('5');
    expect(response.headers.get('Last-Modified')).toBeTruthy();
  });

  it('serves an open-ended range', async () => {
    const response = await download({ range: 'bytes=15-' });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('fghij');
    expect(response.headers.get('Content-Range')).toBe(`bytes 15-19/${SIZE}`);
    expect(response.headers.get('Content-Length')).toBe('5');
  });

  it('clamps a range ending past the object', async () => {
    const response = await download({ range: 'bytes=18-100' });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('ij');
    expect(response.headers.get('Content-Range')).toBe(`bytes 18-19/${SIZE}`);
    expect(response.headers.get('Content-Length')).toBe('2');
  });

  it('serves a suffix range (last N bytes)', async () => {
    const response = await download({ range: 'bytes=-5' });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe('fghij');
    expect(response.headers.get('Content-Range')).toBe(`bytes 15-19/${SIZE}`);
    expect(response.headers.get('Content-Length')).toBe('5');
  });

  it('serves the whole object for a suffix longer than the object', async () => {
    const response = await download({ range: 'bytes=-100' });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe(CONTENT);
    expect(response.headers.get('Content-Range')).toBe(`bytes 0-19/${SIZE}`);
    expect(response.headers.get('Content-Length')).toBe(String(SIZE));
  });

  it('returns 416 for a range starting past the object', async () => {
    const response = await download({ range: 'bytes=100-' });
    expect(response.status).toBe(416);
    expect(response.headers.get('Content-Range')).toBe(`bytes */${SIZE}`);
  });

  it('returns 416 for an empty suffix range', async () => {
    const response = await download({ range: 'bytes=-0' });
    expect(response.status).toBe(416);
    expect(response.headers.get('Content-Range')).toBe(`bytes */${SIZE}`);
  });

  it('ignores a malformed range and serves the whole object', async () => {
    const response = await download({ range: 'bytes=abc' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CONTENT);
    expect(response.headers.get('Content-Length')).toBe(String(SIZE));
    expect(response.headers.get('Content-Range')).toBeNull();
  });

  it('ignores a multi-range request and serves the whole object', async () => {
    const response = await download({ range: 'bytes=0-1,5-6' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CONTENT);
    expect(response.headers.get('Content-Length')).toBe(String(SIZE));
  });

  it('records a download only for a range starting at byte 0', async () => {
    await (await download({ range: 'bytes=0-4' })).arrayBuffer();
    await (await download({ range: 'bytes=5-9' })).arrayBuffer();
    await (await download({ range: 'bytes=-5' })).arrayBuffer();
    expect(await countDownloads()).toBe(1);
  });
});

describe('GET /download - counting policy', () => {
  it('records every request of a client under an "every" rule', async () => {
    await fetchAll({ client: 'test-every-1', range: 'bytes=0-4' });
    await fetchAll({ client: 'test-every-1', range: 'bytes=5-9' });
    await fetchAll({ client: 'test-every-1', range: 'bytes=-5' });
    await fetchAll({ client: 'test-every-1' });
    expect(await countDownloads()).toBe(4);
  });

  it('records nothing for a client under a "none" rule', async () => {
    const full = await download({ client: 'test-none-1' });
    expect(full.status).toBe(200);
    expect(await full.text()).toBe(CONTENT);
    const ranged = await download({ client: 'test-none-1', range: 'bytes=0-4' });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe('01234');
    expect(await countDownloads()).toBe(0);
  });

  it('keeps the built-in rule for a client that no rule matches', async () => {
    await fetchAll({ client: 'some-tool', range: 'bytes=5-9' });
    await fetchAll({ client: 'some-tool', range: 'bytes=10-' });
    expect(await countDownloads()).toBe(0);
    await fetchAll({ client: 'some-tool', range: 'bytes=0-4' });
    await fetchAll({ client: 'some-tool' });
    expect(await countDownloads()).toBe(2);
  });

  it('applies the first matching rule when several match', async () => {
    // "test-every-window-*" comes before "test-every-*" and adds a window.
    await fetchAll({ client: 'test-every-window-1', ip: IP, range: 'bytes=5-9' });
    await fetchAll({ client: 'test-every-window-1', ip: IP, range: 'bytes=10-14' });
    expect(await countDownloads()).toBe(1);
  });

  it('matches a rule on the forwarded User-Agent', async () => {
    await fetchAll({ userAgent: 'TestBot/1.0' });
    expect(await countDownloads()).toBe(0);
    await fetchAll({ userAgent: 'TestTool/2.3', range: 'bytes=5-9' });
    expect(await countDownloads()).toBe(1);
  });

  it('matches a rule on the User-Agent header when nothing is forwarded', async () => {
    const response = await SELF.fetch(DOWNLOAD_URL, {
      headers: { Authorization: `Bearer ${READ_TOKEN}`, 'User-Agent': 'TestBot/1.0' },
    });
    await response.arrayBuffer();
    expect(await countDownloads()).toBe(0);
  });

  it('matches User-Agent patterns whatever the case', async () => {
    await fetchAll({ userAgent: 'testbot/1.0' });
    await fetchAll({ userAgent: 'TESTBOT/9' });
    expect(await countDownloads()).toBe(0);
  });

  it('does not match a User-Agent that only contains the pattern', async () => {
    await fetchAll({ userAgent: 'NotTestBot/1.0' });
    expect(await countDownloads()).toBe(1);
  });

  it('needs both the client and the User-Agent of a rule to match', async () => {
    await fetchAll({ client: 'test-both-1', userAgent: 'TestBoth/1.0' });
    expect(await countDownloads()).toBe(0);
    await fetchAll({ client: 'test-both-1', userAgent: 'Other/1.0' });
    expect(await countDownloads()).toBe(1);
    await fetchAll({ userAgent: 'TestBoth/1.0' });
    expect(await countDownloads()).toBe(2);
  });

  it('never records HEAD, even under an "every" rule', async () => {
    await fetchAll({ method: 'HEAD', client: 'test-every-1' });
    await fetchAll({ method: 'HEAD', client: 'test-every-1', range: 'bytes=0-4' });
    expect(await countDownloads()).toBe(0);
  });

  it('never records an unsatisfiable range', async () => {
    const response = await fetchAll({ client: 'test-every-1', range: 'bytes=100-' });
    expect(response.status).toBe(416);
    expect(await countDownloads()).toBe(0);
  });

  it('never records a missing object', async () => {
    await r2().delete(R2_KEY);
    const full = await fetchAll({ client: 'test-every-1' });
    expect(full.status).toBe(404);
    const ranged = await fetchAll({ client: 'test-every-1', range: 'bytes=0-4' });
    expect(ranged.status).toBe(404);
    expect(await countDownloads()).toBe(0);
  });

  it('never records an unknown file', async () => {
    const response = await fetchAll({
      client: 'test-every-1',
      url: DOWNLOAD_URL.replace(REMOTE_FILENAME, 'missing.osm.pbf'),
    });
    expect(response.status).toBe(404);
    expect(await countDownloads()).toBe(0);
  });

  it('serves the same response whether or not the request is recorded', async () => {
    const counted = await download({ range: 'bytes=0-4' });
    const uncounted = await download({ client: 'test-none-1', range: 'bytes=0-4' });
    expect(uncounted.status).toBe(counted.status);
    expect(await uncounted.text()).toBe(await counted.text());
    for (const header of ['Content-Range', 'Content-Length', 'Content-Type', 'ETag', 'Last-Modified', 'Accept-Ranges']) {
      expect(uncounted.headers.get(header)).toBe(counted.headers.get(header));
    }
  });
});

describe('GET /download - de-duplication window', () => {
  const windowed = { client: 'test-window-1', ip: IP };

  it('records one download for repeated requests from the same IP', async () => {
    await fetchAll(windowed);
    await fetchAll(windowed);
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(1);
  });

  it('records one download for concurrent requests', async () => {
    await Promise.all(Array.from({ length: 8 }, () => fetchAll(windowed)));
    expect(await countDownloads()).toBe(1);
  });

  it('records one download for the concurrent chunks of a multi-connection client', async () => {
    const chunks = ['bytes=0-4', 'bytes=5-9', 'bytes=10-14', 'bytes=15-19'];
    await Promise.all(chunks.map((range) => fetchAll({ ...windowed, range })));
    // A retry of the first chunk falls in the window.
    await fetchAll({ ...windowed, range: 'bytes=0-4' });
    expect(await countDownloads()).toBe(1);
  });

  it('still merges a request made just inside the window', async () => {
    await fetchAll(windowed);
    await ageDownloads(59 * 60 * 1000);
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(1);
  });

  it('records again once the window has passed', async () => {
    await fetchAll(windowed);
    await ageDownloads(61 * 60 * 1000);
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(2);
  });

  it('records again a day later, then merges with that new download', async () => {
    // 25 hours back puts the first row in an earlier day bucket, outside the 1-hour window.
    await fetchAll(windowed);
    await ageDownloads(25 * 60 * 60 * 1000);
    await fetchAll(windowed);
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(2);
  });

  it('counts different IPs separately', async () => {
    await fetchAll(windowed);
    await fetchAll({ ...windowed, ip: OTHER_IP });
    await fetchAll({ ...windowed, ip: OTHER_IP });
    expect(await countDownloads()).toBe(2);
  });

  it('uses the first address of a forwarded chain', async () => {
    await fetchAll({ ...windowed, ip: `${IP}, 10.0.0.1` });
    await fetchAll({ ...windowed, ip: `${IP}, 10.0.0.2` });
    expect(await countDownloads()).toBe(1);
  });

  it('counts different files separately', async () => {
    const otherFilename = 'europe-latest.osm.pbf';
    const created = await SELF.fetch('http://localhost/files', {
      method: 'POST',
      headers: { Authorization: `Bearer ${WRITE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bucket: BUCKET,
        category: 'openstreetmap',
        entity: 'europe-pbf',
        extension: 'pbf',
        media_type: 'application/x-protobuf',
        remote_path: REMOTE_PATH,
        remote_filename: otherFilename,
        remote_version: REMOTE_VERSION,
        size: SIZE,
      }),
    });
    expect(created.status).toBe(201);
    await r2().put(R2_KEY.replace(REMOTE_FILENAME, otherFilename), CONTENT);
    const otherUrl = DOWNLOAD_URL.replace(REMOTE_FILENAME, otherFilename);

    await fetchAll(windowed);
    await fetchAll({ ...windowed, url: otherUrl });
    await fetchAll(windowed);
    await fetchAll({ ...windowed, url: otherUrl });

    const recorded = await recordedDownloads();
    expect(recorded.map((row) => row.remote_filename).sort()).toEqual([otherFilename, REMOTE_FILENAME].sort());
  });

  it('does not let a partial read hide a full download, nor the reverse', async () => {
    await fetchAll({ ...windowed, range: 'bytes=0-4' });
    await fetchAll(windowed);
    await fetchAll({ ...windowed, range: 'bytes=0-9' });
    await fetchAll(windowed);
    const recorded = await recordedDownloads();
    expect(recorded.map((row) => row.partial).sort()).toEqual([0, 1]);
  });

  it('merges across clients: the window is per IP and file', async () => {
    await fetchAll(windowed);
    await fetchAll({ client: 'test-window-2', ip: IP });
    expect(await countDownloads()).toBe(1);
  });

  it('merges with a download recorded without a window', async () => {
    await fetchAll({ ip: IP });
    await fetchAll(windowed);
    expect(await countDownloads()).toBe(1);
  });

  it('does not limit clients whose policy has no window', async () => {
    await fetchAll(windowed);
    await fetchAll({ ip: IP });
    await fetchAll({ ip: IP });
    expect(await countDownloads()).toBe(3);
  });

  it('does not merge requests whose IP is unknown', async () => {
    await fetchAll({ client: 'test-window-1' });
    await fetchAll({ client: 'test-window-1' });
    const recorded = await recordedDownloads();
    expect(recorded.map((row) => row.ip_address)).toEqual(['unknown', 'unknown']);
  });

  it('merges every range into one partial row under "every" with a window', async () => {
    const client = 'test-every-window-1';
    await fetchAll({ client, ip: IP, range: 'bytes=10-14' });
    await fetchAll({ client, ip: IP, range: 'bytes=0-4' });
    await fetchAll({ client, ip: IP, range: 'bytes=15-' });
    const recorded = await recordedDownloads();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ client, partial: 1, bytes: 5 });
  });
});

describe('GET /download - recorded details', () => {
  it('records a plain full download as complete, with the file size and no client', async () => {
    await fetchAll();
    expect(await recordedDownloads()).toEqual([
      { remote_filename: REMOTE_FILENAME, ip_address: 'unknown', user_agent: null, client: null, partial: 0, bytes: SIZE },
    ]);
  });

  it('stores the forwarded IP and User-Agent', async () => {
    await fetchAll({ ip: IP, userAgent: 'curl/8.5.0' });
    expect((await recordedDownloads())[0]).toMatchObject({ ip_address: IP, user_agent: 'curl/8.5.0' });
  });

  it('stores the client parameter', async () => {
    await fetchAll({ client: 'osm-bypass-web' });
    expect((await recordedDownloads())[0].client).toBe('osm-bypass-web');
  });

  it('stores the name a rule gives to a User-Agent when no client is sent', async () => {
    await fetchAll({ userAgent: 'TestTool/2.3' });
    expect((await recordedDownloads())[0]).toMatchObject({ client: 'testtool', user_agent: 'TestTool/2.3' });
  });

  it('prefers the client parameter to the name given by the rule', async () => {
    await fetchAll({ userAgent: 'TestTool/2.3', client: 'explicit-name' });
    expect((await recordedDownloads())[0].client).toBe('explicit-name');
  });

  it.each([
    ['a space', 'my tool'],
    ['markup', '<b>tool</b>'],
    ['a slash', 'tool/1.0'],
    ['65 characters', 'x'.repeat(65)],
    ['an empty value', ''],
  ])('serves and records the download but drops a client parameter with %s', async (_label, client) => {
    const response = await download({ client });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CONTENT);
    expect(await recordedDownloads()).toMatchObject([{ client: null, partial: 0, bytes: SIZE }]);
  });

  it('does not let an invalid client parameter select a rule', async () => {
    // "test-none-*" would match if the value were not rejected first.
    await fetchAll({ client: 'test-none-1 ' });
    expect(await countDownloads()).toBe(1);
  });

  it('flags a range that stops early as partial, with its length', async () => {
    await fetchAll({ range: 'bytes=0-4' });
    expect((await recordedDownloads())[0]).toMatchObject({ partial: 1, bytes: 5 });
  });

  it.each(['bytes=0-', 'bytes=0-19', 'bytes=0-500', 'bytes=-20', 'bytes=-100'])(
    'does not flag %s, which covers the whole object',
    async (range) => {
      const response = await fetchAll({ range });
      expect(response.status).toBe(206);
      expect((await recordedDownloads())[0]).toMatchObject({ partial: 0, bytes: SIZE });
    },
  );

  it('treats an ignored Range header as a full download', async () => {
    await fetchAll({ range: 'bytes=abc' });
    await fetchAll({ range: 'bytes=0-1,5-6' });
    expect(await recordedDownloads()).toMatchObject([
      { partial: 0, bytes: SIZE },
      { partial: 0, bytes: SIZE },
    ]);
  });

  it('flags ranges past byte 0 as partial under an "every" rule', async () => {
    await fetchAll({ client: 'test-every-1', range: 'bytes=15-' });
    await fetchAll({ client: 'test-every-1', range: 'bytes=-3' });
    await fetchAll({ client: 'test-every-1', range: 'bytes=18-100' });
    expect(await recordedDownloads()).toMatchObject([
      { partial: 1, bytes: 5 },
      { partial: 1, bytes: 3 },
      { partial: 1, bytes: 2 },
    ]);
  });

  it('lets a rule classify a ranged request as a full download', async () => {
    await fetchAll({ client: 'test-full-1', range: 'bytes=0-4' });
    expect((await recordedDownloads())[0]).toMatchObject({ client: 'test-full-1', partial: 0, bytes: 5 });
  });
});

describe('GET /download - first chunk of a multi-connection transfer', () => {
  // The "test-chunk-*" rules set first_chunk_min_bytes to 10 on a 20-byte object.

  it('records a range from byte 0 of at least the first-chunk size as a full download', async () => {
    await fetchAll({ client: 'test-chunk-1', range: 'bytes=0-9' });
    await fetchAll({ client: 'test-chunk-1', range: 'bytes=0-14' });
    expect(await recordedDownloads()).toMatchObject([
      { partial: 0, bytes: 10 },
      { partial: 0, bytes: 15 },
    ]);
  });

  it('keeps a shorter range from byte 0 a partial read', async () => {
    await fetchAll({ client: 'test-chunk-1', range: 'bytes=0-8' });
    await fetchAll({ client: 'test-chunk-1', range: 'bytes=0-0' });
    expect(await recordedDownloads()).toMatchObject([
      { partial: 1, bytes: 9 },
      { partial: 1, bytes: 1 },
    ]);
  });

  it('keeps a range past byte 0 a partial read, whatever its size', async () => {
    await fetchAll({ client: 'test-chunk-1', range: 'bytes=5-19' });
    await fetchAll({ client: 'test-chunk-1', range: 'bytes=1-' });
    expect(await recordedDownloads()).toMatchObject([
      { partial: 1, bytes: 15 },
      { partial: 1, bytes: 19 },
    ]);
  });

  it('lets an explicit partial flag win over the first-chunk size', async () => {
    await fetchAll({ client: 'test-chunk-partial-1', range: 'bytes=0-9' });
    expect((await recordedDownloads())[0]).toMatchObject({ partial: 1, bytes: 10 });
  });

  it('applies no size rule to a client whose policy has none', async () => {
    await fetchAll({ client: 'some-tool', range: 'bytes=0-9' });
    expect((await recordedDownloads())[0]).toMatchObject({ partial: 1, bytes: 10 });
  });

  it('counts the parallel chunks of an unnamed downloader as one full download', async () => {
    const client = 'test-chunk-window-1';
    await Promise.all(['bytes=0-9', 'bytes=10-19'].map((range) => fetchAll({ client, ip: IP, range })));
    await fetchAll({ client, ip: IP, range: 'bytes=0-9' });
    // The same client then fetches the file in one request: still the same download.
    await fetchAll({ client, ip: IP });
    expect(await recordedDownloads()).toMatchObject([{ partial: 0, bytes: 10 }]);
  });

  it('still counts a header read by the same client as a partial read of its own', async () => {
    const client = 'test-chunk-window-1';
    await fetchAll({ client, ip: IP, range: 'bytes=0-3' });
    await fetchAll({ client, ip: IP, range: 'bytes=0-9' });
    await fetchAll({ client, ip: IP, range: 'bytes=0-3' });
    const recorded = await recordedDownloads();
    expect(recorded.map((row) => [row.partial, row.bytes])).toEqual([[1, 4], [0, 10]]);
  });
});

describe('IP hashing is off without a secret', () => {
  it('stores no hash with a download', async () => {
    await fetchAll({ ip: IP });
    const row = await env.D1.prepare('SELECT ip_address, ip_hash FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, ip_hash: null });
  });

  it('refuses to anonymize downloads', async () => {
    await fetchAll({ ip: IP });
    const response = await SELF.fetch('http://localhost/maintenance/anonymize-downloads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${WRITE_TOKEN}` },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'IP_HASH_SECRET must be set to anonymize downloads' });
    const row = await env.D1.prepare('SELECT ip_address, ip_hash FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, ip_hash: null });
  });

  it('requires the write token to anonymize downloads', async () => {
    const anonymous = await SELF.fetch('http://localhost/maintenance/anonymize-downloads', { method: 'POST' });
    expect(anonymous.status).toBe(401);
    const reader = await SELF.fetch('http://localhost/maintenance/anonymize-downloads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${READ_TOKEN}` },
    });
    expect([401, 403]).toContain(reader.status);
  });
});

describe('the address is always written without a hash', () => {
  it('ignores a request not to keep it when there is no hash to store instead', async () => {
    const { recordDownload } = await import('../db/downloads');
    const record = await recordDownload(env.D1, {
      bucket: BUCKET,
      remote_path: REMOTE_PATH,
      remote_filename: REMOTE_FILENAME,
      remote_version: REMOTE_VERSION,
      ip_address: IP,
    }, { keepAddress: false });

    expect(record?.ip_address).toBe(IP);
    const row = await env.D1.prepare('SELECT ip_address, ip_hash FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, ip_hash: null });
  });
});

describe('GET /download - country of the client', () => {
  const storedCountries = async () => {
    const result = await env.D1.prepare('SELECT country FROM file_downloads ORDER BY downloaded_at, rowid').all<{ country: string | null }>();
    return result.results.map((row) => row.country);
  };

  it('stores the country a proxy forwards', async () => {
    await fetchAll({ country: 'FR' });
    expect(await storedCountries()).toEqual(['FR']);
  });

  it('stores the country Cloudflare reports on a direct request', async () => {
    await fetchAll({ cfCountry: 'DE' });
    expect(await storedCountries()).toEqual(['DE']);
  });

  it('prefers the forwarded country, which is the client, to the one of the proxy', async () => {
    await fetchAll({ country: 'JP', cfCountry: 'US' });
    expect(await storedCountries()).toEqual(['JP']);
  });

  it('stores the code in upper case', async () => {
    await fetchAll({ country: 'br' });
    expect(await storedCountries()).toEqual(['BR']);
  });

  it('stores no country when none is reported', async () => {
    await fetchAll();
    expect(await storedCountries()).toEqual([null]);
  });

  it.each(['XX', 'T1', 'FRA', 'F', '12', 'France'])('serves and records the download but stores no country for %s', async (country) => {
    const response = await download({ country });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CONTENT);
    expect(await storedCountries()).toEqual([null]);
  });

  it('keeps the other details of the download', async () => {
    await fetchAll({ country: 'FR', ip: IP, client: 'osm-bypass-web', range: 'bytes=0-4' });
    const row = await env.D1.prepare('SELECT ip_address, client, partial, bytes, country FROM file_downloads').first();
    expect(row).toEqual({ ip_address: IP, client: 'osm-bypass-web', partial: 1, bytes: 5, country: 'FR' });
  });

  it('does not use the country to tell clients apart in the window', async () => {
    await fetchAll({ client: 'test-window-1', ip: IP, country: 'FR' });
    await fetchAll({ client: 'test-window-1', ip: IP, country: 'DE' });
    expect(await countDownloads()).toBe(1);
  });
});

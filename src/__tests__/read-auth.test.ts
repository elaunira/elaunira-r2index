import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../index';
import { setupDatabase } from './setup';
import type { Env } from '../types';

// What a deployment answers to a read according to its settings. The Worker
// under test has both tokens (vitest.config.ts): each case here runs the same
// app with the settings of another deployment.

beforeAll(async () => {
  await setupDatabase();
});

// Refused before anything is looked up, so any read will do; the first two answer 200 once let in.
const READS = ['/files', '/files/index', '/files/some-id', '/download/some-id', '/analytics/summary', '/analytics/by-ip'];
const SERVED_READS = ['/files', '/files/index'];

function deployment(settings: Partial<Record<'R2INDEX_READ_TOKEN' | 'R2INDEX_WRITE_TOKEN' | 'R2INDEX_PUBLIC_READS', string | boolean | undefined>>): Env {
  return { ...env, R2INDEX_READ_TOKEN: undefined, R2INDEX_PUBLIC_READS: undefined, ...settings } as Env;
}

async function read(path: string, settings: Env, authorization?: string): Promise<number> {
  const response = await app.request(path, { headers: authorization === undefined ? {} : { Authorization: authorization } }, settings);
  return response.status;
}

describe('Reads of a deployment without a read token', () => {
  for (const readToken of [undefined, '']) {
    const settings = deployment({ R2INDEX_READ_TOKEN: readToken });

    it(`are refused to a caller without a token (read token ${JSON.stringify(readToken)})`, async () => {
      for (const path of READS) {
        expect(`${path} ${await read(path, settings)}`).toBe(`${path} 401`);
      }
    });

    it(`are refused to a made-up token, an empty one and the word undefined (read token ${JSON.stringify(readToken)})`, async () => {
      expect(await read('/files', settings, 'Bearer anything')).toBe(403);
      expect(await read('/files', settings, 'Bearer undefined')).toBe(403);
      expect(await read('/files', settings, 'Bearer ')).toBe(401);
      expect(await read('/files', settings, 'Bearer')).toBe(401);
    });

    it(`are still served to the write token (read token ${JSON.stringify(readToken)})`, async () => {
      expect(await read('/files', settings, 'Bearer test-write-token')).toBe(200);
    });
  }

  it('stay refused when the switch is anything but true', async () => {
    for (const value of ['', 'false', '0', 'no', 'yes', '1']) {
      expect(`${value} ${await read('/files', deployment({ R2INDEX_PUBLIC_READS: value }))}`).toBe(`${value} 401`);
    }
  });

  it('leave the health check open', async () => {
    expect(await read('/health', deployment({}))).toBe(200);
  });
});

describe('Reads of a deployment that says anyone may read', () => {
  it('need no token, when no read token is set', async () => {
    for (const value of ['true', 'TRUE', ' true ', true]) {
      const settings = deployment({ R2INDEX_PUBLIC_READS: value });
      for (const path of SERVED_READS) {
        expect(`${value} ${path} ${await read(path, settings)}`).toBe(`${value} ${path} 200`);
      }
    }
  });

  it('still need the token when a read token is set: the token wins over the switch', async () => {
    const settings = deployment({ R2INDEX_READ_TOKEN: 'test-read-token', R2INDEX_PUBLIC_READS: 'true' });
    expect(await read('/files', settings)).toBe(401);
    expect(await read('/files', settings, 'Bearer wrong')).toBe(403);
    expect(await read('/files', settings, 'Bearer test-read-token')).toBe(200);
  });

  it('open no write', async () => {
    const settings = deployment({ R2INDEX_PUBLIC_READS: 'true' });
    const response = await app.request('/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, settings);
    expect(response.status).toBe(401);
    const cleanup = await app.request('/maintenance/cleanup-downloads', { method: 'POST' }, settings);
    expect(cleanup.status).toBe(401);
  });
});

describe('Writes of a deployment without a write token', () => {
  it('are refused whatever the token, the word undefined included', async () => {
    const settings = deployment({ R2INDEX_WRITE_TOKEN: undefined, R2INDEX_READ_TOKEN: 'test-read-token' });
    for (const authorization of ['Bearer undefined', 'Bearer anything', 'Bearer test-read-token']) {
      const response = await app.request('/files', { method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body: '{}' }, settings);
      expect(`${authorization} ${response.status}`).toBe(`${authorization} 403`);
    }
    expect(await read('/files', settings, 'Bearer undefined')).toBe(403);
  });
});

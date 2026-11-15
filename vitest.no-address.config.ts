import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

// A deployment that never stores IP addresses: IP_HASH_SECRET is set and
// DOWNLOADS_IP_RETENTION_DAYS is 0, so only the hash is written. Only the tests
// in src/__tests__/no-address run here.
export default defineWorkersConfig({
  test: {
    include: ['src/__tests__/no-address/**/*.test.ts'],
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.example.jsonc' },
        miniflare: {
          bindings: {
            R2INDEX_READ_TOKEN: 'test-read-token',
            R2INDEX_WRITE_TOKEN: 'test-write-token',
            CACHE_MAX_AGE: '60',
            IP_HASH_SECRET: 'test-ip-hash-secret',
            DOWNLOADS_IP_RETENTION_DAYS: '0',
            DOWNLOADS_COUNTING: {
              default: { count: 'start' },
              rules: [{ match: { client: 'test-window-*' }, window_seconds: 3600 }],
            },
          },
        },
      },
    },
  },
});

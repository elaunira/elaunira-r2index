import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

// A deployment that hashes IP addresses: IP_HASH_SECRET is set, and addresses
// are removed after 30 days. Only the tests in src/__tests__/hashed run here.
export default defineWorkersConfig({
  test: {
    include: ['src/__tests__/hashed/**/*.test.ts'],
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.example.jsonc' },
        miniflare: {
          bindings: {
            R2INDEX_READ_TOKEN: 'test-read-token',
            R2INDEX_WRITE_TOKEN: 'test-write-token',
            CACHE_MAX_AGE: '60',
            IP_HASH_SECRET: 'test-ip-hash-secret',
            DOWNLOADS_IP_RETENTION_DAYS: '30',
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

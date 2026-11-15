import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';
import { configDefaults } from 'vitest/config';

// The default project: no IP hash secret, as in a deployment that does not hash
// addresses. Tests that need one live in src/__tests__/hashed (addresses kept
// 30 days, vitest.hashed.config.ts) and src/__tests__/no-address (addresses
// never stored, vitest.no-address.config.ts).
export default defineWorkersConfig({
  test: {
    exclude: [...configDefaults.exclude, 'src/__tests__/hashed/**', 'src/__tests__/no-address/**'],
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.example.jsonc' },
        miniflare: {
          bindings: {
            R2INDEX_READ_TOKEN: 'test-read-token',
            R2INDEX_WRITE_TOKEN: 'test-write-token',
            CACHE_MAX_AGE: '60',
            // Counting rules exercised by download.test.ts. They only match the
            // "test-*" client labels and "Test*/" User-Agents those tests send,
            // so every other request falls through to the built-in policy.
            DOWNLOADS_COUNTING: {
              default: { count: 'start' },
              rules: [
                { match: { client: 'test-every-window-*' }, count: 'every', window_seconds: 3600 },
                { match: { client: 'test-every-*' }, count: 'every' },
                { match: { client: 'test-none-*' }, count: 'none' },
                { match: { client: 'test-window-*' }, window_seconds: 3600 },
                { match: { client: 'test-full-*' }, partial: false },
                { match: { client: 'test-chunk-partial-*' }, count: 'every', partial: true, first_chunk_min_bytes: 10 },
                { match: { client: 'test-chunk-window-*' }, window_seconds: 3600, first_chunk_min_bytes: 10 },
                { match: { client: 'test-chunk-*' }, count: 'every', first_chunk_min_bytes: 10 },
                { match: { client: 'test-both-*', user_agent: 'TestBoth/*' }, count: 'none' },
                { match: { user_agent: 'TestTool/*' }, client: 'testtool', count: 'every' },
                { match: { user_agent: 'TestBot/*' }, count: 'none' },
              ],
            },
          },
        },
      },
    },
  },
});

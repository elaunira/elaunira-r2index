import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
  test: {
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

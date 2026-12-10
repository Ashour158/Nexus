import { defineConfig } from 'vitest/config';

/**
 * The suites that need a real Postgres. They are excluded from the default
 * workspace run (`pnpm test`) because they create and drop their own tables.
 *
 *   CRM_REPORTING_TEST_URL=postgresql://... pnpm test:live
 *   CRM_REPORTING_BENCH_URL=postgresql://... pnpm test:live
 *
 * Run them before a release, not on every commit.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['services/**/*.live-db.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});

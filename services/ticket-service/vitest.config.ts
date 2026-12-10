import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // The service-depth suites talk to a real PostgreSQL database, so they need
    // more than the default 5s. They skip themselves when no URL is configured.
    hookTimeout: 60_000,
    testTimeout: 30_000,
    // One file at a time: every suite truncates the same tables.
    fileParallelism: false,
  },
});

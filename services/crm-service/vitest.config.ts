import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // The enrichment suite talks to a real PostgreSQL database, so it needs more
    // than the default 5s. It skips itself when no URL is configured.
    // Enrichment and workspace provisioning truncate shared CRM tables.
    // Keep them isolated from sharing and outbox tests when a DB is in use.
    fileParallelism: !(process.env.NEXUS_TEST_CRM_DATABASE_URL ?? process.env.CRM_DATABASE_URL),
    hookTimeout: 60_000,
    testTimeout: 30_000,
    coverage: {
      reporter: ['text', 'json'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
    },
  },
});

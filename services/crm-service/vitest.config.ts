import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // The enrichment suite talks to a real PostgreSQL database, so it needs more
    // than the default 5s. It skips itself when no URL is configured.
    hookTimeout: 60_000,
    testTimeout: 30_000,
    coverage: {
      reporter: ['text', 'json'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
    },
  },
});

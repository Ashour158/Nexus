import { defineConfig } from 'vitest/config';

/**
 * Tenant isolation suites. They need a real PostgreSQL with a non-owner
 * application role, which `scripts/verify-tenant-isolation.sh` creates.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['*.test.ts'],
    hookTimeout: 60_000,
    testTimeout: 30_000,
    fileParallelism: false,
  },
});

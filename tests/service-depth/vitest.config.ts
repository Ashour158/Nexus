import { defineConfig } from 'vitest/config';

/**
 * Cross-service suites for the service-depth slice.
 *
 * These start two real services on real ports and let them talk HTTP, which is
 * the only way to prove a cross-service call (ticket-service hydrating article
 * titles from knowledge-service) actually works. They need the databases
 * `scripts/verify-service-depth.sh` creates, and skip themselves when no URL is
 * configured.
 *
 * Run from this directory: `npx vitest run` (the repo-root workspace file would
 * otherwise pull in every package's suite).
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

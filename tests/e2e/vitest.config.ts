import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * The core-loop walk. One file, one process, no parallelism: three services
 * share one in-process broker and one set of databases, so a second worker
 * would be walking over the first one's rows.
 *
 * `kafkajs` is aliased to an in-process broker. See support/kafkajs-inprocess.ts
 * for exactly what that does and does not prove; everything above the wire -
 * producer, relay, consumer, handler, database - is the real thing.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['core-loop.e2e.test.ts'],
    setupFiles: ['./support/env.ts'],
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    // @nexus/* packages and kafkajs must be transformed by Vite, not
    // externalized to Node: the `kafkajs` alias below only applies to modules
    // Vite resolves, and an externalized @nexus/kafka would load the real
    // broker client behind the harness's back.
    server: { deps: { inline: [/@nexus\//, 'kafkajs'] } },
    hookTimeout: 180_000,
    testTimeout: 120_000,
  },
  resolve: {
    alias: [
      // The generated Prisma clients live in node_modules/.prisma, which has no
      // package name to import by. Aliased to absolute paths so the harness and
      // the services it boots share one client per database.
      { find: /^#prisma\/crm$/, replacement: resolve(__dirname, 'support/prisma-crm-client.ts') },
      // crm-service imports its generated client by this exact relative path;
      // the alias gives it the same pool override the harness uses.
      {
        find: /^\.\.\/\.\.\/\.\.\/node_modules\/\.prisma\/crm-client\/index\.js$/,
        replacement: resolve(__dirname, 'support/prisma-crm-client.ts'),
      },
      { find: /^#prisma\/finance$/, replacement: resolve(__dirname, '../../node_modules/.prisma/finance-client/index.js') },
      {
        find: /^kafkajs$/,
        replacement: resolve(__dirname, 'support/kafkajs-inprocess.ts'),
      },
    ],
  },
});

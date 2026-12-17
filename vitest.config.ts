import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig, type TestProjectConfiguration } from 'vitest/config';

// Absolute, because each project's setupFiles resolve against its own `root` and the file
// lives at the workspace root. See the file's header for what it prints and why.
const CRASH_ATTRIBUTION_SETUP = fileURLToPath(
  new URL('./scripts/ci/vitest-crash-attribution.setup.ts', import.meta.url)
);

/**
 * Workspace roots use `services/*` (this monorepo layout). Prompt 10 referenced
 * `apps/*-service`; those paths do not exist here.
 */
const projects: TestProjectConfiguration[] = [
  {
    test: {
      name: 'mobile',
      root: './apps/mobile/native',
      environment: 'node',
      include: ['src/**/*.test.ts'],
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
    },
  },
  {
    extends: 'services/auth-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'auth-service',
      root: './services/auth-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/crm-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'crm-service',
      root: './services/crm-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/finance-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'finance-service',
      root: './services/finance-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/comm-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'comm-service',
      root: './services/comm-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/notification-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'notification-service',
      root: './services/notification-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/audit-consumer/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'audit-consumer',
      root: './services/audit-consumer',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/campaign-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'campaign-service',
      root: './services/campaign-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/outbox-relay/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'outbox-relay',
      root: './services/outbox-relay',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/workflow-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'workflow-service',
      root: './services/workflow-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/integration-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'integration-service',
      root: './services/integration-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/blueprint-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'blueprint-service',
      root: './services/blueprint-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/approval-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'approval-service',
      root: './services/approval-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/cadence-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'cadence-service',
      root: './services/cadence-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/territory-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'territory-service',
      root: './services/territory-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/chatbot-service/vitest.config.ts',
    test: {
      setupFiles: ['./src/__tests__/support/fetch-stub.setup.ts', CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'chatbot-service',
      root: './services/chatbot-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/data-service/vitest.config.ts',
    test: {
      // data-service defines no setupFiles of its own, so there is nothing to keep ahead of
      // the attribution setup. (It was given chatbot's fetch-stub path in an earlier draft of
      // this change; that path does not exist under data-service and every suite there would
      // have failed to load.)
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'data-service',
      root: './services/data-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/document-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'document-service',
      root: './services/document-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/incentive-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'incentive-service',
      root: './services/incentive-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/knowledge-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'knowledge-service',
      root: './services/knowledge-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/ticket-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'ticket-service',
      root: './services/ticket-service',
      include: ['src/**/*.test.ts'],
      // The shared CI probe database has no Ticket schema. The dedicated ticket
      // matrix runs both files against its migrated database with RLS enabled.
      exclude: process.env.NEXUS_SHARED_CI_DATABASES === '1'
        ? ['src/__tests__/tenant-isolation.test.ts', 'src/__tests__/sla-sweep-postcondition.test.ts']
        : [],
    },
  },
  {
    extends: 'services/planning-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'planning-service',
      root: './services/planning-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/portal-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'portal-service',
      root: './services/portal-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/reporting-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'reporting-service',
      root: './services/reporting-service',
      include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
      // The two *.live-db.test.ts suites need a real Postgres they can write
      // to (they create and drop tables). They never ran in CI, they only
      // reported green while skipping. They now run from
      // vitest.live.config.ts (`pnpm test:live`) against a database you point
      // them at, and the in-process sql-schema suite covers schema drift.
      exclude: ['**/node_modules/**', '**/dist/**', '**/*.live-db.test.ts'],
    },
  },
  {
    extends: 'services/analytics-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'analytics-service',
      root: './services/analytics-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/search-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'search-service',
      root: './services/search-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/realtime-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'realtime-service',
      root: './services/realtime-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/storage-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'storage-service',
      root: './services/storage-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/activities-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'activities-service',
      root: './services/activities-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/email-sync-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'email-sync-service',
      root: './services/email-sync-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/metadata-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'metadata-service',
      root: './services/metadata-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/notes-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'notes-service',
      root: './services/notes-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'services/billing-service/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'billing-service',
      root: './services/billing-service',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'apps/web/vitest.config.ts',
    test: {
      // apps/web's own config sets `setupFiles: ['./src/test/setup.ts']`, and a project's
      // `setupFiles` REPLACES the extended config's rather than adding to it. Dropping it here
      // would have taken jsdom matchers and every other web setup with it, so it stays first.
      setupFiles: ['./src/test/setup.ts', CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'web',
      root: './apps/web',
      include: ['src/**/*.{test,spec}.{ts,tsx}'],
    },
  },
  {
    extends: 'packages/service-utils/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'service-utils',
      root: './packages/service-utils',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'packages/kafka/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'kafka',
      root: './packages/kafka',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'packages/queue/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'queue',
      root: './packages/queue',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'packages/outbox/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'outbox',
      root: './packages/outbox',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'packages/security/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'security',
      root: './packages/security',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'packages/audit/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'audit',
      root: './packages/audit',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'packages/api-contract/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'api-contract',
      root: './packages/api-contract',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'domain-core',
      root: './packages/domain-core',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'packages/feature-flags/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'feature-flags',
      root: './packages/feature-flags',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    extends: 'packages/validation-gateway/vitest.config.ts',
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Generous limits: the whole 130+-file workspace runs in parallel on a
      // developer machine, and suites that import a full service graph can
      // spend >10s in transform under CPU contention. Not a license for
      // infra waits — infra is mocked; see the per-suite mocks.
      hookTimeout: 120_000,
      testTimeout: 60_000,
      name: 'validation-gateway',
      root: './packages/validation-gateway',
      include: ['src/**/*.test.ts'],
    },
  },
  {
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // Static wiring guards: they read the tree and need no database, so they
      // run in the ordinary test job. A test in tests/wiring that no project
      // collects never runs anywhere, which is the failure mode the
      // tenant-isolation entry below was added to fix.
      name: 'wiring',
      root: './tests/wiring',
      include: ['**/*.test.ts'],
      environment: 'node',
    },
  },
  {
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      // tests/tenant-isolation/isolation.test.ts was collected by no project,
      // so it never ran anywhere, not even as a skip. It needs the Postgres
      // service container the test job provides.
      name: 'tenant-isolation',
      root: './tests/tenant-isolation',
      include: ['**/*.test.ts'],
      environment: 'node',
      hookTimeout: 120_000,
      testTimeout: 60_000,
    },
  },
  // Cross-service end-to-end suites. These mount the real route
  // registrations from services/* on a Fastify instance and drive them over
  // HTTP with app.inject, so the launch-critical user journeys (CSV import,
  // pipeline stage moves) are covered without any external infrastructure.
  {
    // `fastify` is a per-service dependency, so the root workspace cannot
    // resolve it by bare specifier. Point the alias at the copy the service
    // under test actually uses, resolved from the repo, not a hard-coded path.
    resolve: {
      alias: {
        fastify: createRequire(process.cwd() + '/package.json').resolve('fastify', {
          paths: ['./services/data-service'],
        }),
      },
    },
    test: {
      setupFiles: [CRASH_ATTRIBUTION_SETUP],
      name: 'e2e',
      root: './',
      // The real-DB core loop uses tests/e2e/vitest.config.ts and its own setup.
      include: ['tests/e2e/csv-import.e2e.test.ts', 'tests/e2e/launch-flow.e2e.test.ts'],
      environment: 'node',
      globals: true,
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  },
];

export default defineConfig({ test: { projects } });

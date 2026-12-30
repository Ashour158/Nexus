import { afterEach, expect, it, vi } from 'vitest';
import { createTenantScopedClient } from '@nexus/service-utils';
import { createCrmPrisma } from './prisma.js';
import { buildServer } from './server.js';

const probe = vi.hoisted(() => ({
  routes: vi.fn(), graph: vi.fn(), produce: vi.fn(), disconnect: vi.fn(),
  consume: vi.fn(async () => null),
  schedule: vi.fn(() => ({ stop: vi.fn() })),
  sampler: vi.fn(() => vi.fn()),
  hooks: [] as Array<() => Promise<void>>,
}));

vi.mock('@nexus/service-utils', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(),
  requireEnv: () => ({ JWT_SECRET: 'fixture' }),
  optionalEnv: (_k: string, fallback: string) => fallback,
  createService: async () => ({
    log: { info: vi.fn(), warn: vi.fn() }, setErrorHandler: vi.fn(),
    addHook: (name: string, hook: () => Promise<void>) => {
      if (name === 'onClose') probe.hooks.push(hook);
    },
  }),
  registerReferenceRepair: vi.fn(), registerSetupAudit: vi.fn(),
  globalErrorHandler: vi.fn(), registerHealthRoutes: vi.fn(),
}));
vi.mock('@nexus/service-utils/db', () => ({ buildDatabaseUrl: () => 'postgresql://localhost/test' }));
vi.mock('@nexus/kafka', () => ({ NexusProducer: class { connect = probe.produce; disconnect = probe.disconnect; } }));
vi.mock('./prisma.js', () => ({ createCrmPrisma: vi.fn(() => createTenantScopedClient({})) }));
vi.mock('./lib/record-sharing-guard.js', () => ({ recordSharingGuard: vi.fn() }));
vi.mock('./graphql/index.js', () => ({ registerGraphQL: probe.graph }));
vi.mock('./routes/index.js', () => ({ registerAllRoutes: probe.routes }));
vi.mock('./consumers/scoring.consumer.js', () => ({ startScoringConsumer: probe.consume }));
vi.mock('./consumers/gdpr.consumer.js', () => ({ startGdprConsumer: probe.consume }));
vi.mock('./consumers/finance-timeline.consumer.js', () => ({ startFinanceTimelineConsumer: probe.consume }));
vi.mock('./consumers/quote-projection.consumer.js', () => ({ startQuoteProjectionConsumer: probe.consume }));
vi.mock('./consumers/engagement-timeline.consumer.js', () => ({ startEngagementTimelineConsumer: probe.consume }));
vi.mock('./lib/rotten-deals.poller.js', () => ({ startRottenDealsPoller: probe.schedule }));
vi.mock('./lib/ai/scoring.poller.js', () => ({ startAiScoringPoller: probe.schedule }));
vi.mock('./lib/stale-enrichment.poller.js', () => ({ startStaleEnrichmentPoller: probe.schedule }));
vi.mock('./lib/weekly-pipeline.js', () => ({ weeklySampler: probe.sampler }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  probe.hooks.length = 0;
});

it.each(['true', 'false', undefined])('starts only the intended workers for CRM_HTTP_ONLY=%s', async flag => {
  vi.stubEnv('CRM_HTTP_ONLY', flag);
  const { prismaHealth } = await buildServer();
  const primary = flag !== 'true';
  expect(probe.produce).toHaveBeenCalledTimes(1);
  expect(probe.routes).toHaveBeenCalledTimes(1);
  expect(probe.graph).toHaveBeenCalledTimes(1);
  expect(probe.consume).toHaveBeenCalledTimes(primary ? 5 : 0);
  expect(probe.schedule).toHaveBeenCalledTimes(primary ? 3 : 0);
  expect(probe.sampler).toHaveBeenCalledTimes(primary ? 1 : 0);
  for (const close of probe.hooks) await close();
  expect(probe.disconnect).toHaveBeenCalledTimes(1);
  await prismaHealth.$disconnect();
});

it('refuses both missing and nested tenant scopes before starting the workers', async () => {
  const wrapped = createTenantScopedClient({});
  for (const candidate of [{}, createTenantScopedClient(wrapped as never)]) {
    vi.mocked(createCrmPrisma).mockReturnValueOnce(candidate as never);
    await expect(buildServer()).rejects.toThrow('exactly one tenant scope');
    expect(probe.produce).not.toHaveBeenCalled();
    expect(probe.routes).not.toHaveBeenCalled();
  }
});

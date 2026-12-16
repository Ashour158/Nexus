import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The schedule runner has to walk tenants.
 *
 * It used to read every schedule in the fleet through the plain client with no tenant
 * predicate. A plain client returns rows, so nothing ever said the scan was wrong and
 * the runner reported healthy. The five cross-tenant sweeps had the same hole with a
 * louder symptom; this one had none.
 *
 * This proves the shape rather than the delivery: with two tenants, each table's due
 * query runs once per tenant and every run happens inside that tenant's scope. The row
 * handlers are stubbed out by returning no rows, because what is under test is who is
 * asked and inside which scope, not what a report email looks like.
 */
const scope = vi.hoisted(() => ({ current: null as string | null, order: [] as string[] }));

const models = vi.hoisted(() => {
  const make = (name: string) => ({
    findMany: vi.fn(async () => {
      scope.order.push(`${name}:${scope.current ?? 'no-tenant'}`);
      return [];
    }),
    update: vi.fn(async () => ({})),
  });
  return {
    reportSchedule: make('ReportSchedule'),
    definitionReportSchedule: make('DefinitionReportSchedule'),
    biReportSchedule: make('BiReportSchedule'),
  };
});

vi.mock('@nexus/service-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nexus/service-utils')>();
  return {
    ...actual,
    // The tenant list: the one read that cannot run inside a tenant.
    activeTenants: vi.fn(async () => ['tenant-a', 'tenant-b']),
    runInTenantScope: vi.fn(async ({ tenantId }: { tenantId: string }, fn: () => Promise<unknown>) => {
      const previous = scope.current;
      scope.current = tenantId;
      try {
        return await fn();
      } finally {
        scope.current = previous;
      }
    }),
    rawClientOf: vi.fn((client: unknown) => client),
  };
});

const prisma = { ...models } as never;

describe('runDueSchedules walks tenants', () => {
  beforeEach(() => {
    // The root suite runs every project in one vitest process, and another file in
    // this service mocks ../lib/schedule-runner.js wholesale. Reset the module
    // registry so this file gets the real module and its own mocks, rather than
    // whichever copy another test happened to install first.
    vi.resetModules();
    scope.current = null;
    scope.order = [];
    for (const model of Object.values(models)) model.findMany.mockClear();
  });

  it('asks each table once per tenant, inside that tenant scope', async () => {
    vi.doMock('@nexus/service-utils', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@nexus/service-utils')>();
      return {
        ...actual,
        activeTenants: async () => ['tenant-a', 'tenant-b'],
        runInTenantScope: async ({ tenantId }: { tenantId: string }, fn: () => Promise<unknown>) => {
          const previous = scope.current;
          scope.current = tenantId;
          try {
            return await fn();
          } finally {
            scope.current = previous;
          }
        },
        rawClientOf: (client: unknown) => client,
      };
    });
    const { runDueSchedules } = await import('../lib/schedule-runner.js');
    await runDueSchedules(prisma);

    // Every due query ran twice, once per tenant, and never outside a tenant.
    expect(scope.order.filter((entry) => entry.endsWith(':no-tenant'))).toEqual([]);
    for (const table of ['ReportSchedule', 'DefinitionReportSchedule', 'BiReportSchedule']) {
      const runs = scope.order.filter((entry) => entry.startsWith(`${table}:`));
      expect(runs).toEqual([`${table}:tenant-a`, `${table}:tenant-b`]);
    }
  });
});

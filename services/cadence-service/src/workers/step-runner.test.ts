import { expect, it, vi } from 'vitest';
import { currentTenantScope } from '@nexus/service-utils';
import { startStepRunner } from './step-runner.js';

it('discovers tenants through enrollments and scans only their active due steps', async () => {
  const query = vi.fn(async (_sql: TemplateStringsArray, table: string) => {
    expect(table).toBe('CadenceEnrollment');
    return [{ tenant_id: 'one' }, { tenant_id: 'two' }];
  });
  const seen: string[] = [];
  const findMany = vi.fn(async (options) => {
    const tenantId = currentTenantScope()?.tenantId;
    expect(options.where).toMatchObject({
      status: 'PENDING', scheduledAt: { lte: expect.any(Date) },
      enrollment: { tenantId, status: 'ACTIVE', cadence: { isActive: true } },
    });
    seen.push(tenantId!);
    return [];
  });
  const runner = await startStepRunner(
    { $queryRaw: query, stepExecution: { findMany } } as never, {} as never, { info: vi.fn() }
  );
  try {
    expect(await runner.queue.processQueue()).toEqual({ processed: 0 });
    expect(seen).toEqual(['one', 'two']);
    expect(currentTenantScope()?.tenantId).toBeUndefined();
  } finally {
    runner.stop();
  }
});

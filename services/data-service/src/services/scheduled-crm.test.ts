import { describe, expect, it, vi } from 'vitest';
import type { DataPrisma } from '../prisma.js';
import { createDataJobService } from './data-job.service.js';

const mocks = vi.hoisted(() => ({
  createJob: vi.fn().mockResolvedValue({ id: 'import-1' }),
  processJob: vi.fn().mockResolvedValue({ status: 'COMPLETED', imported: 1, failed: 1, errors: [{ error: 'Field missing' }] }),
}));
vi.mock('./import.service.js', () => ({ createImportService: () => mocks }));

function fixture() {
  const scheduledDataJob = {
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue({
      id: 'job-1', tenantId: 'tenant', createdBy: 'owner', module: 'contact', kind: 'IMPORT', cron: '0 2 * * *',
      config: { source: { csvBase64: 'QQ==' } },
    }),
    create: vi.fn(),
    update: vi.fn().mockResolvedValue({}),
  };
  const dataJobRun = {
    create: vi.fn().mockResolvedValue({ id: 'run-1' }),
    update: vi.fn().mockResolvedValue({}),
  };
  return {
    scheduledDataJob,
    service: createDataJobService({ scheduledDataJob, dataJobRun } as unknown as DataPrisma),
  };
}

describe('Manual CRM imports', () => {
  it('excludes CRM contact, account, deal and lead imports from the scheduler', async () => {
    const { service, scheduledDataJob } = fixture();
    await service.runDue();
    expect(scheduledDataJob.findMany.mock.calls[0]![0].where.NOT).toEqual({
      kind: 'IMPORT', module: { mode: 'insensitive', in: ['account', 'accounts', 'contact', 'contacts', 'deal', 'deals', 'lead', 'leads', 'task', 'tasks', 'activity', 'activities'] },
    });
    for (const kind of ['IMPORT', 'EXPORT'] as const) {
      await service.create('tenant', 'owner', { name: 'Example', kind, module: 'account', config: {}, cron: '0 2 * * *' });
    }
    expect(scheduledDataJob.create.mock.calls.map(call => call[0].data.isActive)).toEqual([false, true]);
  });

  it('normalizes a manual import, uses caller credentials and surfaces partial failures', async () => {
    const { service } = fixture();
    const result = await service.runNow('tenant', 'job-1', 'Bearer test');
    expect(mocks.createJob).toHaveBeenCalledWith('tenant', 'contacts', expect.any(String), 'owner', {});
    expect(mocks.processJob).toHaveBeenCalledWith('import-1', expect.any(Buffer), undefined, 'Bearer test');
    expect(result).toMatchObject({ status: 'FAILED', rowCount: 1, error: expect.stringContaining('Field missing') });
  });
});

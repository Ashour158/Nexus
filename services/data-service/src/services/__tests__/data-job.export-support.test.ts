import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDataJobService } from '../data-job.service.js';

/**
 * Scheduled exports, driven through the same entry point the poller uses.
 *
 * A scheduled run carries no user token, so it can only read through an internal route.
 * Nothing on this tree is one, and the run must say that plainly instead of sending the
 * mesh token to a user-JWT route and recording the 401 as a failed export - and it must
 * not write a file.
 */

const JOB = {
  id: 'job_1',
  tenantId: 'tenant_1',
  kind: 'EXPORT',
  module: 'deals',
  config: { format: 'csv' },
  cron: '0 * * * *',
};

function makePrisma(job: Record<string, unknown> = JOB) {
  return {
    scheduledDataJob: {
      findFirst: vi.fn().mockResolvedValue(job),
      update: vi.fn().mockResolvedValue({}),
    },
    dataJobRun: {
      create: vi.fn().mockResolvedValue({ id: 'run_1' }),
      update: vi.fn().mockResolvedValue({}),
    },
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('scheduled export of a module with no internal read route', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let fetchStub: any;

  beforeEach(() => {
    fetchStub = vi.fn(async () => jsonResponse({ data: { data: [], total: 0 } }));
    vi.stubGlobal('fetch', fetchStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('records the run as UNSUPPORTED with the module and the service, and reads nothing', async () => {
    // The source answers the way the real one does to a mesh token: 401 on the user route.
    fetchStub.mockResolvedValue(jsonResponse({ success: false, error: { code: 'UNAUTHORIZED' } }, 401));
    const prisma = makePrisma();
    const service = createDataJobService(prisma as never);

    const result = await service.runNow('tenant_1', 'job_1');

    expect(result).toMatchObject({ status: 'UNSUPPORTED', rowCount: 0 });
    expect(result?.error).toContain('deals');
    expect(result?.error).toContain('crm-service');
    expect(result?.error).toContain('No rows were read');
    expect(fetchStub).not.toHaveBeenCalled();
    expect(prisma.dataJobRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'UNSUPPORTED',
          rowCount: 0,
          outputLocation: null,
        }),
      })
    );
  });

  it('still runs a user-triggered export, which carries the caller token', async () => {
    fetchStub.mockResolvedValue(jsonResponse({ data: { data: [{ id: 'deal_1' }], total: 1 } }));
    const prisma = makePrisma();
    const service = createDataJobService(prisma as never);

    const result = await service.runNow('tenant_1', 'job_1', 'Bearer user-token');

    expect(result).toMatchObject({ status: 'SUCCESS', rowCount: 1 });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [, init] = fetchStub.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(init.headers.Authorization).toBe('Bearer user-token');
  });

  it('refuses an unrecognisable source envelope instead of writing an empty export', async () => {
    fetchStub.mockResolvedValue(jsonResponse({ unexpected: true }));
    const prisma = makePrisma();
    const service = createDataJobService(prisma as never);

    const result = await service.runNow('tenant_1', 'job_1', 'Bearer user-token');

    expect(result?.status).toBe('FAILED');
    expect(result?.error).toContain('no recognisable row list');
    expect(prisma.dataJobRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'FAILED', outputLocation: null }),
      })
    );
  });

  it('still accepts a module that is genuinely empty', async () => {
    fetchStub.mockResolvedValue(jsonResponse({ data: { data: [], total: 0 } }));
    const prisma = makePrisma();
    const service = createDataJobService(prisma as never);

    const result = await service.runNow('tenant_1', 'job_1', 'Bearer user-token');

    expect(result).toMatchObject({ status: 'SUCCESS', rowCount: 0 });
  });
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JwtPayload } from '@nexus/shared-types';
import { adminJobs, exportRequest, transferRequest } from '../lib/crm-admin-jobs.js';

const crm = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', () => ({ callInternalService: crm }));
const admin = { tenantId: 'our-tenant', sub: 'operator', roles: ['ADMIN'] } as JwtPayload;

function fixture() {
  let row: any;
  const audit = vi.fn();
  const db: any = {
    auditLog: { create: audit },
    user: { findFirst: async ({ where }: any) => where.tenantId === admin.tenantId && ['a','b'].includes(where.id) ? { id: where.id } : null },
    crmAdminJob: {
      create: async ({ data }: any) => row = { ...data, id: 'job', attempts: 1, status: 'RUNNING' },
      update: async ({ data }: any) => row = { ...row, ...data },
      findFirst: async ({ where }: any) => where.tenantId === row.tenantId && (!where.expiresAt || row.expiresAt > where.expiresAt.gt) ? row : null,
      updateMany: async ({ where, data }: any) => {
        if (where.tenantId !== row.tenantId || where.status !== row.status) return { count: 0 };
        row = { ...row, ...data, attempts: row.attempts + 1 };
        return { count: 1 };
      },
    },
    $transaction: (fn: any) => fn(db),
  };
  return { service: adminJobs(db), audit, row: () => row };
}

beforeEach(() => {
  vi.stubEnv('ENCRYPTION_MASTER_KEY', 'unit-test-fixture-longer-than-thirty-two-bytes');
  crm.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); });

it('never transfers to unknown users and rejects unauthorised callers', async () => {
  const { service } = fixture();
  expect(transferRequest.safeParse({ fromUserId: 'a', toUserId: 'a' }).success).toBe(false);
  expect(transferRequest.safeParse({ fromUserId: 'a', toUserId: 'b', modules: ['notes'] }).success).toBe(false);
  const command = transferRequest.parse({ fromUserId: 'a', toUserId: 'foreign' });
  await expect(service.start({ ...admin, roles: ['SALES_REP'] }, command)).rejects.toThrow();
  expect((await service.start(admin, command)).status).toBe('FAILED');
  expect(crm).not.toHaveBeenCalled();
});

it('a retry after a timeout reconciles module counts once against the same receipt', async () => {
  const { service, audit } = fixture();
  const command = transferRequest.parse({ fromUserId: 'a', toUserId: 'b', modules: ['accounts','deals'] });
  crm.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ success: true, data: { counts: { accounts: 2, deals: 1 } } });
  expect((await service.start(admin, command)).status).toBe('FAILED');
  expect(await service.retry(admin, 'job')).toMatchObject({ attempts: 2, status: 'COMPLETED', counts: { accounts: 2, deals: 1 } });
  expect(await service.retry(admin, 'job')).toBeNull();
  expect(crm.mock.calls[0][0].body.jobId).toBe(crm.mock.calls[1][0].body.jobId);
  expect(audit).toHaveBeenCalledTimes(2);
});

it('encrypts export snapshots and allows only same-tenant admin downloads before expiry', async () => {
  const { service, row } = fixture();
  const snapshot = { contacts: [{ email: 'private@example.test' }], leads: [] };
  crm.mockResolvedValue({ success: true, data: { counts: { contacts: 1, leads: 0 }, snapshot } });
  await service.start(admin, exportRequest.parse({ subjectEmail: 'private@example.test', requestedBy: 'impostor' }));
  expect(row().requestedBy).toBe('operator');
  expect(JSON.stringify(row())).not.toContain('private@example.test');
  expect(await service.download({ ...admin, tenantId: 'other' }, 'job')).toBeNull();
  expect(await service.download({ ...admin, roles: [] }, 'job')).toBeNull();
  expect(await service.download(admin, 'job')).toEqual(snapshot);
  row().expiresAt = new Date(0);
  expect(await service.download(admin, 'job')).toBeNull();
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerRecycleBinRoutes } from '../../routes/recycle-bin.routes.js';
import { loadRecordForAccess } from '../../lib/sharing.js';
import { createRecycleService, retentionDays } from '../recycle.service.js';

const deletedAt = new Date('2025-01-01T00:00:00Z');
const hold = new Date('2025-01-02T00:00:00Z');

function fixture() {
  const row = { id: 'one', deletedAt, name: 'Private', archiveHeldAt: null };
  const account = {
    count: vi.fn().mockResolvedValue(1),
    findMany: vi.fn().mockResolvedValue([row]),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
  const fieldChangeLog = { create: vi.fn() };
  const client = {
    account, fieldChangeLog,
    fieldPermission: { findMany: vi.fn().mockResolvedValue([{ field: 'name', canRead: false }]) },
    $transaction: (fn: (tx: unknown) => unknown) => fn({ account, fieldChangeLog }),
  };
  const restorers = { accounts: vi.fn(), contacts: vi.fn(), leads: vi.fn(), deals: vi.fn() };
  return { account, fieldChangeLog, row, restorers, service: createRecycleService({ prisma: client as never, restorers }) };
}

describe('source record retention and recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers().setSystemTime(new Date('2025-03-01T00:00:00Z'));
    vi.stubEnv('RECYCLE_BIN_RETENTION_DAYS', '30');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('applies module, tenant, owner and field restrictions to the merged list and search', async () => {
    const { service, account } = fixture();
    const result = await service.list('tenant', { allowedModules: ['accounts'], ownerId: 'rep', roles: ['REP'], q: 'private' });
    expect(result.items).toMatchObject([{ id: 'one', label: '(untitled account)', purgeAfter: new Date('2025-01-31T00:00:00Z') }]);
    expect(account.findMany.mock.calls[0]?.[0].where).toEqual({
      tenantId: 'tenant', ownerId: 'rep', deletedAt: { not: null }, OR: [{ code: { contains: 'private', mode: 'insensitive' } }],
    });
    expect(await service.list('tenant', { allowedModules: [] })).toMatchObject({ items: [], total: 0 });
    await expect(service.list('tenant', { module: 'leads', allowedModules: ['accounts'] })).rejects.toThrow('unavailable');
  });

  it('restores only the requested record and carries ownership through to the write', async () => {
    const { service, restorers } = fixture();
    await service.restore('accounts', 'tenant', 'one', 'rep');
    expect(restorers.accounts).toHaveBeenCalledWith('tenant', 'one', 'rep');
    expect(restorers.contacts).not.toHaveBeenCalled();
    expect(restorers.deals).not.toHaveBeenCalled();
  });

  it('refuses restoration and deletion of a held record', async () => {
    const { service, account, restorers, row } = fixture();
    account.findMany.mockResolvedValue([{ ...row, archiveHeldAt: hold }]);
    await expect(service.restore('accounts', 'tenant', 'one')).rejects.toThrow('hold');
    await expect(service.hardDelete('accounts', 'tenant', 'one')).rejects.toThrow('hold');
    expect(restorers.accounts).not.toHaveBeenCalled();
    expect(account.deleteMany).not.toHaveBeenCalled();
  });

  it('logs a successful hold and requires matching timestamps for a release', async () => {
    const { service, account, fieldChangeLog } = fixture();
    const placed = await service.setHold('accounts', 'tenant', 'one', 'owner', deletedAt, null, 'Dispute');
    expect(placed.archiveHeldAt).toEqual(new Date());
    expect(fieldChangeLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      tenantId: 'tenant', changedBy: 'owner', objectId: 'one', newValue: 'Placed (Dispute)',
    }) });
    account.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.setHold('accounts', 'tenant', 'one', 'owner', deletedAt, hold, 'Review completed')).rejects.toThrow('changed');
    expect(account.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'one', tenantId: 'tenant', archiveHeldAt: hold, deletedAt }, data: { archiveHeldAt: null },
    });
    expect(fieldChangeLog.create).toHaveBeenCalledTimes(1);
    await service.setHold('accounts', 'tenant', 'one', 'owner', deletedAt, placed.archiveHeldAt, 'Review completed');
    expect(fieldChangeLog.create).toHaveBeenCalledTimes(2);
  });

  it('rejects a shortened window for batch and single-record removal', async () => {
    const { account, service, row } = fixture();
    vi.stubEnv('RECYCLE_BIN_RETENTION_DAYS', '0.1');
    expect(retentionDays()).toBe(30);
    await expect(service.purge('tenant', { olderThanDays: 29 })).rejects.toThrow('retention');
    account.findMany.mockResolvedValue([{ ...row, deletedAt: new Date() }]);
    await expect(service.hardDelete('accounts', 'tenant', 'one')).rejects.toThrow('retention');
    expect(account.deleteMany).not.toHaveBeenCalled();
  });

  it('reports new dependencies and continues purging independent rows', async () => {
    const { account, service, row } = fixture();
    account.count.mockResolvedValue(0);
    account.findMany.mockResolvedValue([row, { ...row, id: 'two' }]);
    account.deleteMany.mockRejectedValueOnce({ code: 'P2003' }).mockResolvedValueOnce({ count: 1 });
    await expect(service.purge('tenant', { olderThanDays: 30, module: 'accounts' })).resolves.toMatchObject({
      purged: 1, skipped: 1, linked: 1, held: 0,
    });
    expect(account.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('never purges a record restored, held or rearchived after the initial scan', async () => {
    const { account, service } = fixture();
    account.count.mockResolvedValue(0);
    account.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.hardDelete('accounts', 'tenant', 'one')).rejects.toThrow('changed');
    await expect(service.purge('tenant', { olderThanDays: 30, module: 'accounts' })).resolves.toMatchObject({ purged: 0, skipped: 1 });
    expect(account.deleteMany).toHaveBeenCalledTimes(2);
    for (const [query] of account.deleteMany.mock.calls) expect(query.where).toEqual({
      tenantId: 'tenant', id: 'one', archiveHeldAt: null,
      deletedAt: { equals: deletedAt, lt: new Date('2025-01-30T00:00:00Z') },
    });
  });
});

describe('archive route access', () => {
  it('loads the archived owner for authorization, bypassing the default active-row filter only on restore', async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'one', ownerId: 'owner' });
    const prisma = { contact: { findFirst } } as never;
    await loadRecordForAccess(prisma, 'tenant', 'contact', 'one', 'archived');
    expect(findFirst.mock.calls[0]?.[0].where).toEqual({ id: 'one', tenantId: 'tenant', deletedAt: { not: null } });
    await loadRecordForAccess(prisma, 'tenant', 'contact', 'one');
    expect(findFirst.mock.calls[1]?.[0].where).toEqual({ id: 'one', tenantId: 'tenant' });
  });

  it('allows only super admins with full module access to place holds, with scoped admin list access', async () => {
    const app = Fastify();
    const { account, fieldChangeLog } = fixture();
    const jwt = { sub: 'owner', tenantId: 'tenant', roles: ['ADMIN'], permissions: ['data:admin', 'data:read', 'accounts:read:own'] };
    app.addHook('onRequest', async request => { request.user = jwt as never; });
    await registerRecycleBinRoutes(app, { account, $transaction: (fn: (tx: unknown) => unknown) => fn({ account, fieldChangeLog }) } as never, {} as never);
    try {
      const list = await app.inject({ method: 'GET', url: '/api/v1/recycle-bin' });
      expect(list.statusCode).toBe(200);
      expect(account.findMany.mock.calls[0]?.[0].where.ownerId).toBe('owner');
      const request = { method: 'POST' as const, url: '/api/v1/recycle-bin/accounts/one/hold',
        payload: { deletedAt: deletedAt.toISOString(), previous: null, reason: 'Dispute' } };
      expect((await app.inject(request)).statusCode).toBe(403);
      jwt.roles = ['SUPER_ADMIN'];
      expect((await app.inject(request)).statusCode).toBe(403);
      jwt.permissions = ['*'];
      expect((await app.inject(request)).statusCode).toBe(200);
      expect(account.updateMany).toHaveBeenCalledTimes(1);
      expect(fieldChangeLog.create).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});

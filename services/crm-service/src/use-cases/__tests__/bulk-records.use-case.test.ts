import { describe, expect, it, vi } from 'vitest';
import { createTestEngineContext } from '@nexus/domain-core';
import { topicsForEvent } from '@nexus/shared-types';
import { createBulkRecordsUseCase } from '../bulk-records.use-case.js';

function makeDeps() {
  const services = {
    contact: { update: vi.fn(), archive: vi.fn() },
    deal: { update: vi.fn(), archive: vi.fn() },
    lead: { update: vi.fn(), archive: vi.fn() },
    account: { update: vi.fn(), archive: vi.fn() },
  };
  const prisma = {
    user: { findFirst: vi.fn() },
    // Records the test actor (usr_test) owns: the sharing gate and the
    // ownership-scope check both have a real answer to evaluate.
    contact: { findMany: vi.fn(), findFirst: vi.fn().mockResolvedValue({ id: 'contact_1', ownerId: 'usr_test', territoryId: null }) },
    deal: { findMany: vi.fn(), findFirst: vi.fn().mockResolvedValue({ id: 'deal_1', ownerId: 'usr_test', territoryId: null }) },
    lead: { findMany: vi.fn(), findFirst: vi.fn().mockResolvedValue({ id: 'lead_1', ownerId: 'usr_test', territoryId: null }) },
    account: { findMany: vi.fn(), findFirst: vi.fn().mockResolvedValue({ id: 'account_1', ownerId: 'usr_test', territoryId: null }) },
    recordLock: { findFirst: vi.fn().mockResolvedValue(null) },
    // Post-backfill tenant: sharing is configured, so the gate has an answer
    // instead of an absence. Same visibility as before the fail-closed change.
    orgWideDefault: { findFirst: vi.fn().mockResolvedValue({ accessLevel: 'PUBLIC_READ_WRITE', grantHierarchyAccess: true }) },
    sharingRule: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    manualShare: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const producer = { publish: vi.fn() };
  return { services, prisma, producer };
}

describe('bulk records use-case', () => {
  it('rejects hard delete before touching module services', async () => {
    const deps = makeDeps();
    const useCase = createBulkRecordsUseCase(deps as never);
    const ctx = createTestEngineContext();

    await expect(useCase.bulkDelete(ctx, { entityType: 'contact', ids: ['contact_1'], hard: true })).rejects.toMatchObject({
      code: 'UNSUPPORTED_BULK_HARD_DELETE',
    });

    expect(deps.services.contact.archive).not.toHaveBeenCalled();
  });

  it('routes bulk updates through module services and publishes event', async () => {
    const deps = makeDeps();
    const useCase = createBulkRecordsUseCase(deps as never);
    const ctx = createTestEngineContext();

    const result = await useCase.bulkUpdate(ctx, {
      entityType: 'contact',
      ids: ['contact_1', 'contact_2'],
      updates: { city: 'Cairo' },
    });

    expect(result.updated).toBe(2);
    expect(deps.services.contact.update).toHaveBeenCalledTimes(2);
    expect(deps.services.contact.update).toHaveBeenCalledWith('tenant_test', 'contact_1', { city: 'Cairo' }, 'usr_test');
    expect(deps.producer.publish).toHaveBeenCalledWith('nexus.crm.contacts', expect.objectContaining({
      type: 'contact.bulk.updated', tenantId: 'tenant_test', count: 2,
      payload: expect.objectContaining({ ids: ['contact_1', 'contact_2'], count: 2 }),
    }));
  });

  it('isolates row failures, deduplicates IDs and publishes only confirmed changes', async () => {
    const deps = makeDeps();
    deps.services.contact.update.mockRejectedValueOnce(new Error('private exception'));
    const useCase = createBulkRecordsUseCase(deps as never);
    const result = await useCase.bulkUpdate(createTestEngineContext(), {
      entityType: 'contact', ids: ['a', 'a', 'b'], updates: { city: 'Cairo' },
    });
    expect(result).toMatchObject({ updated: 1, skipped: [{ id: 'a', code: 'UNCONFIRMED' }] });
    expect(JSON.stringify(result)).not.toContain('private exception');
    expect(deps.services.contact.update).toHaveBeenCalledTimes(2);
    expect(deps.producer.publish).toHaveBeenCalledWith('nexus.crm.contacts', expect.objectContaining({ ids: ['b'], count: 1 }));
  });

  it('does not permit generic updates to bypass reassignment or lifecycle checks', async () => {
    const deps = makeDeps();
    const useCase = createBulkRecordsUseCase(deps as never);
    for (const updates of [{ ownerId: 'foreign' }, { status: 'CONVERTED' }]) {
      await expect(useCase.bulkUpdate(createTestEngineContext(), {
        entityType: 'lead', ids: ['a'], updates,
      })).rejects.toMatchObject({ code: 'UNSUPPORTED_FIELD' });
    }
    expect(deps.services.lead.update).not.toHaveBeenCalled();
  });

  it('requires target user to belong to the tenant for bulk reassign', async () => {
    const deps = makeDeps();
    deps.prisma.user.findFirst.mockResolvedValue(null);
    const useCase = createBulkRecordsUseCase(deps as never);
    const ctx = createTestEngineContext();

    await expect(
      useCase.bulkReassign(ctx, {
        entityType: 'contact',
        ids: ['contact_1'],
        toUserId: 'usr_missing',
      })
    ).rejects.toMatchObject({ code: 'TARGET_USER_NOT_IN_TENANT' });
  });

  it('leaves an approved deal and its revision intact on a same-owner retry', async () => {
    const deps = makeDeps();
    deps.prisma.user.findFirst.mockResolvedValue({ id: 'usr_test' });
    deps.prisma.deal.findMany.mockResolvedValue([{ id: 'deal_1', ownerId: 'usr_test', version: 5 }]);
    const input = { entityType: 'deal' as const, ids: ['deal_1'], toUserId: 'usr_test' };
    const result = await createBulkRecordsUseCase(deps as never).bulkReassign(createTestEngineContext(), input);
    expect(result).toEqual({ results: { deals: 0 }, unchanged: { deals: 1 }, skipped: [] });
    expect(deps.prisma.recordLock.findFirst).toHaveBeenCalled();
    expect(deps.services.deal.update).not.toHaveBeenCalled();
    expect(deps.producer.publish).not.toHaveBeenCalled();
  });

  it('fences a changed owner against the revision read at selection time and excludes unchanged rows', async () => {
    const deps = makeDeps();
    deps.prisma.user.findFirst.mockResolvedValue({ id: 'usr_target' });
    deps.prisma.deal.findMany.mockResolvedValue([
      { id: 'deal_1', ownerId: 'usr_test', version: 5 },
      { id: 'deal_2', ownerId: 'usr_target', version: 7 },
    ]);
    const result = await createBulkRecordsUseCase(deps as never).bulkReassign(createTestEngineContext(), {
      entityType: 'deal', ids: ['deal_1', 'deal_2'], toUserId: 'usr_target',
    });
    expect(result).toEqual({ results: { deals: 1 }, unchanged: { deals: 1 }, skipped: [] });
    expect(deps.services.deal.update).toHaveBeenCalledTimes(1);
    expect(deps.services.deal.update).toHaveBeenCalledWith('tenant_test', 'deal_1',
      { ownerId: 'usr_target', version: 5 }, 'usr_test');
    expect(deps.producer.publish).toHaveBeenCalledTimes(1);
  });

  it('publishes bulk reassignment on a topic the catalogue declares', async () => {
    const deps = makeDeps();
    deps.prisma.user.findFirst.mockResolvedValue({ id: 'usr_target' });
    deps.prisma.contact.findMany.mockResolvedValue([{ id: 'contact_1' }]);
    deps.prisma.deal.findMany.mockResolvedValue([{ id: 'deal_1' }]);
    deps.prisma.lead.findMany.mockResolvedValue([]);
    deps.prisma.account.findMany.mockResolvedValue([]);
    const useCase = createBulkRecordsUseCase(deps as never);
    const ctx = createTestEngineContext();

    const result = await useCase.bulkReassign(ctx, { entityType: 'all', ids: ['contact_1', 'deal_1', 'missing', 'missing'], toUserId: 'usr_target' });
    expect(result.skipped).toMatchObject([{ id: 'missing', code: 'FORBIDDEN' }]);

    const declared = topicsForEvent('records.bulk.reassigned');
    const published = deps.producer.publish.mock.calls.map((call) => call[0]);

    // Every publish must land on a topic the catalogue declares for this event.
    expect(published.length).toBeGreaterThan(0);
    for (const topic of published) {
      expect(declared).toContain(topic);
    }
    // The event name is never used as a topic string.
    expect(published).not.toContain('records.bulk.reassigned');
    // One publish per entity type actually touched, on that entity's own topic.
    expect(published).toEqual(expect.arrayContaining(['nexus.crm.contacts', 'nexus.crm.deals']));
  });
});

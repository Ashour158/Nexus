// The recycle dep must carry the actor's tenant. A bin row filed under the wrong
// tenant is a record the right tenant can never recover.
//
// Unpatched failure text: "expected undefined to be 'tenant_test'" - the dep
// input had no tenant field at all, so the call site had nothing to send.
import { describe, expect, it, vi } from 'vitest';
import { createTestEngineContext } from '@nexus/domain-core';
import { createCustomerRecordsUseCase } from '../customer-records.use-case.js';

function makeDeps() {
  const services = {
    contact: { create: vi.fn(), get: vi.fn(), update: vi.fn(), archive: vi.fn(), restore: vi.fn() },
    account: { create: vi.fn(), get: vi.fn(), update: vi.fn(), archive: vi.fn(), restore: vi.fn() },
  };
  const repositories = {
    contact: { findFirst: vi.fn(), findMany: vi.fn() },
    account: { findFirst: vi.fn(), findMany: vi.fn() },
  };
  const recycle = vi.fn();
  return { services, repositories, leadRepository: { findMany: vi.fn() }, recycle };
}

describe('customer records recycle tenant', () => {
  it('archives an account and files the bin row under the actor tenant', async () => {
    const deps = makeDeps();
    deps.repositories.account.findFirst.mockResolvedValue({ id: 'account_1', name: 'Nova Retail' });
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    await useCase.archive(ctx, { entityType: 'account', id: 'account_1' });

    expect(deps.recycle).toHaveBeenCalledTimes(1);
    const input = deps.recycle.mock.calls[0][0];
    expect(input.tenantId).toBe('tenant_test');
    expect(input.module).toBe('accounts');
    expect(input.recordId).toBe('account_1');
    expect(input.deletedBy).toBe('usr_test');
  });

  it('mass-archives contacts with the same tenant on every row', async () => {
    const deps = makeDeps();
    deps.repositories.contact.findMany.mockResolvedValue([
      { id: 'contact_1' },
      { id: 'contact_2' },
    ]);
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    const result = await useCase.massArchive(ctx, { entityType: 'contact', ids: ['contact_1', 'contact_2'] });

    expect(result.count).toBe(2);
    expect(deps.recycle).toHaveBeenCalledTimes(2);
    for (const call of deps.recycle.mock.calls) {
      expect(call[0].tenantId).toBe('tenant_test');
    }
  });
});

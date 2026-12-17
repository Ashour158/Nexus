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
  const leadRepository = { findMany: vi.fn() };
  const recycle = vi.fn();
  return { services, repositories, leadRepository, recycle };
}

describe('customer records use-case', () => {
  it('blocks self-granted limits and currency changes on credit accounts but allows normal CRM edits', async () => {
    const deps = makeDeps();
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();
    ctx.audit.actor.permissions = ['accounts:update', 'accounts:create', 'invoices:update', 'billing:credit:own'];
    deps.repositories.account.findFirst.mockResolvedValue({ id: 'a1', creditLimit: '100', currency: 'EGP' });
    await expect(useCase.create(ctx, { entityType: 'account', data: { creditLimit: 200 } }))
      .rejects.toMatchObject({ code: 'CREDIT_PERMISSION_REQUIRED' });
    const update = (data: Record<string, unknown>) => useCase.update(ctx, { entityType: 'account', id: 'a1', data });
    await expect(update({ creditLimit: 300 })).rejects.toMatchObject({ statusCode: 403 });
    await expect(update({ currency: 'USD' })).rejects.toMatchObject({ statusCode: 403 });
    expect(deps.services.account.update).not.toHaveBeenCalled();
    await update({ name: 'Nile Foods' });
    ctx.audit.actor.permissions = ['billing:*', 'invoices:*', 'accounts:update'];
    await update({ creditLimit: 200, currency: 'USD' });
    expect(deps.services.account.update).toHaveBeenCalledTimes(2);
  });

  it('mass-updates contacts through the contact service with allowed fields only', async () => {
    const deps = makeDeps();
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    const result = await useCase.massUpdate(ctx, {
      entityType: 'contact',
      ids: ['contact_1', 'contact_2'],
      data: { ownerId: 'usr_owner', email: 'blocked@example.com', tags: ['vip'] },
    });

    expect(result.count).toBe(2);
    expect(deps.services.contact.update).toHaveBeenCalledWith(
      'tenant_test',
      'contact_1',
      { ownerId: 'usr_owner', tags: ['vip'] },
      'usr_test',
      undefined,
      ['admin']
    );
  });

  it('rejects mass updates with no governed fields', async () => {
    const deps = makeDeps();
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    await expect(
      useCase.massUpdate(ctx, {
        entityType: 'account',
        ids: ['account_1'],
        data: { name: 'Blocked Name Change' },
      })
    ).rejects.toMatchObject({ code: 'NO_VALID_CUSTOMER_MASS_UPDATE_FIELDS' });
  });

  it('mass-archives accounts through account service and sends recycle snapshots', async () => {
    const deps = makeDeps();
    deps.repositories.account.findMany.mockResolvedValue([{ id: 'account_1', name: 'Nova Retail' }]);
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    const result = await useCase.massArchive(ctx, { entityType: 'account', ids: ['account_1'] });

    expect(result.count).toBe(1);
    expect(deps.services.account.archive).toHaveBeenCalledWith(
      'tenant_test',
      'account_1',
      'usr_test',
      undefined
    );
    expect(deps.recycle).toHaveBeenCalledWith({
      // The bin row is filed under the actor's tenant, in the header, not a body.
      tenantId: 'tenant_test',
      module: 'accounts',
      recordId: 'account_1',
      recordSnapshot: { id: 'account_1', name: 'Nova Retail' },
      deletedBy: 'usr_test',
    });
  });

  // The record must NOT be archived when the bin write fails. This test used to
  // assert the opposite ("treats recycle as best effort"), which is how a
  // silently broken recovery path stayed green for as long as it did.
  it('refuses to archive a contact when the bin row cannot be filed', async () => {
    const deps = makeDeps();
    deps.repositories.contact.findFirst.mockResolvedValue({ id: 'contact_1', firstName: 'Salma' });
    deps.recycle.mockRejectedValue(new Error('data-service rejected POST /api/v1/internal/recycle: 502'));
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    await expect(useCase.archive(ctx, { entityType: 'contact', id: 'contact_1' })).rejects.toMatchObject({
      code: 'RECYCLE_FILING_FAILED',
    });
    expect(deps.services.contact.archive).not.toHaveBeenCalled();
  });

  it('files the bin row before the archive, so a failure cannot leave a record archived without one', async () => {
    const deps = makeDeps();
    deps.repositories.contact.findFirst.mockResolvedValue({ id: 'contact_1', firstName: 'Salma' });
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    await useCase.archive(ctx, { entityType: 'contact', id: 'contact_1' });

    expect(deps.recycle.mock.invocationCallOrder[0]).toBeLessThan(
      deps.services.contact.archive.mock.invocationCallOrder[0]
    );
  });

  it('gives the user a message with no host, port, errno or stack, and logs the transport detail', async () => {
    const deps = makeDeps();
    deps.repositories.contact.findFirst.mockResolvedValue({ id: 'contact_1', firstName: 'Salma' });
    deps.recycle.mockRejectedValue(
      new Error('connect ECONNREFUSED 127.0.0.1:3015 at Socket.<anonymous> (/srv/app/internal-client.ts:152:11)')
    );
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let message = '';
    try {
      await useCase.archive(ctx, { entityType: 'contact', id: 'contact_1' });
    } catch (err) {
      message = (err as Error).message;
    }
    // Read the calls before restoring: mockRestore clears the recorded calls.
    const line = logged.mock.calls.map((c) => String(c[0])).join('\n');
    logged.mockRestore();

    expect(message).toBe(
      'The record was not archived because it could not be filed in the recycle bin. Nothing was changed.'
    );
    // Nothing an end user could not act on, and nothing that maps the inside of
    // the deployment: no host, no port, no errno, no file path, no stack.
    expect(message).not.toMatch(/127\.0\.0\.1|:3015|ECONNREFUSED|internal-client|\.ts:/);
    // The detail still exists, joined to the same record so it can be found.
    expect(line).toContain('ECONNREFUSED 127.0.0.1:3015');
    expect(line).toContain('contact_1');
    expect(line).toContain('RECYCLE_FILING_FAILED');
  });

  it('checks person duplicates through repositories', async () => {
    const deps = makeDeps();
    deps.repositories.contact.findMany.mockResolvedValueOnce([
      { id: 'contact_1', firstName: 'Salma', lastName: 'Farid', email: 'salma@example.com' },
    ]);
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    const result = await useCase.checkPersonDuplicates(ctx, { type: 'contact', email: 'salma@example.com' });

    expect(result).toEqual([
      { id: 'contact_1', type: 'CONTACT', name: 'Salma Farid', email: 'salma@example.com', score: 95 },
    ]);
  });

  it('checks account duplicates from governed account signals', async () => {
    const deps = makeDeps();
    deps.services.account.get.mockResolvedValue({
      id: 'account_1',
      name: 'Nova Retail',
      website: 'https://www.nova.example/path',
      email: 'hello@nova.example',
      phone: '+20100000000',
      taxId: 'TAX-1',
      vatNumber: 'VAT-1',
      code: 'ACC-1',
    });
    deps.repositories.account.findMany.mockResolvedValue([{ id: 'account_2', name: 'Nova Retail' }]);
    const useCase = createCustomerRecordsUseCase(deps);
    const ctx = createTestEngineContext();

    const result = await useCase.checkAccountDuplicates(ctx, { accountId: 'account_1' });

    expect(result).toEqual([{ id: 'account_2', name: 'Nova Retail' }]);
    expect(deps.repositories.account.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: 'tenant_test',
          id: { not: 'account_1' },
        }),
      })
    );
  });
});

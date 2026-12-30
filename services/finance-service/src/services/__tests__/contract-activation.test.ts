import { expect, it, vi } from 'vitest';
import { createContractsService } from '../contracts.service.js';

it('requires an independent signer and blocks generic activation', async () => {
  const contract = {
    findFirst: vi.fn().mockResolvedValue({
      ownerId: 'owner', customFields: { preparedBy: 'maker' }, version: 2,
      status: 'PENDING_SIGNATURE', currency: 'USD',
    }),
    update: vi.fn(),
  };
  const service = createContractsService({ contract } as never);
  await expect(service.updateContract('t', 'c', { status: 'ACTIVE' })).rejects.toThrow(/requires its own action/);
  for (const signedById of ['maker', 'owner']) {
    await expect(service.signContract('t', 'c', { signedById, expectedVersion: 2 })).rejects.toThrow(/different authorized signer/);
  }
  expect(contract.update).not.toHaveBeenCalled();
});

it('fails closed if the draft changes before review or between review and activation', async () => {
  const contract = {
    findFirst: vi.fn().mockResolvedValue({
      ownerId: 'owner', status: 'DRAFT', version: 2, currency: 'USD', totalValue: '250',
    }),
    update: vi.fn().mockRejectedValue({ code: 'P2025' }),
  };
  const outboxMessage = { create: vi.fn() };
  const db = { contract, $transaction: vi.fn(fn => fn({ contract, outboxMessage })) };
  const service = createContractsService(db as never);
  const sign = (expectedVersion: number) => service.signContract('t', 'c', { signedById: 'reviewer', expectedVersion });
  await expect(sign(1)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(db.$transaction).not.toHaveBeenCalled();
  await expect(sign(2)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(contract.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { tenantId: 't', id: 'c', version: 2, status: 'DRAFT', deletedAt: null },
  }));
  expect(outboxMessage.create).not.toHaveBeenCalled();
});

it('prevents changes to signed clauses and financial terms', async () => {
  const contract = {
    findFirst: vi.fn().mockResolvedValue({ status: 'ACTIVE', currency: 'USD' }),
    update: vi.fn(),
  };
  const service = createContractsService({ contract } as never);
  for (const change of [
    { terms: 'Revised terms' }, { currency: 'EUR' }, { lineItems: [] },
    { customFields: { importantClauses: 'Revised clauses' } },
  ]) {
    await expect(service.updateContract('t', 'c', change)).rejects.toThrow(/require a draft/);
  }
  expect(contract.update).not.toHaveBeenCalled();
});
